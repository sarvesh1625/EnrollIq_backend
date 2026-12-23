/**
 * EnrollIQ — Parent app ("Enroll Connect") API: login/OTP/password, home, children, profile,
 * leave, transport status/history, calendar, notices, inbox, settings.
 * Save as:  D:\enrooliq\CMR\backend\src\routes\parentApp.js
 *
 * Mount in server.js with ONE line, ABOVE the existing  app.use('/api/parent', parentRouter)  line:
 *     app.use('/api/parent', require('./routes/parentApp'))
 * Old routes keep working: this file only adds new paths (and /login, which falls through to the old
 * phone-only login while PARENT_LEGACY_LOGIN is not "0" and no password is sent).
 */
const router = require('express').Router()
const crypto = require('crypto')
const bcrypt = require('bcryptjs')
const multer = require('multer')
const { pool } = require('../db/pool')
const R = require('../utils/attendanceRange')
const { sendOtp } = require('../services/smsService')
const { cleanPhone, validPhone, signParent, parentAuth, ownChild, myChildren, wrap } = require('../middleware/parentAuth')
const D = require('../services/parentData')
const { protect } = require('../middleware/auth')
const ADMIN_ROLES = ['admin', 'principal', 'chairman']
const needAdmin = (req, res, next) => (ADMIN_ROLES.includes(req.user?.role) ? next() : res.status(403).json({ message: 'Admin access required' }))
let T = null
try { T = require('../services/transportEta') } catch { /* optional */ }

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } })
const ALLOWED_MIME = /^(image\/(jpeg|png|webp)|application\/pdf)$/

/* ───────── tiny in-memory IP limiter (per server process) ───────── */
const hits = new Map()
function ipLimit(key, max, windowMs) {
  const now = Date.now()
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs)
  arr.push(now); hits.set(key, arr)
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k)
  return arr.length > max
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim()

const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10)
const pwOk = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 64 && /[A-Za-z]/.test(p) && /\d/.test(p)
const hmac = (phone, code) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`${phone}:${code}`).digest('hex')

async function findSchoolFor(phone) {
  const [[r]] = await pool.query(
    `SELECT s.school_id, s.parent_name FROM students s WHERE s.parent_phone=? AND s.status='Active' ORDER BY s.id LIMIT 1`, [phone])
  return r || null
}

/* ═════════════════════ AUTH (public) ═════════════════════ */

// POST /login  { phone, password }
router.post('/login', wrap(async (req, res, next) => {
  const { password } = req.body || {}
  if (!password) {
    if (process.env.PARENT_LEGACY_LOGIN !== '0') return next()          // old phone-only login (until you switch it off)
    return res.status(400).json({ message: 'Enter your password, or use Login with OTP.' })
  }
  const phone = cleanPhone(req.body.phone)
  if (!validPhone(phone)) return res.status(400).json({ message: 'Enter a valid 10-digit mobile number' })
  if (ipLimit('login:' + clientIp(req), 40, 15 * 60e3)) return res.status(429).json({ message: 'Too many attempts. Try again in a few minutes.' })

  const bad = { message: 'Invalid mobile number or password. First time here? Use "Login with OTP".' }
  const [[cred]] = await pool.query(`SELECT *, (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked FROM parent_credentials WHERE phone=?`, [phone])
  if (cred && Number(cred.is_locked))
    return res.status(429).json({ message: 'Too many wrong attempts. Try again in 15 minutes, or use Login with OTP.' })
  const ok = await bcrypt.compare(String(password), cred ? cred.password_hash : DUMMY_HASH) && !!cred
  if (!ok) {
    if (cred) {
      const n = cred.failed_count + 1
      await pool.query(`UPDATE parent_credentials SET failed_count=?, locked_until=${n >= 5 ? 'DATE_ADD(NOW(), INTERVAL 15 MINUTE)' : 'NULL'} WHERE phone=?`, [n >= 5 ? 0 : n, phone])
    }
    return res.status(401).json(bad)
  }
  const sch = await findSchoolFor(phone)
  if (!sch) return res.status(401).json({ message: 'This number is not linked to any student. Contact school administration.' })
  await pool.query(`UPDATE parent_credentials SET failed_count=0, locked_until=NULL WHERE phone=?`, [phone])
  res.json({ token: signParent({ phone, school_id: sch.school_id }), parent: { name: sch.parent_name || 'Parent', phone, school_id: sch.school_id }, needs_password: false })
}))

