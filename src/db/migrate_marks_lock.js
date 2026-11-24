/**
 * Marks verify & lock.  Run once:  node src/db/migrate_marks_lock.js   (safe to re-run)
 * Exams that already have report cards are marked 'verified' so nothing you already published changes.
 */
require('dotenv').config()
const { pool } = require('./pool')
const { ensureColumns } = require('../services/marksLock')
;(async () => {
  await ensureColumns()
  const [r] = await pool.query(`UPDATE exams e SET marks_status='verified', verified_at=NOW()
    WHERE marks_status='open' AND EXISTS (SELECT 1 FROM report_cards rc WHERE rc.exam_id=e.id)`)
  console.log(`  ✅ columns ready · ${r.affectedRows} exam(s) with report cards set to verified`)
  process.exit(0)
})().catch((e) => { console.error(e); process.exit(1) })