const { pool } = require('../db/pool')
const { schoolActiveYear } = require('../services/academicYear')
const { notifyParent } = require('../services/notificationService')
const { marksGate, isManager } = require('../services/marksLock')

// GET /api/exams
async function getExams(req, res, next) {
  try {
    const [exams] = await pool.execute(`
      SELECT e.*,
             COUNT(DISTINCT em.student_id) AS students_appeared,
             COUNT(DISTINCT em.subject_id) AS subjects_count
      FROM   exams e
      LEFT JOIN exam_marks em ON em.exam_id = e.id
      WHERE  e.school_id=? AND (e.academic_year_id = ? OR e.academic_year_id IS NULL)
      GROUP  BY e.id
      ORDER  BY e.start_date DESC
    `, [req.user.school_id, (await schoolActiveYear(req.user.school_id))?.id || null])
    res.json(exams)
  } catch (err) { next(err) }
}

// POST /api/exams
async function createExam(req, res, next) {
  try {
    const { name, class_name, exam_type, start_date, end_date, academic_year } = req.body
    if (!name) return res.status(400).json({ message: 'name is required' })

    const [result] = await pool.execute(
      `INSERT INTO exams (school_id, name, class_name, exam_type, start_date, end_date, academic_year, academic_year_id)
       VALUES (?,?,?,?,?,?,?,?)`,
      [req.user.school_id, name, class_name||null, exam_type||'Unit Test', start_date||null, end_date||null, academic_year||'2025-26', (await schoolActiveYear(req.user.school_id))?.id || null]
    )
    const [rows] = await pool.execute('SELECT * FROM exams WHERE id=?', [result.insertId])
    res.status(201).json(rows[0])
  } catch (err) { next(err) }
}

// GET /api/exams/subjects
async function getSubjects(req, res, next) {
  try {
    const [subjects] = await pool.execute(
      'SELECT * FROM subjects WHERE school_id=? ORDER BY class_name, name',
      [req.user.school_id]
    )
    res.json(subjects)
  } catch (err) { next(err) }
}

// POST /api/exams/subjects
async function createSubject(req, res, next) {
  try {
    const { name, code, class_name, max_marks } = req.body
    if (!name) return res.status(400).json({ message: 'name is required' })
    const [result] = await pool.execute(
      `INSERT INTO subjects (school_id, name, code, class_name, max_marks) VALUES (?,?,?,?,?)`,
      [req.user.school_id, name, code||null, class_name||null, max_marks||100]
    )
    const [rows] = await pool.execute('SELECT * FROM subjects WHERE id=?', [result.insertId])
    res.status(201).json(rows[0])
  } catch (err) { next(err) }
}

// POST /api/exams/:id/marks — enter marks for an exam
async function enterMarks(req, res, next) {
  try {
    const examId   = req.params.id
    const { marks } = req.body
    // marks = [{ student_id, subject_id, marks, max_marks }]
    const schoolId = req.user.school_id

    if (!marks || !Array.isArray(marks)) {
      return res.status(400).json({ message: 'marks array is required' })
    }
    const gate = await marksGate(examId, schoolId, req.user.role)
    if (gate.message) return res.status(gate.code).json({ message: gate.message })

    // every student / subject must belong to this school; marks must be 0..max
    const sids = [...new Set(marks.map(m => Number(m.student_id)))], subs = [...new Set(marks.map(m => Number(m.subject_id)))]
    if (sids.length && subs.length) {
      const [okS] = await pool.query('SELECT id FROM students WHERE school_id=? AND id IN (?)', [schoolId, sids])
      const [okU] = await pool.query('SELECT id FROM subjects WHERE school_id=? AND id IN (?)', [schoolId, subs])
      const S = new Set(okS.map(r => r.id)), U = new Set(okU.map(r => r.id))
      for (const m of marks) {
        if (!S.has(Number(m.student_id)) || !U.has(Number(m.subject_id))) return res.status(404).json({ message: 'Student or subject not found' })
        const mx = Number(m.max_marks || 100), v = Number(m.marks)
        if (!Number.isFinite(v) || v < 0 || v > mx) return res.status(400).json({ message: `Marks must be between 0 and ${mx}` })
      }
    }

    let saved = 0
    for (const m of marks) {
      const grade = calcGrade(m.marks, m.max_marks || 100)
      await pool.execute(`
        INSERT INTO exam_marks (school_id, exam_id, student_id, subject_id, marks, max_marks, grade, entered_by)
        VALUES (?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE marks=VALUES(marks), max_marks=VALUES(max_marks), grade=VALUES(grade), entered_by=VALUES(entered_by)
      `, [schoolId, examId, m.student_id, m.subject_id, m.marks, m.max_marks||100, grade, req.user.id])
      saved++
    }

    res.json({ message: `Marks saved for ${saved} entries` })
  } catch (err) { next(err) }
}