// POST /otp/request  { phone }   — same answer whether or not the number is registered
router.post('/otp/request', wrap(async (req, res) => {
  const phone = cleanPhone(req.body?.phone)
  if (!validPhone(phone)) return res.status(400).json({ message: 'Enter a valid 10-digit mobile number' })
  if (ipLimit('otp:' + clientIp(req), 20, 3600e3)) return res.status(429).json({ message: 'Too many requests. Try again later.' })

  const [[last]] = await pool.query(`SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age FROM parent_otps WHERE phone=? ORDER BY id DESC LIMIT 1`, [phone])
  if (last && last.age < 30) return res.status(429).json({ message: `Please wait ${30 - last.age}s before requesting another code.`, retry_after: 30 - last.age })
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM parent_otps WHERE phone=? AND created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)`, [phone])
  if (cnt.c >= 5) return res.status(429).json({ message: 'Too many codes requested for this number. Try again in an hour.' })

  const sch = await findSchoolFor(phone)
  const code = String(crypto.randomInt(100000, 1000000))
  await pool.query(`INSERT INTO parent_otps (phone, code_hash, expires_at, used, ip) VALUES (?,?, DATE_ADD(NOW(), INTERVAL 5 MINUTE), ?, ?)`,
    [phone, sch ? hmac(phone, code) : 'none', sch ? 0 : 1, clientIp(req).slice(0, 60)])
  if (sch) {
    try { await sendOtp(phone, code) }
    catch (e) { console.error('[parent otp] send failed:', e.message); return res.status(502).json({ message: 'Could not send the SMS right now. Please try again shortly.' }) }
  }
  res.json({ message: 'If this number is registered with the school, a 6-digit code has been sent by SMS.', resend_in: 30, expires_in: 300 })
}))

// POST /otp/verify  { phone, code, purpose? }
router.post('/otp/verify', wrap(async (req, res) => {
  const phone = cleanPhone(req.body?.phone)
  const code = String(req.body?.code || '').replace(/\D/g, '')
  if (!validPhone(phone) || code.length !== 6) return res.status(400).json({ message: 'Enter the 6-digit code' })
  if (ipLimit('otpv:' + clientIp(req), 60, 3600e3)) return res.status(429).json({ message: 'Too many attempts. Try again later.' })

  const [[row]] = await pool.query(`SELECT * FROM parent_otps WHERE phone=? AND used=0 AND expires_at > NOW() ORDER BY id DESC LIMIT 1`, [phone])
  if (!row) return res.status(400).json({ message: 'Invalid or expired code. Request a new one.' })
  if (row.attempts >= 5) return res.status(400).json({ message: 'Too many wrong attempts. Request a new code.' })
  const a = Buffer.from(hmac(phone, code)), b = Buffer.from(row.code_hash)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    await pool.query(`UPDATE parent_otps SET attempts=attempts+1 WHERE id=?`, [row.id])
    return res.status(400).json({ message: 'Incorrect code. Please check and try again.' })
  }
  const [done] = await pool.query(`UPDATE parent_otps SET used=1 WHERE id=? AND used=0`, [row.id])
  if (!done.affectedRows) return res.status(400).json({ message: 'Invalid or expired code. Request a new one.' })
  const sch = await findSchoolFor(phone)
  if (!sch) return res.status(401).json({ message: 'This number is not linked to any student. Contact school administration.' })
  const [[cred]] = await pool.query(`SELECT phone FROM parent_credentials WHERE phone=?`, [phone])
  res.json({
    token: signParent({ phone, school_id: sch.school_id, otp: true }),
    parent: { name: sch.parent_name || 'Parent', phone, school_id: sch.school_id },
    needs_password: !cred || req.body?.purpose === 'reset',
  })
}))

/* ═════════════════════ everything below needs a parent login ═════════════════════ */
router.use(['/password', '/me', '/prefs', '/feedback', '/support', '/home', '/children/summary', '/child', '/calendar', '/notices', '/inbox', '/messages'], parentAuth)

// POST /password/set  { password, current_password? }
router.post('/password/set', wrap(async (req, res) => {
  const { password, current_password } = req.body || {}
  if (!pwOk(password)) return res.status(400).json({ message: 'Password must be 8–64 characters with at least one letter and one number.' })
  const phone = req.parent.phone
  const [[cred]] = await pool.query(`SELECT * FROM parent_credentials WHERE phone=?`, [phone])
  const freshOtp = req.parent.otp_at && Date.now() - req.parent.otp_at < 10 * 60e3
  if (cred && !freshOtp) {
    if (!current_password || !(await bcrypt.compare(String(current_password), cred.password_hash)))
      return res.status(403).json({ message: 'Current password is incorrect.' })
  }
  const hash = await bcrypt.hash(String(password), 10)
  await pool.query(
    `INSERT INTO parent_credentials (phone, password_hash) VALUES (?,?) ON DUPLICATE KEY UPDATE password_hash=VALUES(password_hash), failed_count=0, locked_until=NULL`, [phone, hash])
  res.json({ message: 'Password saved' })
}))

/* ───────── profile / settings ───────── */
router.get('/me', wrap(async (req, res) => {
  const { phone, school_id } = req.parent
  const kids = await myChildren(req.parent)
  const [[sch]] = await pool.query(`SELECT name FROM schools WHERE id=?`, [school_id])
  const [[cred]] = await pool.query(`SELECT phone FROM parent_credentials WHERE phone=?`, [phone])
  const first = kids[0]
  res.json({
    name: first?.parent_name || 'Parent', phone, email: first?.parent_email || null,
    school: sch?.name || null, children_count: kids.length, has_password: !!cred,
  })
}))

router.put('/me', wrap(async (req, res) => {
  const name = String(req.body?.name ?? '').trim()
  const email = String(req.body?.email ?? '').trim()
  if (name && (name.length < 2 || name.length > 60)) return res.status(400).json({ message: 'Name must be 2–60 characters' })
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ message: 'Enter a valid email address' })
  if (email.length > 80) return res.status(400).json({ message: 'Email is too long' })
  const sets = [], vals = []
  if (name) { sets.push('parent_name=?'); vals.push(name) }
  if (req.body && 'email' in req.body) { sets.push('parent_email=?'); vals.push(email || null) }
  if (!sets.length) return res.status(400).json({ message: 'Nothing to update' })
  await pool.query(`UPDATE students SET ${sets.join(', ')} WHERE parent_phone=? AND school_id=?`, [...vals, req.parent.phone, req.parent.school_id])
  res.json({ message: 'Profile updated' })
}))

const PREF_KEYS = ['updates', 'messages', 'events', 'alerts']
router.get('/prefs', wrap(async (req, res) => {
  const [[p]] = await pool.query(`SELECT updates, messages, events, alerts FROM parent_prefs WHERE phone=?`, [req.parent.phone])
  res.json({ updates: p ? !!p.updates : true, messages: p ? !!p.messages : true, events: p ? !!p.events : true, alerts: p ? !!p.alerts : true })
}))
router.put('/prefs', wrap(async (req, res) => {
  const v = {}
  for (const k of PREF_KEYS) v[k] = req.body && k in req.body ? (req.body[k] ? 1 : 0) : null
  const [[cur]] = await pool.query(`SELECT updates, messages, events, alerts FROM parent_prefs WHERE phone=?`, [req.parent.phone])
  const base = cur || { updates: 1, messages: 1, events: 1, alerts: 1 }
  const m = {}; for (const k of PREF_KEYS) m[k] = v[k] === null ? base[k] : v[k]
  await pool.query(
    `INSERT INTO parent_prefs (phone, updates, messages, events, alerts) VALUES (?,?,?,?,?)
     ON DUPLICATE KEY UPDATE updates=VALUES(updates), messages=VALUES(messages), events=VALUES(events), alerts=VALUES(alerts)`,
    [req.parent.phone, m.updates, m.messages, m.events, m.alerts])
  res.json({ updates: !!m.updates, messages: !!m.messages, events: !!m.events, alerts: !!m.alerts })
}))

router.post('/feedback', wrap(async (req, res) => {
  const message = String(req.body?.message || '').trim()
  const rating = req.body?.rating == null ? null : Number(req.body.rating)
  if (message.length < 3 || message.length > 1000) return res.status(400).json({ message: 'Please write 3–1000 characters' })
  if (rating !== null && !(rating >= 1 && rating <= 5)) return res.status(400).json({ message: 'Rating must be 1 to 5' })
  const [[n]] = await pool.query(`SELECT COUNT(*) AS c FROM parent_feedback WHERE parent_phone=? AND created_at > DATE_SUB(NOW(), INTERVAL 1 DAY)`, [req.parent.phone])
  if (n.c >= 5) return res.status(429).json({ message: 'You have sent a lot of feedback today. Please try again tomorrow.' })
  await pool.query(`INSERT INTO parent_feedback (school_id, parent_phone, rating, message) VALUES (?,?,?,?)`, [req.parent.school_id, req.parent.phone, rating, message])
  res.json({ message: 'Thank you for your feedback' })
}))

router.get('/support', wrap(async (req, res) => {
  // Not every school table has every contact column, so ask only for the ones that exist.
  const [cols] = await pool.query(`SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='schools'`)
  const have = new Set(cols.map((c) => c.COLUMN_NAME))
  const want = ['name', 'phone', 'email', 'address', 'school_timing'].filter((c) => have.has(c))
  const [[s]] = await pool.query(`SELECT ${want.map((c) => '`' + c + '`').join(', ')} FROM schools WHERE id=?`, [req.parent.school_id])
  res.json({ school: s?.name || null, phone: s?.phone || null, email: s?.email || null, address: s?.address || null, timing: s?.school_timing || null })
}))

/* ───────── children ───────── */
async function attendanceYear(schoolId, ids) {
  if (!ids.length) return {}
  const yr = R.resolveRange({ range: 'year' })
  const [rows] = await pool.query(
    `SELECT ca.student_id, ${R.AGG_SQL} FROM class_attendance ca
      WHERE ca.school_id=? AND ca.student_id IN (${ids.map(() => '?').join(',')}) AND ca.date BETWEEN ? AND ?
      GROUP BY ca.student_id`, [schoolId, ...ids, yr.from, yr.to])
  const out = {}; for (const r of rows) out[r.student_id] = R.percentage(R.numCounts(r))
  return out
}

router.get('/children/summary', wrap(async (req, res) => {
  const kids = await myChildren(req.parent)
  const att = await attendanceYear(req.parent.school_id, kids.map((k) => k.id))
  const out = []
  for (const k of kids) {
    const fee = await D.feeSummary(k.id, k.school_id)
    const [[bus]] = await pool.query(
      `SELECT tr.route_name, b.bus_number FROM student_transport st
         LEFT JOIN transport_routes tr ON tr.id=st.route_id LEFT JOIN buses b ON b.id=st.bus_id
        WHERE st.student_id=? AND st.status='Active' LIMIT 1`, [k.id])
    const [[todayAtt]] = await pool.query(`SELECT status FROM class_attendance WHERE school_id=? AND student_id=? AND date=? LIMIT 1`, [k.school_id, k.id, R.todayIST()])
    const live = bus ? await busState(k) : null
    out.push({
      id: k.id, name: k.name, class: k.class, section: k.section, roll_number: k.roll_number, admission_id: k.admission_id,
      attendance_pct: att[k.id] ?? null,
      attendance_today: todayAtt ? todayAtt.status : null,
      bus_eta_minutes: live && live.state === 'on_trip' ? live.eta_minutes : null,
      fee: { outstanding: fee.outstanding, status: fee.outstanding > 0 ? 'Due' : 'Paid' },
      bus: bus ? { route: bus.route_name || null, number: bus.bus_number || null } : null,
    })
  }
  res.json({ children: out })
}))

router.get('/child/:id/profile', ownChild, wrap(async (req, res) => {
  const c = req.child
  const [[tr]] = await pool.query(
    `SELECT tr.route_name, rs.stop_name, b.bus_number FROM student_transport st
       LEFT JOIN transport_routes tr ON tr.id=st.route_id LEFT JOIN route_stops rs ON rs.id=st.stop_id LEFT JOIN buses b ON b.id=st.bus_id
      WHERE st.student_id=? AND st.status='Active' LIMIT 1`, [c.id])
  const [[ay]] = await pool.query(`SELECT name FROM academic_years WHERE is_active=1 ORDER BY id DESC LIMIT 1`)
  const [[sch]] = await pool.query(`SELECT name FROM schools WHERE id=?`, [c.school_id])
  const att = await attendanceYear(c.school_id, [c.id])
  const fee = await D.feeSummary(c.id, c.school_id)
  const teacher = await D.classTeacher(c)
  res.json({
    id: c.id, name: c.name, class: c.class, section: c.section, roll_number: c.roll_number, admission_id: c.admission_id,
    dob: c.dob ? new Date(new Date(c.dob).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10) : null,
    blood_group: c.blood_group || null, house: c.house || null,
    parent: { name: c.parent_name, phone: c.parent_phone, email: c.parent_email || null },
    school: { name: sch?.name || null, class_teacher: teacher?.name || null, academic_year: ay?.name || null },
    transport: tr ? { route: tr.route_name || null, stop: tr.stop_name || null, bus: tr.bus_number || null } : null,
    stats: { attendance_pct: att[c.id] ?? null, fee_outstanding: fee.outstanding, fee_status: fee.outstanding > 0 ? 'Due' : 'Paid' },
  })
}))

/* ───────── transport helpers ───────── */
async function busState(child) {
  const [[row]] = await pool.query(
    `SELECT st.bus_id, rs.stop_name, rs.latitude AS slat, rs.longitude AS slng FROM student_transport st
       LEFT JOIN route_stops rs ON rs.id=st.stop_id WHERE st.student_id=? AND st.status='Active' LIMIT 1`, [child.id])
  if (!row) return { assigned: false }
  const [[loc]] = await pool.query(
    `SELECT latitude, longitude, speed, trip_active, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age FROM bus_locations WHERE bus_id=?`, [row.bus_id])
  const live = !!(loc && loc.trip_active && loc.latitude != null && loc.age <= 120)
  let eta = null
  if (live && row.slat != null && T) {
    const d = T.km(Number(loc.latitude), Number(loc.longitude), Number(row.slat), Number(row.slng))
    eta = Math.max(1, Math.round(T.etaMinutes(d, loc.speed)))
  }
  return { assigned: true, state: live ? 'on_trip' : (loc && loc.trip_active ? 'signal_lost' : 'not_running'), eta_minutes: eta, stop_name: row.stop_name || null }
}

const NOTIF_GROUPS = {
  messages: ['message'], events: ['event'],
  alerts: ['absent', 'fee', 'transport', 'sos', 'alert'],
}
const ALL_KNOWN = [].concat(...Object.values(NOTIF_GROUPS))

/* ───────── home ───────── */
/* ───────── school name + logo (shown in the app header) ───────── */
router.get('/school', wrap(async (req, res) => {
  let logo = null
  try {
    const [[s]] = await pool.query('SELECT name, brand_logo_url FROM schools WHERE id=?', [req.parent.school_id])
    if (!s) return res.json({ name: '', logo_url: null })
    logo = s.brand_logo_url || null
    if (logo && !/^https?:\/\//i.test(logo)) {
      const base = process.env.PUBLIC_API_URL || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`
      logo = base.replace(/\/$/, '') + logo
    }
    return res.json({ name: s.name, logo_url: logo })
  } catch (e) {
    // the logo column is created the first time the school uploads one; until then there is only a name
    const [[s]] = await pool.query('SELECT name FROM schools WHERE id=?', [req.parent.school_id])
    return res.json({ name: s ? s.name : '', logo_url: null })
  }
}))

