-- =====================================================================
-- ระบบยืม-คืนหนังสือห้องสมุด : โครงสร้างฐานข้อมูล (schema.sql)
-- Database  : library_db
-- Engine    : InnoDB (รองรับ Transaction / Foreign Key)
-- Charset   : utf8mb4 | Collation : utf8mb4_unicode_ci (รองรับภาษาไทย)
-- ใช้งานกับ : MariaDB 10.4+ (XAMPP) หรือ MySQL 8.0+
-- วิธีรัน   : mysql -u root --default-character-set=utf8mb4 < sql/schema.sql
-- หมายเหตุ  : ไฟล์นี้จะลบตารางเดิมทั้งหมดใน library_db แล้วสร้างใหม่
-- =====================================================================

-- บังคับโหมดเข้มงวดเฉพาะการนำเข้าไฟล์นี้ เพื่อไม่ให้ MySQL แปลงค่าผิดเงียบ ๆ
SET SESSION sql_mode = 'STRICT_ALL_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

CREATE DATABASE IF NOT EXISTS library_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE library_db;

-- ลบตารางลูกก่อนตารางแม่ เพื่อไม่ให้ติด Foreign Key
DROP TABLE IF EXISTS borrow_items;
DROP TABLE IF EXISTS borrows;
DROP TABLE IF EXISTS books;
DROP TABLE IF EXISTS categories;
DROP TABLE IF EXISTS users;

