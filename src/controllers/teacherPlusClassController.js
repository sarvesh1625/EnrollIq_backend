/**
 * EnrollIQ — Teacher app v2: classroom-side features (lesson plans, homework submissions, report-card summary/publish, class insights)
 * Save as:  backend/src/controllers/teacherPlusClassController.js
 * Tables:   run backend/src/db/teacher_app_v2.sql first.
 */
const { pool } = require('../db/pool')
const { notifyParent } = require('../services/notificationService')
const plus = require('./teacherPlusController')
const examsCtrl = require('./examsController')

const { myClasses, canSee } = plus._scope
const MANAGERS = ['admin', 'chairman', 'principal', 'super_admin']
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s)) && !isNaN(new Date(s + 'T00:00:00Z'))
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10))
const bad = (res, m, code = 400) => res.status(code).json({ message: m })
const fail = (res, e) => { console.error('[teacherPlusClass]', e.message); res.status(500).json({ message: 'Something went wrong. Please try again.' }) }
const gradeOf = (p) => p >= 90 ? 'A+' : p >= 80 ? 'A' : p >= 70 ? 'B+' : p >= 60 ? 'B' : p >= 50 ? 'C' : p >= 35 ? 'D' : 'F'
const r1 = (n) => Math.round(n * 10) / 10
const secSql = (alias, section) => (section ? { sql: ` AND LOWER(COALESCE(${alias}.section,''))=?`, args: [String(section).toLowerCase()] } : { sql: '', args: [] })

/* ───────────────────────────── LESSON PLANS ───────────────────────────── */

exports.lessonPlans = async (req, res) => {
  try {
    const [plans] = await pool.query(
      `SELECT id, class_name, section, subject, title, planned_date, notes FROM lesson_plans WHERE school_id=? AND user_id=? ORDER BY created_at DESC LIMIT 100`, [req.user.school_id, req.user.id])
    const ids = plans.map(p => p.id)
    const [ch] = ids.length ? await pool.query(`SELECT id, plan_id, title, done FROM lesson_plan_chapters WHERE plan_id IN (?) ORDER BY position, id`, [ids]) : [[]]
    res.json(plans.map(p => ({ ...p, planned_date: p.planned_date ? ymd(p.planned_date) : null, chapters: ch.filter(c => c.plan_id === p.id).map(c => ({ id: c.id, title: c.title, done: !!c.done })) })))
  } catch (e) { fail(res, e) }
}

exports.createLessonPlan = async (req, res) => {
  try {
    const { class_name, section, subject, title, planned_date } = req.body || {}
    const chapters = (Array.isArray(req.body?.chapters) ? req.body.chapters : []).map(c => String(c || '').trim().slice(0, 200)).filter(Boolean).slice(0, 60)
    if (!String(class_name || '').trim()) return bad(res, 'Choose a class')
    if (!String(title || '').trim()) return bad(res, 'Add a title')
    if (!chapters.length) return bad(res, 'Add at least one chapter or topic')
    if (planned_date && !isDate(planned_date)) return bad(res, 'Enter a valid date')
    const mine = await myClasses(req)
    if (!canSee(mine, class_name, section)) return bad(res, 'That class is not assigned to you', 403)
    const [r] = await pool.query(
      `INSERT INTO lesson_plans (school_id, user_id, class_name, section, subject, title, planned_date, notes) VALUES (?,?,?,?,?,?,?,?)`,
      [req.user.school_id, req.user.id, String(class_name).trim(), section || null, subject ? String(subject).slice(0, 80) : null, String(title).trim().slice(0, 160), planned_date || null, req.body.notes ? String(req.body.notes).slice(0, 2000) : null])
    await pool.query(`INSERT INTO lesson_plan_chapters (plan_id, title, position) VALUES ?`, [chapters.map((c, i) => [r.insertId, c, i])])
    res.status(201).json({ id: r.insertId })
  } catch (e) { fail(res, e) }
}

exports.toggleChapter = async (req, res) => {
  try {
    const done = req.body?.done ? 1 : 0
    const [r] = await pool.query(
      `UPDATE lesson_plan_chapters c JOIN lesson_plans p ON p.id=c.plan_id SET c.done=?, c.done_at=IF(?=1, NOW(), NULL)
        WHERE c.id=? AND c.plan_id=? AND p.school_id=? AND p.user_id=?`, [done, done, req.params.cid, req.params.id, req.user.school_id, req.user.id])
    if (!r.affectedRows) return bad(res, 'Chapter not found', 404)
    res.json({ message: 'Updated' })
  } catch (e) { fail(res, e) }
}