router.get('/home', wrap(async (req, res) => {
  const kids = await myChildren(req.parent)
  if (!kids.length) return res.json({ parent: { name: 'Parent' }, children: [], child: null })
  const child = kids.find((k) => k.id === Number(req.query.child_id)) || kids[0]
  const today = R.todayIST()
  const [[att]] = await pool.query(`SELECT status, created_at FROM class_attendance WHERE school_id=? AND student_id=? AND date=? LIMIT 1`, [child.school_id, child.id, today])
  const [[hwAll]] = await pool.query(
    `SELECT COUNT(*) AS c FROM class_posts cp WHERE cp.school_id=? AND cp.post_type='homework' AND cp.due_date >= ? AND ${D.POST_VISIBLE_SQL}`,
    [child.school_id, today, ...D.postVisibleParams(child)])
  const [[hw]] = await pool.query(
    `SELECT COUNT(*) AS c FROM class_posts cp WHERE cp.school_id=? AND cp.post_type='homework' AND cp.due_date >= ? AND ${D.POST_VISIBLE_SQL}
        AND NOT EXISTS (SELECT 1 FROM homework_ack h WHERE h.post_id=cp.id AND h.student_id=?)`,
    [child.school_id, today, ...D.postVisibleParams(child), child.id])
  const fee = await D.feeSummary(child.id, child.school_id)
  const bus = await busState(child)
  const [updates] = await pool.query(
    `SELECT id, type, title, body, link, is_read, created_at FROM notifications
      WHERE school_id=? AND parent_phone=? AND (student_id=? OR student_id IS NULL) ORDER BY id DESC LIMIT 5`, [child.school_id, req.parent.phone, child.id])
  const notices = await D.noticesFor(req.parent, kids, { limit: 1 })
  const [[unread]] = await pool.query(`SELECT COUNT(*) AS c FROM notifications WHERE school_id=? AND parent_phone=? AND is_read=0`, [child.school_id, req.parent.phone])
  const [[msg]] = await pool.query(`SELECT COALESCE(SUM(parent_unread),0) AS c FROM pt_threads WHERE school_id=? AND parent_phone=?`, [child.school_id, req.parent.phone])
  res.json({
    parent: { name: kids[0].parent_name || 'Parent' },
    children: kids.map((k) => ({ id: k.id, name: k.name, class: k.class, section: k.section })),
    child: { id: child.id, name: child.name, class: child.class, section: child.section, roll_number: child.roll_number },
    today: {
      attendance: att ? att.status : null,
      attendance_marked_at: att ? att.created_at : null,
      homework_due: Number(hwAll.c),          // all homework still due
      homework_unacknowledged: Number(hw.c),  // …of which the parent has not acknowledged yet
      fees_due: fee.outstanding,
      fees_due_date: fee.next_due ? fee.next_due.date : null,
      bus,
    },
    updates, notice: notices[0] || null,
    unread_notifications: Number(unread.c), unread_messages: Number(msg.c),
  })
}))

