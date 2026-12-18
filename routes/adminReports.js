// =====================================================================
// routes/adminReports.js : ระบบรายงานและสถิติห้องสมุด
// - สรุปภาพรวมการยืม-คืนตามช่วงวันที่ (วันที่ยืม / วันที่คืน)
// - หนังสือยอดนิยม, สมาชิกที่ยืมมากที่สุด
// - รายการเกินกำหนด (สถานะปัจจุบัน) + ค่าปรับประมาณการ
// - รายงานค่าปรับที่เก็บได้
// - สถิติการยืม-คืนรายเดือน 6 เดือนล่าสุด
// - ส่งออกรายงานเป็นไฟล์ CSV (UTF-8 รองรับภาษาไทยใน Excel)
// สิทธิ์: admin เท่านั้น (ตรวจที่ app.js)
// =====================================================================
const express = require('express');
const { pool } = require('../config/db');

const router = express.Router();
const FINE_PER_DAY = 5;

// ---------------------------------------------------------------------
// ตัวช่วย: ตรวจและแปลงค่าช่วงวันที่ (YYYY-MM-DD)
// ---------------------------------------------------------------------
function parseDateParam(raw) {
  if (typeof raw !== 'string') return '';
  const v = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return '';
  const d = new Date(v + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return '';
  return v;
}

function buildFilters(rawFrom, rawTo) {
  let from = parseDateParam(rawFrom);
  let to = parseDateParam(rawTo);
  let dateError = '';
  if (from && to && from > to) {
    dateError = 'วันที่เริ่มต้นต้องไม่เกินวันที่สิ้นสุด ระบบจึงแสดงข้อมูลทั้งหมด';
    from = '';
    to = '';
  }
  return { from, to, dateError };
}

function dateConds(column, from, to) {
  const conds = [];
  const params = [];
  if (from) {
    conds.push(`${column} >= ?`);
    params.push(from);
  }
  if (to) {
    conds.push(`${column} <= ?`);
    params.push(to);
  }
  return { conds, params };
}

// ---------------------------------------------------------------------
// ตัวช่วย: โหลดข้อมูลรายงานทั้งหมดตามช่วงวันที่
// ---------------------------------------------------------------------
async function loadReportData(from, to) {
  const borrowConds = dateConds('br.borrow_date', from, to);
  const borrowWhere = borrowConds.conds.length ? ' WHERE ' + borrowConds.conds.join(' AND ') : '';

  // สรุปใบยืม
  const [[borrowSummary]] = await pool.query(
    `SELECT COUNT(*) AS total_borrows,
            COALESCE(SUM(br.status = 'borrowing'), 0) AS active_borrows,
            COALESCE(SUM(br.status = 'returned'), 0) AS returned_borrows,
            COALESCE(SUM(br.status = 'borrowing' AND br.due_date < CURDATE()), 0) AS overdue_borrows
     FROM borrows br` + borrowWhere,
    borrowConds.params
  );

  // สรุปรายการหนังสือที่ถูกยืม
  const [[itemSummary]] = await pool.query(
    `SELECT COUNT(*) AS total_items,
            COALESCE(SUM(bi.return_date IS NOT NULL), 0) AS returned_items,
            COALESCE(SUM(bi.return_date IS NULL), 0) AS unreturned_items,
            COALESCE(SUM(bi.return_date IS NULL AND br.due_date < CURDATE()), 0) AS overdue_items
     FROM borrow_items bi
     JOIN borrows br ON br.id = bi.borrow_id` + borrowWhere,
    borrowConds.params
  );

  // ค่าปรับที่เก็บได้ (กรองตามวันที่คืน)
  const returnConds = dateConds('bi.return_date', from, to);
  const fineWhere = ['bi.return_date IS NOT NULL', ...returnConds.conds];
  const [[fineSummary]] = await pool.query(
    `SELECT COALESCE(SUM(bi.fine_amount), 0) AS fines_collected,
            COALESCE(SUM(bi.fine_amount > 0), 0) AS fined_items
     FROM borrow_items bi
     WHERE ` + fineWhere.join(' AND '),
    returnConds.params
  );

  // ค่าปรับค้างประมาณการ (รายการเกินกำหนดปัจจุบัน)
  const [[pendingSummary]] = await pool.query(
    `SELECT COUNT(*) AS overdue_items_now,
            COALESCE(SUM(GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) * ${FINE_PER_DAY}), 0) AS pending_fine
     FROM borrow_items bi
     JOIN borrows br ON br.id = bi.borrow_id
     WHERE bi.return_date IS NULL AND br.due_date < CURDATE()`
  );

  // หนังสือยอดนิยม 10 อันดับ
  const [topBooks] = await pool.query(
    `SELECT b.id, b.title, b.author, b.call_number,
            c.code AS category_code, c.name AS category_name,
            COUNT(bi.id) AS borrow_count,
            COALESCE(SUM(bi.return_date IS NULL), 0) AS unreturned_count
     FROM borrow_items bi
     JOIN borrows br ON br.id = bi.borrow_id
     JOIN books b ON b.id = bi.book_id
     JOIN categories c ON c.id = b.category_id` +
      borrowWhere +
      ` GROUP BY b.id, b.title, b.author, b.call_number, c.code, c.name
        ORDER BY borrow_count DESC, b.title ASC
        LIMIT 10`,
    borrowConds.params
  );

  // สมาชิกที่ยืมมากที่สุด 10 อันดับ
  const [topMembers] = await pool.query(
    `SELECT u.id, u.username, u.full_name,
            COUNT(DISTINCT br.id) AS borrow_count,
            COUNT(bi.id) AS item_count,
            COALESCE(SUM(bi.return_date IS NULL), 0) AS active_items,
            COALESCE(SUM(bi.fine_amount), 0) AS total_fine
     FROM borrows br
     JOIN users u ON u.id = br.user_id
     LEFT JOIN borrow_items bi ON bi.borrow_id = br.id` +
      borrowWhere +
      ` GROUP BY u.id, u.username, u.full_name
        ORDER BY item_count DESC, borrow_count DESC, u.full_name ASC
        LIMIT 10`,
    borrowConds.params
  );

  // รายการเกินกำหนด (สถานะปัจจุบัน ไม่ขึ้นกับช่วงวันที่)
  const [overdueItems] = await pool.query(
    `SELECT bi.id, bi.borrow_id, br.borrow_date, br.due_date,
            u.full_name, u.username, u.phone,
            b.id AS book_id, b.title, b.call_number,
            c.code AS category_code, c.name AS category_name,
            GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) AS overdue_days,
            GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) * ${FINE_PER_DAY} AS estimated_fine
     FROM borrow_items bi
     JOIN borrows br ON br.id = bi.borrow_id
     JOIN users u ON u.id = br.user_id
     JOIN books b ON b.id = bi.book_id
     JOIN categories c ON c.id = b.category_id
     WHERE bi.return_date IS NULL AND br.due_date < CURDATE()
     ORDER BY br.due_date ASC, bi.id ASC`
  );

  // รายการค่าปรับที่เก็บได้ (กรองตามวันที่คืน)
  const fineListWhere = ['bi.return_date IS NOT NULL', 'bi.fine_amount > 0', ...returnConds.conds];
  const [fineItems] = await pool.query(
    `SELECT bi.id, bi.borrow_id, bi.return_date, bi.fine_amount,
            u.full_name, u.username,
            b.id AS book_id, b.title, b.call_number,
            c.code AS category_code,
            br.due_date, DATEDIFF(bi.return_date, br.due_date) AS late_days
     FROM borrow_items bi
     JOIN borrows br ON br.id = bi.borrow_id
     JOIN users u ON u.id = br.user_id
     JOIN books b ON b.id = bi.book_id
     JOIN categories c ON c.id = b.category_id
     WHERE ` +
      fineListWhere.join(' AND ') +
      ` ORDER BY bi.return_date DESC, bi.id DESC`,
    returnConds.params
  );

  // สถิติรายเดือน 6 เดือนล่าสุด (ยืม / คืน)
  const [[todayRow]] = await pool.query('SELECT CURDATE() AS today');
  const today = todayRow.today;
  const [ty, tm] = today.split('-').map(Number);
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(ty, tm - 1 - i, 1));
    months.push({
      ym: d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'),
      label: new Intl.DateTimeFormat('th-TH', {
        month: 'short',
        year: '2-digit',
        timeZone: 'UTC',
      }).format(d),
      borrows: 0,
      returns: 0,
    });
  }
  const startYm = months[0].ym + '-01';
  const [borrowMonthly] = await pool.query(
    "SELECT DATE_FORMAT(borrow_date, '%Y-%m') AS ym, COUNT(*) AS count FROM borrows WHERE borrow_date >= ? GROUP BY ym",
    [startYm]
  );
  const [returnMonthly] = await pool.query(
    "SELECT DATE_FORMAT(return_date, '%Y-%m') AS ym, COUNT(*) AS count FROM borrow_items WHERE return_date IS NOT NULL AND return_date >= ? GROUP BY ym",
    [startYm]
  );
  const byYm = new Map(months.map((m) => [m.ym, m]));
  borrowMonthly.forEach((row) => {
    const m = byYm.get(row.ym);
    if (m) m.borrows = Number(row.count);
  });
  returnMonthly.forEach((row) => {
    const m = byYm.get(row.ym);
    if (m) m.returns = Number(row.count);
  });
  const maxMonthly = Math.max(1, ...months.map((m) => Math.max(m.borrows, m.returns)));

  return {
    today,
    borrowSummary,
    itemSummary,
    fineSummary,
    pendingSummary,
    topBooks,
    topMembers,
    overdueItems,
    fineItems,
    months,
    maxMonthly,
  };
}

