/**
 * EnrollIQ — Parent app: homework, exams, hall ticket, report card, learning insights, fees, PDF downloads.
 * Save as:  D:\enrooliq\CMR\backend\src\routes\parentAcademics.js     (loaded by parentApp.js — no server.js change)
 */
const router = require('express').Router()
const jwt = require('jsonwebtoken')
const { pool } = require('../db/pool')
const R = require('../utils/attendanceRange')
const D = require('../services/parentData')
const { ownChild, wrap } = require('../middleware/parentAuth')

const gradeOf = (pct) => (pct == null ? null : pct >= 90 ? 'A+' : pct >= 80 ? 'A' : pct >= 70 ? 'B+' : pct >= 60 ? 'B' : pct >= 50 ? 'C' : pct >= 35 ? 'D' : 'F')
const pctOf = (m, mx) => (Number(mx) > 0 ? Math.round((Number(m) / Number(mx)) * 1000) / 10 : null)

/* ───────── diary & homework ───────── */
async function loadPosts(child, { id } = {}) {
  const [rows] = await pool.query(
    `SELECT cp.id, cp.post_type, cp.title, cp.description, cp.subject, cp.attachments, cp.posted_by_name,
            DATE_FORMAT(cp.due_date,'%Y-%m-%d') AS due_date, DATE_FORMAT(cp.post_date,'%Y-%m-%d') AS post_date, cp.created_at,
            h.acked_at, h.note AS ack_note
       FROM class_posts cp
       LEFT JOIN homework_ack h ON h.post_id=cp.id AND h.student_id=?
      WHERE cp.school_id=? AND ${D.POST_VISIBLE_SQL} ${id ? 'AND cp.id=?' : ''}
      ORDER BY cp.post_date DESC, cp.id DESC LIMIT 100`,
    [child.id, child.school_id, ...D.postVisibleParams(child), ...(id ? [id] : [])])
  const today = R.todayIST()
  return rows.map((r) => {
    const hw = r.post_type === 'homework'
    return {
      id: r.id, post_type: r.post_type, title: r.title, description: r.description, subject: r.subject || null,
      teacher: r.posted_by_name || null, post_date: r.post_date, due_date: r.due_date,
      attachments: D.parseAtt(r.attachments),
      acknowledged: !!r.acked_at, acked_at: r.acked_at || null,
      status: hw ? (r.acked_at ? 'completed' : 'pending') : null,
      overdue: hw && !r.acked_at && !!r.due_date && r.due_date < today,
      due_today: hw && r.due_date === today,
    }
  })
}

router.get('/child/:id/homework', ownChild, wrap(async (req, res) => {
  const today = R.todayIST()
  let list = await loadPosts(req.child)
  const f = String(req.query.filter || 'all')
  if (f === 'pending') list = list.filter((p) => p.status === 'pending')
  else if (f === 'completed') list = list.filter((p) => p.status === 'completed')
  else if (f === 'today') list = list.filter((p) => p.post_date === today || p.due_date === today)
  res.json({ items: list })
}))

router.get('/child/:id/homework/:postId', ownChild, wrap(async (req, res) => {
  const [p] = await loadPosts(req.child, { id: Number(req.params.postId) })
  if (!p) return res.status(404).json({ message: 'Not found' })
  res.json(p)
}))

router.post('/child/:id/homework/:postId/ack', ownChild, wrap(async (req, res) => {
  const [p] = await loadPosts(req.child, { id: Number(req.params.postId) })
  if (!p) return res.status(404).json({ message: 'Not found' })
  if (p.post_type !== 'homework') return res.status(400).json({ message: 'Only homework can be acknowledged' })
  const note = String(req.body?.note || '').trim().slice(0, 300) || null
  await pool.query(`INSERT IGNORE INTO homework_ack (school_id, post_id, student_id, parent_phone, note) VALUES (?,?,?,?,?)`,
    [req.child.school_id, p.id, req.child.id, req.parent.phone, note])
  res.json({ message: 'Homework acknowledged' })
}))

/* ───────── exams ───────── */
async function examsFor(child) {
  const [rows] = await pool.query(
    `SELECT id, name, exam_type, DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date, DATE_FORMAT(end_date,'%Y-%m-%d') AS end_date, status
       FROM exams WHERE school_id=? AND (class_name=? OR class_name IS NULL OR class_name='') ORDER BY start_date DESC LIMIT 30`, [child.school_id, String(child.class)])
  return rows
}

