/**
 * EnrollIQ — Exam duties: sessions (date/time/room), invigilation & evaluation duties,
 * overlap checks, teacher acknowledgment, swap requests, workload view, day-before reminders.
 *
 * Admin side  (admin / chairman / principal / exam_coordinator):
 *   GET  /sessions?exam_id=          POST /sessions        PUT /sessions/:id     DELETE /sessions/:id
 *   POST /sessions/:id/assign {user_id, duty_type, force?}
 *   DELETE /duties/:id               POST /duties/:id/reassign {user_id, force?}
 *   GET  /workload?exam_id=          GET /staff
 * Teacher side:
 *   GET  /mine                       POST /duties/:id/acknowledge       POST /duties/:id/swap {reason}
 */
const { pool } = require('../db/pool')
const { pushToUsers } = require('../services/push')

const MANAGE = ['admin', 'chairman', 'principal', 'exam_coordinator', 'super_admin']
const TYPES = { invigilation: 'Invigilation', evaluation: 'Evaluation', paper_setter: 'Paper setter', reviewer: 'Reviewer', relieving: 'Relieving' }
const TIME = /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, DATE = /^\d{4}-\d{2}-\d{2}$/
const norm = (v) => String(v ?? '').trim()
// DATE columns can come back as JS Dates (local midnight) or strings — always turn them into YYYY-MM-DD
const ymd = (d) => d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10)
const hhmm = (t) => (t ? String(t).slice(0, 5) : null)
const isMgr = (req) => MANAGE.includes(req.user.role)
const deny = (res) => res.status(403).json({ message: 'Only the admin, principal or exam coordinator can do this.' })
const fail = (res, e) => { console.error('[exam-duties]', e); res.status(500).json({ message: 'Something went wrong. Please try again.' }) }
const dow = (date) => { const d = new Date(date + 'T00:00:00Z').getUTCDay(); return d === 0 ? 7 : d }
const pretty = (d) => new Date(ymd(d) + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })

