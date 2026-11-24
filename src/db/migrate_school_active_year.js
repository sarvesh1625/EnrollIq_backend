/**
 * Per-school active academic year.  Run once:  node src/db/migrate_school_active_year.js   (safe to re-run)
 * Every school starts on whatever year is active today, then can change it without affecting other schools.
 */
require('dotenv').config()
const { pool } = require('./pool')
;(async () => {
  await pool.query(`CREATE TABLE IF NOT EXISTS school_active_year (
    school_id INT NOT NULL PRIMARY KEY,
    academic_year_id INT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`)
  const [[g]] = await pool.query('SELECT id FROM academic_years WHERE is_active=1 LIMIT 1')
  if (g) {
    const [r] = await pool.query(`INSERT IGNORE INTO school_active_year (school_id, academic_year_id) SELECT id, ? FROM schools`, [g.id])
    console.log(`  ✅ ${r.affectedRows} school(s) set to the current active year`)
  } else console.log('  ⚠ no active year found — schools will pick one on the Academic Year page')
  console.log('  ✅ done'); process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })