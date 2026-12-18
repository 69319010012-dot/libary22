// =====================================================================
// routes/adminBooks.js : จัดการหนังสือ (เพิ่ม / ดูรายละเอียด / แก้ไข / ลบ)
// + ค้นหา + กรองหมวดหมู่ + แบ่งหน้า
// หนังสือทุกเล่มมีเลขหมู่หนังสือตามระบบทศนิยมดิวอี้ (DDC)
// สิทธิ์: admin เท่านั้น (ตรวจที่ app.js)
// =====================================================================
const express = require('express');
const { body, validationResult } = require('express-validator');
const { pool } = require('../config/db');
const { logAudit, logWarn } = require('../config/logger');

const router = express.Router();
const PER_PAGE = 8;

// ---------------------------------------------------------------------
// ตัวช่วยทั่วไป
// ---------------------------------------------------------------------
function notFound() {
  const err = new Error('ไม่พบหนังสือที่ต้องการ');
  err.status = 404;
  return err;
}

function parseId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1 || id > 4294967295) return null;
  return id;
}

// กันอักขระพิเศษของ LIKE (% _ \) เพื่อค้นหาข้อความตรงตัว
function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

async function loadCategories() {
  const [rows] = await pool.query('SELECT id, code, name FROM categories ORDER BY code');
  return rows;
}

function collectErrors(result) {
  const errors = {};
  for (const item of result.array()) {
    if (!errors[item.path]) errors[item.path] = item.msg;
  }
  return errors;
}

function statusOf(book) {
  return book.total_copies - book.available_copies;
}

// ---------------------------------------------------------------------
// กฎตรวจสอบข้อมูลหนังสือ (express-validator)
// ---------------------------------------------------------------------
const bookValidators = [
  body('title')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกชื่อหนังสือ')
    .isLength({ max: 255 })
    .withMessage('ชื่อหนังสือต้องยาวไม่เกิน 255 ตัวอักษร'),
  body('author')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกชื่อผู้แต่ง')
    .isLength({ max: 150 })
    .withMessage('ชื่อผู้แต่งต้องยาวไม่เกิน 150 ตัวอักษร'),
  body('isbn')
    .customSanitizer((value) => String(value || '').replace(/[-\s]/g, ''))
    .custom((value) => value === '' || /^\d{10}$/.test(value) || /^\d{13}$/.test(value))
    .withMessage('เลข ISBN ต้องเป็นตัวเลข 10 หรือ 13 หลัก (เว้นว่างได้)'),
  body('call_number')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกเลขหมู่หนังสือตามระบบ DDC')
    .matches(/^\d{3}(\.\d{1,4})?$/)
    .withMessage('เลขหมู่หนังสือต้องมี 3 หลัก และมีทศนิยมได้ไม่เกิน 4 ตำแหน่ง เช่น 005.133'),
  body('category_id')
    .isInt({ min: 1 })
    .withMessage('กรุณาเลือกหมวดหมู่ DDC')
    .toInt(),
  body('total_copies')
    .isInt({ min: 1, max: 9999 })
    .withMessage('จำนวนเล่มทั้งหมดต้องเป็นจำนวนเต็มตั้งแต่ 1 ถึง 9999')
    .toInt(),
];

// ตรวจเงื่อนไขที่ต้องดูข้อมูลอื่น: หมวดหมู่มีจริง, เลขหมู่ตรงกับหมวด, ISBN ไม่ซ้ำ
async function checkBookRules({ mode, id, book, categories, errors }) {
  if (!errors.category_id) {
    const category = categories.find((c) => Number(c.id) === Number(book.category_id));
    if (!category) {
      errors.category_id = 'ไม่พบหมวดหมู่ที่เลือก';
    } else if (!errors.call_number) {
      const expectedDigit = category.code.charAt(0);
      if (book.call_number.charAt(0) !== expectedDigit) {
        errors.call_number =
          `เลขหมู่หนังสือไม่ตรงกับหมวด ${category.code} ${category.name} ` +
          `ต้องขึ้นต้นด้วยเลข ${expectedDigit} เช่น ${category.code}`;
      }
    }
  }

  if (!errors.isbn && book.isbn) {
    const params = [book.isbn];
    let sql = 'SELECT id FROM books WHERE isbn = ?';
    if (mode === 'edit') {
      sql += ' AND id <> ?';
      params.push(id);
    }
    const [rows] = await pool.query(sql + ' LIMIT 1', params);
    if (rows.length) {
      errors.isbn = 'เลข ISBN นี้มีอยู่ในระบบแล้ว';
    }
  }

  return errors;
}