/* ───────── leave ───────── */
/* ───────── attendance report (month/week/year/custom) ───────── */
router.get('/child/:id/attendance', ownChild, wrap(async (req, res) => {
  let r
  try { r = R.resolveRange(req.query) } catch (e) { return res.status(e.status || 400).json({ message: e.message }) }
  const [recs] = await pool.query(
    `SELECT DATE_FORMAT(date,'%Y-%m-%d') AS date, status, notes FROM class_attendance
      WHERE school_id=? AND student_id=? AND date BETWEEN ? AND ? ORDER BY date ASC`, [req.child.school_id, req.child.id, r.from, r.to])
  const totals = R.emptyCounts()
  for (const x of recs) { const k = R.STATUS_KEY[x.status]; if (k) totals[k]++ }
  res.json({
    student: { id: req.child.id, name: req.child.name, class: req.child.class },
    range: { range: r.range, from: r.from, to: r.to, label: r.label },
    totals: { ...totals, percentage: R.percentage(totals), counted: totals.present + totals.late + totals.half_day + totals.absent },
    records: recs,
  })
}))

router.delete('/child/:id/leave/:leaveId', ownChild, wrap(async (req, res) => {
  const [u] = await pool.query(`UPDATE leave_requests SET status='Cancelled' WHERE id=? AND student_id=? AND school_id=? AND status='Pending'`, [req.params.leaveId, req.child.id, req.child.school_id])
  if (!u.affectedRows) return res.status(409).json({ message: 'Only a request that is still waiting can be cancelled' })
  res.json({ message: 'Request cancelled' })
}))

