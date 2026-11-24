/**
 * EnrollIQ — marks workflow:  open → submitted (teacher) → verified & locked (principal/admin) → [reopen with reason]
 * Every writer of exam marks calls marksGate() first, so a verified exam can't be changed by anyone by accident.
 */
const { pool } = require('../db/pool')
const MANAGERS = ['admin', 'chairman', 'principal', 'super_admin']
const isManager = (role) => MANAGERS.includes(role)

/** → { exam } when marks may be changed, or { code, message } when not. */
async function marksGate(examId, schoolId, role) {
  const [[exam]] = await pool.execute('SELECT id, name, marks_status FROM exams WHERE id=? AND school_id=?', [examId, schoolId])
  if (!exam) return { code: 404, message: 'Exam not found' }
  const st = exam.marks_status || 'open'
  if (st === 'verified') return { code: 423, message: 'These marks are verified and locked. Ask the principal to reopen the exam to make a change.' }
  if (st === 'submitted' && !isManager(role)) return { code: 423, message: 'Marks were submitted for verification. The principal can reopen them if a change is needed.' }
  return { exam }
}

async function ensureColumns() {
  const [r] = await pool.query(`SELECT column_name c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='exams'`)
  const have = new Set(r.map((x) => x.c))
  const add = (c, ddl) => have.has(c) ? null : pool.query(`ALTER TABLE exams ADD COLUMN ${c} ${ddl}`)
  await add('marks_status', "VARCHAR(12) NOT NULL DEFAULT 'open'")
  await add('submitted_by', 'INT NULL'); await add('submitted_at', 'DATETIME NULL')
  await add('verified_by', 'INT NULL');  await add('verified_at', 'DATETIME NULL')
  await add('lock_note', 'VARCHAR(255) NULL')
}
module.exports = { marksGate, isManager, MANAGERS, ensureColumns }