router.get('/child/:id/exams', ownChild, wrap(async (req, res) => {
  const c = req.child, today = R.todayIST()
  const all = await examsFor(c)
  const upcoming = all.filter((e) => e.start_date && (e.end_date || e.start_date) >= today).sort((a, b) => (a.start_date < b.start_date ? -1 : 1))
  const [sessions] = await pool.query(
    `SELECT exam_id, DATE_FORMAT(session_date,'%Y-%m-%d') AS date, start_time, end_time, subject, room FROM exam_sessions
      WHERE school_id=? AND class_name=? AND (section IS NULL OR section='' OR section=?) AND session_date >= ? ORDER BY session_date, start_time LIMIT 60`,
    [c.school_id, String(c.class), c.section || '', today])
  const bySess = {}
  for (const s of sessions) (bySess[s.exam_id] = bySess[s.exam_id] || []).push({ date: s.date, subject: s.subject, start: s.start_time ? String(s.start_time).slice(0, 5) : null, end: s.end_time ? String(s.end_time).slice(0, 5) : null, room: s.room })
  const daysLeft = (d) => R.daysBetween(today, d)
  res.json({
    current: upcoming[0] ? { ...upcoming[0], days_left: Math.max(daysLeft(upcoming[0].start_date), 0), started: upcoming[0].start_date <= today } : null,
    upcoming: upcoming.map((e) => ({ ...e, days_left: Math.max(daysLeft(e.start_date), 0), started: e.start_date <= today, sessions: bySess[e.id] || [] })),
    past: all.filter((e) => !upcoming.includes(e)).slice(0, 10),
    syllabus_available: false,
  })
}))

router.get('/child/:id/hall-ticket', ownChild, wrap(async (req, res) => {
  const data = await hallTicketData(req.child, Number(req.query.exam_id))
  if (!data) return res.status(404).json({ message: 'No exam found for this class' })
  res.json(data)
}))
async function hallTicketData(c, examId) {
  const all = await examsFor(c)
  const today = R.todayIST()
  const exam = all.find((e) => e.id === examId) || all.filter((e) => e.start_date && (e.end_date || e.start_date) >= today).sort((a, b) => (a.start_date < b.start_date ? -1 : 1))[0]
  if (!exam) return null
  const [sessions] = await pool.query(
    `SELECT DATE_FORMAT(session_date,'%Y-%m-%d') AS date, start_time, end_time, subject, room FROM exam_sessions
      WHERE school_id=? AND exam_id=? AND class_name=? AND (section IS NULL OR section='' OR section=?) ORDER BY session_date, start_time`, [c.school_id, exam.id, String(c.class), c.section || ''])
  const [[sch]] = await pool.query(`SELECT name FROM schools WHERE id=?`, [c.school_id])
  return {
    school: sch?.name || '', exam, student: { id: c.id, name: c.name, class: c.class, section: c.section, roll_number: c.roll_number, admission_id: c.admission_id },
    sessions: sessions.map((s) => ({ date: s.date, subject: s.subject, start: s.start_time ? String(s.start_time).slice(0, 5) : null, end: s.end_time ? String(s.end_time).slice(0, 5) : null, room: s.room })),
  }
}

