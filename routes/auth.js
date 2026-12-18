// =====================================================================
// routes/auth.js : เข้าสู่ระบบ (Login) และออกจากระบบ (Logout)
// =====================================================================
const express = require('express');
const bcrypt = require('bcrypt');
const { rateLimit } = require('express-rate-limit');
const { body, validationResult } = require('express-validator');

const { pool } = require('../config/db');
const { isGuest, homeForRole } = require('../middleware/auth');
const { logInfo, logSecurity } = require('../config/logger');

const router = express.Router();

// ชื่อ cookie ต้องตรงกับที่ตั้งใน app.js
const SESSION_COOKIE = 'library.sid';
const isProduction = process.env.NODE_ENV === 'production';

// hash หลอกไว้เทียบเวลากรณีไม่พบชื่อผู้ใช้ (ทำให้ใช้เวลาพอ ๆ กับกรณีพบผู้ใช้)
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('dummy-password-for-timing-only', 10);

// ---------------------------------------------------------------------
// หน่วงเวลาการเข้าสู่ระบบเมื่อใส่รหัสผ่านผิดซ้ำ (กัน Brute Force)
// เก็บจำนวนครั้งที่ล้มเหลวล่าสุดต่อ IP ในหน่วยความจำ แล้วหน่วงเวลา
// ครั้งละ 300ms คูณจำนวนครั้งที่ผิดล่าสุด (สูงสุด 2 วินาที)
// ล้างค่าเมื่อเข้าสู่ระบบสำเร็จ หรือเมื่อพ้น 10 นาที
// ---------------------------------------------------------------------
const failedLogins = new Map();
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const DELAY_STEP_MS = 300;
const DELAY_MAX_MS = 2000;

function countRecentFailures(ip) {
  const rec = failedLogins.get(ip);
  if (!rec) return 0;
  if (Date.now() - rec.firstAt > FAILURE_WINDOW_MS) {
    failedLogins.delete(ip);
    return 0;
  }
  return rec.count;
}

function registerFailure(ip) {
  const rec = failedLogins.get(ip);
  if (!rec || Date.now() - rec.firstAt > FAILURE_WINDOW_MS) {
    if (failedLogins.size > 1000) failedLogins.clear();
    failedLogins.set(ip, { count: 1, firstAt: Date.now() });
  } else {
    rec.count += 1;
  }
}

function clearFailures(ip) {
  failedLogins.delete(ip);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------
// ตัวช่วย: แสดงหน้า Login พร้อมค่าที่ส่งกลับไป
// ---------------------------------------------------------------------
function renderLogin(
  req,
  res,
  { status = 200, old = { username: '' }, validationErrors = [], formError = null } = {}
) {
  return res.status(status).render('login', {
    title: 'เข้าสู่ระบบ',
    old,
    validationErrors,
    formError,
    loggedOut: req.query.loggedout === '1',
  });
}

// ---------------------------------------------------------------------
// ตัวช่วย: จัดการ Callback ของ express-session ให้ใช้กับ async/await ได้
// ---------------------------------------------------------------------
function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}

// ---------------------------------------------------------------------
// จำกัดจำนวนครั้งที่ลองเข้าสู่ระบบผิด: สูงสุด 10 ครั้ง ต่อ 15 นาที ต่อ IP
// (ป้องกันการเดารหัสผ่าน)
// ---------------------------------------------------------------------
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // เข้าสู่ระบบสำเร็จไม่นับรวม (นับเฉพาะครั้งที่ผิด/ไม่ผ่าน)
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    const username =
      typeof req.body.username === 'string' ? req.body.username.trim().slice(0, 50) : '';
    logSecurity('auth.login.rate_limited', req, { attemptedUsername: username });
    return renderLogin(req, res, {
      status: 429,
      old: { username },
      formError: 'คุณลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอประมาณ 15 นาทีแล้วลองใหม่',
    });
  },
});

// ---------------------------------------------------------------------
// กฎตรวจสอบข้อมูลจากฟอร์ม Login (express-validator)
// ---------------------------------------------------------------------
const loginValidators = [
  body('username')
    .trim()
    .notEmpty()
    .withMessage('กรุณากรอกชื่อผู้ใช้')
    .isLength({ max: 50 })
    .withMessage('ชื่อผู้ใช้ต้องยาวไม่เกิน 50 ตัวอักษร'),
  body('password')
    .notEmpty()
    .withMessage('กรุณากรอกรหัสผ่าน')
    .isLength({ max: 100 })
    .withMessage('รหัสผ่านยาวเกินไป'),
];

