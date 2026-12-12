/**
 * EnrollIQ — Teacher app v2: staff-side features (leave, calendar & notices, substitution/cover, staff attendance)
 * Save as:  backend/src/controllers/teacherPlusStaffController.js
 * Tables:   run backend/src/db/teacher_app_v2.sql first.
 */
const { pool } = require('../db/pool')
const { pushToUsers } = require('../services/push')

const MANAGERS = ['admin', 'chairman', 'principal', 'super_admin']
const REGISTER = [...MANAGERS, 'exam_coordinator']            // who may open the staff attendance register
const LEAVE_POLICY = [{ type: 'Casual', total: 12 }, { type: 'Sick', total: 10 }]   // days per calendar year — change here if the school differs
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s)) && !isNaN(new Date(s + 'T00:00:00Z'))
const dowOf = (s) => { const d = new Date(s + 'T00:00:00Z').getUTCDay(); return d === 0 ? 7 : d }   // 1=Mon … 7=Sun (matches timetable.day_of_week)
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10))
const bad = (res, m, code = 400) => res.status(code).json({ message: m })
const fail = (res, e) => { console.error('[teacherPlusStaff]', e.message); res.status(500).json({ message: 'Something went wrong. Please try again.' }) }
const needManager = (req, res) => (MANAGERS.includes(req.user.role) ? true : (bad(res, 'Admin access required', 403), false))

// days between two dates, Sundays not counted
function workDays(from, to) {
  let n = 0
  for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() !== 0) n++
  return n
}

/* ───────────────────────────── LEAVE ───────────────────────────── */

exports.leave = async (req, res) => {
  try {
    const sid = req.user.school_id, me = req.user.id, year = todayIST().slice(0, 4)
    const [used] = await pool.query(
      `SELECT type, COALESCE(SUM(days),0) AS d FROM staff_leave_requests
        WHERE school_id=? AND user_id=? AND status IN ('pending','approved') AND YEAR(from_date)=? GROUP BY type`, [sid, me, year])
    const u = new Map(used.map(r => [r.type, Number(r.d)]))
    const [reqs] = await pool.query(
      `SELECT id, type, from_date, to_date, days, reason, status, admin_note FROM staff_leave_requests
        WHERE school_id=? AND user_id=? ORDER BY from_date DESC, id DESC LIMIT 50`, [sid, me])
    res.json({
      balances: LEAVE_POLICY.map(p => ({ type: p.type, total: p.total, used: u.get(p.type) || 0 })),
      requests: reqs.map(r => ({ ...r, from_date: ymd(r.from_date), to_date: ymd(r.to_date), days: Number(r.days) })),
    })
  } catch (e) { fail(res, e) }
}

exports.applyLeave = async (req, res) => {
  try {
    const sid = req.user.school_id, me = req.user.id
    const { type, from_date, to_date } = req.body || {}
    const reason = String(req.body?.reason || '').trim().slice(0, 300)
    const policy = LEAVE_POLICY.find(p => p.type === type)
    if (!policy) return bad(res, 'Choose a leave type')
    if (!isDate(from_date) || !isDate(to_date)) return bad(res, 'Enter valid dates')
    if (to_date < from_date) return bad(res, 'The end date is before the start date')
    if (to_date < todayIST()) return bad(res, 'You cannot apply for leave in the past')
    if (reason.length < 3) return bad(res, 'Add a short reason')
    const days = workDays(from_date, to_date)
    if (days < 1) return bad(res, 'Those dates are only Sundays')
    const [[clash]] = await pool.query(
      `SELECT COUNT(*) AS c FROM staff_leave_requests WHERE school_id=? AND user_id=? AND status IN ('pending','approved') AND from_date<=? AND to_date>=?`,
      [sid, me, to_date, from_date])
    if (clash.c) return bad(res, 'You already have a leave request for these dates', 409)
    const [[u]] = await pool.query(
      `SELECT COALESCE(SUM(days),0) AS d FROM staff_leave_requests WHERE school_id=? AND user_id=? AND type=? AND status IN ('pending','approved') AND YEAR(from_date)=?`,
      [sid, me, type, from_date.slice(0, 4)])
    if (Number(u.d) + days > policy.total) return bad(res, `Only ${Math.max(0, policy.total - Number(u.d))} ${type} leave day(s) left this year`)
    await pool.query(`INSERT INTO staff_leave_requests (school_id, user_id, type, from_date, to_date, days, reason) VALUES (?,?,?,?,?,?,?)`, [sid, me, type, from_date, to_date, days, reason])
    const [admins] = await pool.query(`SELECT id FROM users WHERE school_id=? AND is_active=1 AND role IN ('admin','principal')`, [sid])
    pushToUsers('staff', admins.map(a => a.id), { title: 'Leave request', body: `${req.user.name}: ${type} leave, ${days} day(s)`, data: { type: 'leave' } })
    res.status(201).json({ message: 'Leave request sent' })
  } catch (e) { fail(res, e) }
}

