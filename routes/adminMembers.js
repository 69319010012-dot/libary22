// =====================================================================
// routes/adminMembers.js : จัดการสมาชิก (เพิ่ม / แก้ไข / ลบ / ค้นหา / แบ่งหน้า)
// - จัดการเฉพาะบัญชีที่มี role = 'member' (ไม่รวมผู้ดูแลระบบ)
// - รหัสผ่านเก็บเป็น hash ด้วย bcrypt เสมอ
// - ชื่อผู้ใช้ห้ามซ้ำ (ตรวจในแอป + UNIQUE ในฐานข้อมูล)
// - ลบสมาชิกไม่ได้ถ้ามีประวัติการยืม (Foreign Key / เงื่อนไขข้อมูล)
// สิทธิ์: admin เท่านั้น (ตรวจที่ app.js)
// =====================================================================
const express = require('express');
const bcrypt = require('bcrypt');
const { body, validationResult } = require('express-validator');
const { pool } = require('../config/db');
const { logAudit, logWarn } = require('../config/logger');

const router = express.Router();
const PER_PAGE = 8;
const BCRYPT_ROUNDS = 10;

// ---------------------------------------------------------------------
// ตัวช่วยทั่วไป
// ---------------------------------------------------------------------
function notFound() {
  const err = new Error('ไม่พบสมาชิกที่ต้องการ');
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

function collectErrors(result) {
  const errors = {};
  for (const item of result.array()) {
    if (!errors[item.path]) errors[item.path] = item.msg;
  }
  return errors;
}

function safeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// ---------------------------------------------------------------------
// กฎตรวจสอบข้อมูลสมาชิก (express-validator)
// ---------------------------------------------------------------------
const baseValidators = [
  body('full_name')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกชื่อ-นามสกุล')
    .isLength({ max: 100 })
    .withMessage('ชื่อ-นามสกุลต้องยาวไม่เกิน 100 ตัวอักษร'),
  body('username')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกชื่อผู้ใช้')
    .isLength({ min: 3, max: 50 })
    .withMessage('ชื่อผู้ใช้ต้องยาว 3 ถึง 50 ตัวอักษร')
    .matches(/^[A-Za-z0-9_.]+$/)
    .withMessage('ชื่อผู้ใช้ใช้ได้เฉพาะตัวอักษรอังกฤษ ตัวเลข จุด (.) และขีดล่าง (_)'),
  body('phone')
    .customSanitizer((value) => (typeof value === 'string' ? value.trim() : ''))
    .custom((value) => value === '' || /^0\d{8,9}$/.test(value))
    .withMessage('เบอร์โทรศัพท์ต้องเป็นตัวเลข 9 หรือ 10 หลัก และขึ้นต้นด้วย 0 (เว้นว่างได้)'),
];

const createValidators = [
  ...baseValidators,
  body('password')
    .notEmpty()
    .withMessage('กรุณากรอกรหัสผ่าน')
    .isLength({ min: 6, max: 100 })
    .withMessage('รหัสผ่านต้องยาว 6 ถึง 100 ตัวอักษร'),
  body('password_confirm')
    .custom((value, { req }) => value === req.body.password)
    .withMessage('รหัสผ่านยืนยันไม่ตรงกับรหัสผ่าน'),
];

const editValidators = [
  ...baseValidators,
  body('password').custom((value) => {
    const pw = typeof value === 'string' ? value : '';
    return pw === '' || (pw.length >= 6 && pw.length <= 100);
  }).withMessage('รหัสผ่านใหม่ต้องยาว 6 ถึง 100 ตัวอักษร'),
  body('password_confirm').custom((value, { req }) => {
    const pw = typeof req.body.password === 'string' ? req.body.password : '';
    if (pw === '') return true;
    return value === req.body.password;
  }).withMessage('รหัสผ่านยืนยันไม่ตรงกับรหัสผ่านใหม่'),
];

// ตรวจชื่อผู้ใช้ซ้ำ (ยกเว้นตัวเองเมื่อแก้ไข)
async function checkUsernameUnique({ mode, id, username, errors }) {
  if (errors.username) return;
  const params = [username];
  let sql = 'SELECT id FROM users WHERE username = ?';
  if (mode === 'edit') {
    sql += ' AND id <> ?';
    params.push(id);
  }
  const [rows] = await pool.query(sql + ' LIMIT 1', params);
  if (rows.length) {
    errors.username = 'ชื่อผู้ใช้นี้มีอยู่ในระบบแล้ว';
  }
}

// โหลดข้อมูลสมาชิก (เฉพาะ role = 'member') พร้อมประวัติการยืม
async function loadMember(id) {
  const [rows] = await pool.query(
    `SELECT u.id, u.username, u.full_name, u.phone, u.created_at,
            COALESCE(b.total_borrows, 0) AS total_borrows,
            COALESCE(b.active_borrows, 0) AS active_borrows
     FROM users u
     LEFT JOIN (
       SELECT user_id,
              COUNT(*) AS total_borrows,
              SUM(CASE WHEN status = 'borrowing' THEN 1 ELSE 0 END) AS active_borrows
       FROM borrows
       GROUP BY user_id
     ) b ON b.user_id = u.id
     WHERE u.id = ? AND u.role = 'member'
     LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

function renderForm(res, { status = 200, title, mode, member, errors = {}, info = null }) {
  return res.status(status).render('admin/members/form', {
    title,
    mode,
    member,
    errors,
    info,
  });
}

// ---------------------------------------------------------------------
// GET /admin/members : รายการสมาชิก + ค้นหา + แบ่งหน้า
// ค้นหาได้จาก ชื่อ-นามสกุล, ชื่อผู้ใช้, เบอร์โทรศัพท์
// ---------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';

    const where = ["u.role = 'member'"];
    const params = [];
    if (q) {
      const like = '%' + escapeLike(q) + '%';
      where.push('(u.full_name LIKE ? OR u.username LIKE ? OR u.phone LIKE ?)');
      params.push(like, like, like);
    }
    const whereSql = ' WHERE ' + where.join(' AND ');

    // สถิติรวมของสมาชิกทั้งระบบ (ไม่ขึ้นกับคำค้นหา)
    const [[stats]] = await pool.query(
      `SELECT COUNT(*) AS total_members,
              COALESCE(SUM(CASE WHEN EXISTS (
                SELECT 1 FROM borrows br
                WHERE br.user_id = u.id AND br.status = 'borrowing'
              ) THEN 1 ELSE 0 END), 0) AS active_members
       FROM users u
       WHERE u.role = 'member'`
    );

    const [countRows] = await pool.query(
      'SELECT COUNT(*) AS total FROM users u' + whereSql,
      params
    );
    const total = countRows[0].total;
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    let page = Number.parseInt(req.query.page, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (page > totalPages) page = totalPages;
    const offset = (page - 1) * PER_PAGE;

    const [members] = await pool.query(
      `SELECT u.id, u.username, u.full_name, u.phone, u.created_at,
              COALESCE(b.total_borrows, 0) AS total_borrows,
              COALESCE(b.active_borrows, 0) AS active_borrows
       FROM users u
       LEFT JOIN (
         SELECT user_id,
                COUNT(*) AS total_borrows,
                SUM(CASE WHEN status = 'borrowing' THEN 1 ELSE 0 END) AS active_borrows
         FROM borrows
         GROUP BY user_id
       ) b ON b.user_id = u.id` +
        whereSql +
        ' ORDER BY u.created_at DESC, u.id DESC LIMIT ? OFFSET ?',
      [...params, PER_PAGE, offset]
    );

    return res.render('admin/members/index', {
      title: 'จัดการสมาชิก',
      members,
      stats,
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
// GET /admin/members/new : ฟอร์มเพิ่มสมาชิกใหม่
// ---------------------------------------------------------------------
router.get('/new', (req, res) => {
  return renderForm(res, {
    title: 'เพิ่มสมาชิกใหม่',
    mode: 'create',
    member: { id: null, full_name: '', username: '', phone: '' },
  });
});

// ---------------------------------------------------------------------
// POST /admin/members : บันทึกสมาชิกใหม่ (role = member)
// ---------------------------------------------------------------------
router.post('/', createValidators, async (req, res, next) => {
  try {
    const errors = collectErrors(validationResult(req));
    const member = {
      id: null,
      full_name: safeText(req.body.full_name),
      username: safeText(req.body.username),
      phone: safeText(req.body.phone),
    };

    await checkUsernameUnique({ mode: 'create', id: null, username: member.username, errors });

    if (Object.keys(errors).length) {
      return renderForm(res, { status: 400, title: 'เพิ่มสมาชิกใหม่', mode: 'create', member, errors });
    }

    const passwordHash = await bcrypt.hash(req.body.password, BCRYPT_ROUNDS);
    const [result] = await pool.query(
      `INSERT INTO users (username, password, full_name, role, phone)
       VALUES (?, ?, ?, 'member', ?)`,
      [member.username, passwordHash, member.full_name, member.phone || null]
    );

    logAudit('audit.member.created', req, {
      memberId: result.insertId,
      username: member.username,
    });
    req.flash('success', `เพิ่มสมาชิก "${member.full_name}" สำเร็จ (ชื่อผู้ใช้ ${member.username})`);
    return res.redirect('/admin/members');
  } catch (err) {
    if (err && err.errno === 1062) {
      // กันกรณีชื่อผู้ใช้ซ้ำจากการบันทึกพร้อมกัน
      req.flash('error', 'ชื่อผู้ใช้นี้มีอยู่ในระบบแล้ว');
      return res.redirect('/admin/members/new');
    }
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /admin/members/:id/edit : ฟอร์มแก้ไขสมาชิก
// ---------------------------------------------------------------------
router.get('/:id/edit', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const member = await loadMember(id);
    if (!member) return next(notFound());

    return renderForm(res, {
      title: 'แก้ไขข้อมูลสมาชิก',
      mode: 'edit',
      member,
      info: {
        created_at: member.created_at,
        total_borrows: member.total_borrows,
        active_borrows: member.active_borrows,
      },
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/members/:id : บันทึกการแก้ไขสมาชิก
// (รหัสผ่านเว้นว่างได้ = ใช้รหัสผ่านเดิม)
// ---------------------------------------------------------------------
router.post('/:id', editValidators, async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const existing = await loadMember(id);
    if (!existing) return next(notFound());

    const info = {
      created_at: existing.created_at,
      total_borrows: existing.total_borrows,
      active_borrows: existing.active_borrows,
    };

    const errors = collectErrors(validationResult(req));
    const member = {
      id,
      full_name: safeText(req.body.full_name),
      username: safeText(req.body.username),
      phone: safeText(req.body.phone),
    };

    await checkUsernameUnique({ mode: 'edit', id, username: member.username, errors });

    if (Object.keys(errors).length) {
      return renderForm(res, {
        status: 400,
        title: 'แก้ไขข้อมูลสมาชิก',
        mode: 'edit',
        member,
        errors,
        info,
      });
    }

    const newPassword = typeof req.body.password === 'string' ? req.body.password : '';
    if (newPassword !== '') {
      const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
      await pool.query(
        `UPDATE users
         SET full_name = ?, username = ?, phone = ?, password = ?
         WHERE id = ? AND role = 'member'`,
        [member.full_name, member.username, member.phone || null, passwordHash, id]
      );
    } else {
      await pool.query(
        `UPDATE users
         SET full_name = ?, username = ?, phone = ?
         WHERE id = ? AND role = 'member'`,
        [member.full_name, member.username, member.phone || null, id]
      );
    }

    logAudit('audit.member.updated', req, {
      memberId: id,
      username: member.username,
      passwordReset: newPassword !== '',
    });
    req.flash('success', `บันทึกการแก้ไขข้อมูลสมาชิก "${member.full_name}" สำเร็จ`);
    return res.redirect('/admin/members');
  } catch (err) {
    if (err && err.errno === 1062) {
      req.flash('error', 'ชื่อผู้ใช้นี้มีอยู่ในระบบแล้ว');
      return res.redirect('/admin/members/' + id + '/edit');
    }
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/members/:id/delete : ลบสมาชิก
// ลบไม่ได้ถ้าสมาชิกมีประวัติการยืม (Foreign Key / เงื่อนไขข้อมูล)
// ---------------------------------------------------------------------
router.post('/:id/delete', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const member = await loadMember(id);
    if (!member) return next(notFound());

    if (Number(member.total_borrows) > 0) {
      logWarn('audit.member.delete_blocked', req, { memberId: id, reason: 'has_borrow_history' });
      req.flash(
        'error',
        `ไม่สามารถลบสมาชิก "${member.full_name}" ได้ เพราะมีประวัติการยืมอยู่ในระบบ`
      );
      return res.redirect('/admin/members');
    }

    await pool.query("DELETE FROM users WHERE id = ? AND role = 'member'", [id]);
    logAudit('audit.member.deleted', req, { memberId: id, username: member.username });
    req.flash('success', `ลบสมาชิก "${member.full_name}" สำเร็จ`);
    return res.redirect('/admin/members');
  } catch (err) {
    if (err && err.errno === 1451) {
      req.flash('error', 'ไม่สามารถลบสมาชิกได้ เพราะมีประวัติการยืมอยู่ในระบบ');
      return res.redirect('/admin/members');
    }
    return next(err);
  }
});

module.exports = router;