/* ───────── report card ───────── */
async function marksFor(child, examId) {
  const [rows] = await pool.query(
    `SELECT sub.name AS subject, em.marks, em.max_marks, em.grade FROM exam_marks em JOIN subjects sub ON sub.id=em.subject_id
      WHERE em.school_id=? AND em.exam_id=? AND em.student_id=? ORDER BY sub.name`, [child.school_id, examId, child.id])
  return rows.map((r) => ({ subject: r.subject, marks: r.marks == null ? null : Number(r.marks), max_marks: Number(r.max_marks) || 0, percentage: pctOf(r.marks, r.max_marks), grade: r.grade || gradeOf(pctOf(r.marks, r.max_marks)) }))
}
async function attPct(child) {
  const yr = R.resolveRange({ range: 'year' })
  const [[r]] = await pool.query(`SELECT ${R.AGG_SQL} FROM class_attendance ca WHERE ca.school_id=? AND ca.student_id=? AND ca.date BETWEEN ? AND ?`, [child.school_id, child.id, yr.from, yr.to])
  return R.percentage(R.numCounts(r))
}
async function reportCard(child, examId) {
  const [exams] = await pool.query(
    `SELECT DISTINCT e.id, e.name, e.exam_type, DATE_FORMAT(e.start_date,'%Y-%m-%d') AS start_date, e.start_date AS sd FROM exam_marks em JOIN exams e ON e.id=em.exam_id
      WHERE em.school_id=? AND em.student_id=? ORDER BY sd DESC`, [child.school_id, child.id])
  const list = exams.map(({ sd, ...e }) => e)
  const exam = list.find((e) => e.id === examId) || list[0]
  if (!exam) return { exams: [], exam: null }
  const subjects = await marksFor(child, exam.id)
  const total = subjects.reduce((a, s) => a + (s.marks || 0), 0), max = subjects.reduce((a, s) => a + s.max_marks, 0)
  const pct = pctOf(total, max)
  const [[rc]] = await pool.query(`SELECT grade, rank_in_class, attendance_pct, remarks FROM report_cards WHERE school_id=? AND exam_id=? AND student_id=?`, [child.school_id, exam.id, child.id])
  // rank among classmates with marks in this exam (only if the school hasn't stored one)
  let rank = rc?.rank_in_class ?? null, classSize = null
  const [mates] = await pool.query(
    `SELECT em.student_id, SUM(em.marks) AS t FROM exam_marks em JOIN students s ON s.id=em.student_id
      WHERE em.school_id=? AND em.exam_id=? AND s.class=? AND (s.section=? OR ? IS NULL OR ?='') GROUP BY em.student_id ORDER BY t DESC`,
    [child.school_id, exam.id, String(child.class), child.section, child.section, child.section || ''])
  classSize = mates.length
  if (rank == null && mates.length) { const i = mates.findIndex((m) => m.student_id === child.id); rank = i >= 0 ? 1 + mates.filter((m) => Number(m.t) > Number(mates[i].t)).length : null }
  // previous exam, for the trend
  const prevEx = list[list.indexOf(exam) + 1]
  let prev = null
  if (prevEx) { const ps = await marksFor(child, prevEx.id); const pt = ps.reduce((a, s) => a + (s.marks || 0), 0), pm = ps.reduce((a, s) => a + s.max_marks, 0); prev = { exam: prevEx.name, percentage: pctOf(pt, pm), subjects: ps } }
  for (const s of subjects) { const o = prev?.subjects.find((x) => x.subject === s.subject); s.change = o && o.percentage != null && s.percentage != null ? Math.round((s.percentage - o.percentage) * 10) / 10 : null }
  return {
    exams: list, exam, subjects, total, max_total: max, percentage: pct, grade: rc?.grade || gradeOf(pct),
    rank, class_size: classSize, attendance_pct: rc?.attendance_pct != null ? Number(rc.attendance_pct) : await attPct(child),
    remarks: rc?.remarks || null, change: prev && prev.percentage != null && pct != null ? Math.round((pct - prev.percentage) * 10) / 10 : null, previous_exam: prev?.exam || null,
  }
}

router.get('/child/:id/report-card', ownChild, wrap(async (req, res) => { res.json(await reportCard(req.child, Number(req.query.exam_id))) }))

