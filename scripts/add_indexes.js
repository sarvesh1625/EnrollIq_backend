/**
 * EnrollIQ — adds database indexes that keep the busiest screens fast when many people use the platform together.
 * Safe to run more than once: it skips a table or column that does not exist, and an index that is already there.
 * It only ADDS indexes. It never changes or deletes data.
 *
 * Run from the backend folder:   node scripts/add_indexes.js
 */
const { pool } = require('../src/db/pool')

const WANT = [
  // table,                 index name,            columns
  ['students',              'idx_students_parent',     ['parent_phone']],            // every parent login / home screen
  ['students',              'idx_students_school_st',  ['school_id', 'status']],
  ['class_attendance',      'idx_att_school_date',     ['school_id', 'date']],       // daily attendance screens
  ['transport_attendance',  'idx_ta_student_time',     ['student_id', 'scanned_at']],// parent "pickup / drop today"
  ['transport_attendance',  'idx_ta_school_time',      ['school_id', 'scanned_at']],
  ['notifications',         'idx_notif_school_phone',  ['school_id', 'parent_phone', 'is_read']],
  ['payments',              'idx_pay_school_student',  ['school_id', 'student_id']],
  ['leads',                 'idx_leads_school_status', ['school_id', 'status']],
  ['audit_logs',            'idx_audit_created',       ['created_at']],
  ['staff_otps',            'idx_staff_otps_created',  ['phone', 'created_at']],
]

async function main() {
  let added = 0, skipped = 0
  for (const [table, name, cols] of WANT) {
    const [[t]] = await pool.query(`SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?`, [table])
    if (!t.n) { console.log(`skip   ${table}: table not found`); skipped++; continue }
    const [have] = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?`, [table])
    const names = new Set(have.map((r) => r.column_name || r.COLUMN_NAME))
    if (!cols.every((c) => names.has(c))) { console.log(`skip   ${table}.${name}: a column is missing`); skipped++; continue }
    // is there already an index that STARTS with these columns (in this order)?
    const [idx] = await pool.query(`SELECT index_name, seq_in_index, column_name FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? ORDER BY index_name, seq_in_index`, [table])
    const byName = {}
    for (const r of idx) (byName[r.index_name || r.INDEX_NAME] ||= []).push(r.column_name || r.COLUMN_NAME)
    if (Object.values(byName).some((list) => cols.every((c, i) => list[i] === c))) { console.log(`exists ${table}.${name}`); skipped++; continue }
    await pool.query(`ALTER TABLE \`${table}\` ADD INDEX \`${name}\` (${cols.map((c) => `\`${c}\``).join(', ')})`)
    console.log(`added  ${table}.${name} (${cols.join(', ')})`)
    added++
  }
  console.log(`\nDone. ${added} added, ${skipped} skipped.`)
  await pool.end()
}
main().catch(async (e) => { console.error('Failed:', e.message); try { await pool.end() } catch {} process.exit(1) })