// ── marks workflow ─────────────────────────────────────────────
// POST /api/exams/:id/marks/submit   (teacher → principal): open → submitted
async function submitMarks(req, res, next) {
  try {
    const gate = await marksGate(req.params.id, req.user.school_id, req.user.role)
    if (gate.message) return res.status(gate.code).json({ message: gate.message })
    const [[c]] = await pool.execute('SELECT COUNT(*) n FROM exam_marks WHERE exam_id=? AND school_id=?', [req.params.id, req.user.school_id])
    if (!c.n) return res.status(400).json({ message: 'No marks have been entered yet.' })
    await pool.execute(`UPDATE exams SET marks_status='submitted', submitted_by=?, submitted_at=NOW() WHERE id=? AND school_id=?`, [req.user.id, req.params.id, req.user.school_id])
    res.json({ marks_status: 'submitted', message: 'Submitted for verification.' })
  } catch (e) { next(e) }
}
// POST /api/exams/:id/marks/verify   (principal / admin / chairman): → verified (locked)
async function verifyMarks(req, res, next) {
  try {
    if (!isManager(req.user.role)) return res.status(403).json({ message: 'Only the principal, admin or chairman can verify marks.' })
    const [[e]] = await pool.execute('SELECT id FROM exams WHERE id=? AND school_id=?', [req.params.id, req.user.school_id])
    if (!e) return res.status(404).json({ message: 'Exam not found' })
    const [[c]] = await pool.execute('SELECT COUNT(*) n FROM exam_marks WHERE exam_id=? AND school_id=?', [req.params.id, req.user.school_id])
    if (!c.n) return res.status(400).json({ message: 'No marks have been entered yet.' })
    await pool.execute(`UPDATE exams SET marks_status='verified', verified_by=?, verified_at=NOW(), lock_note=NULL WHERE id=? AND school_id=?`, [req.user.id, req.params.id, req.user.school_id])
    res.json({ marks_status: 'verified', message: 'Marks verified and locked.' })
  } catch (e) { next(e) }
}
// POST /api/exams/:id/marks/reopen   { reason }   (principal / admin / chairman): → open again
async function reopenMarks(req, res, next) {
  try {
    if (!isManager(req.user.role)) return res.status(403).json({ message: 'Only the principal, admin or chairman can reopen marks.' })
    const reason = String(req.body?.reason || '').trim()
    if (reason.length < 3) return res.status(400).json({ message: 'Please give a reason for reopening.' })
    const [r] = await pool.execute(`UPDATE exams SET marks_status='open', lock_note=? WHERE id=? AND school_id=?`, [reason.slice(0, 255), req.params.id, req.user.school_id])
    if (!r.affectedRows) return res.status(404).json({ message: 'Exam not found' })
    res.json({ marks_status: 'open', message: 'Marks reopened for changes.' })
  } catch (e) { next(e) }
}

// GET /api/exams/:id/marks — get marks for an exam
async function getMarks(req, res, next) {
  try {
    const [marks] = await pool.execute(`
      SELECT em.*, s.name AS student_name, s.class, s.roll_number,
             sub.name AS subject_name
      FROM   exam_marks em
      JOIN   students s  ON s.id  = em.student_id
      JOIN   subjects sub ON sub.id = em.subject_id
      WHERE  em.exam_id=? AND em.school_id=?
      ORDER  BY s.class, s.name, sub.name
    `, [req.params.id, req.user.school_id])
    res.json(marks)
  } catch (err) { next(err) }
}