const LEAVE_TYPES = ['Sick Leave', 'Family Function', 'Travel', 'Medical Appointment', 'Other']
router.get('/child/:id/leaves', ownChild, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT id, DATE_FORMAT(from_date,'%Y-%m-%d') AS from_date, DATE_FORMAT(to_date,'%Y-%m-%d') AS to_date, leave_type, reason, status, remark, attachment_url, created_at
       FROM leave_requests WHERE student_id=? AND school_id=? ORDER BY id DESC LIMIT 30`, [req.child.id, req.child.school_id])
  res.json({ leaves: rows, leave_types: LEAVE_TYPES })
}))

router.post('/child/:id/leave', ownChild, upload.single('attachment'), wrap(async (req, res) => {
  const { from_date, to_date, leave_type } = req.body || {}
  const reason = String(req.body?.reason || '').trim()
  if (!LEAVE_TYPES.includes(leave_type)) return res.status(400).json({ message: 'Choose a leave type' })
  if (!R.parseYMD(from_date) || !R.parseYMD(to_date)) return res.status(400).json({ message: 'Choose valid From and To dates' })
  if (from_date > to_date) return res.status(400).json({ message: '"From" date must be on or before the "To" date' })
  if (R.daysBetween(from_date, to_date) > 30) return res.status(400).json({ message: 'A leave request cannot be longer than 31 days' })
  if (from_date < R.addDays(R.todayIST(), -7)) return res.status(400).json({ message: 'Leave dates cannot be more than 7 days in the past' })
  if (reason.length < 3 || reason.length > 300) return res.status(400).json({ message: 'Please give a reason (3–300 characters)' })
  const [[dup]] = await pool.query(
    `SELECT id FROM leave_requests WHERE student_id=? AND status IN ('Pending','Approved') AND from_date<=? AND to_date>=? LIMIT 1`, [req.child.id, to_date, from_date])
  if (dup) return res.status(409).json({ message: 'There is already a leave request covering these dates.' })

  let attachment_url = null
  if (req.file) {
    if (!ALLOWED_MIME.test(req.file.mimetype)) return res.status(400).json({ message: 'Attach a JPG, PNG, WEBP or PDF file' })
    if (!process.env.CLOUDINARY_CLOUD_NAME) return res.status(503).json({ message: 'Attachments are not enabled yet. Submit without the attachment.' })
    try { attachment_url = (await require('../services/cloudinaryService').uploadBuffer(req.file.buffer, 'enrolliq/leave', `leave_${req.child.id}_${Date.now()}`)).url }
    catch (e) { console.error('[leave upload]', e.message); return res.status(502).json({ message: 'Could not upload the attachment. Try again.' }) }
  }
  const [ins] = await pool.query(
    `INSERT INTO leave_requests (school_id, student_id, parent_phone, from_date, to_date, reason, leave_type, attachment_url) VALUES (?,?,?,?,?,?,?,?)`,
    [req.child.school_id, req.child.id, req.parent.phone, from_date, to_date, reason, leave_type, attachment_url])
  res.status(201).json({ id: ins.insertId, message: 'Leave request sent to the school' })
}))

/* ───────── transport (today + history) ───────── */
const hhmm = (t) => (t ? String(t).slice(0, 5) : null)
router.get('/child/:id/transport/today', ownChild, wrap(async (req, res) => {
  const c = req.child
  const [[a]] = await pool.query(
    `SELECT st.bus_id, st.route_id, st.guardian_name, st.guardian_relation, b.bus_number, b.plate_number, tr.route_name, tr.start_time, tr.end_time,
            rs.stop_name, rs.pickup_time
       FROM student_transport st LEFT JOIN buses b ON b.id=st.bus_id LEFT JOIN transport_routes tr ON tr.id=st.route_id LEFT JOIN route_stops rs ON rs.id=st.stop_id
      WHERE st.student_id=? AND st.status='Active' LIMIT 1`, [c.id])
  if (!a) return res.json({ assigned: false })
  const [[d]] = await pool.query(`SELECT name, phone FROM drivers WHERE bus_id=? AND school_id=? ORDER BY (status='Active') DESC, id LIMIT 1`, [a.bus_id, c.school_id])
  const [ev] = await pool.query(
    `SELECT trip_type, status, scanned_at, reason, handover_type, handover_to FROM transport_attendance
      WHERE student_id=? AND school_id=? AND DATE(scanned_at)=CURDATE() ORDER BY scanned_at ASC`, [c.id, c.school_id])
  const pick = ev.find((e) => e.trip_type === 'Pickup' && e.status === 'Boarded')
  const drop = ev.find((e) => e.trip_type === 'Drop' && e.status === 'Dropped')
  const abs = ev.find((e) => e.status === 'Absent')
  const state = drop ? 'dropped' : abs && !pick ? 'absent' : pick ? 'picked_up' : 'waiting'
  const bus = await busState(c)
  res.json({
    assigned: true, state,
    bus: { number: a.bus_number, plate: a.plate_number }, route: a.route_name,
    stop: a.stop_name, pickup_time: hhmm(a.pickup_time), route_start: hhmm(a.start_time), route_end: hhmm(a.end_time),
    driver: d ? { name: d.name, phone: d.phone } : null,
    live: bus,
    events: ev.map((e) => ({ trip_type: e.trip_type, status: e.status, at: e.scanned_at, reason: e.reason, handover_to: e.handover_to, handover_type: e.handover_type })),
    guardian: drop && drop.handover_to ? { name: drop.handover_to, type: drop.handover_type } : (a.guardian_name ? { name: a.guardian_name, type: a.guardian_relation } : null),
  })
}))

router.get('/child/:id/transport/history', ownChild, wrap(async (req, res) => {
  const c = req.child
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 30)
  const [ev] = await pool.query(
    `SELECT id, trip_type, status, scanned_at, reason, note, handover_to, handover_type, DATE_FORMAT(scanned_at,'%Y-%m-%d') AS day
       FROM transport_attendance WHERE student_id=? AND school_id=? AND scanned_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
      ORDER BY scanned_at DESC LIMIT 200`, [c.id, c.school_id, days - 1])
  const summary = {
    picked_up: ev.filter((e) => e.status === 'Boarded').length,
    dropped: ev.filter((e) => e.status === 'Dropped').length,
    absent: ev.filter((e) => e.status === 'Absent').length,
  }
  const [[a]] = await pool.query(`SELECT bus_id, route_id FROM student_transport WHERE student_id=? AND status='Active' LIMIT 1`, [c.id])
  const alerts = []
  for (const e of ev) {
    if (e.status === 'Absent') alerts.push({ kind: 'absent', title: `Marked absent on the ${e.trip_type === 'Drop' ? 'drop' : 'pickup'} trip`, detail: e.reason || e.note || null, at: e.scanned_at })
    if (e.status === 'Dropped' && e.handover_to) alerts.push({ kind: 'handover', title: `Handed over to ${e.handover_to}`, detail: e.handover_type || null, at: e.scanned_at })
  }
  if (a) {
    const [chg] = await pool.query(
      `SELECT change_type, requested_stop, reason, est_delay_min, COALESCE(decided_at, created_at) AS at FROM route_change_requests
        WHERE school_id=? AND (route_id=? OR bus_id=?) AND status='Approved' AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY id DESC LIMIT 10`,
      [c.school_id, a.route_id, a.bus_id, days])
    for (const r of chg) alerts.push({ kind: 'route_change', title: `Route update: ${String(r.change_type).replace(/_/g, ' ')}`, detail: [r.requested_stop, r.reason, r.est_delay_min ? `~${r.est_delay_min} min delay` : null].filter(Boolean).join(' · ') || null, at: r.at })
    const [bd] = await pool.query(
      `SELECT created_at FROM driver_incidents WHERE school_id=? AND bus_id=? AND kind='breakdown' AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY id DESC LIMIT 5`, [c.school_id, a.bus_id, days])
    for (const r of bd) alerts.push({ kind: 'breakdown', title: 'Bus delay: the school bus reported a breakdown', detail: 'The school is arranging help.', at: r.created_at })
  }
  alerts.sort((x, y) => (new Date(y.at) - new Date(x.at)))
  res.json({ days, summary, events: ev, alerts: alerts.slice(0, 50) })
}))

/* ───────── calendar ───────── */
function eventType(t) { return ['event', 'holiday', 'exam', 'ptm'].includes(t) ? t : 'event' }

router.get('/calendar', wrap(async (req, res) => {
  const kids = await myChildren(req.parent)
  const child = kids.find((k) => k.id === Number(req.query.child_id)) || kids[0]
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month || '')) ? req.query.month : R.todayIST().slice(0, 7)
  const from = `${month}-01`
  const to = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).toISOString().slice(0, 10)
  const cls = child ? String(child.class) : ''
  const [ev] = await pool.query(
    `SELECT id, title, description, event_type, DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date, DATE_FORMAT(COALESCE(end_date,start_date),'%Y-%m-%d') AS end_date
       FROM school_events WHERE school_id=? AND (class_name IS NULL OR class_name='' OR class_name=?) AND start_date <= ? AND COALESCE(end_date,start_date) >= ?
      ORDER BY start_date`, [req.parent.school_id, cls, to, from])
  let exams = []
  if (child) {
    ;[exams] = await pool.query(
      `SELECT id, name, DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date, DATE_FORMAT(COALESCE(end_date,start_date),'%Y-%m-%d') AS end_date FROM exams
        WHERE school_id=? AND (class_name=? OR class_name IS NULL OR class_name='') AND start_date IS NOT NULL AND start_date <= ? AND COALESCE(end_date,start_date) >= ? ORDER BY start_date`,
      [req.parent.school_id, cls, to, from])
  }
  const items = [
    ...ev.map((e) => ({ id: `e${e.id}`, title: e.title, description: e.description, type: eventType(e.event_type), start_date: e.start_date, end_date: e.end_date })),
    ...exams.map((e) => ({ id: `x${e.id}`, title: e.name, description: null, type: 'exam', start_date: e.start_date, end_date: e.end_date })),
  ].sort((a, b) => (a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : 0))
  res.json({ month, from, to, items })
}))

/* admin / staff event management (website calendar page will use these) */

router.get('/admin/events', protect, needAdmin, wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT id, title, description, event_type, DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date, DATE_FORMAT(end_date,'%Y-%m-%d') AS end_date, class_name
       FROM school_events WHERE school_id=? ORDER BY start_date DESC LIMIT 300`, [req.user.school_id])
  res.json({ events: rows })
}))

