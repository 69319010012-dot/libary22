// =====================================================================
// config/db.js : การเชื่อมต่อฐานข้อมูล MySQL/MariaDB (XAMPP)
// ใช้ mysql2/promise + Connection Pool + Async/Await
// ทุก Query ที่เรียกใช้ฟังก์ชันในโมดูลนี้จะต้องใช้ Prepared Statements (?)
// =====================================================================
const mysql = require('mysql2/promise');

// ตั้งค่า session ของทุก connection ที่สร้างใหม่:
// - sql_mode เข้มงวด (เครื่อง XAMPP ค่าเริ่มต้นไม่เข้มงวด ทำให้บันทึกค่าผิดเงียบ ๆ ได้)
// - time_zone '+07:00' ให้ CURDATE()/NOW() ตรงกับเวลาประเทศไทย
const SESSION_INIT_SQL =
  "SET SESSION sql_mode = 'STRICT_ALL_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', " +
  "time_zone = '+07:00'";

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'library_db',
  charset: 'UTF8MB4_UNICODE_CI',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_LIMIT) || 10,
  queueLimit: 0,
  // คืนค่า DATE/DATETIME เป็นข้อความ เช่น '2026-12-18' เพื่อไม่ให้วันที่เพี้ยนจาก timezone
  dateStrings: true,
  timezone: '+07:00',
  // คืนค่า DECIMAL เป็นตัวเลข (เช่น fine_amount = 10 แทนสตริง '10.00')
  decimalNumbers: true,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
});

// ตั้งค่า sql_mode และ timezone ทุกครั้งที่ pool สร้าง connection ใหม่
pool.on('connection', (connection) => {
  connection.query(SESSION_INIT_SQL, (err) => {
    if (err) {
      console.error('[DB] ตั้งค่า session ไม่สำเร็จ:', err.message);
    }
  });
});

// ทดสอบการเชื่อมต่อและรายงานข้อมูลเซิร์ฟเวอร์ที่ใช้อยู่
async function testConnection() {
  const connection = await pool.getConnection();
  try {
    const [rows] = await connection.query(
      'SELECT DATABASE() AS db, VERSION() AS version, ' +
        '@@session.sql_mode AS sql_mode, @@session.time_zone AS time_zone'
    );
    return rows[0];
  } finally {
    connection.release();
  }
}

module.exports = { pool, testConnection };