exports.cancelLeave = async (req, res) => {
  try {
    const [r] = await pool.query(`UPDATE staff_leave_requests SET status='cancelled' WHERE id=? AND school_id=? AND user_id=? AND status='pending'`, [req.params.id, req.user.school_id, req.user.id])
    if (!r.affectedRows) return bad(res, 'This request can no longer be cancelled', 404)
    res.json({ message: 'Cancelled' })
  } catch (e) { fail(res, e) }
}

// admin side (for the website / principal)
exports.leaveAll = async (req, res) => {
  try {
    if (!needManager(req, res)) return
    const st = ['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : 'pending'
    const [rows] = await pool.query(
      `SELECT l.id, l.type, l.from_date, l.to_date, l.days, l.reason, l.status, l.admin_note, u.name AS teacher_name
         FROM staff_leave_requests l JOIN users u ON u.id=l.user_id WHERE l.school_id=? AND l.status=? ORDER BY l.from_date LIMIT 200`, [req.user.school_id, st])
    res.json(rows.map(r => ({ ...r, from_date: ymd(r.from_date), to_date: ymd(r.to_date), days: Number(r.days) })))
  } catch (e) { fail(res, e) }
}
exports.decideLeave = async (req, res) => {
  try {
    if (!needManager(req, res)) return
    const approve = !!req.body?.approve, note = String(req.body?.note || '').trim().slice(0, 300)
    const [[l]] = await pool.query(`SELECT * FROM staff_leave_requests WHERE id=? AND school_id=? AND status='pending'`, [req.params.id, req.user.school_id])
    if (!l) return bad(res, 'Request not found or already decided', 404)
    await pool.query(`UPDATE staff_leave_requests SET status=?, admin_note=?, decided_by=?, decided_at=NOW() WHERE id=?`, [approve ? 'approved' : 'rejected', note || null, req.user.id, l.id])
    pushToUsers('staff', [l.user_id], { title: approve ? 'Leave approved' : 'Leave not approved', body: `${l.type} leave ${ymd(l.from_date)}${note ? ' · ' + note : ''}`, data: { type: 'leave' } })
    res.json({ message: approve ? 'Approved' : 'Rejected' })
  } catch (e) { fail(res, e) }
}

/* ───────────────────────── CALENDAR & NOTICES ───────────────────────── */

exports.calendar = async (req, res) => {
  try {
    const sid = req.user.school_id
    const m = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : todayIST().slice(0, 7)
    const first = m + '-01'
    const [yy, mm] = m.split('-').map(Number)
    const last = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10)
    const [ev] = await pool.query(
      `SELECT id, title, type, date, end_date, notes FROM school_events WHERE school_id=? AND date<=? AND COALESCE(end_date,date)>=? ORDER BY date`, [sid, last, first])
    const [ex] = await pool.query(
      `SELECT id, name, class_name, start_date, end_date FROM exams WHERE school_id=? AND start_date IS NOT NULL AND start_date<=? AND COALESCE(end_date,start_date)>=? ORDER BY start_date`, [sid, last, first])
    const events = [
      ...ev.map(e => ({ id: 'e' + e.id, title: e.title, type: e.type, date: ymd(e.date), end_date: e.end_date ? ymd(e.end_date) : null, notes: e.notes })),
      ...ex.map(e => ({ id: 'x' + e.id, title: e.name, type: 'exam', date: ymd(e.start_date), end_date: e.end_date ? ymd(e.end_date) : null, notes: e.class_name || null })),
    ].sort((a, b) => a.date.localeCompare(b.date))
    const [notices] = await pool.query(
      `SELECT id, title, body, COALESCE(sent_at, created_at) AS at FROM announcements
        WHERE school_id=? AND (status='Sent' OR status IS NULL) AND audience IN ('All','Staff','Teachers') ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 30`, [sid])
    res.json({ events, notices })
  } catch (e) { fail(res, e) }
}
exports.addEvent = async (req, res) => {
  try {
    if (!needManager(req, res)) return
    const { title, type, date, end_date } = req.body || {}
    if (!String(title || '').trim()) return bad(res, 'Add a title')
    if (!isDate(date) || (end_date && (!isDate(end_date) || end_date < date))) return bad(res, 'Enter valid dates')
    const t = ['holiday', 'exam', 'meeting', 'event'].includes(type) ? type : 'event'
    const [r] = await pool.query(`INSERT INTO school_events (school_id, title, type, date, end_date, notes, created_by) VALUES (?,?,?,?,?,?,?)`,
      [req.user.school_id, String(title).trim().slice(0, 160), t, date, end_date || null, String(req.body.notes || '').slice(0, 300) || null, req.user.id])
    res.status(201).json({ id: r.insertId })
  } catch (e) { fail(res, e) }
}
exports.deleteEvent = async (req, res) => {
  try {
    if (!needManager(req, res)) return
    await pool.query(`DELETE FROM school_events WHERE id=? AND school_id=?`, [req.params.id, req.user.school_id])
    res.json({ message: 'Deleted' })
  } catch (e) { fail(res, e) }
}