// ---------------------------------------------------------------------
// GET /admin/books : รายการหนังสือ + ค้นหา + กรองหมวดหมู่ + แบ่งหน้า
// ค้นหาได้จาก ชื่อหนังสือ, ผู้แต่ง, เลขหมู่หนังสือ, รหัส/ชื่อหมวดหมู่ DDC
// ---------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const requestedCategory =
      typeof req.query.category === 'string' ? req.query.category.trim() : '';

    const [categories] = await pool.query(
      `SELECT c.id, c.code, c.name,
              COUNT(b.id) AS book_count,
              COALESCE(SUM(b.total_copies), 0) AS total_copies,
              COALESCE(SUM(b.available_copies), 0) AS available_copies
       FROM categories c
       LEFT JOIN books b ON b.category_id = c.id
       GROUP BY c.id, c.code, c.name
       ORDER BY c.code`
    );

    const activeCategory = categories.find((c) => c.code === requestedCategory) || null;
    const categoryCode = activeCategory ? activeCategory.code : '';

    // สถิติรวมทั้งคลัง (ใช้แสดงบนป้ายหัวข้อ)
    const overallStats = categories.reduce(
      (acc, c) => {
        acc.titles += Number(c.book_count);
        acc.totalCopies += Number(c.total_copies);
        acc.availableCopies += Number(c.available_copies);
        return acc;
      },
      { titles: 0, totalCopies: 0, availableCopies: 0 }
    );

    const where = [];
    const params = [];
    if (categoryCode) {
      where.push('c.code = ?');
      params.push(categoryCode);
    }
    if (q) {
      const like = '%' + escapeLike(q) + '%';
      where.push(
        '(b.title LIKE ? OR b.author LIKE ? OR b.call_number LIKE ? OR c.name LIKE ? OR c.code LIKE ?)'
      );
      params.push(like, like, like, like, like);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';

    const [countRows] = await pool.query(
      'SELECT COUNT(*) AS total FROM books b JOIN categories c ON c.id = b.category_id' + whereSql,
      params
    );
    const total = countRows[0].total;
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    let page = Number.parseInt(req.query.page, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (page > totalPages) page = totalPages;
    const offset = (page - 1) * PER_PAGE;

    const [books] = await pool.query(
      `SELECT b.id, b.isbn, b.title, b.author, b.call_number, b.total_copies,
              b.available_copies, b.created_at,
              c.code AS category_code, c.name AS category_name
       FROM books b
       JOIN categories c ON c.id = b.category_id` +
        whereSql +
        ' ORDER BY b.call_number ASC, b.title ASC LIMIT ? OFFSET ?',
      [...params, PER_PAGE, offset]
    );

    return res.render('admin/books/index', {
      title: 'จัดการหนังสือ',
      books,
      categories,
      overallStats,
      activeCategory,
      categoryCode,
      q,
      page,
      totalPages,
      total,
      perPage: PER_PAGE,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /admin/books/new : ฟอร์มเพิ่มหนังสือใหม่
// ---------------------------------------------------------------------
router.get('/new', async (req, res, next) => {
  try {
    const categories = await loadCategories();
    return res.render('admin/books/form', {
      title: 'เพิ่มหนังสือใหม่',
      mode: 'create',
      book: {
        id: null,
        title: '',
        author: '',
        isbn: '',
        call_number: '',
        category_id: '',
        total_copies: 1,
        available_copies: 1,
      },
      categories,
      errors: {},
      borrowed: 0,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/books : บันทึกหนังสือใหม่
// ---------------------------------------------------------------------
router.post('/', bookValidators, async (req, res, next) => {
  try {
    const categories = await loadCategories();
    const errors = collectErrors(validationResult(req));
    const book = {
      id: null,
      title: req.body.title || '',
      author: req.body.author || '',
      isbn: req.body.isbn || '',
      call_number: req.body.call_number || '',
      category_id: req.body.category_id || '',
      total_copies: req.body.total_copies || '',
      available_copies: req.body.total_copies || '',
    };

    await checkBookRules({ mode: 'create', id: null, book, categories, errors });

    if (Object.keys(errors).length) {
      return res.status(400).render('admin/books/form', {
        title: 'เพิ่มหนังสือใหม่',
        mode: 'create',
        book,
        categories,
        errors,
        borrowed: 0,
      });
    }

    const [result] = await pool.query(
      `INSERT INTO books (isbn, title, author, call_number, category_id, total_copies, available_copies)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        book.isbn || null,
        book.title,
        book.author,
        book.call_number,
        book.category_id,
        book.total_copies,
        book.total_copies,
      ]
    );

    logAudit('audit.book.created', req, {
      bookId: result.insertId,
      title: book.title,
      callNumber: book.call_number,
    });
    req.flash('success', `เพิ่มหนังสือ "${book.title}" สำเร็จ (เลขหมู่ ${book.call_number})`);
    return res.redirect('/admin/books/' + result.insertId);
  } catch (err) {
    if (err && err.errno === 1062) {
      // กันกรณี ISBN ซ้ำจากการบันทึกพร้อมกัน
      req.flash('error', 'เลข ISBN นี้มีอยู่ในระบบแล้ว');
      return res.redirect('/admin/books/new');
    }
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /admin/books/:id : รายละเอียดหนังสือ
// ---------------------------------------------------------------------
router.get('/:id', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const [rows] = await pool.query(
      `SELECT b.*, c.code AS category_code, c.name AS category_name
       FROM books b
       JOIN categories c ON c.id = b.category_id
       WHERE b.id = ? LIMIT 1`,
      [id]
    );
    if (!rows[0]) return next(notFound());

    return res.render('admin/books/show', {
      title: 'รายละเอียดหนังสือ',
      book: rows[0],
      borrowed: statusOf(rows[0]),
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /admin/books/:id/edit : ฟอร์มแก้ไขหนังสือ
// ---------------------------------------------------------------------
router.get('/:id/edit', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const [rows] = await pool.query(
      `SELECT b.*, c.code AS category_code, c.name AS category_name
       FROM books b
       JOIN categories c ON c.id = b.category_id
       WHERE b.id = ? LIMIT 1`,
      [id]
    );
    if (!rows[0]) return next(notFound());

    const categories = await loadCategories();
    const book = rows[0];

    return res.render('admin/books/form', {
      title: 'แก้ไขข้อมูลหนังสือ',
      mode: 'edit',
      book: {
        id: book.id,
        title: book.title,
        author: book.author,
        isbn: book.isbn || '',
        call_number: book.call_number,
        category_id: book.category_id,
        total_copies: book.total_copies,
        available_copies: book.available_copies,
      },
      categories,
      errors: {},
      borrowed: statusOf(book),
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/books/:id : บันทึกการแก้ไขหนังสือ
// จำนวนพร้อมให้ยืมคำนวณอัตโนมัติ = total_copies - จำนวนที่ถูกยืมอยู่
// ---------------------------------------------------------------------
router.post('/:id', bookValidators, async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const categories = await loadCategories();
    const [existingRows] = await pool.query(
      'SELECT id, total_copies, available_copies FROM books WHERE id = ? LIMIT 1',
      [id]
    );
    const existing = existingRows[0];
    if (!existing) return next(notFound());

    const borrowed = existing.total_copies - existing.available_copies;
    const errors = collectErrors(validationResult(req));
    const book = {
      id,
      title: req.body.title || '',
      author: req.body.author || '',
      isbn: req.body.isbn || '',
      call_number: req.body.call_number || '',
      category_id: req.body.category_id || '',
      total_copies: req.body.total_copies || '',
      available_copies: existing.available_copies,
    };

    await checkBookRules({ mode: 'edit', id, book, categories, errors });

    if (!errors.total_copies && Number(book.total_copies) < borrowed) {
      errors.total_copies = `จำนวนเล่มทั้งหมดต้องไม่น้อยกว่าจำนวนที่ถูกยืมอยู่ (${borrowed} เล่ม)`;
    }

    if (Object.keys(errors).length) {
      return res.status(400).render('admin/books/form', {
        title: 'แก้ไขข้อมูลหนังสือ',
        mode: 'edit',
        book,
        categories,
        errors,
        borrowed,
      });
    }

    // Transaction + SELECT ... FOR UPDATE เพื่อกันจำนวนเล่มคงเหลือไม่ตรงกัน
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [lockRows] = await connection.query(
        'SELECT total_copies, available_copies FROM books WHERE id = ? FOR UPDATE',
        [id]
      );
      if (!lockRows[0]) {
        await connection.rollback();
        return next(notFound());
      }

      const borrowedNow = lockRows[0].total_copies - lockRows[0].available_copies;
      const newTotal = Number(book.total_copies);

      if (newTotal < borrowedNow) {
        await connection.rollback();
        errors.total_copies = `จำนวนเล่มทั้งหมดต้องไม่น้อยกว่าจำนวนที่ถูกยืมอยู่ (${borrowedNow} เล่ม)`;
        return res.status(400).render('admin/books/form', {
          title: 'แก้ไขข้อมูลหนังสือ',
          mode: 'edit',
          book,
          categories,
          errors,
          borrowed: borrowedNow,
        });
      }

      const newAvailable = newTotal - borrowedNow;
      await connection.query(
        `UPDATE books
         SET isbn = ?, title = ?, author = ?, call_number = ?, category_id = ?,
             total_copies = ?, available_copies = ?
         WHERE id = ?`,
        [
          book.isbn || null,
          book.title,
          book.author,
          book.call_number,
          book.category_id,
          newTotal,
          newAvailable,
          id,
        ]
      );
      await connection.commit();

      logAudit('audit.book.updated', req, {
        bookId: id,
        title: book.title,
        callNumber: book.call_number,
      });
      req.flash('success', `บันทึกการแก้ไขหนังสือ "${book.title}" สำเร็จ`);
      return res.redirect('/admin/books/' + id);
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/books/:id/delete : ลบหนังสือ
// ลบไม่ได้ถ้าหนังสือเล่มนั้นมีประวัติการยืม (Foreign Key / เงื่อนไขข้อมูล)
// ---------------------------------------------------------------------
router.post('/:id/delete', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const [rows] = await pool.query('SELECT id, title FROM books WHERE id = ? LIMIT 1', [id]);
    if (!rows[0]) return next(notFound());

    const [refs] = await pool.query(
      'SELECT COUNT(*) AS count FROM borrow_items WHERE book_id = ?',
      [id]
    );

    if (refs[0].count > 0) {
      logWarn('audit.book.delete_blocked', req, { bookId: id, reason: 'has_borrow_history' });
      req.flash(
        'error',
        `ไม่สามารถลบหนังสือ "${rows[0].title}" ได้ เพราะมีประวัติการยืมอยู่ในระบบ`
      );
      return res.redirect('/admin/books/' + id);
    }

    await pool.query('DELETE FROM books WHERE id = ?', [id]);
    logAudit('audit.book.deleted', req, { bookId: id, title: rows[0].title });
    req.flash('success', `ลบหนังสือ "${rows[0].title}" สำเร็จ`);
    return res.redirect('/admin/books');
  } catch (err) {
    if (err && err.errno === 1451) {
      req.flash('error', 'ไม่สามารถลบหนังสือได้ เพราะมีประวัติการยืมอยู่ในระบบ');
      return res.redirect('/admin/books');
    }
    return next(err);
  }
});

module.exports = router;
