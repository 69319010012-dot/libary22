// =====================================================================
// routes/adminBorrows.js : ระบบยืมหนังสือ (สร้างรายการยืม / รายการ / รายละเอียด)
// กฎธุรกิจ:
// - ยืมได้สูงสุด 3 เล่มต่อคน (นับรวมเล่มที่ยังไม่คืนทุกใบยืม)
// - กำหนดคืน = วันที่ยืม + 7 วัน
// - ห้ามยืมหนังสือที่จำนวนเล่มพร้อมให้ยืมเหลือ 0
// - ใช้ Transaction + SELECT ... FOR UPDATE กันการยืมเกินจำนวนและกันโควตาชนกัน
// สิทธิ์: admin เท่านั้น (ตรวจที่ app.js)
// =====================================================================
const express = require('express');
const { body, validationResult } = require('express-validator');
const { pool } = require('../config/db');
const { logAudit } = require('../config/logger');

const router = express.Router();
const PER_PAGE = 8;
const MAX_BOOKS_PER_MEMBER = 3;
const LOAN_DAYS = 7;
const FINE_PER_DAY = 5;

// ---------------------------------------------------------------------
// ตัวช่วยทั่วไป
// ---------------------------------------------------------------------
function notFound() {
  const err = new Error('ไม่พบรายการยืมที่ต้องการ');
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

// แปลงค่า book_ids จากฟอร์ม (string หรือ array) เป็น array ของตัวเลข
function parseBookIds(raw) {
  const arr = Array.isArray(raw) ? raw : raw === undefined || raw === '' ? [] : [raw];
  return arr.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0);
}

// แสดงวันที่แบบไทย เช่น 25 ธันวาคม 2569
function formatThaiDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(String(dateStr).slice(0, 10) + 'T00:00:00+07:00');
  if (Number.isNaN(d.getTime())) return String(dateStr);
  return new Intl.DateTimeFormat('th-TH', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Bangkok',
  }).format(d);
}

// ---------------------------------------------------------------------
// กฎตรวจสอบข้อมูลการยืม (express-validator)
// ---------------------------------------------------------------------
const borrowValidators = [
  body('user_id')
    .isInt({ min: 1 })
    .withMessage('กรุณาเลือกสมาชิกผู้ยืม')
    .toInt(),
  body('book_ids').custom((value) => {
    const raw = Array.isArray(value) ? value : value === undefined || value === '' ? [] : [value];
    if (!raw.length) {
      throw new Error('กรุณาเลือกหนังสืออย่างน้อย 1 เล่ม');
    }
    if (raw.length > MAX_BOOKS_PER_MEMBER) {
      throw new Error(`ยืมได้สูงสุด ${MAX_BOOKS_PER_MEMBER} เล่มต่อครั้ง`);
    }
    if (raw.some((v) => !/^\d+$/.test(String(v)) || Number(v) < 1)) {
      throw new Error('รายการหนังสือไม่ถูกต้อง');
    }
    if (new Set(raw.map(String)).size !== raw.length) {
      throw new Error('ไม่สามารถเลือกหนังสือเล่มเดียวกันซ้ำได้');
    }
    return true;
  }),
];

// ---------------------------------------------------------------------
// ตัวช่วยโหลดข้อมูลสำหรับฟอร์มสร้างรายการยืม
// ---------------------------------------------------------------------
async function loadFormData() {
  const [members] = await pool.query(
    `SELECT u.id, u.username, u.full_name,
            COALESCE(a.active_count, 0) AS active_count
     FROM users u
     LEFT JOIN (
       SELECT br.user_id, COUNT(*) AS active_count
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       WHERE bi.return_date IS NULL
       GROUP BY br.user_id
     ) a ON a.user_id = u.id
     WHERE u.role = 'member'
     ORDER BY u.full_name ASC`
  );

  const [books] = await pool.query(
    `SELECT b.id, b.title, b.author, b.call_number, b.total_copies, b.available_copies,
            c.code AS category_code, c.name AS category_name
     FROM books b
     JOIN categories c ON c.id = b.category_id
     ORDER BY b.call_number ASC, b.title ASC`
  );

  const [[dates]] = await pool.query(
    `SELECT CURDATE() AS today,
            DATE_ADD(CURDATE(), INTERVAL ${LOAN_DAYS} DAY) AS due_date`
  );

  return {
    members,
    books,
    today: dates.today,
    dueDate: dates.due_date,
    todayThai: formatThaiDate(dates.today),
    dueDateThai: formatThaiDate(dates.due_date),
  };
}