/* ─────────────────────── SUBSTITUTION / COVER ─────────────────────── */

// is teacher `uid` free in period `period` on `date`?  (no own class, no accepted cover, no approved leave)
async function isFree(sid, uid, date, period, exceptCoverId = 0) {
  const [[t]] = await pool.query(`SELECT COUNT(*) AS c FROM timetable WHERE school_id=? AND teacher_id=? AND day_of_week=? AND period_no=?`, [sid, uid, dowOf(date), period])
  if (t.c) return false
  const [[c]] = await pool.query(`SELECT COUNT(*) AS c FROM cover_requests WHERE school_id=? AND to_teacher_id=? AND date=? AND period=? AND status IN ('accepted','pending') AND id<>?`, [sid, uid, date, period, exceptCoverId])
  if (c.c) return false
  const [[l]] = await pool.query(`SELECT COUNT(*) AS c FROM staff_leave_requests WHERE school_id=? AND user_id=? AND status='approved' AND from_date<=? AND to_date>=?`, [sid, uid, date, date])
  return !l.c
}

exports.coverTeachers = async (req, res) => {
  try {
    const { date } = req.query, period = Number(req.query.period)
    if (!isDate(date) || !Number.isInteger(period)) return bad(res, 'date and period are required')
    const [rows] = await pool.query(`SELECT id, name FROM users WHERE school_id=? AND is_active=1 AND role IN ('teacher','exam_coordinator') AND id<>? ORDER BY name`, [req.user.school_id, req.user.id])
    const free = []
    for (const r of rows) if (await isFree(req.user.school_id, r.id, date, period)) free.push(r)
    res.json(free)
  } catch (e) { fail(res, e) }
}

