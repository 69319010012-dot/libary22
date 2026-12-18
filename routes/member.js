// =====================================================================
// routes/member.js : ระบบสมาชิก (ฝั่งผู้ใช้)
// - แดชบอร์ดสมาชิก: สรุปรายการยืม กำหนดคืน ค่าปรับ และประวัติล่าสุด
// - ค้นหาหนังสือ + ดูรายละเอียดหนังสือ (เห็นจำนวนเล่มพร้อมให้ยืม)
// - รายการยืมของฉัน + รายละเอียดใบยืม (เห็นเฉพาะข้อมูลของตัวเอง)
// - ข้อมูลส่วนตัว: แก้ไขชื่อ-นามสกุล/เบอร์โทร และเปลี่ยนรหัสผ่าน
// สิทธิ์: member เท่านั้น (ตรวจที่ app.js)
// =====================================================================
const express = require('express');
const bcrypt = require('bcrypt');
const { body, validationResult } = require('express-validator');
const { pool } = require('../config/db');
const { logAudit } = require('../config/logger');

const router = express.Router();
const PER_PAGE = 8;
const BORROWS_PER_PAGE = 5;
const FINE_PER_DAY = 5;
const BCRYPT_ROUNDS = 10;

// ---------------------------------------------------------------------
// ตัวช่วยทั่วไป
// ---------------------------------------------------------------------
function notFound(message = 'ไม่พบข้อมูลที่ต้องการ') {
  const err = new Error(message);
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

async function loadAccount(userId) {
  const [rows] = await pool.query(
    'SELECT id, username, full_name, phone, created_at FROM users WHERE id = ? LIMIT 1',
    [userId]
  );
  return rows[0] || null;
}

// ---------------------------------------------------------------------
// กฎตรวจสอบข้อมูลส่วนตัวและรหัสผ่าน (express-validator)
// ---------------------------------------------------------------------
const profileValidators = [
  body('full_name')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกชื่อ-นามสกุล')
    .isLength({ max: 100 })
    .withMessage('ชื่อ-นามสกุลต้องยาวไม่เกิน 100 ตัวอักษร'),
  body('phone')
    .customSanitizer((value) => (typeof value === 'string' ? value.trim() : ''))
    .custom((value) => value === '' || /^0\d{8,9}$/.test(value))
    .withMessage('เบอร์โทรศัพท์ต้องเป็นตัวเลข 9 หรือ 10 หลัก และขึ้นต้นด้วย 0 (เว้นว่างได้)'),
];

const passwordValidators = [
  body('current_password')
    .notEmpty()
    .withMessage('กรุณากรอกรหัสผ่านปัจจุบัน')
    .isLength({ max: 100 })
    .withMessage('รหัสผ่านยาวเกินไป'),
  body('new_password')
    .notEmpty()
    .withMessage('กรุณากรอกรหัสผ่านใหม่')
    .isLength({ min: 6, max: 100 })
    .withMessage('รหัสผ่านใหม่ต้องยาว 6 ถึง 100 ตัวอักษร'),
  body('new_password_confirm')
    .custom((value, { req }) => value === req.body.new_password)
    .withMessage('รหัสผ่านยืนยันไม่ตรงกับรหัสผ่านใหม่'),
];

// ---------------------------------------------------------------------
// GET /member/dashboard : แดชบอร์ดสมาชิก
// ---------------------------------------------------------------------
router.get('/dashboard', async (req, res, next) => {
  try {
    const userId = req.session.user.id;
    const user = await loadAccount(userId);

    const [[stats]] = await pool.query(
      `SELECT COUNT(*) AS total_items,
              COUNT(DISTINCT br.id) AS total_borrows,
              COALESCE(SUM(bi.return_date IS NULL), 0) AS active_items,
              COALESCE(SUM(bi.return_date IS NULL AND br.due_date < CURDATE()), 0) AS overdue_items,
              COALESCE(SUM(bi.return_date IS NOT NULL), 0) AS returned_items,
              COALESCE(SUM(CASE WHEN bi.return_date IS NULL AND br.due_date < CURDATE()
                                THEN GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) * ${FINE_PER_DAY}
                                ELSE 0 END), 0) AS pending_fine,
              COALESCE(SUM(CASE WHEN bi.return_date IS NOT NULL THEN bi.fine_amount ELSE 0 END), 0) AS total_fine_paid
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       WHERE br.user_id = ?`,
      [userId]
    );

    const [currentItems] = await pool.query(
      `SELECT bi.id, bi.borrow_id, br.borrow_date, br.due_date,
              b.id AS book_id, b.title, b.author, b.call_number,
              c.code AS category_code, c.name AS category_name,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) AS overdue_days,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) * ${FINE_PER_DAY} AS estimated_fine
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       JOIN books b ON b.id = bi.book_id
       JOIN categories c ON c.id = b.category_id
       WHERE br.user_id = ? AND bi.return_date IS NULL
       ORDER BY br.due_date ASC, bi.id ASC`,
      [userId]
    );

    const [recentReturns] = await pool.query(
      `SELECT bi.id, bi.borrow_id, bi.return_date, bi.fine_amount, br.due_date,
              b.id AS book_id, b.title, b.author, b.call_number,
              c.code AS category_code
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       JOIN books b ON b.id = bi.book_id
       JOIN categories c ON c.id = b.category_id
       WHERE br.user_id = ? AND bi.return_date IS NOT NULL
       ORDER BY bi.return_date DESC, bi.id DESC
       LIMIT 5`,
      [userId]
    );

    return res.render('member/dashboard', {
      title: 'พื้นที่สมาชิก',
      user,
      stats,
      currentItems,
      recentReturns,
      finePerDay: FINE_PER_DAY,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /member/books : ค้นหาหนังสือ + กรองหมวดหมู่/สถานะ + แบ่งหน้า
// ---------------------------------------------------------------------
router.get('/books', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const requestedCategory =
      typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const availability = ['available', 'unavailable'].includes(req.query.availability)
      ? req.query.availability
      : '';

    const [categories] = await pool.query(
      `SELECT c.id, c.code, c.name,
              COUNT(b.id) AS book_count,
              COALESCE(SUM(b.available_copies), 0) AS available_copies
       FROM categories c
       LEFT JOIN books b ON b.category_id = c.id
       GROUP BY c.id, c.code, c.name
       ORDER BY c.code`
    );

    const activeCategory = categories.find((c) => c.code === requestedCategory) || null;
    const categoryCode = activeCategory ? activeCategory.code : '';

    const overallStats = categories.reduce(
      (acc, c) => {
        acc.titles += Number(c.book_count);
        acc.availableCopies += Number(c.available_copies);
        return acc;
      },
      { titles: 0, availableCopies: 0 }
    );

    const where = [];
    const params = [];
    if (categoryCode) {
      where.push('c.code = ?');
      params.push(categoryCode);
    }
    if (availability === 'available') {
      where.push('b.available_copies > 0');
    } else if (availability === 'unavailable') {
      where.push('b.available_copies = 0');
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
    const total = Number(countRows[0].total);
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    let page = Number.parseInt(req.query.page, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (page > totalPages) page = totalPages;
    const offset = (page - 1) * PER_PAGE;

    const [books] = await pool.query(
      `SELECT b.id, b.isbn, b.title, b.author, b.call_number, b.total_copies,
              b.available_copies,
              c.code AS category_code, c.name AS category_name
       FROM books b
       JOIN categories c ON c.id = b.category_id` +
        whereSql +
        ' ORDER BY b.call_number ASC, b.title ASC LIMIT ? OFFSET ?',
      [...params, PER_PAGE, offset]
    );

    return res.render('member/books/index', {
      title: 'ค้นหาหนังสือ',
      books,
      categories,
      overallStats,
      activeCategory,
      categoryCode,
      availability,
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
// GET /member/books/:id : รายละเอียดหนังสือ (มุมมองสมาชิก)
// ---------------------------------------------------------------------
router.get('/books/:id', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound('ไม่พบหนังสือที่ต้องการ'));

  try {
    const [rows] = await pool.query(
      `SELECT b.*, c.code AS category_code, c.name AS category_name
       FROM books b
       JOIN categories c ON c.id = b.category_id
       WHERE b.id = ? LIMIT 1`,
      [id]
    );
    const book = rows[0];
    if (!book) return next(notFound('ไม่พบหนังสือที่ต้องการ'));

    return res.render('member/books/show', {
      title: 'รายละเอียดหนังสือ',
      book,
      borrowed: Number(book.total_copies) - Number(book.available_copies),
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /member/borrows : รายการยืมของฉัน + กรองสถานะ + แบ่งหน้า
// ---------------------------------------------------------------------
router.get('/borrows', async (req, res, next) => {
  try {
    const userId = req.session.user.id;
    const statusFilter = ['borrowing', 'overdue', 'returned'].includes(req.query.status)
      ? req.query.status
      : '';

    const [[counts]] = await pool.query(
      `SELECT COUNT(*) AS all_count,
              COALESCE(SUM(status = 'borrowing' AND due_date >= CURDATE()), 0) AS borrowing_count,
              COALESCE(SUM(status = 'borrowing' AND due_date < CURDATE()), 0) AS overdue_count,
              COALESCE(SUM(status = 'returned'), 0) AS returned_count
       FROM borrows
       WHERE user_id = ?`,
      [userId]
    );

    let total = Number(counts.all_count);
    let statusSql = '';
    if (statusFilter === 'borrowing') {
      statusSql = " AND br.status = 'borrowing' AND br.due_date >= CURDATE()";
      total = Number(counts.borrowing_count);
    } else if (statusFilter === 'overdue') {
      statusSql = " AND br.status = 'borrowing' AND br.due_date < CURDATE()";
      total = Number(counts.overdue_count);
    } else if (statusFilter === 'returned') {
      statusSql = " AND br.status = 'returned'";
      total = Number(counts.returned_count);
    }

    const totalPages = Math.max(1, Math.ceil(total / BORROWS_PER_PAGE));
    let page = Number.parseInt(req.query.page, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (page > totalPages) page = totalPages;
    const offset = (page - 1) * BORROWS_PER_PAGE;

    const [borrows] = await pool.query(
      `SELECT br.id, br.borrow_date, br.due_date, br.status,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) AS overdue_days,
              (SELECT COUNT(*) FROM borrow_items bi WHERE bi.borrow_id = br.id) AS item_count,
              (SELECT COUNT(*) FROM borrow_items bi WHERE bi.borrow_id = br.id AND bi.return_date IS NULL) AS unreturned_count,
              (SELECT COALESCE(SUM(bi.fine_amount), 0) FROM borrow_items bi
                WHERE bi.borrow_id = br.id AND bi.return_date IS NOT NULL) AS returned_fine
       FROM borrows br
       WHERE br.user_id = ?` +
        statusSql +
        ' ORDER BY br.borrow_date DESC, br.id DESC LIMIT ? OFFSET ?',
      [userId, BORROWS_PER_PAGE, offset]
    );

    if (borrows.length) {
      const borrowIds = borrows.map((b) => b.id);
      const [items] = await pool.query(
        `SELECT bi.id, bi.borrow_id, bi.return_date, bi.fine_amount,
                b.id AS book_id, b.title, b.author, b.call_number,
                c.code AS category_code, c.name AS category_name
         FROM borrow_items bi
         JOIN books b ON b.id = bi.book_id
         JOIN categories c ON c.id = b.category_id
         WHERE bi.borrow_id IN (?)
         ORDER BY bi.id ASC`,
        [borrowIds]
      );
      const itemsByBorrow = new Map();
      items.forEach((item) => {
        if (!itemsByBorrow.has(item.borrow_id)) itemsByBorrow.set(item.borrow_id, []);
        itemsByBorrow.get(item.borrow_id).push(item);
      });
      borrows.forEach((b) => {
        b.items = itemsByBorrow.get(b.id) || [];
        b.status_key =
          b.status === 'returned' ? 'returned' : Number(b.overdue_days) > 0 ? 'overdue' : 'borrowing';
        // ค่าปรับประมาณการ = วันเกินกำหนด x 5 บาท x จำนวนเล่มที่ยังไม่คืน
        b.pending_fine =
          b.status_key === 'overdue'
            ? Number(b.overdue_days) * FINE_PER_DAY * Number(b.unreturned_count)
            : 0;
      });
    }

    return res.render('member/borrows/index', {
      title: 'รายการยืมของฉัน',
      borrows,
      counts,
      statusFilter,
      page,
      totalPages,
      total,
      perPage: BORROWS_PER_PAGE,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /member/borrows/:id : รายละเอียดใบยืมของฉัน (เฉพาะของตัวเอง)
// ---------------------------------------------------------------------
router.get('/borrows/:id', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound('ไม่พบใบยืมที่ต้องการ'));

  try {
    const userId = req.session.user.id;
    const [rows] = await pool.query(
      `SELECT br.id, br.borrow_date, br.due_date, br.status,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) AS overdue_days,
              DATEDIFF(br.due_date, CURDATE()) AS days_left
       FROM borrows br
       WHERE br.id = ? AND br.user_id = ?
       LIMIT 1`,
      [id, userId]
    );
    const borrow = rows[0];
    if (!borrow) return next(notFound('ไม่พบใบยืมที่ต้องการ'));

    const [items] = await pool.query(
      `SELECT bi.id, bi.return_date, bi.fine_amount,
              b.id AS book_id, b.title, b.author, b.call_number,
              c.code AS category_code, c.name AS category_name,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) AS overdue_days,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) * ${FINE_PER_DAY} AS estimated_fine,
              DATEDIFF(bi.return_date, br.due_date) AS late_days
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       JOIN books b ON b.id = bi.book_id
       JOIN categories c ON c.id = b.category_id
       WHERE bi.borrow_id = ?
       ORDER BY bi.id ASC`,
      [id]
    );

    let returnedFine = 0;
    let pendingFine = 0;
    let unreturnedCount = 0;
    const itemsWithFine = items.map((item) => {
      const isReturned = Boolean(item.return_date);
      const fine = isReturned
        ? Number(item.fine_amount)
        : Number(item.overdue_days) > 0
          ? Number(item.estimated_fine)
          : 0;
      if (isReturned) returnedFine += fine;
      else {
        unreturnedCount += 1;
        pendingFine += fine;
      }
      return { ...item, isReturned, fine };
    });

    return res.render('member/borrows/show', {
      title: `รายละเอียดใบยืม #${borrow.id}`,
      borrow,
      items: itemsWithFine,
      returnedFine,
      pendingFine,
      totalFine: returnedFine + pendingFine,
      unreturnedCount,
      finePerDay: FINE_PER_DAY,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /member/profile : ข้อมูลส่วนตัว + ฟอร์มเปลี่ยนรหัสผ่าน
// ---------------------------------------------------------------------
router.get('/profile', async (req, res, next) => {
  try {
    const user = await loadAccount(req.session.user.id);
    if (!user) return next(notFound('ไม่พบบัญชีผู้ใช้'));

    return res.render('member/profile', {
      title: 'ข้อมูลส่วนตัว',
      user,
      old: { full_name: user.full_name, phone: user.phone || '' },
      profileErrors: {},
      passwordErrors: {},
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /member/profile : บันทึกข้อมูลส่วนตัว (ชื่อ-นามสกุล, เบอร์โทร)
// ---------------------------------------------------------------------
router.post('/profile', profileValidators, async (req, res, next) => {
  try {
    const userId = req.session.user.id;
    const user = await loadAccount(userId);
    if (!user) return next(notFound('ไม่พบบัญชีผู้ใช้'));

    const old = {
      full_name: typeof req.body.full_name === 'string' ? req.body.full_name : '',
      phone: typeof req.body.phone === 'string' ? req.body.phone : '',
    };
    const profileErrors = collectErrors(validationResult(req));

    if (Object.keys(profileErrors).length) {
      return res.status(400).render('member/profile', {
        title: 'ข้อมูลส่วนตัว',
        user,
        old,
        profileErrors,
        passwordErrors: {},
      });
    }

    const fullName = old.full_name.trim();
    const phone = old.phone.trim();

    await pool.query('UPDATE users SET full_name = ?, phone = ? WHERE id = ?', [
      fullName,
      phone === '' ? null : phone,
      userId,
    ]);

    // อัปเดตชื่อที่แสดงบนแถบนำทางทันที
    req.session.user.full_name = fullName;
    logAudit('audit.profile.updated', req, { userId, fields: ['full_name', 'phone'] });
    req.flash('success', 'บันทึกข้อมูลส่วนตัวสำเร็จ');
    return res.redirect('/member/profile');
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /member/profile/password : เปลี่ยนรหัสผ่าน (ตรวจรหัสเดิม + bcrypt)
// ---------------------------------------------------------------------
router.post('/profile/password', passwordValidators, async (req, res, next) => {
  try {
    const userId = req.session.user.id;
    const user = await loadAccount(userId);
    if (!user) return next(notFound('ไม่พบบัญชีผู้ใช้'));

    const [rows] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [userId]);
    const currentHash = rows[0] ? rows[0].password : '';
    const currentPassword =
      typeof req.body.current_password === 'string' ? req.body.current_password : '';
    const newPassword = typeof req.body.new_password === 'string' ? req.body.new_password : '';

    const passwordErrors = collectErrors(validationResult(req));

    if (!passwordErrors.current_password) {
      const ok = currentHash ? await bcrypt.compare(currentPassword, currentHash) : false;
      if (!ok) passwordErrors.current_password = 'รหัสผ่านปัจจุบันไม่ถูกต้อง';
    }
    if (!passwordErrors.new_password && !passwordErrors.current_password) {
      const same = await bcrypt.compare(newPassword, currentHash);
      if (same) passwordErrors.new_password = 'รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านปัจจุบัน';
    }

    if (Object.keys(passwordErrors).length) {
      return res.status(400).render('member/profile', {
        title: 'ข้อมูลส่วนตัว',
        user,
        old: { full_name: user.full_name, phone: user.phone || '' },
        profileErrors: {},
        passwordErrors,
      });
    }

    const newHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await pool.query('UPDATE users SET password = ? WHERE id = ?', [newHash, userId]);

    // สร้าง Session ใหม่หลังเปลี่ยนรหัสผ่าน (กัน Session Fixation)
    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });
    req.session.user = {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: 'member',
    };
    await new Promise((resolve, reject) => {
      req.session.save((err) => (err ? reject(err) : resolve()));
    });

    logAudit('audit.password.changed', req, { userId: user.id, username: user.username });
    req.flash('success', 'เปลี่ยนรหัสผ่านสำเร็จ');
    return res.redirect('/member/profile');
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
