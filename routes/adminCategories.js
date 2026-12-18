// =====================================================================
// routes/adminCategories.js : จัดการหมวดหมู่หนังสือตามระบบทศนิยมดิวอี้ (DDC)
// - 10 หมวดหลัก = รหัส 3 หลักที่ลงท้ายด้วย 00 (000, 100, ..., 900)
// - หมวดย่อย = รหัส 3 หลักอื่น เช่น 005, 641 (ต้องมีหมวดหลักเลขตัวแรกอยู่จริง)
// - เพิ่ม / แก้ไข / ลบ + แสดงจำนวนชื่อเรื่องและจำนวนเล่ม
// - ลบไม่ได้ถ้ามีหนังสือหรือหมวดย่อยเชื่อมอยู่ (Foreign Key / เงื่อนไขข้อมูล)
// สิทธิ์: admin เท่านั้น (ตรวจที่ app.js)
// =====================================================================
const express = require('express');
const { body, validationResult } = require('express-validator');
const { pool } = require('../config/db');
const { logAudit } = require('../config/logger');

const router = express.Router();

// ---------------------------------------------------------------------
// ตัวช่วยทั่วไป
// ---------------------------------------------------------------------
function notFound() {
  const err = new Error('ไม่พบหมวดหมู่ที่ต้องการ');
  err.status = 404;
  return err;
}

function parseId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1 || id > 4294967295) return null;
  return id;
}

function isMainCode(code) {
  return /^\d00$/.test(code);
}

function parentCodeOf(code) {
  return code.charAt(0) + '00';
}

function collectErrors(result) {
  const errors = {};
  for (const item of result.array()) {
    if (!errors[item.path]) errors[item.path] = item.msg;
  }
  return errors;
}

const CATEGORY_SELECT = `
  SELECT c.id, c.code, c.name,
         COUNT(b.id) AS book_count,
         COALESCE(SUM(b.total_copies), 0) AS total_copies,
         COALESCE(SUM(b.available_copies), 0) AS available_copies
  FROM categories c
  LEFT JOIN books b ON b.category_id = c.id
  GROUP BY c.id, c.code, c.name
  ORDER BY c.code`;

// ---------------------------------------------------------------------
// กฎตรวจสอบข้อมูลหมวดหมู่ (express-validator)
// ---------------------------------------------------------------------
const categoryValidators = [
  body('code')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกรหัสหมวดหมู่')
    .matches(/^\d{3}$/)
    .withMessage('รหัสหมวดหมู่ต้องเป็นตัวเลข 3 หลัก เช่น 000 หรือ 641'),
  body('name')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกชื่อหมวดหมู่')
    .isLength({ max: 100 })
    .withMessage('ชื่อหมวดหมู่ต้องยาวไม่เกิน 100 ตัวอักษร'),
];

// ---------------------------------------------------------------------
// ตัวช่วยโหลดข้อมูลหมวดหมู่
// ---------------------------------------------------------------------
async function loadCategories() {
  const [rows] = await pool.query(CATEGORY_SELECT);
  return rows;
}

async function countSubCategories(code) {
  if (!isMainCode(code)) return 0;
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS count FROM categories WHERE code LIKE ? AND code <> ?',
    [code.charAt(0) + '%', code]
  );
  return rows[0].count;
}

async function loadCategory(id) {
  const [rows] = await pool.query('SELECT id, code, name FROM categories WHERE id = ? LIMIT 1', [id]);
  const category = rows[0];
  if (!category) return null;

  const [bookRows] = await pool.query(
    'SELECT COUNT(*) AS count FROM books WHERE category_id = ?',
    [id]
  );
  const subCount = await countSubCategories(category.code);

  return {
    ...category,
    book_count: bookRows[0].count,
    sub_count: subCount,
    total_copies: 0,
    available_copies: 0,
  };
}