function eventBody(b) {
  const title = String(b.title || '').trim()
  if (title.length < 2 || title.length > 140) return { error: 'Title must be 2–140 characters' }
  if (!R.parseYMD(b.start_date)) return { error: 'Choose a valid start date' }
  if (b.end_date && (!R.parseYMD(b.end_date) || b.end_date < b.start_date)) return { error: 'End date must be on or after the start date' }
  const type = ['event', 'holiday', 'exam', 'ptm'].includes(b.event_type) ? b.event_type : 'event'
  return { v: [title, String(b.description || '').slice(0, 2000) || null, type, b.start_date, b.end_date || null, String(b.class_name || '').trim() || null] }
}

router.post('/admin/events', protect, needAdmin, wrap(async (req, res) => {
  const { v, error } = eventBody(req.body || {})
  if (error) return res.status(400).json({ message: error })
  const [ins] = await pool.query(
    `INSERT INTO school_events (school_id, title, description, event_type, start_date, end_date, class_name, created_by) VALUES (?,?,?,?,?,?,?,?)`,
    [req.user.school_id, ...v, req.user.id])
  if (req.body.notify) {
    const where = v[5] ? `AND class=?` : ''
    const [st] = await pool.query(`SELECT id, parent_phone FROM students WHERE school_id=? AND status='Active' AND parent_phone IS NOT NULL AND parent_phone<>'' ${where}`, v[5] ? [req.user.school_id, v[5]] : [req.user.school_id])
    for (const s of st) await pool.query(`INSERT INTO notifications (school_id, student_id, parent_phone, type, title, body) VALUES (?,?,?,?,?,?)`,
      [req.user.school_id, s.id, s.parent_phone, 'event', v[0], `${v[3]}${v[4] ? ' – ' + v[4] : ''}`]).catch(() => {})
  }
  res.status(201).json({ id: ins.insertId })
}))
router.put('/admin/events/:eid', protect, needAdmin, wrap(async (req, res) => {
  const { v, error } = eventBody(req.body || {})
  if (error) return res.status(400).json({ message: error })
  const [u] = await pool.query(
    `UPDATE school_events SET title=?, description=?, event_type=?, start_date=?, end_date=?, class_name=? WHERE id=? AND school_id=?`, [...v, req.params.eid, req.user.school_id])
  if (!u.affectedRows) return res.status(404).json({ message: 'Event not found' })
  res.json({ message: 'Updated' })
}))
router.delete('/admin/events/:eid', protect, needAdmin, wrap(async (req, res) => {
  const [u] = await pool.query(`DELETE FROM school_events WHERE id=? AND school_id=?`, [req.params.eid, req.user.school_id])
  if (!u.affectedRows) return res.status(404).json({ message: 'Event not found' })
  res.json({ message: 'Deleted' })
}))

