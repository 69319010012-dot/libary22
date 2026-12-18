// =====================================================================
// middleware/csrf.js : ป้องกัน CSRF ด้วย Synchronizer Token ใน Session
// - สร้างโทเค็นสุ่มต่อ session แล้วส่งให้ทุก view ผ่าน csrfToken
// - ฟอร์มต้องมี <input type="hidden" name="_csrf" value="<%= csrfToken %>">
// - คำขอที่เปลี่ยนแปลงข้อมูล (POST/PUT/PATCH/DELETE) ต้องแนบโทเค็นที่ตรงกัน
//   ส่งมาในฟิลด์ _csrf หรือ Header x-csrf-token
// =====================================================================
const crypto = require('crypto');
const { logSecurity } = require('../config/logger');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function csrfProtection(req, res, next) {
  // ต้องมี session ก่อน (middleware นี้อยู่หลัง express-session)
  if (!req.session) {
    return next(new Error('ไม่พบ session สำหรับการป้องกัน CSRF'));
  }

  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }

  // ให้ทุก view ใช้ <%= csrfToken %> ได้
  res.locals.csrfToken = req.session.csrfToken;

  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const tokenFromRequest = String(
    (req.body && req.body._csrf) || req.get('x-csrf-token') || ''
  );
  const tokenFromSession = String(req.session.csrfToken || '');

  const a = Buffer.from(tokenFromRequest);
  const b = Buffer.from(tokenFromSession);
  const isValid = a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);

  if (!isValid) {
    logSecurity('security.csrf_failed', req, {
      reason: tokenFromRequest ? 'token_mismatch' : 'token_missing',
      requestedPath: String(req.originalUrl || req.url || '').split('?')[0],
    });
    const err = new Error('โทเค็นความปลอดภัยไม่ถูกต้องหรือหมดอายุ กรุณาลองใหม่อีกครั้ง');
    err.status = 403;
    return next(err);
  }

  return next();
}

module.exports = { csrfProtection };
