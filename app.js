// =====================================================================
// app.js : จุดเริ่มต้นของระบบยืม-คืนหนังสือห้องสมุด
// Node.js + Express 5 + EJS + MySQL (MariaDB จาก XAMPP)
// =====================================================================
require('dotenv').config();

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const session = require('express-session');
const flash = require('connect-flash');

const { pool, testConnection } = require('./config/db');
const { logInfo, logWarn, logError } = require('./config/logger');
const { csrfProtection } = require('./middleware/csrf');
const { isAuthenticated, isAdmin, isMember, homeForRole } = require('./middleware/auth');
const authRoutes = require('./routes/auth');
const adminBooksRoutes = require('./routes/adminBooks');
const adminCategoriesRoutes = require('./routes/adminCategories');
const adminMembersRoutes = require('./routes/adminMembers');
const adminBorrowsRoutes = require('./routes/adminBorrows');
const adminReturnsRoutes = require('./routes/adminReturns');
const adminReportsRoutes = require('./routes/adminReports');
const memberRoutes = require('./routes/member');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';

// ตรวจว่ามี SESSION_SECRET ก่อนเริ่มระบบ (ห้ามใช้ค่า default ที่เดาได้)
if (!process.env.SESSION_SECRET) {
  console.error('[ENV] ไม่พบ SESSION_SECRET ในไฟล์ .env กรุณาคัดลอกจาก .env.example แล้วกำหนดค่า');
  process.exit(1);
}

// ---------------------------------------------------------------------
// การตั้งค่าเบื้องต้น
// ---------------------------------------------------------------------
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');

// อยู่หลัง Reverse Proxy / HTTPS ใน Production: เชื่อ X-Forwarded-* เฉพาะ Proxy ชั้นแรก
// (ทำให้ secure cookie และ rate limit ใช้ IP จริงของผู้ใช้ได้ถูกต้อง)
if (NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// HTTP Headers ด้านความปลอดภัย
// - CSP อนุญาตให้โหลด CSS/JS/ฟอนต์จากเซิร์ฟเวอร์เราเองเท่านั้น (Bootstrap อยู่ใน public/vendor)
// - ปิด upgrade-insecure-requests ในโหมดพัฒนา เพื่อให้ใช้ http://127.0.0.1 ได้
const helmetConfig = {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: null,
    },
  },
};
if (NODE_ENV !== 'production') {
  // ไม่บังคับ HTTPS ในเครื่องพัฒนา
  helmetConfig.strictTransportSecurity = false;
}
app.use(helmet(helmetConfig));

// อ่านข้อมูลจากฟอร์ม (urlencoded) และ JSON พร้อมจำกัดขนาด Request Body ไม่เกิน 100KB
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(express.json({ limit: '100kb' }));

// กัน HTTP Parameter Pollution (HPP):
// ฟิลด์ทั่วไปต้องเป็นค่าเดียว ถ้าส่งค่าซ้ำมาจะใช้ค่าแรกที่ส่งมา
// (ยกเว้น book_ids ที่เป็นรายการหนังสือได้ตามปกติ) และไม่รับค่าที่เป็น Object
app.use((req, res, next) => {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    for (const key of Object.keys(req.body)) {
      if (key === 'book_ids') continue;
      const value = req.body[key];
      if (Array.isArray(value)) {
        const first = value[0];
        req.body[key] = first && typeof first === 'object' ? '' : first;
      } else if (value && typeof value === 'object') {
        req.body[key] = '';
      }
    }
  }
  next();
});

// ไฟล์Static: CSS, JS, รูปภาพ, Bootstrap
app.use(express.static(path.join(__dirname, 'public')));

// Session: เก็บข้อมูลการเข้าสู่ระบบใน cookie ที่มี secret และตั้งค่าปลอดภัย
app.use(
  session({
    name: 'library.sid',
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true, // JavaScript ในหน้าเว็บอ่าน cookie ไม่ได้
      sameSite: 'lax', // ลดความเสี่ยง CSRF
      secure: NODE_ENV === 'production', // production ต้องใช้ HTTPS เท่านั้น
      maxAge: 1000 * 60 * 60 * 8, // 8 ชั่วโมง
    },
  })
);

// Flash messages: ข้อความแจ้งเตือนหลังทำรายการ (เก็บใน session แล้วลบทิ้งเมื่อแสดง)
app.use(flash());

// ตัวแปรที่ทุก view เข้าถึงได้ (ต้องอยู่ก่อน csrfProtection เพื่อให้หน้า error มีตัวแปรครบ)
app.use((req, res, next) => {
  res.locals.success = req.flash('success');
  res.locals.error = req.flash('error');
  res.locals.currentUser = req.session.user || null;
  res.locals.currentPath = req.path;
  next();
});

// ป้องกัน CSRF ทุกคำขอที่เปลี่ยนแปลงข้อมูล (ต้องอยู่หลัง session)
app.use(csrfProtection);

// ---------------------------------------------------------------------
// เส้นทาง
// ---------------------------------------------------------------------
app.use('/', authRoutes);