// ---------------------------------------------------------------------
// ตัวช่วย: สร้าง CSV (UTF-8 BOM + กัน CSV injection)
// ---------------------------------------------------------------------
function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function toCsv(header, rows) {
  const lines = [header.map(csvCell).join(',')];
  rows.forEach((row) => lines.push(row.map(csvCell).join(',')));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------
// GET /admin/reports : หน้ารายงานสรุป
// ---------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const { from, to, dateError } = buildFilters(req.query.from, req.query.to);
    const data = await loadReportData(from, to);

    return res.render('admin/reports/index', {
      title: 'รายงานและสถิติ',
      from,
      to,
      dateError,
      finePerDay: FINE_PER_DAY,
      ...data,
    });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// GET /admin/reports/export : ส่งออกรายงานเป็น CSV
// report = books | members | overdue | fines
// ---------------------------------------------------------------------
router.get('/export', async (req, res, next) => {
  try {
    const report = ['books', 'members', 'overdue', 'fines'].includes(req.query.report)
      ? req.query.report
      : '';
    if (!report) {
      return res.status(400).send('ไม่พบประเภทรายงานที่ต้องการส่งออก');
    }

    const { from, to } = buildFilters(req.query.from, req.query.to);
    const data = await loadReportData(from, to);

    let csv = '';
    let filename = '';

    if (report === 'books') {
      csv = toCsv(
        ['อันดับ', 'ชื่อหนังสือ', 'ผู้แต่ง', 'เลขหมู่', 'หมวดหมู่', 'จำนวนครั้งที่ยืม', 'ยังไม่คืน'],
        data.topBooks.map((b, i) => [
          i + 1,
          b.title,
          b.author,
          b.call_number,
          `${b.category_code} ${b.category_name}`,
          b.borrow_count,
          b.unreturned_count,
        ])
      );
      filename = 'report-top-books.csv';
    } else if (report === 'members') {
      csv = toCsv(
        ['อันดับ', 'ชื่อ-นามสกุล', 'ชื่อผู้ใช้', 'จำนวนใบยืม', 'จำนวนเล่มที่ยืม', 'ยังไม่คืน', 'ค่าปรับรวม (บาท)'],
        data.topMembers.map((m, i) => [
          i + 1,
          m.full_name,
          m.username,
          m.borrow_count,
          m.item_count,
          m.active_items,
          Number(m.total_fine).toFixed(2),
        ])
      );
      filename = 'report-top-members.csv';
    } else if (report === 'overdue') {
      csv = toCsv(
        ['เลขที่ใบยืม', 'สมาชิก', 'ชื่อผู้ใช้', 'หนังสือ', 'เลขหมู่', 'กำหนดคืน', 'เกินกำหนด (วัน)', 'ค่าปรับประมาณ (บาท)'],
        data.overdueItems.map((o) => [
          o.borrow_id,
          o.full_name,
          o.username,
          o.title,
          o.call_number,
          o.due_date,
          o.overdue_days,
          Number(o.estimated_fine).toFixed(2),
        ])
      );
      filename = 'report-overdue.csv';
    } else {
      csv = toCsv(
        ['เลขที่ใบยืม', 'สมาชิก', 'หนังสือ', 'กำหนดคืน', 'วันที่คืน', 'เกินกำหนด (วัน)', 'ค่าปรับ (บาท)'],
        data.fineItems.map((f) => [
          f.borrow_id,
          f.full_name,
          f.title,
          f.due_date,
          f.return_date,
          f.late_days,
          Number(f.fine_amount).toFixed(2),
        ])
      );
      filename = 'report-fines.csv';
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(csv);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