exports.deleteLessonPlan = async (req, res) => {
  try {
    const [[p]] = await pool.query(`SELECT id FROM lesson_plans WHERE id=? AND school_id=? AND user_id=?`, [req.params.id, req.user.school_id, req.user.id])
    if (!p) return bad(res, 'Plan not found', 404)
    await pool.query(`DELETE FROM lesson_plan_chapters WHERE plan_id=?`, [p.id])
    await pool.query(`DELETE FROM lesson_plans WHERE id=?`, [p.id])
    res.json({ message: 'Deleted' })
  } catch (e) { fail(res, e) }
}

/* ─────────────────────── HOMEWORK SUBMISSIONS ─────────────────────── */

async function homeworkPost(req, res) {
  const [[post]] = await pool.query(`SELECT * FROM class_posts WHERE id=? AND school_id=? AND post_type='homework'`, [req.params.postId, req.user.school_id])
  if (!post) { bad(res, 'Homework not found', 404); return null }
  const mine = await myClasses(req)
  if (!canSee(mine, post.class_name, post.section)) { bad(res, 'Not your class', 403); return null }
  return post
}
const parseFiles = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : [] } catch { return [] } }

exports.submissions = async (req, res) => {
  try {
    const post = await homeworkPost(req, res); if (!post) return
    const sec = secSql('s', post.section)
    const [students] = post.student_id
      ? await pool.query(`SELECT id, name, roll_number FROM students WHERE id=? AND school_id=?`, [post.student_id, post.school_id])
      : await pool.query(`SELECT s.id, s.name, s.roll_number FROM students s WHERE s.school_id=? AND LOWER(s.class)=? AND (s.status IS NULL OR LOWER(s.status)='active')${sec.sql} ORDER BY s.roll_number+0, s.name`,
          [post.school_id, String(post.class_name).toLowerCase(), ...sec.args])
    const [subs] = await pool.query(`SELECT * FROM homework_submissions WHERE post_id=?`, [post.id])
    const by = new Map(subs.map(x => [x.student_id, x]))
    const due = post.due_date ? ymd(post.due_date) : null
    const rows = students.map(s => {
      const x = by.get(s.id)
      if (!x) return { student_id: s.id, student_name: s.name, roll_number: s.roll_number, status: 'pending', submitted_at: null, note: null, files: [], remark: null }
      const late = due && ymd(x.submitted_at) > due
      return { student_id: s.id, student_name: s.name, roll_number: s.roll_number, status: x.status === 'reviewed' ? 'reviewed' : late ? 'late' : 'submitted',
        submitted_at: x.submitted_at, note: x.note, files: parseFiles(x.files), remark: x.remark }
    })
    res.json({ post: { id: post.id, title: post.title, due_date: due }, total: rows.length, submitted: rows.filter(r => r.status !== 'pending').length, reviewed: rows.filter(r => r.status === 'reviewed').length, rows })
  } catch (e) { fail(res, e) }
}

exports.reviewSubmission = async (req, res) => {
  try {
    const post = await homeworkPost(req, res); if (!post) return
    const remark = String(req.body?.remark || '').trim().slice(0, 300) || null
    const [r] = await pool.query(`UPDATE homework_submissions SET status='reviewed', remark=?, reviewed_by=?, reviewed_at=NOW() WHERE post_id=? AND student_id=?`, [remark, req.user.id, post.id, req.params.studentId])
    if (!r.affectedRows) return bad(res, 'No submission to review', 404)
    const [[st]] = await pool.query(`SELECT parent_phone FROM students WHERE id=? AND school_id=?`, [req.params.studentId, post.school_id])
    if (st && st.parent_phone) notifyParent({ schoolId: post.school_id, studentId: Number(req.params.studentId), parentPhone: st.parent_phone, type: 'homework', title: `Homework checked: ${post.title}`, body: remark || 'Your teacher has reviewed it.', link: 'diary' }).catch(() => {})
    res.json({ message: 'Reviewed' })
  } catch (e) { fail(res, e) }
}