// POST /api/exams/:id/generate-report-cards
async function generateReportCards(req, res, next) {
  try {
    const examId   = req.params.id
    const schoolId = req.user.school_id

    const [[examRow]] = await pool.execute('SELECT name, marks_status FROM exams WHERE id=? AND school_id=?', [examId, schoolId])
    if (!examRow) return res.status(404).json({ message: 'Exam not found' })
    if ((examRow.marks_status || 'open') !== 'verified')
      return res.status(409).json({ message: 'Report cards can only be generated after the marks are verified. Submit the marks, then the principal verifies them.' })
    const examName = examRow?.name || 'exam'

    // Get all students who appeared
    const [students] = await pool.execute(`
      SELECT DISTINCT student_id FROM exam_marks WHERE exam_id=? AND school_id=?
    `, [examId, schoolId])

    let generated = 0
    for (const { student_id } of students) {
      const [marks] = await pool.execute(`
        SELECT SUM(marks) AS total, SUM(max_marks) AS max_total
        FROM exam_marks WHERE exam_id=? AND student_id=? AND school_id=?
      `, [examId, student_id, schoolId])

      const total     = parseFloat(marks[0].total || 0)
      const maxTotal  = parseFloat(marks[0].max_total || 0)
      const pct       = maxTotal > 0 ? (total / maxTotal) * 100 : 0
      const grade     = calcGrade(pct, 100)

      // Get attendance %
      const [[att]] = await pool.execute(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN status='Present' THEN 1 ELSE 0 END) AS present
        FROM class_attendance WHERE student_id=? AND school_id=?
      `, [student_id, schoolId])
      const attPct = att.total > 0 ? (att.present / att.total) * 100 : 0

      await pool.execute(`
        INSERT INTO report_cards (school_id, student_id, exam_id, total_marks, max_total, percentage, grade, attendance_pct)
        VALUES (?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE total_marks=VALUES(total_marks), max_total=VALUES(max_total),
          percentage=VALUES(percentage), grade=VALUES(grade), attendance_pct=VALUES(attendance_pct)
      `, [schoolId, student_id, examId, total, maxTotal, pct.toFixed(2), grade, attPct.toFixed(2)])
      generated++

      // Notify the parent that this student's report card is ready
      try {
        const [[st]] = await pool.execute('SELECT parent_phone FROM students WHERE id=? AND school_id=?', [student_id, schoolId])
        if (st?.parent_phone) {
          await notifyParent({
            schoolId, studentId: student_id, parentPhone: st.parent_phone,
            type: 'test_graded',
            title: `Report card ready: ${examName}`,
            body: `${pct.toFixed(1)}% · Grade ${grade}`,
            link: 'results',
          })
        }
      } catch {}
    }

    // Update ranks within each class
    const [cards] = await pool.execute(`
      SELECT rc.id, rc.student_id, s.class, rc.percentage
      FROM report_cards rc JOIN students s ON s.id=rc.student_id
      WHERE rc.exam_id=? AND rc.school_id=?
      ORDER BY s.class, rc.percentage DESC
    `, [examId, schoolId])

    let rank = 1, prevClass = '', prevPct = -1
    for (const card of cards) {
      if (card.class !== prevClass) { rank = 1; prevClass = card.class }
      await pool.execute('UPDATE report_cards SET rank_in_class=? WHERE id=?', [rank, card.id])
      rank++
    }

    res.json({ message: `Generated ${generated} report cards`, count: generated })
  } catch (err) { next(err) }
}

// GET /api/exams/report-card/:student_id
async function getStudentReportCard(req, res, next) {
  try {
    const [cards] = await pool.execute(`
      SELECT rc.*, e.name AS exam_name, e.exam_type, e.start_date,
             s.name AS student_name, s.class, s.roll_number, s.parent_name
      FROM   report_cards rc
      JOIN   exams   e ON e.id = rc.exam_id
      JOIN   students s ON s.id = rc.student_id
      WHERE  rc.student_id=? AND rc.school_id=?
      ORDER  BY e.start_date DESC
    `, [req.params.student_id, req.user.school_id])

    // Get subject-wise marks for latest exam
    let subjectMarks = []
    if (cards.length > 0) {
      const [marks] = await pool.execute(`
        SELECT em.*, sub.name AS subject_name, sub.max_marks AS sub_max
        FROM exam_marks em
        JOIN subjects sub ON sub.id = em.subject_id
        WHERE em.student_id=? AND em.exam_id=? AND em.school_id=?
        ORDER BY sub.name
      `, [req.params.student_id, cards[0].exam_id, req.user.school_id])
      subjectMarks = marks
    }

    res.json({ report_cards: cards, latest_marks: subjectMarks })
  } catch (err) { next(err) }
}

function calcGrade(marks, maxMarks = 100) {
  const pct = (marks / maxMarks) * 100
  if (pct >= 90) return 'A+'
  if (pct >= 80) return 'A'
  if (pct >= 70) return 'B+'
  if (pct >= 60) return 'B'
  if (pct >= 50) return 'C'
  if (pct >= 35) return 'D'
  return 'F'
}

module.exports = { submitMarks, verifyMarks, reopenMarks, getExams, createExam, getSubjects, createSubject, enterMarks, getMarks, generateReportCards, getStudentReportCard }