let ready = null
function ensure() {
  if (!ready) ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS exam_sessions (
      id INT AUTO_INCREMENT PRIMARY KEY, school_id INT NOT NULL, exam_id INT NOT NULL,
      session_date DATE NOT NULL, start_time TIME NOT NULL, end_time TIME NOT NULL,
      class_name VARCHAR(30) NULL, section VARCHAR(10) NULL, subject VARCHAR(80) NULL, room VARCHAR(40) NULL,
      invigilators_needed TINYINT NOT NULL DEFAULT 1, notes VARCHAR(255) NULL, created_by INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_s_exam (school_id, exam_id, session_date))`)
    await pool.query(`CREATE TABLE IF NOT EXISTS exam_duties (
      id INT AUTO_INCREMENT PRIMARY KEY, school_id INT NOT NULL, session_id INT NOT NULL, user_id INT NOT NULL,
      duty_type VARCHAR(20) NOT NULL DEFAULT 'invigilation',
      status VARCHAR(16) NOT NULL DEFAULT 'assigned',      -- assigned | acknowledged | swap_requested
      swap_reason VARCHAR(255) NULL, acknowledged_at DATETIME NULL, reminder_sent TINYINT NOT NULL DEFAULT 0,
      created_by INT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_duty (session_id, user_id, duty_type), INDEX idx_d_user (school_id, user_id))`)
  })().catch((e) => { ready = null; throw e })
  return ready
}
const wrap = (fn) => async (req, res) => { try { await ensure(); await fn(req, res) } catch (e) { fail(res, e) } }

/* overlap with this teacher's other duties on the same date (ignoring one session) */
async function dutyConflicts(schoolId, userId, s, ignoreSessionId) {
  const [rows] = await pool.query(
    `SELECT d.id, d.duty_type, x.start_time, x.end_time, x.room, e.name AS exam_name
       FROM exam_duties d JOIN exam_sessions x ON x.id=d.session_id LEFT JOIN exams e ON e.id=x.exam_id
      WHERE d.school_id=? AND d.user_id=? AND x.session_date=? AND x.start_time < ? AND ? < x.end_time AND x.id<>?`,
    [schoolId, userId, s.session_date, s.end_time, s.start_time, ignoreSessionId || 0])
  return rows.map((r) => ({ ...r, start_time: hhmm(r.start_time), end_time: hhmm(r.end_time) }))
}
/* regular lessons that same weekday at the same time (a heads-up, not a block) */
async function lessonClashes(schoolId, userId, s) {
  try {
    const [rows] = await pool.query(
      `SELECT class_name, section, subject, start_time, end_time FROM timetable
        WHERE school_id=? AND teacher_id=? AND day_of_week=? AND start_time IS NOT NULL AND start_time < ? AND ? < end_time`,
      [schoolId, userId, dow(ymd(s.session_date)), s.end_time, s.start_time])
    return rows.map((r) => ({ ...r, start_time: hhmm(r.start_time), end_time: hhmm(r.end_time) }))
  } catch { return [] }
}
const mine = async (req, id) => (await pool.query('SELECT * FROM exam_sessions WHERE id=? AND school_id=?', [id, req.user.school_id]))[0][0]

/* ───────── admin: sessions ───────── */
exports.listSessions = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const examId = Number(req.query.exam_id)
  if (!examId) return res.status(400).json({ message: 'exam_id is required' })
  const [sessions] = await pool.query('SELECT * FROM exam_sessions WHERE school_id=? AND exam_id=? ORDER BY session_date, start_time', [req.user.school_id, examId])
  const [duties] = sessions.length ? await pool.query(
    `SELECT d.id, d.session_id, d.user_id, d.duty_type, d.status, d.swap_reason, u.name AS teacher_name
       FROM exam_duties d JOIN users u ON u.id=d.user_id WHERE d.school_id=? AND d.session_id IN (?)`, [req.user.school_id, sessions.map((s) => s.id)]) : [[]]
  res.json(sessions.map((s) => ({ ...s, session_date: ymd(s.session_date), start_time: hhmm(s.start_time), end_time: hhmm(s.end_time), duties: duties.filter((d) => d.session_id === s.id) })))
})

function cleanSession(b) {
  const date = norm(b.session_date), st = norm(b.start_time), en = norm(b.end_time)
  if (!DATE.test(date)) return { error: 'Choose the exam date.' }
  if (!TIME.test(st) || !TIME.test(en)) return { error: 'Times must look like 09:30.' }
  if (st >= en) return { error: 'End time must be after the start time.' }
  return { v: { session_date: date, start_time: st, end_time: en, class_name: norm(b.class_name) || null, section: norm(b.section) || null,
    subject: norm(b.subject).slice(0, 80) || null, room: norm(b.room).slice(0, 40) || null,
    invigilators_needed: Math.min(20, Math.max(0, parseInt(b.invigilators_needed) || 1)), notes: norm(b.notes).slice(0, 255) || null } }
}
exports.createSession = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const [[ex]] = await pool.query('SELECT id FROM exams WHERE id=? AND school_id=?', [req.body.exam_id, req.user.school_id])
  if (!ex) return res.status(404).json({ message: 'Exam not found' })
  const c = cleanSession(req.body); if (c.error) return res.status(400).json({ message: c.error })
  const v = c.v
  const [r] = await pool.query(
    `INSERT INTO exam_sessions (school_id, exam_id, session_date, start_time, end_time, class_name, section, subject, room, invigilators_needed, notes, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [req.user.school_id, ex.id, v.session_date, v.start_time, v.end_time, v.class_name, v.section, v.subject, v.room, v.invigilators_needed, v.notes, req.user.id])
  res.status(201).json({ id: r.insertId })
})
exports.updateSession = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const s = await mine(req, req.params.id); if (!s) return res.status(404).json({ message: 'Session not found' })
  const c = cleanSession(req.body); if (c.error) return res.status(400).json({ message: c.error })
  const v = c.v
  await pool.query(`UPDATE exam_sessions SET session_date=?, start_time=?, end_time=?, class_name=?, section=?, subject=?, room=?, invigilators_needed=?, notes=? WHERE id=? AND school_id=?`,
    [v.session_date, v.start_time, v.end_time, v.class_name, v.section, v.subject, v.room, v.invigilators_needed, v.notes, s.id, req.user.school_id])
  // the time moved → tell assigned teachers and ask them to confirm again
  const [d] = await pool.query('SELECT user_id FROM exam_duties WHERE session_id=? AND school_id=?', [s.id, req.user.school_id])
  if (d.length && (ymd(s.session_date) !== v.session_date || hhmm(s.start_time) !== hhmm(v.start_time) || hhmm(s.end_time) !== hhmm(v.end_time))) {
    await pool.query(`UPDATE exam_duties SET status='assigned', acknowledged_at=NULL, reminder_sent=0 WHERE session_id=? AND school_id=? AND status<>'swap_requested'`, [s.id, req.user.school_id])
    pushToUsers('staff', d.map((x) => x.user_id), { title: 'Exam duty rescheduled', body: `${pretty(v.session_date)}, ${v.start_time}–${v.end_time}${v.room ? ' · ' + v.room : ''}. Please confirm again.`, data: { type: 'exam_duty' } })
  }
  res.json({ ok: true })
})
exports.deleteSession = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const s = await mine(req, req.params.id); if (!s) return res.status(404).json({ message: 'Session not found' })
  const [d] = await pool.query('SELECT user_id FROM exam_duties WHERE session_id=? AND school_id=?', [s.id, req.user.school_id])
  await pool.query('DELETE FROM exam_duties WHERE session_id=? AND school_id=?', [s.id, req.user.school_id])
  await pool.query('DELETE FROM exam_sessions WHERE id=? AND school_id=?', [s.id, req.user.school_id])
  if (d.length) pushToUsers('staff', d.map((x) => x.user_id), { title: 'Exam duty cancelled', body: `${pretty(s.session_date)} ${hhmm(s.start_time)} duty was cancelled.`, data: { type: 'exam_duty' } })
  res.json({ ok: true })
})

