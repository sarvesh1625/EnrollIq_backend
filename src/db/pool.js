const mysql = require('mysql2/promise')
require('dotenv').config()

const pool = mysql.createPool({
  host:     process.env.DB_HOST     || 'localhost',
  port:     parseInt(process.env.DB_PORT || '3306'),
  database: process.env.DB_NAME     || 'cmr_of_school',
  user:     process.env.DB_USER     || 'root',
  password: process.env.DB_PASSWORD || '',
  waitForConnections: true,
  // How many database connections this server may use at once. Raise DB_POOL_SIZE only after checking your
  // database's limit:  SHOW VARIABLES LIKE 'max_user_connections';  (and max_connections)
  connectionLimit:    Math.max(5, parseInt(process.env.DB_POOL_SIZE || '10')),
  // When every connection is busy, up to this many requests wait in line; more than that get a quick
  // "server busy" answer (503) instead of piling up until the server hangs.
  queueLimit:         parseInt(process.env.DB_QUEUE_LIMIT || '300'),
  connectTimeout:     10000,
  enableKeepAlive:    true,
  keepAliveInitialDelay: 10000,
  // The database stores UTC (NOW() = UTC_TIMESTAMP() on Hostinger). Reading it as UTC means every
  // timestamp reaches the browser as the correct moment, and each screen shows it in the viewer's local time.
  timezone:           '+00:00',
})

/*
 * ── MySQL 9 compatibility shim ─────────────────────────────────────────────
 * Railway runs MySQL 9.x. With mysql2, pool.execute() uses the binary
 * prepared-statement protocol, and MySQL 9 is strict: LIMIT/OFFSET and some
 * integer parameters sent as bound "?" values throw
 *   "Incorrect arguments to mysqld_stmt_execute".
 * Local MySQL (older) was lenient, so it only breaks in production.
 *
 * Fix: transparently route .execute() through .query() (the text protocol),
 * which still escapes params safely but doesn't use prepared statements, so
 * LIMIT ? / OFFSET ? work fine. Every controller keeps calling pool.execute()
 * unchanged — no other file needs editing.
 */
const _origExecute = pool.execute.bind(pool)
pool.execute = function (sql, params) {
  return pool.query(sql, params)
}

// query() helper (unchanged API)
async function query(sql, params = []) {
  const [rows] = await pool.query(sql, params)
  return [rows]
}

pool.getConnection()
  .then(conn => {
    console.log('✅  MySQL connected — database:', process.env.DB_NAME || 'cmr_of_school')
    conn.release()
  })
  .catch(err => {
    console.error('❌  MySQL connection failed:', err.message)
  })

module.exports = { pool, query }