/**
 * EnrollIQ — make School Kit per-school (it had no school_id, so every school shared one kit list)
 * Run once:  node src/db/migrate_kit_school.js
 * Safe to re-run.
 *
 * What it does
 *  1. adds kit_items.school_id
 *  2. items already used by students stay with that student's school; if two schools were
 *     sharing one item it is copied so each school keeps its own copy (and its issue history)
 *  3. items nobody used yet go to the school with the most students (check this is right for you)
 *  4. kit_template_items stay with the item's owner school (other schools re-create theirs)
 */
require('dotenv').config()
const { pool } = require('./pool')

async function hasCol(t, c) {
  const [r] = await pool.query(`SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?`, [t, c])
  return r[0].n > 0
}

async function migrate() {
  if (!(await hasCol('kit_items', 'school_id'))) {
    await pool.query('ALTER TABLE kit_items ADD COLUMN school_id INT NULL, ADD INDEX idx_kit_items_school (school_id)')
    console.log('  ✅ kit_items.school_id added')
  }
  const [[big]] = await pool.query('SELECT school_id FROM students GROUP BY school_id ORDER BY COUNT(*) DESC LIMIT 1')
  const fallback = big?.school_id || (await pool.query('SELECT MIN(id) id FROM schools'))[0][0].id

  const [items] = await pool.query('SELECT * FROM kit_items WHERE school_id IS NULL')
  for (const it of items) {
    const [used] = await pool.query(
      `SELECT DISTINCT s.school_id FROM student_kit_issues k JOIN students s ON s.id=k.student_id WHERE k.item_id=?`, [it.id])
    const owners = used.map(r => r.school_id)
    const owner = owners[0] || fallback
    await pool.query('UPDATE kit_items SET school_id=? WHERE id=?', [owner, it.id])
    for (const other of owners.slice(1)) {
      const [ins] = await pool.query(
        `INSERT INTO kit_items (school_id, name, category, price, has_sizes, size_type, is_active) VALUES (?,?,?,?,?,?,?)`,
        [other, it.name, it.category, it.price, it.has_sizes, it.size_type, it.is_active])
      await pool.query(
        `UPDATE student_kit_issues k JOIN students s ON s.id=k.student_id SET k.item_id=? WHERE k.item_id=? AND s.school_id=?`,
        [ins.insertId, it.id, other])
    }
  }
  console.log(`  ✅ ${items.length} item(s) assigned to schools`)
  await pool.query('ALTER TABLE kit_items MODIFY school_id INT NOT NULL')
  console.log('  ✅ done')
  process.exit(0)
}
migrate().catch(e => { console.error(e); process.exit(1) })