/* ───────── admin: assign / remove / reassign ───────── */
async function staffInSchool(req, userId) {
  const [[u]] = await pool.query(`SELECT id, name FROM users WHERE id=? AND school_id=? AND is_active=1 AND role NOT IN ('parent')`, [userId, req.user.school_id])
  return u
}
exports.assign = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const s = await mine(req, req.params.id); if (!s) return res.status(404).json({ message: 'Session not found' })
  const type = TYPES[req.body.duty_type] ? req.body.duty_type : 'invigilation'
  const u = await staffInSchool(req, req.body.user_id); if (!u) return res.status(404).json({ message: 'Teacher not found' })
  const conflicts = await dutyConflicts(req.user.school_id, u.id, s, s.id)
  if (conflicts.length && !req.body.force) return res.status(409).json({ message: `${u.name} already has an exam duty at this time.`, conflicts, can_force: true })
  const warnings = await lessonClashes(req.user.school_id, u.id, s)
  try {
    const [r] = await pool.query('INSERT INTO exam_duties (school_id, session_id, user_id, duty_type, created_by) VALUES (?,?,?,?,?)', [req.user.school_id, s.id, u.id, type, req.user.id])
    pushToUsers('staff', [u.id], { title: `Exam duty: ${TYPES[type]}`, body: `${pretty(s.session_date)}, ${hhmm(s.start_time)}–${hhmm(s.end_time)}${s.room ? ' · ' + s.room : ''}. Please confirm in the app.`, data: { type: 'exam_duty', id: r.insertId } })
    res.status(201).json({ id: r.insertId, warnings })
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: `${u.name} already has this duty.` }); throw e }
})
exports.removeDuty = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const [[d]] = await pool.query('SELECT d.*, x.session_date, x.start_time FROM exam_duties d JOIN exam_sessions x ON x.id=d.session_id WHERE d.id=? AND d.school_id=?', [req.params.id, req.user.school_id])
  if (!d) return res.status(404).json({ message: 'Duty not found' })
  await pool.query('DELETE FROM exam_duties WHERE id=? AND school_id=?', [d.id, req.user.school_id])
  pushToUsers('staff', [d.user_id], { title: 'Exam duty removed', body: `${pretty(d.session_date)} ${hhmm(d.start_time)} duty was removed.`, data: { type: 'exam_duty' } })
  res.json({ ok: true })
})
exports.reassign = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const [[d]] = await pool.query('SELECT * FROM exam_duties WHERE id=? AND school_id=?', [req.params.id, req.user.school_id])
  if (!d) return res.status(404).json({ message: 'Duty not found' })
  const s = await mine(req, d.session_id)
  const u = await staffInSchool(req, req.body.user_id); if (!u) return res.status(404).json({ message: 'Teacher not found' })
  const conflicts = await dutyConflicts(req.user.school_id, u.id, s, s.id)
  if (conflicts.length && !req.body.force) return res.status(409).json({ message: `${u.name} already has an exam duty at this time.`, conflicts, can_force: true })
  try { await pool.query(`UPDATE exam_duties SET user_id=?, status='assigned', swap_reason=NULL, acknowledged_at=NULL, reminder_sent=0 WHERE id=? AND school_id=?`, [u.id, d.id, req.user.school_id]) }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: `${u.name} already has this duty.` }); throw e }
  const body = `${pretty(s.session_date)}, ${hhmm(s.start_time)}–${hhmm(s.end_time)}${s.room ? ' · ' + s.room : ''}. Please confirm in the app.`
  pushToUsers('staff', [u.id], { title: `Exam duty: ${TYPES[d.duty_type]}`, body, data: { type: 'exam_duty', id: d.id } })
  if (d.user_id !== u.id) pushToUsers('staff', [d.user_id], { title: 'Swap approved', body: `Your ${pretty(s.session_date)} duty was given to ${u.name}.`, data: { type: 'exam_duty' } })
  res.json({ ok: true, warnings: await lessonClashes(req.user.school_id, u.id, s) })
})