/* ───────── learning insights (rule-based from real data + stored AI summary when the school has one) ───────── */
router.get('/child/:id/learning-insights', ownChild, wrap(async (req, res) => {
  const c = req.child
  const [rows] = await pool.query(
    `SELECT sub.name AS subject, e.id AS exam_id, e.name AS exam_name, e.start_date AS sd, em.marks, em.max_marks FROM exam_marks em
       JOIN subjects sub ON sub.id=em.subject_id JOIN exams e ON e.id=em.exam_id WHERE em.school_id=? AND em.student_id=? AND em.max_marks>0 ORDER BY e.start_date`, [c.school_id, c.id])
  const per = {}, byExam = {}
  for (const r of rows) {
    const s = (per[r.subject] = per[r.subject] || { m: 0, x: 0 }); s.m += Number(r.marks) || 0; s.x += Number(r.max_marks)
    const e = (byExam[r.exam_id] = byExam[r.exam_id] || { name: r.exam_name, m: 0, x: 0 }); e.m += Number(r.marks) || 0; e.x += Number(r.max_marks)
  }
  const subjects = Object.entries(per).map(([subject, v]) => ({ subject, percentage: pctOf(v.m, v.x) })).sort((a, b) => b.percentage - a.percentage)
  const trend = Object.values(byExam).map((e) => ({ exam: e.name, percentage: pctOf(e.m, e.x) }))
  const overall = trend.length ? Math.round(trend.reduce((a, t) => a + t.percentage, 0) / trend.length * 10) / 10 : null
  const change = trend.length >= 2 ? Math.round((trend[trend.length - 1].percentage - trend[trend.length - 2].percentage) * 10) / 10 : null
  const strong = subjects.filter((s) => s.percentage >= 75).slice(0, 3)
  const focus = [...subjects].reverse().filter((s) => s.percentage < 65).slice(0, 3)
  const att = await attPct(c)
  const [[hw]] = await pool.query(
    `SELECT COUNT(*) AS total, SUM(h.id IS NOT NULL) AS done FROM class_posts cp LEFT JOIN homework_ack h ON h.post_id=cp.id AND h.student_id=?
      WHERE cp.school_id=? AND cp.post_type='homework' AND cp.post_date >= DATE_SUB(CURDATE(), INTERVAL 60 DAY) AND ${D.POST_VISIBLE_SQL}`, [c.id, c.school_id, ...D.postVisibleParams(c)])
  const hwRate = Number(hw.total) ? Math.round((Number(hw.done) / Number(hw.total)) * 100) : null
  const steps = []
  for (const f of focus) steps.push(`Spend 20 minutes a day revising ${f.subject}; it is currently at ${f.percentage}%.`)
  if (att != null && att < 85) steps.push(`Attendance is ${att}%. Regular attendance will help the marks.`)
  if (hwRate != null && hwRate < 70) steps.push(`Only ${hwRate}% of recent homework is acknowledged. Check the diary every evening.`)
  if (change != null && change < -5) steps.push(`The last exam score dropped by ${Math.abs(change)} points. Talk to the class teacher about it.`)
  if (!steps.length && subjects.length) steps.push('Keep up the good work. Try a few extra practice questions in your strongest subject.')
  let ai = null
  try {
    const [[r]] = await pool.query(`SELECT rci.summary, e.name AS exam_name FROM report_card_insights rci JOIN exams e ON e.id=rci.exam_id WHERE rci.student_id=? ORDER BY e.start_date DESC LIMIT 1`, [c.id])
    if (r?.summary) ai = { exam: r.exam_name, summary: r.summary }
  } catch { /* table not present in every school's database */ }
  res.json({
    has_data: subjects.length > 0, overall, change, trend, subjects, strong, focus,
    consistency: { attendance_pct: att, homework_rate: hwRate },
    steps: steps.slice(0, 4), ai_summary: ai,
  })
}))

/* ───────── fees ───────── */
router.get('/child/:id/fee-overview', ownChild, wrap(async (req, res) => {
  const f = await D.feeSummary(req.child.id, req.child.school_id)
  res.json({ ...f, receipts: f.receipts.slice(0, 20) })
}))

router.post('/child/:id/pay-link', ownChild, wrap(async (req, res) => {
  const f = await D.feeSummary(req.child.id, req.child.school_id)
  let ids = Array.isArray(req.body?.payment_ids) ? req.body.payment_ids.map(Number).filter(Boolean) : f.due.map((d) => d.id)
  ids = ids.filter((id) => f.due.some((d) => d.id === id))
  if (!ids.length) return res.status(400).json({ message: 'There are no pending fees to pay.' })
  try {
    const { _createLink } = require('../controllers/paymentsController')
    const link = await _createLink({ schoolId: req.child.school_id, studentId: req.child.id, paymentIds: ids, createdBy: null, days: 2 })
    res.json({ url: link.url, amount: link.amount })
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message })
    throw e
  }
}))

/* ───────── PDF downloads: a short-lived signed link opens in the phone browser ───────── */
const KINDS = ['attendance', 'report_card', 'receipt', 'hall_ticket']
router.post('/child/:id/download-link', ownChild, wrap(async (req, res) => {
  const { kind } = req.body || {}
  if (!KINDS.includes(kind)) return res.status(400).json({ message: 'Unknown download' })
  const params = {}
  if (kind === 'report_card' || kind === 'hall_ticket') params.exam_id = Number(req.body.exam_id) || 0
  if (kind === 'receipt') { params.payment_id = Number(req.body.payment_id) || 0; if (!params.payment_id) return res.status(400).json({ message: 'Choose a receipt' }) }
  if (kind === 'attendance') { params.range = String(req.body.range || 'month'); params.date = String(req.body.date || ''); params.from = String(req.body.from || ''); params.to = String(req.body.to || '') }
  const t = jwt.sign({ t: 'dl', phone: req.parent.phone, sid: req.child.school_id, cid: req.child.id, kind, params }, process.env.JWT_SECRET, { expiresIn: '5m' })
  const proto = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0]
  const base = (process.env.API_PUBLIC_URL || `${proto}://${req.get('host')}`).replace(/\/+$/, '')
  res.json({ url: `${base}/api/parent/dl/${t}` })
}))