exports.requestCover = async (req, res) => {
  try {
    const sid = req.user.school_id, me = req.user.id
    const { date, class_name, section, subject, to_teacher_id } = req.body || {}
    const period = Number(req.body?.period), to = Number(to_teacher_id)
    const reason = String(req.body?.reason || '').trim().slice(0, 300)
    if (!isDate(date) || !Number.isInteger(period) || !to) return bad(res, 'date, period and teacher are required')
    if (date < todayIST()) return bad(res, 'That date has already passed')
    if (to === me) return bad(res, 'Choose another teacher')
    const [[mine]] = await pool.query(`SELECT COUNT(*) AS c FROM timetable WHERE school_id=? AND teacher_id=? AND day_of_week=? AND period_no=?`, [sid, me, dowOf(date), period])
    if (!mine.c) return bad(res, 'You have no class in that period')
    const [[tu]] = await pool.query(`SELECT id, name FROM users WHERE id=? AND school_id=? AND is_active=1 AND role IN ('teacher','exam_coordinator')`, [to, sid])
    if (!tu) return bad(res, 'Teacher not found', 404)
    if (!(await isFree(sid, to, date, period))) return bad(res, `${tu.name} is not free in that period`, 409)
    const [[dup]] = await pool.query(`SELECT COUNT(*) AS c FROM cover_requests WHERE school_id=? AND from_teacher_id=? AND date=? AND period=? AND status IN ('pending','accepted')`, [sid, me, date, period])
    if (dup.c) return bad(res, 'You already asked for cover in this period', 409)
    await pool.query(
      `INSERT INTO cover_requests (school_id, date, period, class_name, section, subject, from_teacher_id, to_teacher_id, reason) VALUES (?,?,?,?,?,?,?,?,?)`,
      [sid, date, period, class_name || null, section || null, subject || null, me, to, reason || null])
    pushToUsers('staff', [to], { title: 'Cover request', body: `${req.user.name} needs cover: period ${period}, ${date}`, data: { type: 'cover' } })
    res.status(201).json({ message: 'Request sent' })
  } catch (e) { fail(res, e) }
}

exports.myCover = async (req, res) => {
  try {
    const sid = req.user.school_id, me = req.user.id
    const [rows] = await pool.query(
      `SELECT c.*, uf.name AS from_name, ut.name AS to_name FROM cover_requests c
         JOIN users uf ON uf.id=c.from_teacher_id JOIN users ut ON ut.id=c.to_teacher_id
        WHERE c.school_id=? AND (c.from_teacher_id=? OR c.to_teacher_id=?) AND c.date >= DATE_SUB(?, INTERVAL 30 DAY)
        ORDER BY c.date DESC, c.period LIMIT 100`, [sid, me, me, todayIST()])
    res.json(rows.map(c => {
      const incoming = c.to_teacher_id === me
      return { id: c.id, direction: incoming ? 'incoming' : 'outgoing', date: ymd(c.date), period: c.period, class_name: c.class_name, section: c.section,
        subject: c.subject, reason: c.reason, status: c.status, other_name: incoming ? c.from_name : c.to_name }
    }))
  } catch (e) { fail(res, e) }
}

exports.respondCover = async (req, res) => {
  try {
    const sid = req.user.school_id
    const [[c]] = await pool.query(`SELECT * FROM cover_requests WHERE id=? AND school_id=? AND to_teacher_id=? AND status='pending'`, [req.params.id, sid, req.user.id])
    if (!c) return bad(res, 'Request not found', 404)
    const accept = !!req.body?.accept
    if (accept) {
      const dt = ymd(c.date)
      if (dt < todayIST()) return bad(res, 'That date has already passed', 409)
      if (!(await isFree(sid, req.user.id, dt, c.period, c.id))) return bad(res, 'You are no longer free in that period', 409)
    }
    await pool.query(`UPDATE cover_requests SET status=?, responded_at=NOW() WHERE id=?`, [accept ? 'accepted' : 'declined', c.id])
    pushToUsers('staff', [c.from_teacher_id], { title: accept ? 'Cover accepted' : 'Cover declined', body: `${req.user.name} ${accept ? 'will cover' : 'cannot cover'} period ${c.period} on ${ymd(c.date)}`, data: { type: 'cover' } })
    res.json({ message: accept ? 'Accepted' : 'Declined' })
  } catch (e) { fail(res, e) }
}