// ---------------------------------------------------------------------
// GET /login : แสดงหน้าเข้าสู่ระบบ (ถ้าเข้าสู่ระบบแล้วจะถูกพากลับหน้าหลัก)
// ---------------------------------------------------------------------
router.get('/login', isGuest, (req, res) => {
  return renderLogin(req, res);
});

// ---------------------------------------------------------------------
// POST /login : ตรวจสอบข้อมูล + รหัสผ่าน แล้วสร้าง Session ใหม่
// ---------------------------------------------------------------------
router.post('/login', isGuest, loginLimiter, loginValidators, async (req, res, next) => {
  const old = { username: req.body.username || '' };
  const attemptedUsername =
    typeof req.body.username === 'string' ? req.body.username.trim().slice(0, 50) : '';
  const clientIp = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';

  // หน่วงเวลาก่อนตรวจรหัสผ่าน ถ้ามีการล้มเหลวล่าสุดจาก IP นี้
  const recentFailures = countRecentFailures(clientIp);
  if (recentFailures > 0) {
    await sleep(Math.min(recentFailures * DELAY_STEP_MS, DELAY_MAX_MS));
  }

  const result = validationResult(req);
  if (!result.isEmpty()) {
    registerFailure(clientIp);
    logSecurity('auth.login.failure', req, {
      attemptedUsername,
      reason: 'validation',
    });
    const validationErrors = result.array().map((item) => item.msg);
    return renderLogin(req, res, { status: 400, old, validationErrors });
  }

  try {
    const username = req.body.username.trim();
    const password = req.body.password;

    // Prepared Statement: กัน SQL Injection
    const [rows] = await pool.query(
      'SELECT id, username, full_name, password, role FROM users WHERE username = ? LIMIT 1',
      [username]
    );
    const user = rows[0];

    // เปรียบเทียบรหัสผ่านกับ hash ในฐานข้อมูล (bcrypt)
    // ถ้าไม่พบผู้ใช้ก็ยังตรวจกับ hash หลอกเพื่อไม่ให้เดาได้ว่ามีชื่อผู้ใช้นี้หรือไม่
    const passwordOk = await bcrypt.compare(
      password,
      user ? user.password : DUMMY_PASSWORD_HASH
    );

    if (!user || !passwordOk || !['admin', 'member'].includes(user.role)) {
      registerFailure(clientIp);
      logSecurity('auth.login.failure', req, {
        attemptedUsername,
        reason: 'invalid_credentials',
      });
      return renderLogin(req, res, {
        status: 401,
        old,
        formError: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง',
      });
    }

    // สร้าง Session ID ใหม่หลังเข้าสู่ระบบสำเร็จ (กัน Session Fixation)
    await regenerateSession(req);

    // เก็บข้อมูลผู้ใช้เท่าที่จำเป็นใน Session (ไม่เก็บรหัสผ่าน)
    req.session.user = {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: user.role,
    };
    req.flash('success', `ยินดีต้อนรับ ${user.full_name}`);
    await saveSession(req);

    // เข้าสู่ระบบสำเร็จ: ล้างจำนวนครั้งที่ผิดล่าสุด + บันทึก log
    clearFailures(clientIp);
    logInfo('auth.login.success', req, { userId: user.id, username: user.username });

    return res.redirect(homeForRole(user.role));
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------
// POST /logout : ออกจากระบบ ล้าง Session และ cookie
// (ต้องมี CSRF token จากฟอร์มปุ่มออกจากระบบ)
// ---------------------------------------------------------------------
router.post('/logout', (req, res, next) => {
  if (!req.session || !req.session.user) {
    return res.redirect('/login');
  }

  const loggedOutUser = { ...req.session.user };

  req.session.destroy((err) => {
    if (err) {
      return next(err);
    }
    logInfo('auth.logout', req, {
      userId: loggedOutUser.id,
      username: loggedOutUser.username,
    });
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction,
      path: '/',
    });
    return res.redirect('/login?loggedout=1');
  });
});

module.exports = router;