// หน้าแรก: ถ้าเข้าสู่ระบบแล้วไปหน้าของสิทธิ์นั้น ถ้ายังไม่เข้าสู่ระบบไปหน้า Login
app.get('/', (req, res) => {
  if (req.session.user) {
    return res.redirect(homeForRole(req.session.user.role));
  }
  return res.redirect('/login');
});

// ---------------------------------------------------------------------
// หน้าของผู้ดูแลระบบ
// ---------------------------------------------------------------------

// แดชบอร์ด: ภาพรวมจำนวนหนังสือและหมวดหมู่ (ข้อมูลจริงจากฐานข้อมูล)
app.get('/admin/dashboard', isAuthenticated, isAdmin, async (req, res, next) => {
  try {
    const [[bookStats]] = await pool.query(
      `SELECT COUNT(*) AS title_count,
              COALESCE(SUM(total_copies), 0) AS total_copies,
              COALESCE(SUM(available_copies), 0) AS available_copies
       FROM books`
    );
    const [[categoryStats]] = await pool.query(
      'SELECT COUNT(*) AS category_count FROM categories'
    );
    const [[userStats]] = await pool.query(
      "SELECT COUNT(*) AS member_count FROM users WHERE role = 'member'"
    );
    const [[loanStats]] = await pool.query(
      `SELECT COUNT(*) AS active_loans,
              COALESCE(SUM(CASE WHEN br.due_date < CURDATE() THEN 1 ELSE 0 END), 0) AS overdue_loans
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       WHERE bi.return_date IS NULL`
    );
    const [categoryBreakdown] = await pool.query(
      `SELECT c.code, c.name, COUNT(b.id) AS titles
       FROM categories c
       LEFT JOIN books b ON b.category_id = c.id
       GROUP BY c.id, c.code, c.name
       ORDER BY c.code`
    );
    const [latestBooks] = await pool.query(
      `SELECT b.id, b.title, b.author, b.call_number,
              c.code AS category_code, c.name AS category_name
       FROM books b
       JOIN categories c ON c.id = b.category_id
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT 5`
    );
    const [[fineStats]] = await pool.query(
      `SELECT COALESCE(SUM(fine_amount), 0) AS fines_collected
       FROM borrow_items
       WHERE return_date IS NOT NULL`
    );
    const [topBooks] = await pool.query(
      `SELECT b.id, b.title, b.author, b.call_number, c.code AS category_code,
              COUNT(bi.id) AS borrow_count
       FROM borrow_items bi
       JOIN books b ON b.id = bi.book_id
       JOIN categories c ON c.id = b.category_id
       GROUP BY b.id, b.title, b.author, b.call_number, c.code
       ORDER BY borrow_count DESC, b.title ASC
       LIMIT 5`
    );
    const [overdueList] = await pool.query(
      `SELECT bi.id, bi.borrow_id, br.due_date, b.title, u.full_name,
              GREATEST(DATEDIFF(CURDATE(), br.due_date), 0) AS overdue_days
       FROM borrow_items bi
       JOIN borrows br ON br.id = bi.borrow_id
       JOIN users u ON u.id = br.user_id
       JOIN books b ON b.id = bi.book_id
       WHERE bi.return_date IS NULL AND br.due_date < CURDATE()
       ORDER BY br.due_date ASC, bi.id ASC
       LIMIT 5`
    );
    const maxTitles = Math.max(1, ...categoryBreakdown.map((c) => Number(c.titles)));
    const thaiDate = new Intl.DateTimeFormat('th-TH', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Asia/Bangkok',
    }).format(new Date());

    return res.render('admin/dashboard', {
      title: 'แดชบอร์ดผู้ดูแลระบบ',
      bookStats,
      categoryStats,
      userStats,
      loanStats,
      categoryBreakdown,
      latestBooks,
      fineStats,
      topBooks,
      overdueList,
      maxTitles,
      thaiDate,
    });
  } catch (err) {
    return next(err);
  }
});

// จัดการหนังสือ (เพิ่ม / ดูรายละเอียด / แก้ไข / ลบ / ค้นหา / แบ่งหน้า)
app.use('/admin/books', isAuthenticated, isAdmin, adminBooksRoutes);

// หมวดหมู่หนังสือตามระบบ DDC (10 หมวดหลัก + หมวดย่อย)
app.use('/admin/categories', isAuthenticated, isAdmin, adminCategoriesRoutes);

// จัดการสมาชิก (เพิ่ม / แก้ไข / ลบ / ค้นหา / แบ่งหน้า)
app.use('/admin/members', isAuthenticated, isAdmin, adminMembersRoutes);

// ระบบยืมหนังสือ (สร้างรายการยืม / รายการ / รายละเอียด)
app.use('/admin/borrows', isAuthenticated, isAdmin, adminBorrowsRoutes);

// ระบบคืนหนังสือ (คืนทีละเล่ม + คำนวณค่าปรับ 5 บาท/วัน/เล่ม)
app.use('/admin/returns', isAuthenticated, isAdmin, adminReturnsRoutes);