// ตรวจเงื่อนไขที่ต้องดูข้อมูลอื่น: รหัส/ชื่อซ้ำ, หมวดแม่มีจริง, ห้ามเปลี่ยนรหัสเมื่อมีการใช้งาน
async function checkCategoryRules({ mode, id, category, errors }) {
  if (!errors.code && !isMainCode(category.code)) {
    const parentCode = parentCodeOf(category.code);
    const [parentRows] = await pool.query(
      'SELECT id FROM categories WHERE code = ? LIMIT 1',
      [parentCode]
    );
    if (!parentRows[0]) {
      errors.code =
        `ไม่พบหมวดหลัก ${parentCode} สำหรับรหัสหมวดย่อย ${category.code} ` +
        'กรุณาเพิ่มหมวดหลักก่อน';
    }
  }

  if (!errors.code) {
    const params = [category.code];
    let sql = 'SELECT id FROM categories WHERE code = ?';
    if (mode === 'edit') {
      sql += ' AND id <> ?';
      params.push(id);
    }
    const [rows] = await pool.query(sql + ' LIMIT 1', params);
    if (rows.length) {
      errors.code = `รหัสหมวดหมู่ ${category.code} มีอยู่แล้วในระบบ`;
    }
  }

  if (!errors.name) {
    const params = [category.name];
    let sql = 'SELECT id FROM categories WHERE name = ?';
    if (mode === 'edit') {
      sql += ' AND id <> ?';
      params.push(id);
    }
    const [rows] = await pool.query(sql + ' LIMIT 1', params);
    if (rows.length) {
      errors.name = 'ชื่อหมวดหมู่นี้มีอยู่แล้วในระบบ';
    }
  }

  // แก้ไขรหัสได้เฉพาะหมวดที่ยังไม่มีหนังสือและไม่มีหมวดย่อยเชื่อมอยู่
  if (mode === 'edit' && !errors.code) {
    const existing = await loadCategory(id);
    if (existing && existing.code !== category.code) {
      if (Number(existing.book_count) > 0 || Number(existing.sub_count) > 0) {
        errors.code =
          'ไม่สามารถเปลี่ยนรหัสหมวดหมู่ได้ เพราะมีหนังสือหรือหมวดย่อยที่เชื่อมอยู่';
      }
    }
  }

  return errors;
}

function renderForm(res, { status = 200, title, mode, category, errors = {}, info = null }) {
  return res.status(status).render('admin/categories/form', {
    title,
    mode,
    category,
    errors,
    info,
  });
}