/* ───────── school side: parent logins (admin / principal / chairman) ───────── */
const PW_CHARS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'
function genPassword() {
  for (;;) {
    let p = ''; for (let i = 0; i < 8; i++) p += PW_CHARS[crypto.randomInt(PW_CHARS.length)]
    if (/[A-Za-z]/.test(p) && /\d/.test(p)) return p
  }
}
router.get('/admin/parents', protect, needAdmin, wrap(async (req, res) => {
  const q = String(req.query.search || '').trim()
  const params = [req.user.school_id]; let where = ''
  if (q) { where = ' AND (s.parent_phone LIKE ? OR s.parent_name LIKE ? OR s.name LIKE ?)'; params.push(`%${q}%`, `%${q}%`, `%${q}%`) }
  const [rows] = await pool.query(
    `SELECT s.parent_phone AS phone, MAX(s.parent_name) AS parent_name,
            GROUP_CONCAT(CONCAT(s.name, ' (', s.class, IFNULL(CONCAT('-', s.section), ''), ')') SEPARATOR ', ') AS children,
            COUNT(*) AS child_count, MAX(pc.phone IS NOT NULL) AS has_password, MAX(pc.updated_at) AS password_updated
       FROM students s LEFT JOIN parent_credentials pc ON pc.phone COLLATE utf8mb4_unicode_ci = s.parent_phone COLLATE utf8mb4_unicode_ci
      WHERE s.school_id=? AND s.status='Active' AND s.parent_phone IS NOT NULL AND s.parent_phone<>'' ${where}
      GROUP BY s.parent_phone ORDER BY parent_name LIMIT 200`, params)
  res.json({ parents: rows.map((r) => ({ ...r, has_password: !!Number(r.has_password) })) })
}))
// a parent login belongs to the PHONE, so a school may only manage it when no other school also has students on that number
async function schoolHasPhone(schoolId, phone, res) {
  const [[r]] = await pool.query(`SELECT SUM(school_id=?) AS mine, SUM(school_id<>?) AS other FROM students WHERE parent_phone=? AND status='Active'`, [schoolId, schoolId, phone])
  if (!r || !Number(r.mine)) { res.status(404).json({ message: 'No parent with this number in your school' }); return false }
  if (Number(r.other)) { res.status(409).json({ message: 'This mobile number is also registered with another school, so its password cannot be managed from here. The parent can log in with OTP.' }); return false }
  return true
}
router.post('/admin/parents/:phone/password', protect, needAdmin, wrap(async (req, res) => {
  const phone = cleanPhone(req.params.phone)
  if (!validPhone(phone) || !(await schoolHasPhone(req.user.school_id, phone, res))) { if (!res.headersSent) res.status(404).json({ message: 'No parent with this number in your school' }); return }
  const given = req.body?.password ? String(req.body.password) : ''
  if (given && !pwOk(given)) return res.status(400).json({ message: 'Password must be 8–64 characters with at least one letter and one number.' })
  const password = given || genPassword()
  await pool.query(
    `INSERT INTO parent_credentials (phone, password_hash) VALUES (?,?) ON DUPLICATE KEY UPDATE password_hash=VALUES(password_hash), failed_count=0, locked_until=NULL`,
    [phone, await bcrypt.hash(password, 10)])
  res.json({ phone, password, generated: !given })
}))
router.delete('/admin/parents/:phone/password', protect, needAdmin, wrap(async (req, res) => {
  const phone = cleanPhone(req.params.phone)
  if (!(await schoolHasPhone(req.user.school_id, phone, res))) return
  await pool.query(`DELETE FROM parent_credentials WHERE phone=?`, [phone])
  res.json({ message: 'Password removed. The parent can still log in with OTP.' })
}))