exports.workload = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const examId = Number(req.query.exam_id) || 0
  // only duties of the chosen exam are counted (examId 0 = all exams)
  const [rows] = await pool.query(
    `SELECT u.id, u.name, COUNT(t.sid) AS duties,
            ROUND(COALESCE(SUM(TIME_TO_SEC(TIMEDIFF(t.end_time, t.start_time))),0)/3600, 1) AS hours,
            SUM(t.status='swap_requested') AS swaps, SUM(t.status='assigned') AS unconfirmed
       FROM users u
       LEFT JOIN (SELECT d.user_id, d.status, x.id AS sid, x.start_time, x.end_time
                    FROM exam_duties d JOIN exam_sessions x ON x.id=d.session_id
                   WHERE d.school_id=? AND (?=0 OR x.exam_id=?)) t ON t.user_id=u.id
      WHERE u.school_id=? AND u.is_active=1 AND u.role IN ('teacher','staff')
      GROUP BY u.id, u.name ORDER BY duties ASC, u.name`, [req.user.school_id, examId, examId, req.user.school_id])
  res.json(rows.map((r) => ({ ...r, duties: Number(r.duties), hours: Number(r.hours), swaps: Number(r.swaps || 0), unconfirmed: Number(r.unconfirmed || 0) })))
})
exports.staff = wrap(async (req, res) => {
  if (!isMgr(req)) return deny(res)
  const [rows] = await pool.query(`SELECT id, name, subject FROM users WHERE school_id=? AND is_active=1 AND role IN ('teacher','staff') ORDER BY name`, [req.user.school_id])
  res.json({ staff: rows, types: TYPES })
})

