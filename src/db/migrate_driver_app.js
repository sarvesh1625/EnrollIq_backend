/**
 * EnrollIQ — Enroll Route (driver / attendant app) database migration. Safe to run more than once.
 * Save as: backend/migrate_driver_app.js     Run:  node migrate_driver_app.js
 */
require('dotenv').config()
const { pool } = require('./src/db/pool')

async function hasCol(t, c) {
  const [r] = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?`, [t, c])
  return r.length > 0
}
async function hasTable(t) {
  const [r] = await pool.query(`SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?`, [t])
  return r.length > 0
}
async function addCol(t, c, ddl) {
  if (!(await hasTable(t))) { console.log(`  (skip ${t}.${c}: table ${t} not found)`); return }
  if (await hasCol(t, c)) return
  await pool.query(`ALTER TABLE \`${t}\` ADD COLUMN \`${c}\` ${ddl}`)
  console.log(`  + ${t}.${c}`)
}
async function addIndex(t, name, ddl) {
  const [r] = await pool.query(`SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? AND index_name=?`, [t, name])
  if (r.length) return
  try { await pool.query(`ALTER TABLE \`${t}\` ADD ${ddl}`); console.log(`  + index ${t}.${name}`) }
  catch (e) { console.log(`  ! could not add index ${name}: ${e.message}`) }
}

;(async () => {
  console.log('Driver app migration…')

  // ── drivers: login by mobile OR username + password; driver vs attendant ──
  await addCol('drivers', 'username',        'VARCHAR(40) NULL')
  await addCol('drivers', 'password_hash',   'VARCHAR(100) NULL')
  await addCol('drivers', 'role',            "VARCHAR(12) NOT NULL DEFAULT 'driver'")
  await addCol('drivers', 'failed_attempts', 'INT NOT NULL DEFAULT 0')
  await addCol('drivers', 'locked_until',    'DATETIME NULL')
  await addCol('drivers', 'last_login',      'DATETIME NULL')
  await addCol('drivers', 'license_no',      'VARCHAR(40) NULL')
  await addIndex('drivers', 'uq_drivers_username', 'UNIQUE INDEX uq_drivers_username (username)')

  // ── buses: vehicle details screen ──
  await addCol('buses', 'bus_type',            "VARCHAR(30) NOT NULL DEFAULT 'School Bus'")
  await addCol('buses', 'fitness_valid_till',  'DATE NULL')
  await addCol('buses', 'insurance_valid_till','DATE NULL')
  await addCol('buses', 'has_first_aid',       'TINYINT NOT NULL DEFAULT 1')
  await addCol('buses', 'has_emergency_kit',   'TINYINT NOT NULL DEFAULT 1')

  // ── student_transport: guardian PIN used at drop-off ──
  await addCol('student_transport', 'guardian_pin',  'VARCHAR(8) NULL')
  await addCol('student_transport', 'guardian_name', 'VARCHAR(80) NULL')
  await addCol('student_transport', 'guardian_relation', 'VARCHAR(30) NULL')
  await addCol('student_transport', 'guardian_phone', 'VARCHAR(20) NULL')

  // ── transport_attendance: trip link, offline idempotency, reasons, handover ──
  await addCol('transport_attendance', 'trip_id',       'INT NULL')
  await addCol('transport_attendance', 'stop_id',       'INT NULL')
  await addCol('transport_attendance', 'client_id',     'VARCHAR(48) NULL')
  await addCol('transport_attendance', 'reason',        'VARCHAR(40) NULL')
  await addCol('transport_attendance', 'note',          'VARCHAR(255) NULL')
  await addCol('transport_attendance', 'handover_to',   'VARCHAR(80) NULL')
  await addCol('transport_attendance', 'handover_type', 'VARCHAR(20) NULL')
  await addCol('transport_attendance', 'driver_id',     'INT NULL')
  await addCol('transport_attendance', 'route_id',      'INT NULL')
  await addCol('transport_attendance', 'latitude',      'DECIMAL(10,7) NULL')
  await addCol('transport_attendance', 'longitude',     'DECIMAL(10,7) NULL')
  await addIndex('transport_attendance', 'uq_ta_client', 'UNIQUE INDEX uq_ta_client (client_id)')

  // ── trips ──
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_trips (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NOT NULL, bus_id INT NOT NULL, route_id INT NULL, driver_id INT NOT NULL,
    trip_type VARCHAR(12) NOT NULL DEFAULT 'Pickup',
    status VARCHAR(12) NOT NULL DEFAULT 'Active',
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ended_at DATETIME NULL,
    total_students INT NOT NULL DEFAULT 0, current_stop_order INT NOT NULL DEFAULT 0,
    reconciled TINYINT NOT NULL DEFAULT 0, notes VARCHAR(255) NULL,
    INDEX ix_trip_bus (bus_id, status), INDEX ix_trip_driver (driver_id, started_at), INDEX ix_trip_school (school_id, started_at)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS pre_trip_checks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NOT NULL, bus_id INT NOT NULL, driver_id INT NOT NULL, trip_id INT NULL,
    trip_type VARCHAR(12) NOT NULL, items TEXT NOT NULL, completed INT NOT NULL DEFAULT 0, total INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX ix_ptc (bus_id, created_at)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_incidents (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NOT NULL, bus_id INT NULL, driver_id INT NOT NULL, trip_id INT NULL,
    kind VARCHAR(12) NOT NULL, issue_type VARCHAR(40) NULL, description VARCHAR(600) NULL,
    location_text VARCHAR(200) NULL, latitude DECIMAL(10,7) NULL, longitude DECIMAL(10,7) NULL, photo_url VARCHAR(400) NULL,
    status VARCHAR(14) NOT NULL DEFAULT 'Open', created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX ix_inc (school_id, status, created_at)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS route_change_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    school_id INT NOT NULL, bus_id INT NULL, route_id INT NULL, driver_id INT NOT NULL,
    change_type VARCHAR(30) NOT NULL, current_stop VARCHAR(80) NULL, requested_stop VARCHAR(80) NULL,
    reason VARCHAR(300) NULL, est_delay_min INT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'Pending', decided_by INT NULL, decided_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX ix_rcr (school_id, status)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS bus_documents (
    id INT AUTO_INCREMENT PRIMARY KEY, school_id INT NOT NULL, bus_id INT NOT NULL,
    doc_type VARCHAR(40) NOT NULL, doc_name VARCHAR(100) NULL, expiry_date DATE NULL, file_url VARCHAR(400) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX ix_bd (bus_id)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_login_log (
    id INT AUTO_INCREMENT PRIMARY KEY, driver_id INT NULL, identifier VARCHAR(60) NULL, ok TINYINT NOT NULL, ip VARCHAR(64) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX ix_dll (identifier, created_at)
  )`)
  console.log('✅ Driver app migration complete')
  process.exit(0)
})().catch((e) => { console.error('❌ Migration failed:', e.message); process.exit(1) })