-- ---------------------------------------------------------------------
-- 1. users : ผู้ใช้งานระบบ (admin = บรรณารักษ์, member = สมาชิก)
-- ---------------------------------------------------------------------
CREATE TABLE users (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username    VARCHAR(50)  NOT NULL COMMENT 'ชื่อผู้ใช้ (ห้ามซ้ำ)',
  password    VARCHAR(255) NOT NULL COMMENT 'รหัสผ่านที่ผ่านการ hash ด้วย bcrypt',
  full_name   VARCHAR(100) NOT NULL COMMENT 'ชื่อ-นามสกุล',
  role        ENUM('admin','member') NOT NULL DEFAULT 'member' COMMENT 'สิทธิ์การใช้งาน',
  phone       VARCHAR(20)  NULL DEFAULT NULL COMMENT 'เบอร์โทรศัพท์',
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'วันที่สร้างบัญชี',
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username),
  KEY idx_users_role (role),
  CONSTRAINT chk_users_role CHECK (role IN ('admin','member'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------
-- 2. categories : หมวดหมู่หนังสือตามระบบทศนิยมดิวอี้ (DDC)
--    code = เลขหมวดหมู่ 3 หลัก
--      - รหัสลงท้าย 00 (000, 100, ..., 900) = หมวดหลัก 10 หมวด
--      - รหัสอื่น เช่น 005, 641 = หมวดย่อย (ขึ้นต้นด้วยเลขเดียวกับหมวดหลัก)
-- ---------------------------------------------------------------------
CREATE TABLE categories (
  id    INT UNSIGNED NOT NULL AUTO_INCREMENT,
  code  CHAR(3)      NOT NULL COMMENT 'เลขหมวดหมู่หลัก DDC (000-900)',
  name  VARCHAR(100) NOT NULL COMMENT 'ชื่อหมวดหมู่ (ห้ามซ้ำ)',
  PRIMARY KEY (id),
  UNIQUE KEY uq_categories_code (code),
  UNIQUE KEY uq_categories_name (name),
  CONSTRAINT chk_categories_code
    CHECK (code REGEXP '^[0-9]{3}$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------
-- 3. books : หนังสือ
--    isbn เป็น NULL ได้ (หนังสือบางเล่มไม่มี ISBN) แต่ถ้ามีต้องไม่ซ้ำ
--    call_number = เลขหมู่หนังสือตามระบบ DDC (3 หลักแรกต้องตรงกับรหัสหมวดหมู่)
--    available_copies ต้องอยู่ระหว่าง 0 ถึง total_copies เท่านั้น
-- ---------------------------------------------------------------------
CREATE TABLE books (
  id                INT UNSIGNED NOT NULL AUTO_INCREMENT,
  isbn              VARCHAR(13)  NULL DEFAULT NULL COMMENT 'เลข ISBN-13 (ไม่บังคับ)',
  title             VARCHAR(255) NOT NULL COMMENT 'ชื่อหนังสือ',
  author            VARCHAR(150) NOT NULL COMMENT 'ผู้แต่ง',
  call_number       VARCHAR(20)  NOT NULL COMMENT 'เลขหมู่หนังสือตามระบบ DDC เช่น 005.133',
  category_id       INT UNSIGNED NOT NULL COMMENT 'รหัสหมวดหมู่',
  total_copies      SMALLINT NOT NULL DEFAULT 1 COMMENT 'จำนวนเล่มทั้งหมดในห้องสมุด (ห้ามติดลบ)',
  available_copies  SMALLINT NOT NULL DEFAULT 1 COMMENT 'จำนวนเล่มที่พร้อมให้ยืม (0 ถึง total_copies)',
  created_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'วันที่เพิ่มหนังสือ',
  PRIMARY KEY (id),
  UNIQUE KEY uq_books_isbn (isbn),
  KEY idx_books_title (title),
  KEY idx_books_author (author),
  KEY idx_books_call_number (call_number),
  KEY idx_books_category (category_id),
  CONSTRAINT fk_books_category
    FOREIGN KEY (category_id) REFERENCES categories (id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT chk_books_total_copies
    CHECK (total_copies >= 0),
  CONSTRAINT chk_books_available_copies
    CHECK (available_copies >= 0 AND available_copies <= total_copies),
  CONSTRAINT chk_books_call_number
    CHECK (call_number <> '')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------
-- 4. borrows : ใบยืม (1 ใบยืมมีได้หลายเล่มใน borrow_items)
--    status = borrowing (ยังไม่คืนครบ) / returned (คืนครบแล้ว)
-- ---------------------------------------------------------------------
CREATE TABLE borrows (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id      INT UNSIGNED NOT NULL COMMENT 'รหัสสมาชิกผู้ยืม',
  borrow_date  DATE NOT NULL COMMENT 'วันที่ยืม',
  due_date     DATE NOT NULL COMMENT 'วันครบกำหนดคืน (วันยืม + 7 วัน)',
  status       ENUM('borrowing','returned') NOT NULL DEFAULT 'borrowing' COMMENT 'สถานะใบยืม',
  PRIMARY KEY (id),
  KEY idx_borrows_user (user_id),
  KEY idx_borrows_status_due (status, due_date),
  KEY idx_borrows_due_date (due_date),
  CONSTRAINT fk_borrows_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT chk_borrows_status
    CHECK (status IN ('borrowing','returned')),
  CONSTRAINT chk_borrows_dates
    CHECK (due_date >= borrow_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------
-- 5. borrow_items : รายการหนังสือในใบยืมแต่ละเล่ม
--    return_date เป็น NULL = ยังไม่คืน
--    fine_amount = ค่าปรับของเล่มนั้น (5 บาท/วัน/เล่ม เมื่อ超過กำหนด)
-- ---------------------------------------------------------------------
CREATE TABLE borrow_items (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT,
  borrow_id    INT UNSIGNED NOT NULL COMMENT 'รหัสใบยืม',
  book_id      INT UNSIGNED NOT NULL COMMENT 'รหัสหนังสือ',
  return_date  DATE NULL DEFAULT NULL COMMENT 'วันที่คืนจริง (NULL = ยังไม่คืน)',
  fine_amount  DECIMAL(10,2) NOT NULL DEFAULT 0.00 COMMENT 'ค่าปรับของหนังสือเล่มนี้',
  PRIMARY KEY (id),
  KEY idx_items_borrow (borrow_id),
  KEY idx_items_book (book_id),
  KEY idx_items_return_date (return_date),
  CONSTRAINT fk_items_borrow
    FOREIGN KEY (borrow_id) REFERENCES borrows (id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT fk_items_book
    FOREIGN KEY (book_id) REFERENCES books (id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT chk_items_fine
    CHECK (fine_amount >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