/* ───────── teacher side ───────── */
exports.mine = wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT d.id, d.duty_type, d.status, d.swap_reason, x.session_date, x.start_time, x.end_time, x.class_name, x.section, x.subject, x.room, x.notes, e.name AS exam_name
       FROM exam_duties d JOIN exam_sessions x ON x.id=d.session_id LEFT JOIN exams e ON e.id=x.exam_id
      WHERE d.school_id=? AND d.user_id=? ORDER BY x.session_date, x.start_time`, [req.user.school_id, req.user.id])
  const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
  res.json(rows.map((r) => ({ ...r, session_date: ymd(r.session_date), start_time: hhmm(r.start_time), end_time: hhmm(r.end_time),
    type_label: TYPES[r.duty_type] || r.duty_type, upcoming: ymd(r.session_date) >= today })))
})
exports.acknowledge = wrap(async (req, res) => {
  const [r] = await pool.query(`UPDATE exam_duties SET status='acknowledged', acknowledged_at=NOW(), swap_reason=NULL WHERE id=? AND school_id=? AND user_id=?`, [req.params.id, req.user.school_id, req.user.id])
  if (!r.affectedRows) return res.status(404).json({ message: 'Duty not found' })
  res.json({ status: 'acknowledged' })
})
exports.requestSwap = wrap(async (req, res) => {
  const reason = norm(req.body?.reason)
  if (reason.length < 3) return res.status(400).json({ message: 'Please tell the admin why you cannot do this duty.' })
  const [[d]] = await pool.query('SELECT d.*, x.session_date, x.start_time FROM exam_duties d JOIN exam_sessions x ON x.id=d.session_id WHERE d.id=? AND d.school_id=? AND d.user_id=?', [req.params.id, req.user.school_id, req.user.id])
  if (!d) return res.status(404).json({ message: 'Duty not found' })
  await pool.query(`UPDATE exam_duties SET status='swap_requested', swap_reason=? WHERE id=?`, [reason.slice(0, 255), d.id])
  const [mgrs] = await pool.query(`SELECT id FROM users WHERE school_id=? AND is_active=1 AND role IN ('admin','principal','chairman','exam_coordinator')`, [req.user.school_id])
  pushToUsers('staff', mgrs.map((m) => m.id), { title: 'Exam duty swap requested', body: `${req.user.name} cannot do the ${pretty(d.session_date)} ${hhmm(d.start_time)} duty: ${reason.slice(0, 80)}`, data: { type: 'exam_duty_swap' } })
  res.json({ status: 'swap_requested' })
})

/* ───────── day-before reminders ───────── */
async function runDutyReminders() {
  await ensure()
  const tomorrow = new Date(Date.now() + 5.5 * 3600 * 1000 + 24 * 3600 * 1000).toISOString().slice(0, 10)
  const [rows] = await pool.query(
    `SELECT d.id, d.user_id, d.duty_type, x.start_time, x.end_time, x.room FROM exam_duties d JOIN exam_sessions x ON x.id=d.session_id
      WHERE x.session_date=? AND d.reminder_sent=0 AND d.status IN ('assigned','acknowledged')`, [tomorrow])
  for (const r of rows) {
    await pushToUsers('staff', [r.user_id], { title: 'Exam duty tomorrow', body: `${TYPES[r.duty_type]} ${hhmm(r.start_time)}–${hhmm(r.end_time)}${r.room ? ' · ' + r.room : ''}`, data: { type: 'exam_duty' } })
    await pool.query('UPDATE exam_duties SET reminder_sent=1 WHERE id=?', [r.id])
  }
  return rows.length
}
exports.runDutyReminders = runDutyReminders
exports.startDutyReminders = () => {
  if (String(process.env.DUTY_REMINDERS || 'off').toLowerCase() !== 'on') { console.log('Exam duty reminders: OFF (set DUTY_REMINDERS=on on the live server)'); return }
  const hourIST = () => parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }).format(new Date()), 10)
  setInterval(() => { const h = hourIST(); if (h >= 16 && h < 20) runDutyReminders().catch((e) => console.error('[duty reminders]', e.message)) }, 30 * 60 * 1000)
}
exports.ensure = ensure