exports.cancelCover = async (req, res) => {
  try {
    const [r] = await pool.query(`UPDATE cover_requests SET status='cancelled' WHERE id=? AND school_id=? AND from_teacher_id=? AND status='pending'`, [req.params.id, req.user.school_id, req.user.id])
    if (!r.affectedRows) return bad(res, 'This request can no longer be cancelled', 404)
    res.json({ message: 'Cancelled' })
  } catch (e) { fail(res, e) }
}

/* ───────────────────────── STAFF ATTENDANCE ───────────────────────── */

exports.staffAccess = (req, res) => res.json({ allowed: REGISTER.includes(req.user.role) })
const needRegister = (req, res) => (REGISTER.includes(req.user.role) ? true : (bad(res, 'Only the coordinator or school admin can open the staff register', 403), false))

exports.staffAttendance = async (req, res) => {
  try {
    if (!needRegister(req, res)) return
    const sid = req.user.school_id, date = isDate(req.query.date) ? req.query.date : todayIST()
    const [rows] = await pool.query(
      `SELECT u.id, u.name, u.role,
              (SELECT GROUP_CONCAT(DISTINCT ta.subject ORDER BY ta.subject SEPARATOR ', ') FROM teacher_assignments ta WHERE ta.user_id=u.id AND ta.subject IS NOT NULL AND ta.subject<>'') AS subjects,
              sa.status AS marked,
              (SELECT COUNT(*) FROM staff_leave_requests l WHERE l.user_id=u.id AND l.status='approved' AND l.from_date<=? AND l.to_date>=?) AS on_leave
         FROM users u LEFT JOIN staff_attendance sa ON sa.user_id=u.id AND sa.date=?
        WHERE u.school_id=? AND u.is_active=1 AND u.role IN ('teacher','exam_coordinator') ORDER BY u.name`, [date, date, date, sid])
    res.json({ date, staff: rows.map(r => ({ id: r.id, name: r.name, role: r.role === 'exam_coordinator' ? 'Coordinator' : 'Teacher', subjects: r.subjects || null, status: r.marked || (r.on_leave ? 'Leave' : null) })) })
  } catch (e) { fail(res, e) }
}

exports.saveStaffAttendance = async (req, res) => {
  try {
    if (!needRegister(req, res)) return
    const sid = req.user.school_id, date = req.body?.date, list = req.body?.attendance
    if (!isDate(date) || !Array.isArray(list) || !list.length) return bad(res, 'date and attendance are required')
    if (date > todayIST()) return bad(res, 'You cannot mark attendance for a future date')
    if (list.length > 1000) return bad(res, 'Too many entries')
    const STATUS = ['Present', 'Absent', 'Late', 'Leave', 'Half Day']
    const ids = [...new Set(list.map(x => Number(x.user_id)))]
    const [ok] = await pool.query(`SELECT id FROM users WHERE school_id=? AND is_active=1 AND id IN (?)`, [sid, ids])
    const okSet = new Set(ok.map(r => r.id))
    const rows = []
    for (const x of list) {
      if (!okSet.has(Number(x.user_id))) return bad(res, 'Staff member not found', 404)
      if (!STATUS.includes(x.status)) return bad(res, 'Invalid status')
      rows.push([sid, Number(x.user_id), date, x.status, req.user.id])
    }
    await pool.query(`INSERT INTO staff_attendance (school_id, user_id, date, status, marked_by) VALUES ? ON DUPLICATE KEY UPDATE status=VALUES(status), marked_by=VALUES(marked_by)`, [rows])
    res.json({ message: `Attendance saved for ${rows.length} staff` })
  } catch (e) { fail(res, e) }
}