// ---------------------------------------------------------------------
// GET /admin/categories : หน้ารวมหมวดหมู่ DDC (หมวดหลัก + หมวดย่อย)
// ---------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const categories = await loadCategories();

    const mainCategories = [];
    const subCategories = [];
    const mainByCode = new Map();

    for (const c of categories) {
      if (isMainCode(c.code)) {
        c.sub_count = 0;
        mainByCode.set(c.code, c);
        mainCategories.push(c);
      }
    }

    for (const c of categories) {
      if (!isMainCode(c.code)) {
        c.parent_code = parentCodeOf(c.code);
        const parent = mainByCode.get(c.parent_code);
        c.parent_name = parent ? parent.name : '';
        if (parent) parent.sub_count += 1;
        subCategories.push(c);
      }
    }

    const summary = categories.reduce(
      (acc, c) => {
        acc.titles += Number(c.book_count);
        acc.totalCopies += Number(c.total_copies);
        acc.availableCopies += Number(c.available_copies);
        return acc;
      },
      {
        categoryCount: mainCategories.length,
        subCount: subCategories.length,
        titles: 0,
        totalCopies: 0,
        availableCopies: 0,
      }
    );

    return res.render('admin/categories/index', {
      title: 'หมวดหมู่หนังสือ DDC',
      mainCategories,
      subCategories,
      summary,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /admin/categories/new : ฟอร์มเพิ่มหมวดหมู่
// ---------------------------------------------------------------------
router.get('/new', (req, res) => {
  return renderForm(res, {
    title: 'เพิ่มหมวดหมู่',
    mode: 'create',
    category: { id: null, code: '', name: '' },
  });
});

// ---------------------------------------------------------------------
// POST /admin/categories : บันทึกหมวดหมู่ใหม่
// ---------------------------------------------------------------------
router.post('/', categoryValidators, async (req, res, next) => {
  try {
    const errors = collectErrors(validationResult(req));
    const category = {
      id: null,
      code: (req.body.code || '').trim(),
      name: (req.body.name || '').trim(),
    };

    await checkCategoryRules({ mode: 'create', id: null, category, errors });

    if (Object.keys(errors).length) {
      return renderForm(res, { status: 400, title: 'เพิ่มหมวดหมู่', mode: 'create', category, errors });
    }

    const [result] = await pool.query(
      'INSERT INTO categories (code, name) VALUES (?, ?)',
      [category.code, category.name]
    );

    logAudit('audit.category.created', req, {
      categoryId: result.insertId,
      code: category.code,
      name: category.name,
    });
    const kind = isMainCode(category.code) ? 'หมวดหลัก' : 'หมวดย่อย';
    req.flash('success', `เพิ่ม${kind} ${category.code} ${category.name} สำเร็จ`);
    return res.redirect('/admin/categories');
  } catch (err) {
    if (err && err.errno === 1062) {
      req.flash('error', 'รหัสหรือชื่อหมวดหมู่นี้มีอยู่ในระบบแล้ว');
      return res.redirect('/admin/categories/new');
    }
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /admin/categories/:id/edit : ฟอร์มแก้ไขหมวดหมู่
// ---------------------------------------------------------------------
router.get('/:id/edit', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const category = await loadCategory(id);
    if (!category) return next(notFound());

    return renderForm(res, {
      title: 'แก้ไขหมวดหมู่',
      mode: 'edit',
      category: { id: category.id, code: category.code, name: category.name },
      info: {
        book_count: category.book_count,
        sub_count: category.sub_count,
        is_main: isMainCode(category.code),
      },
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/categories/:id : บันทึกการแก้ไขหมวดหมู่
// ---------------------------------------------------------------------
router.post('/:id', categoryValidators, async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const existing = await loadCategory(id);
    if (!existing) return next(notFound());

    const info = {
      book_count: existing.book_count,
      sub_count: existing.sub_count,
      is_main: isMainCode(existing.code),
    };

    const errors = collectErrors(validationResult(req));
    const category = {
      id,
      code: (req.body.code || '').trim(),
      name: (req.body.name || '').trim(),
    };

    await checkCategoryRules({ mode: 'edit', id, category, errors });

    if (Object.keys(errors).length) {
      return renderForm(res, {
        status: 400,
        title: 'แก้ไขหมวดหมู่',
        mode: 'edit',
        category,
        errors,
        info,
      });
    }

    await pool.query(
      'UPDATE categories SET code = ?, name = ? WHERE id = ?',
      [category.code, category.name, id]
    );

    logAudit('audit.category.updated', req, {
      categoryId: id,
      code: category.code,
      name: category.name,
    });
    req.flash('success', `บันทึกการแก้ไขหมวดหมู่ ${category.code} ${category.name} สำเร็จ`);
    return res.redirect('/admin/categories');
  } catch (err) {
    if (err && err.errno === 1062) {
      req.flash('error', 'รหัสหรือชื่อหมวดหมู่นี้มีอยู่ในระบบแล้ว');
      return res.redirect('/admin/categories/' + id + '/edit');
    }
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/categories/:id/delete : ลบหมวดหมู่
// ลบไม่ได้ถ้ายังมีหนังสืออยู่ในหมวด หรือยังมีหมวดย่อยเชื่อมอยู่
// ---------------------------------------------------------------------
router.post('/:id/delete', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const category = await loadCategory(id);
    if (!category) return next(notFound());

    const label = `${category.code} ${category.name}`;

    if (Number(category.book_count) > 0) {
      req.flash(
        'error',
        `ไม่สามารถลบหมวด ${label} ได้ เพราะยังมีหนังสือ ${category.book_count} ชื่อเรื่องอยู่ในหมวดนี้`
      );
      return res.redirect('/admin/categories');
    }

    if (Number(category.sub_count) > 0) {
      req.flash(
        'error',
        `ไม่สามารถลบหมวดหลัก ${label} ได้ เพราะยังมีหมวดย่อย ${category.sub_count} หมวดอยู่`
      );
      return res.redirect('/admin/categories');
    }

    await pool.query('DELETE FROM categories WHERE id = ?', [id]);
    logAudit('audit.category.deleted', req, { categoryId: id, code: category.code, name: category.name });
    req.flash('success', `ลบหมวดหมู่ ${label} สำเร็จ`);
    return res.redirect('/admin/categories');
  } catch (err) {
    if (err && err.errno === 1451) {
      req.flash('error', 'ไม่สามารถลบหมวดหมู่ได้ เพราะยังมีหนังสือหรือข้อมูลอื่นเชื่อมอยู่');
      return res.redirect('/admin/categories');
    }
    return next(err);
  }
});

module.exports = router;