router.get('/dl/:token', wrap(async (req, res) => {
  let d
  try { d = jwt.verify(req.params.token, process.env.JWT_SECRET); if (d.t !== 'dl') throw new Error('x') }
  catch { return res.status(401).send('This download link has expired. Please try again from the app.') }
  const [[c]] = await pool.query(`SELECT * FROM students WHERE id=? AND parent_phone=? AND school_id=?`, [d.cid, d.phone, d.sid])
  if (!c) return res.status(403).send('Not authorized')
  const [[sch]] = await pool.query(`SELECT name FROM schools WHERE id=?`, [c.school_id])
  const P = require('../services/parentPdf')
  const who = `${c.name} · Class ${c.class}${c.section ? '-' + c.section : ''}`

  if (d.kind === 'attendance') {
    let r; try { r = R.resolveRange(d.params) } catch (e) { return res.status(400).send(e.message) }
    const [recs] = await pool.query(`SELECT DATE_FORMAT(date,'%d %b %Y') AS d, status, notes FROM class_attendance WHERE school_id=? AND student_id=? AND date BETWEEN ? AND ? ORDER BY date`, [c.school_id, c.id, r.from, r.to])
    const tot = R.emptyCounts(); for (const x of recs) { const k = R.STATUS_KEY[x.status]; if (k) tot[k]++ }
    const doc = P.start(res, `attendance_${c.name}.pdf`, sch?.name, 'Attendance Report', `${who} · ${r.label}`)
    P.kv(doc, [['Present', tot.present], ['Absent', tot.absent], ['Late', tot.late], ['Half day', tot.half_day], ['Leave', tot.leave], ['Attendance', R.percentage(tot) == null ? '—' : R.percentage(tot) + '%']])
    P.table(doc, ['Date', 'Status', 'Note'], recs.map((x) => [x.d, x.status, x.notes || '']), [130, 110, 275])
    return P.footer(doc)
  }
  if (d.kind === 'report_card') {
    const rc = await reportCard(c, d.params.exam_id)
    if (!rc.exam) return res.status(404).send('No results published yet')
    const doc = P.start(res, `report_card_${c.name}.pdf`, sch?.name, `Report Card · ${rc.exam.name}`, who)
    P.kv(doc, [['Admission no', c.admission_id], ['Roll no', c.roll_number], ['Overall', rc.percentage == null ? null : `${rc.percentage}% (${rc.total}/${rc.max_total})`], ['Grade', rc.grade], ['Class rank', rc.rank ? `${rc.rank} of ${rc.class_size}` : null], ['Attendance', rc.attendance_pct == null ? null : rc.attendance_pct + '%'], ['Remarks', rc.remarks]])
    P.table(doc, ['Subject', 'Marks', 'Max', '%', 'Grade'], rc.subjects.map((s) => [s.subject, s.marks, s.max_marks, s.percentage == null ? '—' : s.percentage, s.grade]), [195, 80, 80, 80, 80])
    return P.footer(doc)
  }
  if (d.kind === 'receipt') {
    const [[p]] = await pool.query(`SELECT *, DATE_FORMAT(paid_date,'%d %b %Y') AS pd FROM payments WHERE id=? AND student_id=? AND school_id=? AND paid_amount>0`, [d.params.payment_id, c.id, c.school_id])
    if (!p) return res.status(404).send('Receipt not found')
    const doc = P.start(res, `receipt_${p.reference_no || p.id}.pdf`, sch?.name, 'Fee Receipt', who)
    P.kv(doc, [['Receipt / Ref', p.reference_no || `#${p.id}`], ['Fee', p.fee_type], ['Amount paid', `Rs. ${Number(p.paid_amount).toFixed(2)}`], ['Fee amount', `Rs. ${Number(p.amount).toFixed(2)}`], ['Paid on', p.pd], ['Mode', p.payment_mode], ['Status', p.status]])
    return P.footer(doc)
  }
  if (d.kind === 'hall_ticket') {
    const h = await hallTicketData(c, d.params.exam_id)
    if (!h) return res.status(404).send('No exam found')
    const doc = P.start(res, `hall_ticket_${c.name}.pdf`, sch?.name, `Hall Ticket · ${h.exam.name}`, who)
    P.kv(doc, [['Admission no', c.admission_id], ['Roll no', c.roll_number], ['Exam dates', `${h.exam.start_date || ''}${h.exam.end_date ? ' to ' + h.exam.end_date : ''}`]])
    if (h.sessions.length) P.table(doc, ['Date', 'Subject', 'Time', 'Room'], h.sessions.map((s) => [s.date, s.subject, `${s.start || ''}${s.end ? '–' + s.end : ''}`, s.room || '']), [100, 195, 120, 100])
    else doc.text('The subject-wise timetable has not been published yet.')
    return P.footer(doc)
  }
  res.status(400).send('Unknown download')
}))

module.exports = router