const router = require('express').Router()
const { protect } = require('../middleware/auth')
const { pool } = require('../db/pool')
const { schoolActiveYear } = require('../services/academicYear')
const {
  getAdmissions, getAdmissionStats, getAdmission,
  createAdmission, updateAdmission, deleteAdmission, ensureDocsColumn, cleanDocs,
  getDocTypes, addDocType, updateDocType, deleteDocType
} = require('../controllers/admissionsController')

router.use(protect)
router.get('/stats', getAdmissionStats)
router.get('/doc-types',        getDocTypes)      // must stay above '/:id'
router.post('/doc-types',       addDocType)
router.put('/doc-types/:id',    updateDocType)
router.delete('/doc-types/:id', deleteDocType)
router.get('/',      getAdmissions)
router.get('/:id',   getAdmission)
router.post('/',     createAdmission)
router.put('/:id',   updateAdmission)
router.delete('/:id',deleteAdmission)

// POST /api/admissions/:id/convert-to-student
// One transaction: the admission is locked, so a double click / two admins cannot create two students.
router.post('/:id/convert-to-student', async (req, res, next) => {
  let conn
  try {
    const { class: cls, section, roll_number, dob, parent_email, docs_checklist } = req.body
    const schoolId = req.user.school_id
    if (!cls) return res.status(400).json({ message: 'Choose the class for the student' })

    await ensureDocsColumn()
    conn = await pool.getConnection()
    await conn.beginTransaction()

    const [[adm]] = await conn.execute('SELECT * FROM admissions WHERE id=? AND school_id=? FOR UPDATE', [req.params.id, schoolId])
    if (!adm) { await conn.rollback(); return res.status(404).json({ message: 'Admission not found' }) }
    if (adm.student_id) { await conn.rollback(); return res.status(400).json({ message: 'Already converted to student' }) }
    if (adm.status === 'Rejected') { await conn.rollback(); return res.status(400).json({ message: 'This application was rejected. Change its status first.' }) }

    // roll number: the one typed (must be unused in this school) or the next S-### after the highest in the school
    let roll = String(roll_number || '').trim()
    if (roll) {
      const [[taken]] = await conn.execute('SELECT id FROM students WHERE school_id=? AND roll_number=? LIMIT 1', [schoolId, roll])
      if (taken) { await conn.rollback(); return res.status(409).json({ message: `Roll number ${roll} is already used` }) }
    } else {
      const [[m]] = await conn.execute(`SELECT MAX(CAST(SUBSTRING(roll_number,3) AS UNSIGNED)) AS mx FROM students WHERE school_id=? AND roll_number REGEXP '^S-[0-9]+$'`, [schoolId])
      roll = `S-${String((Number(m.mx) || 0) + 1).padStart(3, '0')}`
    }

    const [result] = await conn.execute(
      `INSERT INTO students (school_id, name, class, section, roll_number, dob, parent_name, parent_phone, parent_email, status)
       VALUES (?,?,?,?,?,?,?,?,?,'Active')`,
      [schoolId, adm.student_name, cls, section || 'A', roll, dob || null, adm.parent_name ?? null, adm.parent_phone ?? null, parent_email || adm.parent_email || null])
    const studentId = result.insertId

    // same as "Add student": give the student an enrollment row for the active year so the promotion page and year views see them
    try {
      const ay = await schoolActiveYear(schoolId)
      if (ay) await conn.execute(
        `INSERT INTO student_enrollments (student_id, academic_year_id, class, section, roll_number, status) VALUES (?,?,?,?,?,'Active')`,
        [studentId, ay.id, cls, section || null, roll])
    } catch (e) { console.error('[admissions] enrollment row skipped:', e.message) }

    const dc = await cleanDocs(schoolId, docs_checklist)   // the documents ticked in the same "Enroll" step
    await conn.execute(`UPDATE admissions SET student_id=?, status='Admitted'${dc ? ', docs_checklist=?, docs_complete=?' : ''} WHERE id=? AND school_id=?`,
      dc ? [studentId, dc.json, dc.complete ? 1 : 0, req.params.id, schoolId] : [studentId, req.params.id, schoolId])
    await conn.commit()

    const [students] = await pool.execute('SELECT * FROM students WHERE id=?', [studentId])
    res.status(201).json({ success: true, message: `${adm.student_name} enrolled as student successfully!`, student: students[0] })
  } catch (err) {
    if (conn) { try { await conn.rollback() } catch {} }
    next(err)
  } finally { if (conn) conn.release() }
})

module.exports = router