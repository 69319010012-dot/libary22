// =====================================================================
// middleware/auth.js : ตรวจสอบการเข้าสู่ระบบและสิทธิ์การใช้งาน
// - ตรวจสิทธิ์จาก Session ฝั่งเซิร์ฟเวอร์เท่านั้น (ไม่เชื่อถือข้อมูลจาก Frontend)
// - บันทึกเหตุการณ์เข้าถึงโดยไม่ได้รับอนุญาตลง security log
// =====================================================================
const { logSecurity } = require('../config/logger');

// หน้าแรกของแต่ละสิทธิ์หลังเข้าสู่ระบบสำเร็จ
const ROLE_HOME = {
  admin: '/admin/dashboard',
  member: '/member/dashboard',
};

function homeForRole(role) {
  return ROLE_HOME[role] || '/login';
}

// ต้องเข้าสู่ระบบก่อน ถ้ายังไม่ได้เข้าสู่ระบบให้ไปหน้า Login
function isAuthenticated(req, res, next) {
  if (req.session && req.session.user) {
    return next();
  }
  logSecurity('security.unauthenticated_access', req, {
    requestedPath: String(req.originalUrl || req.url || '').split('?')[0],
  });
  req.flash('error', 'กรุณาเข้าสู่ระบบก่อนใช้งาน');
  return res.redirect('/login');
}

// ใช้กับหน้า Login/หน้าเฉพาะผู้ที่ยังไม่เข้าสู่ระบบ
// ถ้าเข้าสู่ระบบอยู่แล้วให้กลับไปหน้าแรกของสิทธิ์นั้น
function isGuest(req, res, next) {
  if (req.session && req.session.user) {
    return res.redirect(homeForRole(req.session.user.role));
  }
  return next();
}

// ตรวจว่าผู้ใช้มีสิทธิ์ตรงกับ role ที่กำหนดหรือไม่
// ถ้าไม่มีสิทธิ์ส่ง error 403 ไปหน้าแสดงข้อผิดพลาด
function requireRole(role) {
  return (req, res, next) => {
    if (!req.session || !req.session.user) {
      logSecurity('security.unauthenticated_access', req, {
        requestedPath: String(req.originalUrl || req.url || '').split('?')[0],
      });
      req.flash('error', 'กรุณาเข้าสู่ระบบก่อนใช้งาน');
      return res.redirect('/login');
    }
    if (req.session.user.role !== role) {
      logSecurity('security.forbidden_access', req, {
        requiredRole: role,
        actualRole: req.session.user.role,
        requestedPath: String(req.originalUrl || req.url || '').split('?')[0],
      });
      const err = new Error('คุณไม่มีสิทธิ์เข้าถึงหน้านี้');
      err.status = 403;
      return next(err);
    }
    return next();
  };
}

module.exports = {
  homeForRole,
  isAuthenticated,
  isGuest,
  isAdmin: requireRole('admin'),
  isMember: requireRole('member'),
};
