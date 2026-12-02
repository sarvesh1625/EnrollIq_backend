/**
 * EnrollIQ — Parent app (Enroll Connect) migration. Safe to run more than once.
 * Save as:  D:\enrooliq\CMR\backend\migrate_parent_app.js      (backend ROOT, next to package.json)
 * Run:      cd D:\enrooliq\CMR\backend   then   node migrate_parent_app.js
 */
require('dotenv').config()
const { pool } = require('./src/db/pool')

async function hasCol(t, c) {
  const [r] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [t, c])
  return r.length > 0
}
async function addCol(t, c, def) {
  if (await hasCol(t, c)) return console.log(`  · ${t}.${c} already there`)
  await pool.query(`ALTER TABLE \`${t}\` ADD COLUMN \`${c}\` ${def}`)
  console.log(`  ✓ ${t}.${c}`)
}

async function main() {
  console.log('Parent app migration…')

  await pool.query(`CREATE TABLE IF NOT EXISTS parent_credentials (
    phone VARCHAR(15) NOT NULL PRIMARY KEY,
    password_hash VARCHAR(100) NOT NULL,
    failed_count INT NOT NULL DEFAULT 0,
    locked_until DATETIME NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`); console.log('  ✓ parent_credentials')

  await pool.query(`CREATE TABLE IF NOT EXISTS parent_otps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    phone VARCHAR(15) NOT NULL,
    code_hash VARCHAR(100) NOT NULL,
    expires_at DATETIME NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    used TINYINT NOT NULL DEFAULT 0,
    ip VARCHAR(60) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_phone (phone, created_at)
  )`); console.log('  ✓ parent_otps')

  await pool.query(`CREATE TABLE IF NOT EXISTS parent_prefs (
    phone VARCHAR(15) NOT NULL PRIMARY KEY,
    updates TINYINT NOT NULL DEFAULT 1,
    messages TINYINT NOT NULL DEFAULT 1,
    events TINYINT NOT NULL DEFAULT 1,
    alerts TINYINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`); console.log('  ✓ parent_prefs')

  await pool.query(`CREATE TABLE IF NOT EXISTS parent_feedback (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NULL, parent_phone VARCHAR(15) NOT NULL,
    rating TINYINT NULL, message TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`); console.log('  ✓ parent_feedback')

  await pool.query(`CREATE TABLE IF NOT EXISTS homework_ack (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NOT NULL, post_id INT NOT NULL, student_id INT NOT NULL,
    parent_phone VARCHAR(15) NOT NULL, note VARCHAR(300) NULL,
    acked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_post_student (post_id, student_id)
  )`); console.log('  ✓ homework_ack')

  await pool.query(`CREATE TABLE IF NOT EXISTS school_events (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NOT NULL,
    title VARCHAR(140) NOT NULL, description TEXT NULL,
    event_type VARCHAR(20) NOT NULL DEFAULT 'event',
    start_date DATE NOT NULL, end_date DATE NULL,
    class_name VARCHAR(20) NULL,
    created_by INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_school_date (school_id, start_date)
  )`); console.log('  ✓ school_events')

  await pool.query(`CREATE TABLE IF NOT EXISTS notice_reads (
    announcement_id INT NOT NULL, parent_phone VARCHAR(15) NOT NULL,
    read_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (announcement_id, parent_phone)
  )`); console.log('  ✓ notice_reads')

  await pool.query(`CREATE TABLE IF NOT EXISTS pt_threads (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NOT NULL, student_id INT NOT NULL, parent_phone VARCHAR(15) NOT NULL,
    teacher_id INT NOT NULL, subject VARCHAR(140) NOT NULL,
    last_message_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    parent_unread INT NOT NULL DEFAULT 0, teacher_unread INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_parent (school_id, parent_phone), INDEX idx_teacher (school_id, teacher_id)
  )`); console.log('  ✓ pt_threads')

  await pool.query(`CREATE TABLE IF NOT EXISTS pt_messages (
    id INT AUTO_INCREMENT PRIMARY KEY,
    thread_id INT NOT NULL, sender_type VARCHAR(10) NOT NULL, sender_name VARCHAR(80) NULL,
    body TEXT NULL, attachment_url VARCHAR(400) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_thread (thread_id, id)
  )`); console.log('  ✓ pt_messages')

  await addCol('leave_requests', 'leave_type', "VARCHAR(30) NULL")
  await addCol('leave_requests', 'attachment_url', "VARCHAR(400) NULL")
  await addCol('announcements', 'category', "VARCHAR(20) NULL")
  await addCol('announcements', 'audience_filter', "VARCHAR(40) NULL")

  console.log('Done.')
  await pool.end()
}
main().catch((e) => { console.error(e); process.exit(1) })