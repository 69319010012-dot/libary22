// =====================================================================
// config/logger.js : ระบบบันทึกเหตุการณ์และ Audit Log
// - เขียนไฟล์ log รายวันในโฟลเดอร์ logs/ (อยู่ใน .gitignore)
//   app-*.log      : ทุกเหตุการณ์
//   security-*.log : การเข้าสู่ระบบ + เหตุการณ์ด้านความปลอดภัย
//   audit-*.log    : การเปลี่ยนแปลงข้อมูลสำคัญ (เพิ่ม/แก้ไข/ลบ/ยืม/คืน)
//   warn-*.log     : ข้อความเตือน
//   error-*.log    : ข้อผิดพลาดของเซิร์ฟเวอร์ (มี stack trace ฝั่งเซิร์ฟเวอร์เท่านั้น)
// - ไม่บันทึก Password, Token, Secret หรือ Cookie (ค่าที่ส่งมาในชื่อฟิลด์ต้องห้ามจะถูกปิดด้วย [REDACTED])
// - ตรวจจับการเรียกใช้งานผิดปกติ: เหตุการณ์ด้านความปลอดภัยจาก IP เดียวกันถี่เกินเกณฑ์
//   จะบันทึก security.anomaly_detected เพิ่ม
// =====================================================================
const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');

try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch (err) {
  console.error('[LOG] สร้างโฟลเดอร์ logs ไม่สำเร็จ:', err.message);
}

// คีย์วันที่ตามเวลาไทย (UTC+7) รูปแบบ YYYY-MM-DD
function dateKey() {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

// ตัดข้อความยาว + ลบอักขระขึ้นบรรทัดใหม่ กันการปลอมบรรทัดใน log
function clean(value, max = 300) {
  return String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, max);
}

const SENSITIVE_KEY = /pass|token|secret|csrf|cookie|session/i;

function sanitizeDetails(details) {
  const out = {};
  if (!details || typeof details !== 'object') return out;
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || value === null) continue;
    if (SENSITIVE_KEY.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = value.slice(0, 20).map((v) => clean(v, 120));
      continue;
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      out[key] = value;
      continue;
    }
    out[key] = clean(value);
  }
  return out;
}

function clientIp(req) {
  if (!req) return '-';
  return req.ip || (req.socket && req.socket.remoteAddress) || '-';
}

function pathOf(req) {
  if (!req) return '-';
  const raw = req.originalUrl || req.url || '-';
  return clean(String(raw).split('?')[0], 200);
}

function writeFile(prefix, line) {
  fs.promises
    .appendFile(path.join(LOG_DIR, `${prefix}-${dateKey()}.log`), line + '\n', 'utf8')
    .catch((err) => {
      console.error('[LOG] เขียนไฟล์ log ไม่สำเร็จ:', err.message);
    });
}

function buildEntry(level, event, req, details, err) {
  const entry = {
    time: new Date().toISOString(),
    level,
    event,
    ip: clientIp(req),
    method: req ? req.method : null,
    path: pathOf(req),
    userId: req && req.session && req.session.user ? req.session.user.id : null,
    username: req && req.session && req.session.user ? req.session.user.username : null,
  };
  if (details && Object.keys(details).length) entry.details = details;
  if (err) {
    const code = err.code || err.errno;
    if (code) entry.errorCode = clean(code, 60);
    entry.error = clean(err.message || String(err), 500);
  }
  return entry;
}

function writeEntry(level, event, req, details, err) {
  const entry = buildEntry(level, event, req, sanitizeDetails(details), err);
  const line = JSON.stringify(entry);

  writeFile('app', line);
  if (event.startsWith('security.') || event.startsWith('auth.')) {
    writeFile('security', line);
  }
  if (event.startsWith('audit.')) {
    writeFile('audit', line);
  }
  if (level === 'warn') {
    writeFile('warn', line);
  }
  if (level === 'error') {
    const errEntry = { ...entry };
    if (err && err.stack) errEntry.stack = clean(err.stack, 2000);
    writeFile('error', JSON.stringify(errEntry));
    console.error(`[ERROR] ${event}:`, err && err.stack ? err.stack : entry.error || '');
  }
  return entry;
}

// ---------------------------------------------------------------------
// ตรวจจับการเรียกใช้งานที่ผิดปกติ (Security Anomaly Detection)
// เหตุการณ์ด้านความปลอดภัยจาก IP เดียวกันตั้งแต่ 8 ครั้งใน 5 นาที
// จะบันทึก security.anomaly_detected เพิ่มอีกหนึ่งรายการ
// ---------------------------------------------------------------------
const suspicious = new Map();
const ANOMALY_WINDOW_MS = 5 * 60 * 1000;
const ANOMALY_THRESHOLD = 8;

function trackAnomaly(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const rec = suspicious.get(ip);

  if (!rec || now - rec.firstAt > ANOMALY_WINDOW_MS) {
    if (suspicious.size > 1000) suspicious.clear();
    suspicious.set(ip, { count: 1, firstAt: now });
    return false;
  }
  rec.count += 1;
  // แจ้งเตือนครั้งเดียวต่อช่วงเวลา (กัน log ท่วม)
  return rec.count === ANOMALY_THRESHOLD;
}

function logInfo(event, req, details) {
  return writeEntry('info', event, req, details);
}

function logWarn(event, req, details, err) {
  return writeEntry('warn', event, req, details, err);
}

function logError(event, req, details, err) {
  return writeEntry('error', event, req, details, err);
}

function logAudit(event, req, details) {
  return writeEntry('info', event, req, details);
}

function logSecurity(event, req, details, err) {
  const entry = writeEntry('warn', event, req, details, err);
  if (trackAnomaly(req)) {
    writeEntry('warn', 'security.anomaly_detected', req, {
      sourceEvent: event,
      note: 'ตรวจพบเหตุการณ์ด้านความปลอดภัยถี่ผิดปกติจาก IP เดียวกัน (8 ครั้งใน 5 นาที)',
    });
  }
  return entry;
}

module.exports = {
  LOG_DIR,
  logInfo,
  logWarn,
  logError,
  logAudit,
  logSecurity,
};