/* ───────── notices ───────── */
router.get('/notices', wrap(async (req, res) => {
  const kids = await myChildren(req.parent)
  let list = await D.noticesFor(req.parent, kids, { limit: 100 })
  const f = String(req.query.filter || 'all')
  if (['circular', 'holiday', 'update'].includes(f)) list = list.filter((n) => n.category === f)
  res.json({ notices: list, unread: list.filter((n) => !n.is_read).length })
}))
router.post('/notices/read', wrap(async (req, res) => {
  const kids = await myChildren(req.parent)
  const visible = await D.noticesFor(req.parent, kids, { limit: 200 })
  const ids = req.body?.all ? visible.map((n) => n.id) : (Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((id) => visible.some((n) => n.id === id)) : [])
  for (const id of ids) await pool.query(`INSERT IGNORE INTO notice_reads (announcement_id, parent_phone) VALUES (?,?)`, [id, req.parent.phone])
  res.json({ marked: ids.length })
}))

/* ───────── notifications inbox (new shape; old /notifications routes untouched) ───────── */
router.get('/inbox', wrap(async (req, res) => {
  const f = String(req.query.filter || 'all')
  const params = [req.parent.school_id, req.parent.phone]
  let extra = ''
  if (NOTIF_GROUPS[f]) { extra = ` AND type IN (${NOTIF_GROUPS[f].map(() => '?').join(',')})`; params.push(...NOTIF_GROUPS[f]) }
  else if (f === 'updates') { extra = ` AND (type IS NULL OR type NOT IN (${ALL_KNOWN.map(() => '?').join(',')}))`; params.push(...ALL_KNOWN) }
  const [rows] = await pool.query(
    `SELECT id, student_id, type, title, body, link, is_read, created_at FROM notifications WHERE school_id=? AND parent_phone=?${extra} ORDER BY id DESC LIMIT 100`, params)
  const [[u]] = await pool.query(`SELECT COUNT(*) AS c FROM notifications WHERE school_id=? AND parent_phone=? AND is_read=0`, [req.parent.school_id, req.parent.phone])
  const group = (t) => (NOTIF_GROUPS.messages.includes(t) ? 'messages' : NOTIF_GROUPS.events.includes(t) ? 'events' : NOTIF_GROUPS.alerts.includes(t) ? 'alerts' : 'updates')
  res.json({ items: rows.map((r) => ({ ...r, group: group(r.type) })), unread: Number(u.c) })
}))
router.post('/inbox/read', parentAuth, wrap(async (req, res) => {
  if (req.body?.all) await pool.query(`UPDATE notifications SET is_read=1 WHERE school_id=? AND parent_phone=?`, [req.parent.school_id, req.parent.phone])
  else {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean)
    if (ids.length) await pool.query(`UPDATE notifications SET is_read=1 WHERE school_id=? AND parent_phone=? AND id IN (${ids.map(() => '?').join(',')})`, [req.parent.school_id, req.parent.phone, ...ids])
  }
  res.json({ message: 'ok' })
}))

/* ───────── academics / fees / downloads / messages live in their own files ───────── */
router.use(require('./parentAcademics'))
router.use(require('./parentMessages'))

module.exports = router