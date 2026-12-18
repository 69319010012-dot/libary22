// =====================================================================
// routes/adminReturns.js : ระบบคืนหนังสือ (คืนทีละเล่ม)
// กฎธุรกิจ:
// - คืนหนังสือได้ทีละเล่มจากรายการในใบยืม
// - ค่าปรับ 5 บาท/วัน/เล่ม นับจากวันที่เลยกำหนดคืนถึงวันที่คืนจริง
// - คืนซ้ำไม่ได้ (ตรวจ return_date และ UPDATE ... WHERE return_date IS NULL)
// - คืนครบทุกเล่มในใบยืม -> เปลี่ยนสถานะใบยืมเป็น returned
// - คืนแล้วเพิ่มจำนวนเล่มพร้อมให้ยืมกลับคืน (ไม่เกินจำนวนเล่มทั้งหมด)
// - ใช้ Transaction + SELECT ... FOR UPDATE
// สิทธิ์: admin เท่านั้น (ตรวจที่ app.js)
// =====================================================================
const express = require('express');
const { pool } = require('../config/db');
const { logAudit, logWarn } = require('../config/logger');

const router = express.Router();
const PER_PAGE = 8;
const FINE_PER_DAY = 5;

// ---------------------------------------------------------------------
// ตัวช่วยทั่วไป
// ---------------------------------------------------------------------
function notFound() {
  const err = new Error('ไม่พบรายการหนังสือที่จะคืน');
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

// ---------------------------------------------------------------------
// GET /admin/returns : รายการหนังสือที่ยังไม่คืน + ค้นหา + กรอง + แบ่งหน้า
// ---------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const filter = ['overdue', 'ontime'].includes(req.query.filter) ? req.query.filter : '';

    const where = ['bi.return_date IS NULL'];
    const params = [];
    if (q) {
      const like = '%' + escapeLike(q) + '%';
      where.push(
        '(u.full_name LIKE ? OR u.username LIKE ? OR b.title LIKE ? OR b.call_number LIKE ? OR CAST(br.id AS CHAR) LIKE ?)'
      );
      params.push(like, like, like, like, like);
    }
    if (filter === 'overdue') {
      where.push('br.due_date < CURDATE()');
    } else if (filter === 'ontime') {
      where.push('br.due_date >= CURDATE()');
    }
    const whereSql = ' WHERE ' + where.join(' AND ');

    // สถิติรวมของรายการที่ยังไม่คืน (ไม่ขึ้นกับตัวกรอง)
    const [[stats]] = await pool.query(
      `SELECT COUNT(*) AS unreturned_items,
              COALESCE(SUM(br.due_date < CURDATE()), 0) AS overdue_items,
              COALESCE(SUM(GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) * ${FINE_PER_DAY}), 0) AS estimated_fine
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       WHERE bi.return_date IS NULL`
    );

    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       JOIN users u ON u.id = br.user_id
       JOIN books b ON b.id = bi.book_id` + whereSql,
      params
    );
    const total = countRows[0].total;
    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

    let page = Number.parseInt(req.query.page, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (page > totalPages) page = totalPages;
    const offset = (page - 1) * PER_PAGE;

    const [items] = await pool.query(
      `SELECT bi.id, bi.borrow_id, br.borrow_date, br.due_date, br.status,
              u.id AS user_id, u.username, u.full_name,
              b.id AS book_id, b.title, b.author, b.call_number,
              c.code AS category_code, c.name AS category_name,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) AS overdue_days,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) * ${FINE_PER_DAY} AS estimated_fine
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       JOIN users u ON u.id = br.user_id
       JOIN books b ON b.id = bi.book_id
       JOIN categories c ON c.id = b.category_id` +
        whereSql +
        ' ORDER BY br.due_date ASC, bi.id ASC LIMIT ? OFFSET ?',
      [...params, PER_PAGE, offset]
    );

    const [[todayRow]] = await pool.query('SELECT CURDATE() AS today');

    return res.render('admin/returns/index', {
      title: 'รับคืนหนังสือ',
      items,
      stats,
      q,
      filter,
      today: todayRow.today,
      page,
      totalPages,
      total,
      perPage: PER_PAGE,
      finePerDay: FINE_PER_DAY,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /admin/returns/:itemId : รับคืนหนังสือทีละเล่ม
// body.next = 'list' (กลับหน้ารับคืน) หรือ 'detail' (กลับหน้าใบยืม)
// ---------------------------------------------------------------------
router.post('/:itemId', async (req, res, next) => {
  const itemId = parseId(req.params.itemId);
  if (!itemId) return next(notFound());

  const nextTarget = req.body.next === 'list' ? 'list' : 'detail';
  const redirectAfter = (borrowId) =>
    nextTarget === 'list' ? '/admin/returns' : '/admin/borrows/' + borrowId;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // ล็อกแถวรายการยืม + ใบยืม + หนังสือที่เกี่ยวข้อง
    const [rows] = await connection.query(
      `SELECT bi.id, bi.borrow_id, bi.book_id, bi.return_date,
              br.user_id, br.due_date, br.status,
              b.title, b.available_copies, b.total_copies
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       JOIN books b ON b.id = bi.book_id
       WHERE bi.id = ?
       FOR UPDATE`,
      [itemId]
    );
    const item = rows[0];
    if (!item) {
      await connection.rollback();
      return next(notFound());
    }

    // กันคืนซ้ำ
    if (item.return_date) {
      await connection.rollback();
      logWarn('audit.return.duplicate', req, { itemId, borrowId: item.borrow_id });
      req.flash('error', `หนังสือ "${item.title}" ถูกคืนไปแล้ว ไม่สามารถคืนซ้ำได้`);
      return res.redirect(redirectAfter(item.borrow_id));
    }

    // คำนวณจำนวนวันที่เกินกำหนดและค่าปรับ (5 บาท/วัน/เล่ม)
    const [[calc]] = await connection.query(
      'SELECT CURDATE() AS today, GREATEST(DATEDIFF(CURDATE(), ?), 0) AS overdue_days',
      [item.due_date]
    );
    const overdueDays = Number(calc.overdue_days);
    const fine = overdueDays * FINE_PER_DAY;

    // บันทึกการคืน (เงื่อนไข return_date IS NULL กันคืนซ้ำอีกชั้น)
    const [updated] = await connection.query(
      `UPDATE borrow_items
       SET return_date = CURDATE(), fine_amount = ?
       WHERE id = ? AND return_date IS NULL`,
      [fine, itemId]
    );
    if (updated.affectedRows !== 1) {
      await connection.rollback();
      logWarn('audit.return.duplicate', req, { itemId, borrowId: item.borrow_id });
      req.flash('error', `หนังสือ "${item.title}" ถูกคืนไปแล้ว ไม่สามารถคืนซ้ำได้`);
      return res.redirect(redirectAfter(item.borrow_id));
    }

    // เพิ่มจำนวนเล่มพร้อมให้ยืมกลับคืน (ไม่เกินจำนวนเล่มทั้งหมด)
    await connection.query(
      'UPDATE books SET available_copies = LEAST(available_copies + 1, total_copies) WHERE id = ?',
      [item.book_id]
    );

    // ถ้าคืนครบทุกเล่มในใบยืมแล้ว -> เปลี่ยนสถานะเป็น returned
    const [[remain]] = await connection.query(
      'SELECT COUNT(*) AS count FROM borrow_items WHERE borrow_id = ? AND return_date IS NULL',
      [item.borrow_id]
    );
    const allReturned = Number(remain.count) === 0;
    if (allReturned) {
      await connection.query("UPDATE borrows SET status = 'returned' WHERE id = ?", [item.borrow_id]);
    }

    await connection.commit();

    logAudit('audit.return.completed', req, {
      itemId,
      borrowId: item.borrow_id,
      bookId: item.book_id,
      memberId: item.user_id,
      overdueDays,
      fine,
      borrowCompleted: allReturned,
    });

    let message = `รับคืนหนังสือ "${item.title}" สำเร็จ `;
    message +=
      fine > 0
        ? `ค่าปรับ ${fine.toFixed(2)} บาท (เกินกำหนด ${overdueDays} วัน)`
        : 'ไม่เกินกำหนด (ค่าปรับ 0.00 บาท)';
    if (allReturned) {
      message += ` · ใบยืม #${item.borrow_id} คืนครบแล้ว`;
    }
    req.flash('success', message);
    return res.redirect(redirectAfter(item.borrow_id));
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

module.exports = router;
