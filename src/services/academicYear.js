/**
 * EnrollIQ — which academic year is ACTIVE for a school.
 * Years themselves are a shared list (2025-26, 2026-27…), but each school picks its own active one
 * (table school_active_year). Before this, one global flag meant a school switching year changed it for everyone.
 */
const { pool } = require('../db/pool')

async function schoolActiveYear(schoolId) {
  if (schoolId) {
    try {
      const [[r]] = await pool.query(
        `SELECT y.id, y.name FROM school_active_year a JOIN academic_years y ON y.id = a.academic_year_id WHERE a.school_id = ?`, [schoolId])
      if (r) return r
    } catch (e) { if (e.code !== 'ER_NO_SUCH_TABLE') throw e }   // migration not run yet → use the old global flag
  }
  // school has not picked one yet → fall back to the old global flag
  const [[g]] = await pool.query('SELECT id, name FROM academic_years WHERE is_active = 1 LIMIT 1')
  return g || undefined
}
module.exports = { schoolActiveYear }