// Home screen: the newest homework of mine that has submissions waiting
exports.reviewSummary = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT p.id AS post_id, p.title, p.class_name, p.section, COUNT(*) AS n
         FROM class_posts p JOIN homework_submissions h ON h.post_id=p.id AND h.status='submitted'
        WHERE p.school_id=? AND p.posted_by=? AND p.post_type='homework'
        GROUP BY p.id ORDER BY p.created_at DESC LIMIT 20`, [req.user.school_id, req.user.id])
    if (!rows.length) return res.json({ count: 0 })
    res.json({ count: rows.reduce((a, r) => a + Number(r.n), 0), post_id: rows[0].post_id, title: rows[0].title, class_name: rows[0].class_name + (rows[0].section ? '-' + rows[0].section : '') })
  } catch (e) { fail(res, e) }
}

/* ───────────────────────────── REPORT CARDS ───────────────────────────── */

async function classGate(req, res, cls, sec) {
  if (!cls) { bad(res, 'class is required'); return false }
  const mine = await myClasses(req)
  if (!canSee(mine, cls, sec)) { bad(res, 'Not your class', 403); return false }
  return true
}

exports.reportCardSummary = async (req, res) => {
  try {
    const examId = Number(req.query.exam_id), cls = req.query.class, sec = req.query.section || ''
    if (!examId) return bad(res, 'exam_id is required')
    if (!(await classGate(req, res, cls, sec))) return
    const sid = req.user.school_id
    const [[exam]] = await pool.query(`SELECT id, name, marks_status FROM exams WHERE id=? AND school_id=?`, [examId, sid])
    if (!exam) return bad(res, 'Exam not found', 404)
    const s = secSql('s', sec)
    const [rows] = await pool.query(
      `SELECT s.id AS student_id, s.name, s.roll_number, SUM(em.marks) AS total, SUM(em.max_marks) AS max_total,
              rc.id AS card_id, rc.published_at
         FROM students s JOIN exam_marks em ON em.student_id=s.id AND em.exam_id=? AND em.school_id=?
         LEFT JOIN report_cards rc ON rc.student_id=s.id AND rc.exam_id=?
        WHERE s.school_id=? AND LOWER(s.class)=?${s.sql} AND (s.status IS NULL OR LOWER(s.status)='active')
        GROUP BY s.id, s.name, s.roll_number, rc.id, rc.published_at ORDER BY s.roll_number+0, s.name`,
      [examId, sid, examId, sid, String(cls).toLowerCase(), ...s.args])
    const students = rows.map(r => { const p = Number(r.max_total) > 0 ? (Number(r.total) / Number(r.max_total)) * 100 : 0; return { student_id: r.student_id, name: r.name, roll_number: r.roll_number, total: Number(r.total), max_total: Number(r.max_total), percentage: r1(p), grade: gradeOf(p), has_card: !!r.card_id, published: !!r.published_at } })
    const spread = {}
    students.forEach(x => { spread[x.grade] = (spread[x.grade] || 0) + 1 })
    const carded = students.filter(x => x.has_card)
    res.json({
      exam: { id: exam.id, name: exam.name, marks_status: exam.marks_status || 'open' },
      students, spread,
      average: students.length ? r1(students.reduce((a, x) => a + x.percentage, 0) / students.length) : 0,
      distinction: students.filter(x => x.percentage >= 90).length,
      need_support: students.filter(x => x.percentage < 50).length,
      generated: carded.length,
      published: carded.length > 0 && carded.length === students.length && carded.every(x => x.published),
    })
  } catch (e) { fail(res, e) }
}

// Report cards are generated for the whole exam by the existing generator (verified marks only).
exports.reportCardGenerate = async (req, res, next) => {
  try {
    const { exam_id, class: cls, section } = req.body || {}
    if (!exam_id) return bad(res, 'exam_id is required')
    if (!(await classGate(req, res, cls, section || ''))) return
    return examsCtrl.generateReportCards({ params: { id: exam_id }, user: req.user }, res, next)
  } catch (e) { fail(res, e) }
}

exports.reportCardPublish = async (req, res) => {
  try {
    const { exam_id, class: cls, section } = req.body || {}
    if (!exam_id) return bad(res, 'exam_id is required')
    if (!(await classGate(req, res, cls, section || ''))) return
    const sid = req.user.school_id
    const [[exam]] = await pool.query(`SELECT marks_status FROM exams WHERE id=? AND school_id=?`, [exam_id, sid])
    if (!exam) return bad(res, 'Exam not found', 404)
    if ((exam.marks_status || 'open') !== 'verified') return bad(res, 'Marks must be verified by the principal before publishing', 409)
    const s = secSql('s', section)
    const [r] = await pool.query(
      `UPDATE report_cards rc JOIN students s ON s.id=rc.student_id SET rc.published_at=NOW()
        WHERE rc.school_id=? AND rc.exam_id=? AND rc.published_at IS NULL AND LOWER(s.class)=?${s.sql}`, [sid, exam_id, String(cls).toLowerCase(), ...s.args])
    if (!r.affectedRows) return bad(res, 'Generate the report cards first, or they are already published', 409)
    res.json({ message: 'Published', count: r.affectedRows })
  } catch (e) { fail(res, e) }
}

/* ───────────────────────────── CLASS INSIGHTS ───────────────────────────── */

exports.classInsights = async (req, res) => {
  try {
    const cls = req.query.class_name, sec = req.query.section || '', subjectId = Number(req.query.subject_id)
    if (!subjectId) return bad(res, 'subject_id is required')
    if (!(await classGate(req, res, cls, sec))) return
    const sid = req.user.school_id, s = secSql('s', sec)
    const [per] = await pool.query(
      `SELECT em.exam_id, e.name, COALESCE(e.start_date, DATE(e.created_at)) AS d, em.student_id, em.marks/NULLIF(em.max_marks,0)*100 AS pct
         FROM exam_marks em JOIN exams e ON e.id=em.exam_id JOIN students s ON s.id=em.student_id
        WHERE em.school_id=? AND em.subject_id=? AND LOWER(s.class)=?${s.sql} AND (em.remarks IS NULL OR em.remarks<>'Absent')`,
      [sid, subjectId, String(cls).toLowerCase(), ...s.args])
    const exams = new Map()
    per.forEach(r => { const x = exams.get(r.exam_id) || { id: r.exam_id, name: r.name, d: ymd(r.d), v: [] }; x.v.push(Number(r.pct) || 0); exams.set(r.exam_id, x) })
    const list = [...exams.values()].sort((a, b) => a.d.localeCompare(b.d) || a.id - b.id).slice(-4)
    if (!list.length) return res.json({ exams: [], weakest: [], average: 0, highest: 0, below40: 0 })
    const avg = (v) => v.reduce((a, b) => a + b, 0) / v.length
    const last = list[list.length - 1], prev = list[list.length - 2]

    // weakest "topics" = the questions on which the class lost the most marks (papers store no topic per question)
    let weakest = []
    const [sheets] = await pool.query(
      `SELECT a.paper_id, a.question_breakdown FROM answer_sheets a JOIN students s ON s.id=a.student_id
        WHERE a.school_id=? AND a.exam_id=? AND a.subject_id=? AND a.question_breakdown IS NOT NULL AND LOWER(s.class)=?${s.sql}`, [sid, last.id, subjectId, String(cls).toLowerCase(), ...s.args])
    if (sheets.length) {
      const q = new Map()
      sheets.forEach(sh => {
        let b = sh.question_breakdown; if (typeof b === 'string') { try { b = JSON.parse(b) } catch { b = [] } }
        ;(Array.isArray(b) ? b : []).forEach(x => {
          const n = Number(x.question_number), mx = Number(x.max_marks), got = Number(x.marks_awarded)
          if (!n || !(mx > 0)) return
          const e = q.get(n) || { got: 0, max: 0 }; e.got += got; e.max += mx; q.set(n, e)
        })
      })
      const paperId = sheets.find(x => x.paper_id)?.paper_id
      const [qs] = paperId ? await pool.query(`SELECT question_number, question_text FROM exam_questions WHERE paper_id=?`, [paperId]) : [[]]
      const text = new Map(qs.map(x => [Number(x.question_number), String(x.question_text || '').replace(/\s+/g, ' ').trim()]))
      weakest = [...q.entries()].map(([n, e]) => ({ n, pct: (e.got / e.max) * 100 }))
        .sort((a, b) => a.pct - b.pct).slice(0, 3)
        .map(x => ({ label: `Q${x.n}: ${(text.get(x.n) || 'Question ' + x.n).slice(0, 48)}`, pct: r1(x.pct) }))
    }

    const below40 = last.v.filter(v => v < 40).length
    const advice = weakest.length
      ? `Only ${Math.round(weakest[0].pct)}% of marks were earned on ${weakest[0].label.split(':')[0]}. Re-teach it with a short revision and a 5-question quiz before the next exam.`
      : below40 ? `${below40} student${below40 > 1 ? 's' : ''} scored below 40%. Give them extra practice sheets and check their basics.`
      : 'The class is doing well. You can move on to the next chapter.'
    res.json({
      exams: list.map(x => ({ name: x.name, avg: r1(avg(x.v)) })),
      average: r1(avg(last.v)), highest: r1(Math.max(...last.v)), below40,
      delta: prev ? r1(avg(last.v) - avg(prev.v)) : null,
      weakest, advice, latest_exam_id: last.id,
    })
  } catch (e) { fail(res, e) }
}