// ระบบรายงานและสถิติ (สรุป/หนังสือยอดนิยม/สมาชิก/เกินกำหนด/ค่าปรับ + ส่งออก CSV)
app.use('/admin/reports', isAuthenticated, isAdmin, adminReportsRoutes);

// ระบบสมาชิก (แดชบอร์ด / ค้นหาหนังสือ / รายการยืมของฉัน / ข้อมูลส่วนตัว + เปลี่ยนรหัสผ่าน)
app.use('/member', isAuthenticated, isMember, memberRoutes);

// ---------------------------------------------------------------------
// 404 : ไม่พบเส้นทาง
// ---------------------------------------------------------------------
app.use((req, res) => {
  res.status(404).render('errors/error', {
    title: 'ไม่พบหน้า',
    statusCode: 404,
    statusTitle: 'ไม่พบหน้าที่ต้องการ',
    message: 'หน้าที่คุณเปิดอาจถูกย้ายหรือไม่มีอยู่จริง',
  });
});

// ---------------------------------------------------------------------
// Error handler : รวมข้อผิดพลาดทั้งหมดไว้ที่เดียว
// ---------------------------------------------------------------------
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  // จำแนกข้อผิดพลาดจาก body parser (ข้อมูลใหญ่เกิน / รูปแบบไม่ถูกต้อง)
  let status = Number(err.status) || Number(err.statusCode) || 500;
  if (err && err.type === 'entity.too.large') status = 413;
  if (err && err.type === 'entity.parse.failed') status = 400;

  // บันทึกฝั่งเซิร์ฟเวอร์เท่านั้น (รายละเอียดไม่ถูกส่งให้ผู้ใช้)
  if (status >= 500) {
    logError('security.server_error', req, { status }, err);
  } else if (status !== 404) {
    logWarn('http.request_rejected', req, { status, reason: err && err.message });
  }

  // กันกรณีข้อผิดพลาดเกิดก่อน middleware ตั้งค่าตัวแปรของ view
  res.locals.currentUser = res.locals.currentUser || (req.session && req.session.user) || null;
  res.locals.success = res.locals.success || [];
  res.locals.error = res.locals.error || [];
  res.locals.csrfToken = res.locals.csrfToken || '';

  const titles = {
    400: 'คำขอไม่ถูกต้อง',
    403: 'ไม่มีสิทธิ์เข้าถึง',
    404: 'ไม่พบหน้าที่ต้องการ',
    413: 'ข้อมูลมีขนาดใหญ่เกินไป',
  };

  // รายละเอียดข้อผิดพลาดภายในเซิร์ฟเวอร์ไม่แสดงให้ผู้ใช้เห็น (แสดงเฉพาะใน log)
  let message;
  if (status >= 500) {
    message = 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์ กรุณาลองใหม่อีกครั้ง';
  } else if (err && err.type === 'entity.too.large') {
    message = 'ข้อมูลที่ส่งมีขนาดใหญ่เกินกำหนด (ไม่เกิน 100KB) กรุณาลดขนาดข้อมูลแล้วลองใหม่';
  } else if (err && err.type === 'entity.parse.failed') {
    message = 'รูปแบบข้อมูลที่ส่งไม่ถูกต้อง';
  } else {
    message = err.message || 'ไม่สามารถดำเนินการตามคำขอได้';
  }

  res.status(status).render('errors/error', {
    title: titles[status] || 'ข้อผิดพลาด',
    statusCode: status,
    statusTitle: titles[status] || 'ข้อผิดพลาด',
    message,
  });
});

// ---------------------------------------------------------------------
// เริ่มเซิร์ฟเวอร์
// ---------------------------------------------------------------------
async function start() {
  try {
    const info = await testConnection();
    console.log(`[DB] เชื่อมต่อฐานข้อมูลสำเร็จ: ${info.db} | ${info.version}`);
    console.log(`[DB] sql_mode: ${info.sql_mode}`);
    console.log(`[DB] time_zone: ${info.time_zone}`);
  } catch (err) {
    console.error('[DB] เชื่อมต่อฐานข้อมูลไม่สำเร็จ:', err.message);
    console.error('[DB] ตรวจสอบว่าเปิด MySQL ใน XAMPP แล้ว และค่า DB_* ใน .env ถูกต้อง');
    logError('app.start_failed', null, {}, err);
    process.exit(1);
  }

  const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`[APP] เซิร์ฟเวอร์ทำงานที่ http://127.0.0.1:${PORT} (${NODE_ENV})`);
    logInfo('app.started', null, { port: PORT, env: NODE_ENV });
  });

  // ปิดเซิร์ฟเวอร์อย่างเรียบร้อยเมื่อกด Ctrl+C หรือได้รับ signal
  const shutdown = (signal) => {
    console.log(`\n[APP] ได้รับ ${signal} กำลังปิดเซิร์ฟเวอร์...`);
    logInfo('app.stopping', null, { signal });
    server.close(async () => {
      try {
        await pool.end();
      } catch (err) {
        console.error('[DB] ปิด pool ไม่สำเร็จ:', err.message);
      }
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  console.error('[APP] เริ่มระบบไม่สำเร็จ:', err.stack || err.message);
  process.exit(1);
});