function renderForm(res, { status = 200, formData, old, errors = {} }) {
  return res.status(status).render('admin/borrows/form', {
    title: 'สร้างรายการยืม',
    members: formData.members,
    books: formData.books,
    today: formData.today,
    dueDate: formData.dueDate,
    todayThai: formData.todayThai,
    dueDateThai: formData.dueDateThai,
    old,
    errors,
    maxBooks: MAX_BOOKS_PER_MEMBER,
    loanDays: LOAN_DAYS,
  });
}

// ---------------------------------------------------------------------
// GET /admin/borrows : รายการใบยืม + ค้นหา + กรองสถานะ + แบ่งหน้า
// ---------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const statusFilter = ['borrowing', 'returned', 'overdue'].includes(req.query.status)
      ? req.query.status
      : '';

    const where = [];
    const params = [];
    if (q) {
      const like = '%' + escapeLike(q) + '%';
      where.push('(u.full_name LIKE ? OR u.username LIKE ? OR CAST(br.id AS CHAR) LIKE ?)');
      params.push(like, like, like);
    }
    if (statusFilter === 'borrowing') {
      where.push("br.status = 'borrowing'");
    } else if (statusFilter === 'returned') {
      where.push("br.status = 'returned'");
    } else if (statusFilter === 'overdue') {
      where.push("br.status = 'borrowing' AND br.due_date < CURDATE()");
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';

    // สถิติรวมทั้งระบบ (ไม่ขึ้นกับตัวกรอง)
    const [[stats]] = await pool.query(
      `SELECT COUNT(*) AS total_borrows,
              COALESCE(SUM(status = 'borrowing'), 0) AS active_borrows,
              COALESCE(SUM(status = 'borrowing' AND due_date < CURDATE()), 0) AS overdue_borrows,
              COALESCE(SUM(status = 'returned'), 0) AS returned_borrows
       FROM borrows`
    );

    const [countRows] = await pool.query(
      'SELECT COUNT(*) AS total FROM borrows br JOIN users u ON u.id = br.user_id' + whereSql,
      params
    );
    const total = countRows[0].total;
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    let page = Number.parseInt(req.query.page, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (page > totalPages) page = totalPages;
    const offset = (page - 1) * PER_PAGE;

    const [borrows] = await pool.query(
      `SELECT br.id, br.borrow_date, br.due_date, br.status,
              u.id AS user_id, u.username, u.full_name,
              COUNT(bi.id) AS item_count,
              COALESCE(SUM(bi.return_date IS NOT NULL), 0) AS returned_count,
              COALESCE(SUM(bi.return_date IS NULL), 0) AS unreturned_count,
              COALESCE(SUM(bi.return_date IS NULL AND br.due_date < CURDATE()), 0) AS overdue_count
       FROM borrows br
       JOIN users u ON u.id = br.user_id
       LEFT JOIN borrow_items bi ON bi.borrow_id = br.id` +
        whereSql +
        ` GROUP BY br.id, br.borrow_date, br.due_date, br.status, u.id, u.username, u.full_name
          ORDER BY br.borrow_date DESC, br.id DESC
          LIMIT ? OFFSET ?`,
      [...params, PER_PAGE, offset]
    );

    const [[todayRow]] = await pool.query('SELECT CURDATE() AS today');

    return res.render('admin/borrows/index', {
      title: 'รายการยืมหนังสือ',
      borrows,
      stats,
      q,
      statusFilter,
      today: todayRow.today,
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
// GET /admin/borrows/new : ฟอร์มสร้างรายการยืม
// ---------------------------------------------------------------------
router.get('/new', async (req, res, next) => {
  try {
    const formData = await loadFormData();
    return renderForm(res, {
      formData,
      old: { user_id: '', book_ids: [] },
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/borrows : บันทึกการยืม (Transaction + SELECT ... FOR UPDATE)
// ---------------------------------------------------------------------
router.post('/', borrowValidators, async (req, res, next) => {
  let formData;
  try {
    formData = await loadFormData();
  } catch (err) {
    return next(err);
  }

  const errors = collectErrors(validationResult(req));
  const old = {
    user_id: req.body.user_id || '',
    book_ids: parseBookIds(req.body.book_ids),
  };

  if (Object.keys(errors).length) {
    return renderForm(res, { status: 400, formData, old, errors });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1) ล็อกแถวสมาชิก เพื่อกันการยืมพร้อมกันจนเกินโควตา 3 เล่ม
    const [memberRows] = await connection.query(
      "SELECT id, full_name, username FROM users WHERE id = ? AND role = 'member' FOR UPDATE",
      [old.user_id]
    );
    const member = memberRows[0];
    if (!member) {
      await connection.rollback();
      errors.user_id = 'ไม่พบสมาชิกที่เลือก';
      return renderForm(res, { status: 400, formData, old, errors });
    }

    // 2) นับจำนวนเล่มที่สมาชิกยังไม่คืนทั้งหมด
    const [[activeRow]] = await connection.query(
      `SELECT COUNT(*) AS active_count
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       WHERE br.user_id = ? AND bi.return_date IS NULL`,
      [member.id]
    );
    const activeCount = Number(activeRow.active_count);
    if (activeCount + old.book_ids.length > MAX_BOOKS_PER_MEMBER) {
      await connection.rollback();
      const remaining = Math.max(0, MAX_BOOKS_PER_MEMBER - activeCount);
      errors.user_id =
        `สมาชิก "${member.full_name}" ยืมอยู่แล้ว ${activeCount} เล่ม ` +
        `ยืมเพิ่มได้อีกไม่เกิน ${remaining} เล่ม (สูงสุด ${MAX_BOOKS_PER_MEMBER} เล่มต่อคน)`;
      return renderForm(res, { status: 400, formData, old, errors });
    }

    // 3) ล็อกแถวหนังสือทุกเล่มที่เลือก (เรียงตาม id กัน deadlock)
    const placeholders = old.book_ids.map(() => '?').join(', ');
    const [bookRows] = await connection.query(
      `SELECT id, title, available_copies
       FROM books
       WHERE id IN (${placeholders})
       ORDER BY id
       FOR UPDATE`,
      old.book_ids
    );

    if (bookRows.length !== old.book_ids.length) {
      await connection.rollback();
      errors.book_ids = 'มีหนังสือบางรายการไม่พบในระบบ กรุณาเลือกใหม่';
      return renderForm(res, { status: 400, formData, old, errors });
    }

    const unavailable = bookRows.find((b) => Number(b.available_copies) < 1);
    if (unavailable) {
      await connection.rollback();
      errors.book_ids = `ไม่สามารถยืมได้ เพราะหนังสือ "${unavailable.title}" ไม่มีเล่มพร้อมให้ยืมแล้ว`;
      return renderForm(res, { status: 400, formData, old, errors });
    }

    // 4) สร้างใบยืม (วันยืม = วันนี้, กำหนดคืน = วันนี้ + 7 วัน)
    const [borrowResult] = await connection.query(
      `INSERT INTO borrows (user_id, borrow_date, due_date, status)
       VALUES (?, CURDATE(), DATE_ADD(CURDATE(), INTERVAL ${LOAN_DAYS} DAY), 'borrowing')`,
      [member.id]
    );
    const borrowId = borrowResult.insertId;

    // 5) เพิ่มรายการหนังสือทีละเล่ม + ตัดจำนวนเล่มพร้อมให้ยืม
    for (const book of bookRows) {
      await connection.query(
        `INSERT INTO borrow_items (borrow_id, book_id, return_date, fine_amount)
         VALUES (?, ?, NULL, 0.00)`,
        [borrowId, book.id]
      );
      await connection.query(
        'UPDATE books SET available_copies = available_copies - 1 WHERE id = ? AND available_copies > 0',
        [book.id]
      );
    }

    const [[dateRow]] = await connection.query(
      'SELECT borrow_date, due_date FROM borrows WHERE id = ?',
      [borrowId]
    );
    await connection.commit();

    logAudit('audit.borrow.created', req, {
      borrowId,
      memberId: member.id,
      memberUsername: member.username,
      bookIds: old.book_ids,
      bookCount: bookRows.length,
      dueDate: dateRow.due_date,
    });

    req.flash(
      'success',
      `สร้างรายการยืมเลขที่ #${borrowId} ให้ "${member.full_name}" จำนวน ${bookRows.length} เล่ม ` +
        `กำหนดคืนวันที่ ${formatThaiDate(dateRow.due_date)}`
    );
    return res.redirect('/admin/borrows/' + borrowId);
  } catch (err) {
    try {
      await connection.rollback();
    } catch (rollbackErr) {
      // ไม่ต้องทำอะไรเพิ่ม
    }
    return next(err);
  } finally {
    connection.release();
  }
});

// ---------------------------------------------------------------------
// GET /admin/borrows/:id : รายละเอียดใบยืมและรายการหนังสือ
// ---------------------------------------------------------------------
router.get('/:id', async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next(notFound());

  try {
    const [rows] = await pool.query(
      `SELECT br.id, br.borrow_date, br.due_date, br.status,
              u.id AS user_id, u.username, u.full_name, u.phone
       FROM borrows br
       JOIN users u ON u.id = br.user_id
       WHERE br.id = ? LIMIT 1`,
      [id]
    );
    const borrow = rows[0];
    if (!borrow) return next(notFound());

    const [items] = await pool.query(
      `SELECT bi.id, bi.book_id, bi.return_date, bi.fine_amount,
              b.title, b.author, b.call_number,
              c.code AS category_code, c.name AS category_name
       FROM borrow_items bi
       JOIN books b ON b.id = bi.book_id
       JOIN categories c ON c.id = b.category_id
       WHERE bi.borrow_id = ?
       ORDER BY bi.id ASC`,
      [id]
    );

    const [[todayRow]] = await pool.query('SELECT CURDATE() AS today');
    const today = todayRow.today;

    const returnedCount = items.filter((it) => it.return_date).length;
    const unreturnedCount = items.length - returnedCount;
    const isOverdue = borrow.status === 'borrowing' && borrow.due_date < today;

    let overdueDays = 0;
    if (isOverdue) {
      const due = new Date(borrow.due_date + 'T00:00:00+07:00');
      const now = new Date(today + 'T00:00:00+07:00');
      overdueDays = Math.max(0, Math.round((now - due) / 86400000));
    }

    // ค่าปรับต่อเล่ม: เล่มที่คืนแล้วใช้ค่าปรับจริง, เล่มที่ยังไม่คืนคิดประมาณการ ณ วันนี้
    const itemsWithFine = items.map((it) => {
      const returned = Boolean(it.return_date);
      const itemOverdueDays =
        !returned && borrow.due_date < today ? overdueDays : 0;
      const estimatedFine = returned
        ? Number(it.fine_amount)
        : itemOverdueDays * FINE_PER_DAY;
      return {
        ...it,
        overdue_days: itemOverdueDays,
        estimated_fine: estimatedFine,
      };
    });

    const returnedFine = itemsWithFine
      .filter((it) => it.return_date)
      .reduce((sum, it) => sum + Number(it.fine_amount), 0);
    const unreturnedEstimatedFine = itemsWithFine
      .filter((it) => !it.return_date)
      .reduce((sum, it) => sum + Number(it.estimated_fine), 0);
    const totalFine = returnedFine + unreturnedEstimatedFine;

    return res.render('admin/borrows/show', {
      title: 'รายละเอียดใบยืม #' + borrow.id,
      borrow,
      items: itemsWithFine,
      today,
      returnedCount,
      unreturnedCount,
      isOverdue,
      overdueDays,
      returnedFine,
      unreturnedEstimatedFine,
      totalFine,
      finePerDay: FINE_PER_DAY,
      borrowDateThai: formatThaiDate(borrow.borrow_date),
      dueDateThai: formatThaiDate(borrow.due_date),
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
