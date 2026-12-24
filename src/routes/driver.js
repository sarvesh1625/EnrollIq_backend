/**
 * EnrollIQ — Enroll Route (driver + attendant app) API
 * Save as: backend/src/routes/driver.js   (replaces the old file; mounted at /api/driver — no server.js change)
 *
 * Login: mobile number OR username + password (no OTP). Password is ALWAYS required (set by the school admin).
 * Roles: 'driver' (can start/end trips, share GPS) and 'attendant' (scan / verify / hand over students).
 */
const router = require('express').Router()
const { pool } = require('../db/pool')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const crypto = require('crypto')
const { protect } = require('../middleware/auth')

let multer = null
try { multer = require('multer') } catch { /* optional: photo upload */ }
const upload = multer ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024 } }) : null

/* ───────────────────────── helpers ───────────────────────── */
const MAX_FAILS = 5, LOCK_MIN = 15
const ipHits = new Map()
const ipOk = (ip) => { const now = Date.now(); const a = (ipHits.get(ip) || []).filter((t) => now - t < 10 * 60e3); if (a.length >= 30) { ipHits.set(ip, a); return false } a.push(now); ipHits.set(ip, a); return true }
const pinFails = new Map()                                // `${driver}:${student}` → [timestamps]
const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10)
const cls = (s) => [s.class, s.section].filter(Boolean).join('-')
const hhmm = (t) => (t ? String(t).slice(0, 5) : null)
const fmtTime = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
const isDriverRole = (d) => d.role !== 'attendant'

async function notifyAdmins(schoolId, payload) {
  try {
    const { pushToUsers } = require('../services/push')
    const [rows] = await pool.query(`SELECT id FROM users WHERE school_id=? AND role IN ('admin','principal','chairman') AND (is_active IS NULL OR is_active<>0)`, [schoolId]).catch(() => pool.query(`SELECT id FROM users WHERE school_id=? AND role IN ('admin','principal','chairman')`, [schoolId]))
    if (rows.length) pushToUsers('staff', rows.map((r) => r.id), payload)
  } catch (e) { console.error('[driver] notifyAdmins:', e.message) }
}

function haversineKm(a, b, c, d) {
  const R = 6371, r = (x) => (x * Math.PI) / 180
  const dLat = r(c - a), dLon = r(d - b)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/* ───────────────────────── auth ───────────────────────── */
async function driverAuth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1]
  if (!token) return res.status(401).json({ message: 'Not authenticated' })
  let decoded
  try { decoded = jwt.verify(token, process.env.JWT_SECRET) } catch { return res.status(401).json({ message: 'Session expired. Please login again.' }) }
  if (decoded.type !== 'driver') return res.status(403).json({ message: 'Driver access only' })
  try {
    // always read the live row: admin may have changed the bus, role, or disabled the account since login
    const [[d]] = await pool.execute(
      `SELECT d.id, d.name, d.phone, d.username, d.role, d.status, d.school_id, d.bus_id, b.bus_number, b.plate_number, s.name AS school_name
       FROM drivers d LEFT JOIN buses b ON b.id=d.bus_id JOIN schools s ON s.id=d.school_id WHERE d.id=?`, [decoded.id])
    if (!d || d.status !== 'Active') return res.status(401).json({ message: 'Your account is inactive. Contact the school admin.' })
    req.driver = { ...d, role: d.role || 'driver' }
    next()
  } catch (e) { next(e) }
}
const driverOnly = (req, res, next) => isDriverRole(req.driver) ? next() : res.status(403).json({ message: 'Only the driver can do this.' })
const needBus = (req, res, next) => req.driver.bus_id ? next() : res.status(400).json({ message: 'No bus is assigned to you yet. Contact the school admin.' })

const driverInfo = (d, bus) => ({
  id: d.id, name: d.name, phone: d.phone, username: d.username || null, role: d.role || 'driver',
  school_id: d.school_id, school_name: d.school_name, bus_id: d.bus_id, bus_number: d.bus_number || null,
  plate_number: bus?.plate_number ?? d.plate_number ?? null, capacity: bus?.capacity ?? d.capacity ?? null,
})

// POST /api/driver/login  { identifier | phone | username, password, remember }
router.post('/login', async (req, res, next) => {
  try {
    if (!ipOk(req.ip)) return res.status(429).json({ message: 'Too many attempts. Please wait a few minutes.' })
    const raw = String(req.body.identifier ?? req.body.phone ?? req.body.username ?? '').trim()
    const password = String(req.body.password ?? '')
    if (!raw || !password) return res.status(400).json({ message: 'Enter your mobile number or username and your password.' })
    const digits = raw.replace(/[\s\-+]/g, '')
    const byPhone = /^\d{10,13}$/.test(digits)
    const BAD = 'Incorrect mobile number / username or password.'

    const [cands] = await pool.execute(
      `SELECT d.*, b.bus_number, b.plate_number, b.capacity, s.name AS school_name,
              (d.locked_until IS NOT NULL AND d.locked_until > NOW()) AS is_locked,
              GREATEST(CEIL(TIMESTAMPDIFF(SECOND, NOW(), d.locked_until)/60), 1) AS lock_min
       FROM drivers d LEFT JOIN buses b ON b.id=d.bus_id JOIN schools s ON s.id=d.school_id
       WHERE ${byPhone ? 'd.phone = ?' : 'LOWER(d.username) = ?'}`,
      [byPhone ? last10(digits) : raw.toLowerCase()])

    const log = (id, ok) => pool.execute(`INSERT INTO driver_login_log (driver_id, identifier, ok, ip) VALUES (?,?,?,?)`, [id, raw.slice(0, 60), ok ? 1 : 0, String(req.ip).slice(0, 64)]).catch(() => {})
    if (!cands.length) { await bcrypt.compare(password, '$2a$10$7EqJtq98hPqEX7fNZaFWoOa8ZkYkQ0h7q9uPqG4oQh8bE1x3S1yQa'); log(null, false); return res.status(401).json({ message: BAD }) }

    let driver = null, lockedMin = 0, noPassword = false
    for (const c of cands) {
      if (Number(c.is_locked)) { lockedMin = Math.max(lockedMin, Number(c.lock_min)); continue }
      if (!c.password_hash) { noPassword = true; continue }
      if (await bcrypt.compare(password, c.password_hash)) { driver = c; break }
    }
    if (!driver) {
      if (lockedMin) return res.status(423).json({ message: `Too many wrong attempts. Try again in ${lockedMin} minute${lockedMin > 1 ? 's' : ''}.` })
      if (noPassword && cands.length === 1) return res.status(403).json({ message: 'No password is set for your account yet. Ask your school admin to set one.' })
      // count the failure against the matched account(s)
      for (const c of cands) {
        if (!c.password_hash) continue
        await pool.execute(`UPDATE drivers SET failed_attempts=failed_attempts+1,
          locked_until = IF(failed_attempts+1 >= ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), locked_until),
          failed_attempts = IF(failed_attempts+1 >= ?, 0, failed_attempts+1) WHERE id=?`, [MAX_FAILS, LOCK_MIN, MAX_FAILS, c.id])
        log(c.id, false)
      }
      return res.status(401).json({ message: BAD })
    }
    if (driver.status !== 'Active') { log(driver.id, false); return res.status(403).json({ message: 'Your account is inactive. Contact the school admin.' }) }

    await pool.execute(`UPDATE drivers SET failed_attempts=0, locked_until=NULL, last_login=NOW() WHERE id=?`, [driver.id])
    log(driver.id, true)
    const role = driver.role || 'driver'
    const token = jwt.sign(
      { id: driver.id, name: driver.name, phone: driver.phone, school_id: driver.school_id, school_name: driver.school_name,
        bus_id: driver.bus_id, bus_number: driver.bus_number, role, type: 'driver' },
      process.env.JWT_SECRET, { expiresIn: req.body.remember ? '30d' : '24h' })
    res.json({ token, driver: driverInfo({ ...driver, role }, driver) })
  } catch (err) { next(err) }
})

/* ───────────────────────── OTP login (mobile number + 6-digit SMS code) ───────────────────────── */
const otpHmac = (phone, code) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`driver:${phone}:${code}`).digest('hex')
const otpHits = new Map()
const otpLimited = (key, max, windowMs) => {
  const now = Date.now(), a = (otpHits.get(key) || []).filter((t) => now - t < windowMs)
  a.push(now); otpHits.set(key, a)
  if (otpHits.size > 5000) for (const [k, v] of otpHits) if (!v.length || now - v[v.length - 1] > windowMs) otpHits.delete(k)
  return a.length > max
}
let otpReady = null
const ensureOtpTable = () => (otpReady ||= pool.query(`CREATE TABLE IF NOT EXISTS driver_otps (
  id INT AUTO_INCREMENT PRIMARY KEY, phone VARCHAR(15) NOT NULL, code_hash VARCHAR(100) NOT NULL, expires_at DATETIME NOT NULL,
  used TINYINT(1) NOT NULL DEFAULT 0, attempts INT NOT NULL DEFAULT 0, ip VARCHAR(60) NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_driver_otps_phone (phone, id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch((e) => { otpReady = null; throw e }))
const driversByPhone = async (phone) => {
  const [rows] = await pool.query(
    `SELECT d.*, b.bus_number, b.plate_number, b.capacity, s.name AS school_name
     FROM drivers d LEFT JOIN buses b ON b.id=d.bus_id JOIN schools s ON s.id=d.school_id
     WHERE d.status='Active' AND d.phone IS NOT NULL AND RIGHT(REGEXP_REPLACE(d.phone, '[^0-9]', ''), 10) = ?`, [phone])
  return rows
}

// POST /api/driver/otp/request { mobile }
router.post('/otp/request', async (req, res, next) => {
  try {
    const phone = last10(req.body?.mobile)
    if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ message: 'Enter a valid 10-digit mobile number.' })
    if (otpLimited('dro:' + req.ip, 20, 3600e3)) return res.status(429).json({ message: 'Too many requests. Try again later.' })
    await ensureOtpTable()
    const [[last]] = await pool.query(`SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age FROM driver_otps WHERE phone=? ORDER BY id DESC LIMIT 1`, [phone])
    if (last && last.age < 30) return res.status(429).json({ message: `Please wait ${30 - last.age}s before requesting another code.`, retry_after: 30 - last.age })
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM driver_otps WHERE phone=? AND created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)`, [phone])
    if (cnt.c >= 5) return res.status(429).json({ message: 'Too many codes requested for this number. Try again in an hour.' })
    const known = (await driversByPhone(phone)).length > 0
    const code = String(crypto.randomInt(100000, 1000000))
    await pool.query(`INSERT INTO driver_otps (phone, code_hash, expires_at, used, ip) VALUES (?,?, DATE_ADD(NOW(), INTERVAL 5 MINUTE), ?, ?)`, [phone, known ? otpHmac(phone, code) : 'none', known ? 0 : 1, String(req.ip).slice(0, 60)])
    if (known) {
      try { await require('../services/smsService').sendOtp(phone, code) }
      catch (e) { console.error('[driver otp] send failed:', e.message); return res.status(502).json({ message: 'Could not send the SMS right now. Please try again shortly.' }) }
    }
    // same answer whether or not the number is registered
    res.json({ message: 'If this number is registered with your school, a 6-digit code has been sent by SMS.', resend_in: 30, expires_in: 300 })
  } catch (e) { next(e) }
})

// POST /api/driver/otp/verify { mobile, code, remember }  → same payload as /login
router.post('/otp/verify', async (req, res, next) => {
  try {
    const phone = last10(req.body?.mobile), code = String(req.body?.code || '').replace(/\D/g, '')
    if (!/^[6-9]\d{9}$/.test(phone) || code.length !== 6) return res.status(400).json({ message: 'Enter the 6-digit code.' })
    if (otpLimited('drv:' + req.ip, 60, 3600e3)) return res.status(429).json({ message: 'Too many attempts. Try again later.' })
    await ensureOtpTable()
    const [[row]] = await pool.query(`SELECT * FROM driver_otps WHERE phone=? AND used=0 AND expires_at > NOW() ORDER BY id DESC LIMIT 1`, [phone])
    if (!row) return res.status(400).json({ message: 'Invalid or expired code. Request a new one.' })
    if (row.attempts >= 5) return res.status(400).json({ message: 'Too many wrong attempts. Request a new code.' })
    const a = Buffer.from(otpHmac(phone, code)), b = Buffer.from(row.code_hash)
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      await pool.query(`UPDATE driver_otps SET attempts=attempts+1 WHERE id=?`, [row.id])
      return res.status(400).json({ message: 'Incorrect code. Please check and try again.' })
    }
    const [done] = await pool.query(`UPDATE driver_otps SET used=1 WHERE id=? AND used=0`, [row.id])
    if (!done.affectedRows) return res.status(400).json({ message: 'Invalid or expired code. Request a new one.' })
    const found = await driversByPhone(phone)
    if (!found.length) return res.status(401).json({ message: 'This number is not linked to a driver account. Contact the school admin.' })
    if (found.length > 1) return res.status(409).json({ message: 'This mobile number is on more than one account. Please log in with your username and password.' })
    const driver = found[0], role = driver.role || 'driver'
    await pool.execute(`UPDATE drivers SET failed_attempts=0, locked_until=NULL, last_login=NOW() WHERE id=?`, [driver.id])
    pool.execute(`INSERT INTO driver_login_log (driver_id, identifier, ok, ip) VALUES (?,?,?,?)`, [driver.id, phone, 1, String(req.ip).slice(0, 64)]).catch(() => {})
    const token = jwt.sign(
      { id: driver.id, name: driver.name, phone: driver.phone, school_id: driver.school_id, school_name: driver.school_name, bus_id: driver.bus_id, bus_number: driver.bus_number, role, type: 'driver' },
      process.env.JWT_SECRET, { expiresIn: req.body.remember ? '30d' : '24h' })
    res.json({ token, driver: driverInfo({ ...driver, role }, driver) })
  } catch (e) { next(e) }
})


router.post('/change-password', driverAuth, async (req, res, next) => {
  try {
    const { current_password, new_password } = req.body
    if (!new_password || String(new_password).length < 6) return res.status(400).json({ message: 'New password must be at least 6 characters.' })
    const [[d]] = await pool.execute('SELECT password_hash FROM drivers WHERE id=?', [req.driver.id])
    if (!d?.password_hash || !(await bcrypt.compare(String(current_password || ''), d.password_hash))) return res.status(401).json({ message: 'Current password is incorrect.' })
    await pool.execute('UPDATE drivers SET password_hash=? WHERE id=?', [await bcrypt.hash(String(new_password), 10), req.driver.id])
    res.json({ message: 'Password changed.' })
  } catch (e) { next(e) }
})

/* ───────────────────────── shared lookups ───────────────────────── */
async function getRoute(d, tripType) {
  if (!d.bus_id) return null
  const [r] = await pool.execute(
    `SELECT * FROM transport_routes WHERE bus_id=? AND school_id=? AND status='Active'
     ORDER BY (route_type=?) DESC, (route_type='Both') DESC, id LIMIT 1`, [d.bus_id, d.school_id, tripType || 'Pickup'])
  return r[0] || null
}
async function getStops(routeId, tripType) {
  if (!routeId) return []
  const [stops] = await pool.execute(
    `SELECT rs.id, rs.stop_name AS name, rs.stop_order AS ord, rs.latitude, rs.longitude, rs.pickup_time,
            (SELECT COUNT(*) FROM student_transport st WHERE st.stop_id=rs.id AND st.status='Active') AS students
     FROM route_stops rs WHERE rs.route_id=? ORDER BY rs.stop_order ${tripType === 'Drop' ? 'DESC' : 'ASC'}, rs.id`, [routeId])
  return stops.map((s, i) => ({ id: s.id, name: s.name, order: i + 1, latitude: s.latitude != null ? Number(s.latitude) : null,
    longitude: s.longitude != null ? Number(s.longitude) : null, time: hhmm(s.pickup_time), students: Number(s.students) }))
}
async function activeTrip(d) {
  if (!d.bus_id) return null
  const [t] = await pool.execute(
    `SELECT t.*, r.route_name, TIMESTAMPDIFF(MINUTE, t.started_at, NOW()) AS mins_running FROM driver_trips t
     LEFT JOIN transport_routes r ON r.id=t.route_id WHERE t.bus_id=? AND t.status='Active' ORDER BY t.id DESC LIMIT 1`, [d.bus_id])
  return t[0] || null
}
async function counts(d, tripType) {
  const [[a]] = await pool.execute(`SELECT COUNT(*) c FROM student_transport WHERE bus_id=? AND school_id=? AND status='Active'`, [d.bus_id, d.school_id])
  const [rows] = await pool.execute(
    `SELECT status, COUNT(DISTINCT student_id) c FROM transport_attendance
     WHERE bus_id=? AND school_id=? AND trip_type=? AND DATE(scanned_at)=CURDATE() GROUP BY status`, [d.bus_id, d.school_id, tripType])
  const m = {}; rows.forEach((r) => { m[r.status] = Number(r.c) })
  const done = tripType === 'Drop' ? (m.Dropped || 0) : (m.Boarded || 0)
  const absent = m.Absent || 0
  return { assigned: Number(a.c), done, boarded: m.Boarded || 0, dropped: m.Dropped || 0, absent, pending: Math.max(Number(a.c) - done - absent, 0) }
}
const startTimeFor = (t) => t && fmtTime(t.started_at)

/* ───────────────────────── me / home ───────────────────────── */
router.get('/me', driverAuth, async (req, res, next) => {
  try {
    const [[b]] = req.driver.bus_id ? await pool.execute('SELECT plate_number, capacity FROM buses WHERE id=?', [req.driver.bus_id]) : [[null]]
    const [[d]] = await pool.execute('SELECT license_no, last_login FROM drivers WHERE id=?', [req.driver.id])
    res.json({ ...driverInfo(req.driver, b), license_no: d?.license_no || null, last_login: d?.last_login || null })
  } catch (e) { next(e) }
})

router.get('/home', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver
    const trip = await activeTrip(d)
    const tripType = trip?.trip_type || (req.query.trip_type === 'Drop' ? 'Drop' : 'Pickup')
    if (!d.bus_id) return res.json({ driver: driverInfo(d), bus: null, trip: null, counts: { assigned: 0, done: 0, pending: 0, absent: 0 }, next_stop: null, alerts: [], routes_today: [] })
    const route = trip ? { id: trip.route_id, route_name: trip.route_name } : await getRoute(d, tripType)
    const stops = await getStops(route?.id, tripType)
    const c = await counts(d, tripType)

    let next_stop = null
    if (stops.length) {
      const idx = trip ? Math.min(trip.current_stop_order, stops.length - 1) : 0
      const s = stops[idx]
      let eta_min = null
      if (trip && s.latitude != null) {
        const [[loc]] = await pool.execute('SELECT latitude, longitude, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age FROM bus_locations WHERE bus_id=?', [d.bus_id])
        if (loc && loc.latitude != null && Number(loc.age) < 120) eta_min = Math.max(1, Math.round((haversineKm(Number(loc.latitude), Number(loc.longitude), s.latitude, s.longitude) / 25) * 60))
      }
      next_stop = { ...s, index: idx + 1, total: stops.length, eta_min, lat: s.latitude, lng: s.longitude }
    }

    const alerts = []
    if (trip && c.pending > 0) alerts.push({ kind: 'unresolved', title: tripType === 'Drop' ? 'Unresolved Drop-off' : 'Unresolved Boarding', text: `${c.pending} student${c.pending > 1 ? 's' : ''} not yet ${tripType === 'Drop' ? 'dropped' : 'marked'}`, action: 'roster' })
    if (trip && tripType === 'Drop' && next_stop && next_stop.students > 0) alerts.push({ kind: 'handover', title: 'Guardian Handover Pending', text: `${next_stop.students} student${next_stop.students > 1 ? 's' : ''} at next stop (${next_stop.name})`, action: 'roster' })

    const [[gps]] = await pool.execute('SELECT TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age FROM bus_locations WHERE bus_id=?', [d.bus_id]).catch(() => [[null]])
    const [[unread]] = await pool.execute(`SELECT COUNT(*) c FROM route_change_requests WHERE driver_id=? AND status<>'Pending' AND decided_at > DATE_SUB(NOW(), INTERVAL 2 DAY)`, [d.id])
    res.json({
      driver: driverInfo(d), bus: { id: d.bus_id, number: d.bus_number, plate: d.plate_number },
      trip: trip ? { id: trip.id, type: trip.trip_type, route_name: trip.route_name, started_at_label: startTimeFor(trip), mins_running: Number(trip.mins_running) } : null,
      trip_type: tripType, route: route ? { id: route.id, name: route.route_name } : null,
      counts: c, next_stop, stops_done: trip ? trip.current_stop_order : 0, alerts, gps_age_sec: gps ? Number(gps.age) : null, notifications: Number(unread.c) + alerts.length,
    })
  } catch (e) { next(e) }
})

/* legacy shape kept, plus stops */
router.get('/route', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver
    if (!d.bus_id) return res.json({ route: null, stops: [], students: [], today_scans: [] })
    const tripType = req.query.trip_type === 'Drop' ? 'Drop' : 'Pickup'
    const trip = await activeTrip(d)
    const route = await getRoute(d, trip?.trip_type || tripType)
    const stops = await getStops(route?.id, trip?.trip_type || tripType)
    const [students] = await pool.execute(
      `SELECT st.student_id, s.name AS student_name, s.class, s.section, s.roll_number, s.parent_name, s.parent_phone, rs.stop_name
       FROM student_transport st JOIN students s ON s.id=st.student_id LEFT JOIN route_stops rs ON rs.id=st.stop_id
       WHERE st.bus_id=? AND st.school_id=? AND st.status='Active' ORDER BY s.name`, [d.bus_id, d.school_id])
    const [today] = await pool.execute(
      `SELECT ta.*, s.name AS student_name, s.class FROM transport_attendance ta JOIN students s ON s.id=ta.student_id
       WHERE ta.bus_id=? AND ta.school_id=? AND DATE(ta.scanned_at)=CURDATE() ORDER BY ta.scanned_at DESC`, [d.bus_id, d.school_id])
    // planned start / end for the "Route Setup" screen
    res.json({ route: route ? { id: route.id, name: route.route_name, type: route.route_type, start_time: hhmm(route.start_time), end_time: hhmm(route.end_time), bus_number: d.bus_number } : null,
      trip: trip ? { id: trip.id, type: trip.trip_type, current_stop_order: trip.current_stop_order } : null, stops, students, today_scans: today })
  } catch (e) { next(e) }
})

/* ───────────────────────── roster / lookup ───────────────────────── */
async function studentRows(d, tripType) {
  const [rows] = await pool.execute(
    `SELECT st.student_id, st.qr_code, st.stop_id, s.name, s.class, s.section, s.roll_number, s.parent_name, s.parent_phone,
            rs.stop_name, rs.stop_order,
            (SELECT ta.status FROM transport_attendance ta WHERE ta.student_id=st.student_id AND ta.bus_id=? AND ta.trip_type=? AND DATE(ta.scanned_at)=CURDATE() ORDER BY ta.id DESC LIMIT 1) AS today_status,
            (SELECT ta.scanned_at FROM transport_attendance ta WHERE ta.student_id=st.student_id AND ta.bus_id=? AND ta.trip_type=? AND DATE(ta.scanned_at)=CURDATE() ORDER BY ta.id DESC LIMIT 1) AS today_at
     FROM student_transport st JOIN students s ON s.id=st.student_id LEFT JOIN route_stops rs ON rs.id=st.stop_id
     WHERE st.bus_id=? AND st.school_id=? AND st.status='Active'
     ORDER BY ${tripType === 'Drop' ? 'rs.stop_order DESC' : 'rs.stop_order ASC'}, s.name`,
    [d.bus_id, tripType, d.bus_id, tripType, d.bus_id, d.school_id])
  return rows
}
const publicStatus = (r) => r.today_status === 'Boarded' || r.today_status === 'Dropped' || r.today_status === 'Absent' ? r.today_status : 'Pending'

router.get('/students', driverAuth, needBus, async (req, res, next) => {
  try {
    const d = req.driver
    const trip = await activeTrip(d)
    const tripType = trip?.trip_type || (req.query.trip_type === 'Drop' ? 'Drop' : 'Pickup')
    const route = trip ? { id: trip.route_id } : await getRoute(d, tripType)
    const stops = await getStops(route?.id, tripType)
    const stopNo = new Map(stops.map((s) => [s.id, s.order]))
    let list = (await studentRows(d, tripType)).map((r) => ({
      student_id: r.student_id, name: r.name, class: cls(r), roll_number: r.roll_number, stop_name: r.stop_name || null,
      stop_no: stopNo.get(r.stop_id) || null, stop_total: stops.length || null, status: publicStatus(r),
      time: r.today_at ? fmtTime(r.today_at) : null, parent_name: r.parent_name, parent_phone: r.parent_phone,
    }))
    const all = list.length
    const tally = { all, boarded: 0, pending: 0, absent: 0, dropped: 0 }
    list.forEach((s) => { tally[s.status.toLowerCase()]++ })
    const filter = String(req.query.filter || 'all').toLowerCase()
    if (filter === 'boarded') list = list.filter((s) => s.status === 'Boarded' || s.status === 'Dropped')
    else if (filter === 'pending') list = list.filter((s) => s.status === 'Pending')
    else if (filter === 'absent') list = list.filter((s) => s.status === 'Absent')
    else if (filter === 'recent') list = list.filter((s) => s.time)
    const q = String(req.query.q || '').trim().toLowerCase()
    if (q) list = list.filter((s) => s.name.toLowerCase().includes(q) || String(s.roll_number || '').toLowerCase().includes(q))
    res.json({ trip_type: tripType, tally, students: list })
  } catch (e) { next(e) }
})

async function findStudent(d, { qr_code, rfid_tag, student_id }) {
  let where, val
  if (qr_code) { where = 'st.qr_code=?'; val = String(qr_code).trim() }
  else if (rfid_tag) { where = 'st.rfid_tag=?'; val = String(rfid_tag).trim() }
  else if (student_id) { where = 'st.student_id=?'; val = Number(student_id) }
  else return null
  // school-scoped: a QR from another school can never be used here
  const [rows] = await pool.execute(
    `SELECT st.*, s.name, s.class, s.section, s.roll_number, s.parent_name, s.parent_phone, s.area, rs.stop_name, r.route_name
     FROM student_transport st JOIN students s ON s.id=st.student_id
     LEFT JOIN route_stops rs ON rs.id=st.stop_id LEFT JOIN transport_routes r ON r.id=st.route_id
     WHERE ${where} AND st.school_id=? AND st.status='Active' LIMIT 1`, [val, d.school_id])
  return rows[0] || null
}
const studentCard = (st) => ({
  student_id: st.student_id, name: st.name, class: cls(st), roll_number: st.roll_number, student_code: `ER${String(st.student_id).padStart(5, '0')}`,
  route_name: st.route_name || null, pickup_stop: st.stop_name || null, area: st.area || null,
  guardian: { name: st.guardian_name || st.parent_name || null, relation: st.guardian_relation || 'Parent', phone: st.guardian_phone || st.parent_phone || null },
  pin_required: !!st.guardian_pin,
})

// POST /lookup — shows the verification card, records nothing
router.post('/lookup', driverAuth, needBus, async (req, res, next) => {
  try {
    const d = req.driver
    const st = await findStudent(d, req.body)
    if (!st) return res.status(404).json({ message: 'Student not found. Invalid QR / ID for your school.' })
    const tripType = req.body.trip_type === 'Drop' ? 'Drop' : 'Pickup'
    const [[prev]] = await pool.execute(
      `SELECT status, scanned_at FROM transport_attendance WHERE student_id=? AND trip_type=? AND DATE(scanned_at)=CURDATE() ORDER BY id DESC LIMIT 1`, [st.student_id, tripType])
    const onThisBus = Number(st.bus_id) === Number(d.bus_id)
    let eligible = onThisBus, reason = null
    if (!onThisBus) reason = 'This student is assigned to a different bus.'
    else if (prev && prev.status === (tripType === 'Drop' ? 'Dropped' : 'Boarded')) { eligible = false; reason = `Already ${tripType === 'Drop' ? 'dropped off' : 'boarded'} today at ${fmtTime(prev.scanned_at)}.` }
    res.json({ student: studentCard(st), eligible, reason, off_bus: !onThisBus, already: prev?.status || null, trip_type: tripType })
  } catch (e) { next(e) }
})

/* ───────────────────────── attendance core ───────────────────────── */
function whenSql(atMs) {
  const sec = atMs ? Math.min(Math.max(Math.round((Date.now() - Number(atMs)) / 1000), 0), 86400) : 0
  return sec
}

async function waNotify(d, st, tripType, attId) {
  try {
    if (!st.parent_phone) return
    const time = fmtTime(new Date())
    const action = tripType === 'Pickup' ? 'boarded' : 'been dropped off from'
    const message = `🚌 *Transport Update*\n\n*${st.name}* has ${action} *${d.bus_number || 'the bus'}* at *${time}*.\n\n${tripType === 'Pickup' ? '📍 Your child is on the way to school.' : '🏠 Your child has been dropped off safely.'}\n\n— ${d.school_name} Transport`
    const whatsapp = require('../services/whatsapp')
    const wa = await whatsapp.sendText(st.parent_phone, message)
    await pool.execute(`INSERT INTO transport_notifications (school_id, student_id, attendance_id, parent_phone, message, channel, status) VALUES (?,?,?,?,?,'WhatsApp',?)`,
      [d.school_id, st.student_id, attId, st.parent_phone, message, wa?.success ? 'Sent' : 'Failed'])
    if (wa?.success) await pool.execute('UPDATE transport_attendance SET notified=1 WHERE id=?', [attId])
  } catch { /* best effort */ }
}

/** Mark boarded / dropped. Idempotent on client_id (offline retries). Returns {status, body}. */
async function recordMove(d, body, kind /* 'board' | 'drop' */) {
  const tripType = kind === 'drop' ? 'Drop' : (body.trip_type === 'Drop' ? 'Drop' : 'Pickup')
  const status = tripType === 'Drop' ? 'Dropped' : 'Boarded'
  const clientId = body.client_id ? String(body.client_id).slice(0, 48) : null
  if (clientId) {
    const [[dup]] = await pool.execute('SELECT id FROM transport_attendance WHERE client_id=?', [clientId])
    if (dup) return { status: 200, body: { success: true, duplicate: true, trip_type: tripType } }
  }
  const st = await findStudent(d, body)
  if (!st) return { status: 404, body: { message: 'Student not found for your school.' } }
  if (Number(st.bus_id) !== Number(d.bus_id) && !body.force) return { status: 409, body: { message: 'This student is assigned to a different bus.', off_bus: true } }

  // guardian PIN for drop-off
  let handover_type = null, handover_to = null
  if (kind === 'drop') {
    handover_type = body.guardian_type === 'Authorized Person' ? 'Authorized' : 'Parent'
    handover_to = String(body.guardian_name || (handover_type === 'Parent' ? (st.guardian_name || st.parent_name) : '') || '').slice(0, 80) || null
    if (st.guardian_pin) {
      const key = `${d.id}:${st.student_id}`, now = Date.now()
      const f = (pinFails.get(key) || []).filter((t) => now - t < 10 * 60e3)
      if (f.length >= 5) return { status: 429, body: { message: 'Too many wrong PINs. Call the guardian / school and try again in a few minutes.' } }
      if (!/^\d{4,8}$/.test(String(body.pin || '')) || String(body.pin) !== String(st.guardian_pin)) {
        f.push(now); pinFails.set(key, f)
        return { status: 401, body: { message: `Incorrect PIN. ${Math.max(5 - f.length, 0)} attempt${5 - f.length === 1 ? '' : 's'} left.`, wrong_pin: true } }
      }
      pinFails.delete(key)
    } else if (handover_type === 'Authorized' && !handover_to) {
      return { status: 400, body: { message: 'Enter the name of the person receiving the student.' } }
    }
  }

  const trip = await activeTrip(d)
  const [[prev]] = await pool.execute(
    `SELECT id, status FROM transport_attendance WHERE student_id=? AND trip_type=? AND DATE(scanned_at)=CURDATE() ORDER BY id DESC LIMIT 1`, [st.student_id, tripType])
  if (prev && prev.status === status) return { status: 409, body: { message: `${st.name} is already ${status.toLowerCase()} today.`, already_scanned: true } }

  // not on another bus already?
  const [other] = await pool.execute(
    `SELECT b.bus_number FROM transport_attendance ta JOIN buses b ON b.id=ta.bus_id
     WHERE ta.student_id=? AND DATE(ta.scanned_at)=CURDATE() AND ta.trip_type=? AND ta.status=? AND ta.bus_id<>? LIMIT 1`, [st.student_id, tripType, status, d.bus_id])
  if (other.length) return { status: 409, body: { message: `Already ${status.toLowerCase()} on ${other[0].bus_number} today.`, already_scanned: true } }

  const sec = whenSql(body.at)
  const lat = body.latitude ?? null, lng = body.longitude ?? null
  let attId
  const via = body.via === 'Manual' ? 'Manual' : (body.rfid_tag ? 'RFID' : 'QR')
  if (prev && prev.status === 'Absent') {           // was marked absent earlier, now actually here
    await pool.execute(`UPDATE transport_attendance SET status=?, reason=NULL, note=NULL, trip_id=?, stop_id=?, driver_id=?, handover_type=?, handover_to=?, scan_type=?, client_id=?, latitude=?, longitude=?, scanned_at=DATE_SUB(NOW(), INTERVAL ? SECOND) WHERE id=?`,
      [status, trip?.id || null, st.stop_id || null, d.id, handover_type, handover_to, via, clientId, lat, lng, sec, prev.id])
    attId = prev.id
  } else {
    const [ins] = await pool.execute(
      `INSERT INTO transport_attendance (school_id, student_id, bus_id, route_id, driver_id, trip_id, stop_id, scan_type, trip_type, status, handover_type, handover_to, client_id, latitude, longitude, scanned_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, DATE_SUB(NOW(), INTERVAL ? SECOND))`,
      [d.school_id, st.student_id, d.bus_id, st.route_id || trip?.route_id || null, d.id, trip?.id || null, st.stop_id || null, via, tripType, status, handover_type, handover_to, clientId, lat, lng, sec])
    attId = ins.insertId
  }
  if (!sec) waNotify(d, st, tripType, attId)
  const c = await counts(d, tripType)
  return { status: 201, body: { success: true, trip_type: tripType, time: fmtTime(new Date(Date.now() - sec * 1000)), bus_number: d.bus_number,
    student: { ...studentCard(st), pickup_stop: st.stop_name }, handed_over_to: handover_to, handover_type, counts: c, notified: false } }
}

router.post('/board', driverAuth, needBus, async (req, res, next) => { try { const r = await recordMove(req.driver, req.body, 'board'); res.status(r.status).json(r.body) } catch (e) { next(e) } })
router.post('/dropoff', driverAuth, needBus, async (req, res, next) => { try { const r = await recordMove(req.driver, req.body, 'drop'); res.status(r.status).json(r.body) } catch (e) { next(e) } })
// legacy one-step scan (kept so older app builds still work)
router.post('/scan', driverAuth, needBus, async (req, res, next) => {
  try {
    if (!req.body.qr_code && !req.body.rfid_tag) return res.status(400).json({ message: 'QR code or RFID tag required' })
    if (!req.body.trip_type) return res.status(400).json({ message: 'Trip type (Pickup/Drop) required' })
    const r = await recordMove(req.driver, req.body, req.body.trip_type === 'Drop' ? 'drop' : 'board'); res.status(r.status).json(r.body)
  } catch (e) { next(e) }
})

const REASONS = ['Absent (Informed)', 'Absent (Not Informed)', 'Leave / Personal Reason', 'Other']
async function recordNotBoarding(d, body) {
  const clientId = body.client_id ? String(body.client_id).slice(0, 48) : null
  if (clientId) { const [[dup]] = await pool.execute('SELECT id FROM transport_attendance WHERE client_id=?', [clientId]); if (dup) return { status: 200, body: { success: true, duplicate: true } } }
  const reason = REASONS.includes(body.reason) ? body.reason : null
  if (!reason) return { status: 400, body: { message: 'Choose a reason.' } }
  const st = await findStudent(d, { student_id: body.student_id })
  if (!st) return { status: 404, body: { message: 'Student not found for your school.' } }
  if (Number(st.bus_id) !== Number(d.bus_id)) return { status: 409, body: { message: 'This student is assigned to a different bus.', off_bus: true } }
  const tripType = body.trip_type === 'Drop' ? 'Drop' : 'Pickup'
  const [[prev]] = await pool.execute(`SELECT id, status FROM transport_attendance WHERE student_id=? AND trip_type=? AND DATE(scanned_at)=CURDATE() ORDER BY id DESC LIMIT 1`, [st.student_id, tripType])
  if (prev && (prev.status === 'Boarded' || prev.status === 'Dropped')) return { status: 409, body: { message: `${st.name} is already marked ${prev.status.toLowerCase()}.` } }
  const trip = await activeTrip(d); const sec = whenSql(body.at); const note = body.note ? String(body.note).slice(0, 255) : null
  if (prev) await pool.execute(`UPDATE transport_attendance SET reason=?, note=?, driver_id=?, client_id=COALESCE(?,client_id) WHERE id=?`, [reason, note, d.id, clientId, prev.id])
  else await pool.execute(
    `INSERT INTO transport_attendance (school_id, student_id, bus_id, route_id, driver_id, trip_id, stop_id, scan_type, trip_type, status, reason, note, client_id, scanned_at)
     VALUES (?,?,?,?,?,?,?,'Manual',?,'Absent',?,?,?, DATE_SUB(NOW(), INTERVAL ? SECOND))`,
    [d.school_id, st.student_id, d.bus_id, st.route_id || trip?.route_id || null, d.id, trip?.id || null, st.stop_id || null, tripType, reason, note, clientId, sec])
  return { status: 201, body: { success: true, student: { name: st.name }, reason, counts: await counts(d, tripType) } }
}
router.post('/not-boarding', driverAuth, needBus, async (req, res, next) => { try { const r = await recordNotBoarding(req.driver, req.body); res.status(r.status).json(r.body) } catch (e) { next(e) } })

/* ───────────────────────── trips ───────────────────────── */
const CHECKLIST = [
  ['fuel', 'Fuel Level', 'Check fuel is sufficient for the assigned route.'],
  ['tyres', 'Tires & Air Pressure', 'Inspect tire condition and confirm proper pressure.'],
  ['brakes', 'Brakes', 'Verify brake response and condition.'],
  ['lights', 'Lights & Indicators', 'Check headlights, taillights, brake lights, and turn signals.'],
  ['firstaid', 'First-Aid Kit', 'Ensure kit is available, complete, and within expiry.'],
  ['emergency', 'Emergency Equipment', 'Confirm fire extinguisher, warning triangle, and tool kit.'],
  ['roster', 'Student Roster Readiness', 'Verify the latest student roster is loaded and accessible.'],
  ['clean', 'Vehicle Cleanliness', 'Ensure the bus is clean and safe for student boarding.'],
]
router.get('/checklist', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver, tripType = req.query.trip_type === 'Drop' ? 'Drop' : 'Pickup'
    const route = await getRoute(d, tripType)
    const [[att]] = await pool.execute(`SELECT name FROM drivers WHERE bus_id=? AND school_id=? AND role='attendant' AND status='Active' LIMIT 1`, [d.bus_id || 0, d.school_id]).catch(() => [[null]])
    res.json({ trip_type: tripType, route: route ? { id: route.id, name: route.route_name } : null, bus_number: d.bus_number, driver: d.role === 'attendant' ? null : d.name, attendant: att?.name || null,
      items: CHECKLIST.map(([key, title, hint]) => ({ key, title, hint })) })
  } catch (e) { next(e) }
})

async function endBusTrips(d, tripId) {
  await pool.execute(`UPDATE driver_trips SET status='Completed', ended_at=NOW() WHERE bus_id=? AND status='Active' ${tripId ? 'AND id<>?' : ''}`, tripId ? [d.bus_id, tripId] : [d.bus_id])
}
router.post('/trip/start', driverAuth, driverOnly, needBus, async (req, res, next) => {
  try {
    const d = req.driver
    const tripType = req.body.trip_type === 'Drop' ? 'Drop' : 'Pickup'
    const items = req.body.items || {}
    const missing = CHECKLIST.filter(([k]) => !items[k]).map(([, t]) => t)
    if (missing.length) return res.status(400).json({ message: `Complete the checklist first: ${missing.join(', ')}.`, missing })
    const route = await getRoute(d, tripType)
    if (!route) return res.status(400).json({ message: 'No active route is set up for your bus. Contact the school admin.' })
    const [[a]] = await pool.execute(`SELECT COUNT(*) c FROM student_transport WHERE bus_id=? AND school_id=? AND status='Active'`, [d.bus_id, d.school_id])
    await endBusTrips(d, null)
    const [r] = await pool.execute(`INSERT INTO driver_trips (school_id, bus_id, route_id, driver_id, trip_type, total_students) VALUES (?,?,?,?,?,?)`, [d.school_id, d.bus_id, route.id, d.id, tripType, a.c])
    await pool.execute(`INSERT INTO pre_trip_checks (school_id, bus_id, driver_id, trip_id, trip_type, items, completed, total) VALUES (?,?,?,?,?,?,?,?)`,
      [d.school_id, d.bus_id, d.id, r.insertId, tripType, JSON.stringify(items), CHECKLIST.length, CHECKLIST.length])
    // make the bus "live" for parents + the admin map + ETA alerts
    await pool.execute(`INSERT INTO bus_locations (bus_id, trip_active, trip_type, driver_name) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE trip_active=1, trip_type=VALUES(trip_type), driver_name=VALUES(driver_name)`, [d.bus_id, 1, tripType, d.name]).catch((e) => console.error('[driver] bus_locations:', e.message))
    await pool.execute(`UPDATE driver_sessions SET status='Ended', logout_time=NOW() WHERE driver_id=? AND status='Active'`, [d.id]).catch(() => {})
    await pool.execute(`INSERT INTO driver_sessions (driver_id, bus_id, route_id, login_method, status) VALUES (?,?,?,'App','Active')`, [d.id, d.bus_id, route.id]).catch(() => {})
    res.status(201).json({ message: 'Trip started', trip: { id: r.insertId, type: tripType, route_name: route.route_name } })
  } catch (e) { next(e) }
})
router.get('/trip/active', driverAuth, async (req, res, next) => { try { res.json({ trip: await activeTrip(req.driver) }) } catch (e) { next(e) } })
router.post('/trip/advance', driverAuth, needBus, async (req, res, next) => {
  try {
    const trip = await activeTrip(req.driver); if (!trip) return res.status(400).json({ message: 'No active trip.' })
    const stops = await getStops(trip.route_id, trip.trip_type)
    const nextOrd = Math.min(trip.current_stop_order + 1, stops.length)
    await pool.execute('UPDATE driver_trips SET current_stop_order=? WHERE id=?', [nextOrd, trip.id])
    res.json({ current_stop_order: nextOrd, total: stops.length, finished: nextOrd >= stops.length })
  } catch (e) { next(e) }
})
router.get('/trip/reconcile', driverAuth, needBus, async (req, res, next) => {
  try {
    const d = req.driver, trip = await activeTrip(d)
    const tripType = trip?.trip_type || 'Pickup'
    const rows = await studentRows(d, tripType)
    const pending = rows.filter((r) => publicStatus(r) === 'Pending').map((r) => ({ student_id: r.student_id, name: r.name, class: cls(r), stop_name: r.stop_name }))
    const c = await counts(d, tripType)
    res.json({ trip: trip ? { id: trip.id, type: tripType, route_name: trip.route_name } : null, bus_number: d.bus_number, total: c.assigned, done: c.done, absent: c.absent, pending: pending.length, pending_students: pending,
      checklist: [{ text: 'All students accounted for', ok: pending.length === 0 }, { text: 'Attendance updated', ok: true }, { text: 'Trip marked as completed', ok: !trip }] })
  } catch (e) { next(e) }
})
async function finishTrip(d, force) {
  const trip = await activeTrip(d)
  if (!trip) return { status: 400, body: { message: 'No active trip.' } }
  const rows = await studentRows(d, trip.trip_type)
  const pending = rows.filter((r) => publicStatus(r) === 'Pending').length
  if (pending && !force) return { status: 409, body: { message: `${pending} student${pending > 1 ? 's are' : ' is'} still not accounted for.`, pending, needs_force: true } }
  await pool.execute(`UPDATE driver_trips SET status='Completed', ended_at=NOW(), reconciled=?, notes=? WHERE id=?`, [pending ? 0 : 1, pending ? `Ended with ${pending} unresolved` : null, trip.id])
  await pool.execute(`UPDATE bus_locations SET trip_active=0 WHERE bus_id=?`, [d.bus_id]).catch(() => {})
  await pool.execute(`UPDATE driver_sessions SET status='Ended', logout_time=NOW() WHERE bus_id=? AND status='Active'`, [d.bus_id]).catch(() => {})
  return { status: 200, body: { message: 'Trip completed.', trip_id: trip.id, unresolved: pending } }
}
router.post('/trip/end', driverAuth, driverOnly, needBus, async (req, res, next) => { try { const r = await finishTrip(req.driver, !!req.body.force); res.status(r.status).json(r.body) } catch (e) { next(e) } })
router.post('/end-route', driverAuth, driverOnly, needBus, async (req, res, next) => { try { const r = await finishTrip(req.driver, true); res.status(r.status).json(r.body) } catch (e) { next(e) } })

router.get('/trip/:id/summary', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver
    const [[t]] = await pool.execute(
      `SELECT t.*, r.route_name, DATE_FORMAT(t.started_at,'%d %b') AS day_label FROM driver_trips t LEFT JOIN transport_routes r ON r.id=t.route_id WHERE t.id=? AND t.school_id=? AND t.bus_id=?`, [req.params.id, d.school_id, d.bus_id || 0])
    if (!t) return res.status(404).json({ message: 'Trip not found' })
    const [[c]] = await pool.execute(`SELECT SUM(status IN ('Boarded','Dropped')) AS moved, SUM(status='Absent') AS absent FROM transport_attendance WHERE trip_id=?`, [t.id])
    const [[i]] = await pool.execute(`SELECT COUNT(*) c FROM driver_incidents WHERE trip_id=?`, [t.id])
    const [[gps]] = await pool.execute(`SELECT COUNT(*) c FROM bus_location_history WHERE bus_id=? AND recorded_at BETWEEN ? AND COALESCE(?, NOW())`, [t.bus_id, t.started_at, t.ended_at]).catch(() => [[{ c: 0 }]])
    const stops = await getStops(t.route_id, t.trip_type)
    res.json({ id: t.id, route_name: t.route_name, type: t.trip_type, status: t.status, start: fmtTime(t.started_at), end: t.ended_at ? fmtTime(t.ended_at) : null,
      total_stops: stops.length, total_students: t.total_students, moved: Number(c.moved || 0), absent: Number(c.absent || 0), incidents: Number(i.c), gps_points: Number(gps.c), reconciled: !!t.reconciled })
  } catch (e) { next(e) }
})
router.get('/trips', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver, f = String(req.query.type || 'all').toLowerCase()
    const where = f === 'morning' ? `AND t.trip_type='Pickup'` : f === 'afternoon' ? `AND t.trip_type='Drop'` : ''
    const [rows] = await pool.execute(
      `SELECT t.id, t.trip_type, t.status, DATE_FORMAT(t.started_at,'%a %d %b') AS day_label, DATE(t.started_at) AS day, r.route_name
       FROM driver_trips t LEFT JOIN transport_routes r ON r.id=t.route_id WHERE t.bus_id=? AND t.school_id=? ${where} ORDER BY t.id DESC LIMIT 60`, [d.bus_id || 0, d.school_id])
    res.json({ trips: rows.map((r) => ({ id: r.id, title: `${r.route_name || 'Route'} – ${r.trip_type === 'Drop' ? 'Afternoon' : 'Morning'}`, day_label: r.day_label, status: r.status, type: r.trip_type })) })
  } catch (e) { next(e) }
})

router.get('/schedule', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver
    const [routes] = await pool.execute(`SELECT * FROM transport_routes WHERE bus_id=? AND school_id=? AND status='Active' ORDER BY start_time`, [d.bus_id || 0, d.school_id])
    const [done] = await pool.execute(`SELECT trip_type, status, route_id FROM driver_trips WHERE bus_id=? AND DATE(started_at)=CURDATE()`, [d.bus_id || 0])
    const [[sch]] = await pool.execute('SELECT name FROM schools WHERE id=?', [d.school_id])
    const duties = []
    routes.forEach((r) => {
      if (r.route_type !== 'Drop') duties.push({ route_id: r.id, kind: 'Pickup', title: `${r.route_name} – Morning`, start: hhmm(r.start_time), end: hhmm(r.end_time) })
      if (r.route_type !== 'Pickup') duties.push({ route_id: r.id, kind: 'Drop', title: `${r.route_name} – Afternoon`, start: r.route_type === 'Drop' ? hhmm(r.start_time) : null, end: r.route_type === 'Drop' ? hhmm(r.end_time) : null })
    })
    const mins = (a, b) => { if (!a || !b) return 0; const [h1, m1] = a.split(':').map(Number), [h2, m2] = b.split(':').map(Number); return Math.max(h2 * 60 + m2 - (h1 * 60 + m1), 0) }
    const total = duties.reduce((s, x) => s + mins(x.start, x.end), 0)
    const todayDuties = duties.map((x) => {
      const t = done.find((y) => y.trip_type === x.kind)
      return { ...x, status: t ? (t.status === 'Active' ? 'In Progress' : 'Completed') : 'Upcoming' }
    })
    res.json({ bus_number: d.bus_number, school_name: sch?.name, total_routes: duties.length, total_minutes: total, today: todayDuties, daily: duties,
      note: 'Duties follow the routes assigned to your bus. Ask the school admin to change them.' })
  } catch (e) { next(e) }
})

/* ───────────────────────── vehicle / documents ───────────────────────── */
const validity = (dt) => {
  if (!dt) return { label: 'Not recorded', state: 'Unknown' }
  const days = Math.floor((new Date(dt) - new Date(new Date().toDateString())) / 86400000)
  const pretty = new Date(dt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  if (days < 0) return { label: `Expired ${pretty}`, state: 'Expired' }
  if (days <= 30) return { label: `Valid till ${pretty}`, state: 'Expiring' }
  return { label: `Valid till ${pretty}`, state: 'Active' }
}
router.get('/vehicle', driverAuth, needBus, async (req, res, next) => {
  try {
    const d = req.driver
    const [[b]] = await pool.execute('SELECT * FROM buses WHERE id=? AND school_id=?', [d.bus_id, d.school_id])
    const [crew] = await pool.execute(`SELECT id, name, phone, role FROM drivers WHERE bus_id=? AND school_id=? AND status='Active'`, [d.bus_id, d.school_id])
    const [docs] = await pool.execute(`SELECT id, doc_type, doc_name, expiry_date, file_url FROM bus_documents WHERE bus_id=? AND school_id=? ORDER BY doc_type`, [d.bus_id, d.school_id])
    const [[g]] = await pool.execute('SELECT TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age FROM bus_locations WHERE bus_id=?', [d.bus_id]).catch(() => [[null]])
    res.json({
      number: b.bus_number, plate: b.plate_number, bus_type: b.bus_type || 'School Bus', capacity: b.capacity, school_name: d.school_name,
      driver: crew.find((c) => c.role !== 'attendant') || null, attendant: crew.find((c) => c.role === 'attendant') || null,
      status: [
        { key: 'fitness', title: 'Fitness Validity', ...validity(b.fitness_valid_till) },
        { key: 'insurance', title: 'Insurance', ...validity(b.insurance_valid_till) },
        { key: 'gps', title: 'GPS Status', label: g && Number(g.age) < 120 ? 'Live Tracking Enabled' : 'No recent signal', state: g && Number(g.age) < 120 ? 'Active' : 'Unknown' },
        { key: 'kit', title: 'Emergency Kit', label: b.has_emergency_kit ? 'Available & Verified' : 'Not available', state: b.has_emergency_kit ? 'Active' : 'Expired' },
        { key: 'aid', title: 'First Aid', label: b.has_first_aid ? 'Available & Verified' : 'Not available', state: b.has_first_aid ? 'Active' : 'Expired' },
        { key: 'docs', title: 'Document Access', label: docs.length ? `${docs.length} document${docs.length > 1 ? 's' : ''} available` : 'No documents uploaded', state: docs.length ? 'Active' : 'Unknown' },
      ],
      documents: docs,
    })
  } catch (e) { next(e) }
})
router.get('/contacts', driverAuth, async (req, res, next) => {
  try {
    const [[s]] = await pool.execute('SELECT name, phone FROM schools WHERE id=?', [req.driver.school_id])
    const [crew] = await pool.execute(`SELECT name, phone, role FROM drivers WHERE bus_id=? AND school_id=? AND status='Active' AND id<>?`, [req.driver.bus_id || 0, req.driver.school_id, req.driver.id])
    res.json({ contacts: [{ label: 'School Admin', hint: 'Contact for immediate assistance.', phone: s?.phone || null }, ...crew.map((c) => ({ label: c.role === 'attendant' ? 'Bus Attendant' : 'Bus Driver', hint: c.name, phone: c.phone }))] })
  } catch (e) { next(e) }
})

/* ───────────────────────── requests / incidents ───────────────────────── */
const CHANGE_TYPES = ['Temporary Diversion', 'Stop Added', 'Stop Removed', 'Time Change', 'Other']
router.post('/route-change', driverAuth, driverOnly, needBus, async (req, res, next) => {
  try {
    const d = req.driver, b = req.body
    if (!CHANGE_TYPES.includes(b.change_type)) return res.status(400).json({ message: 'Choose a change type.' })
    if (!String(b.reason || '').trim()) return res.status(400).json({ message: 'Please give a reason.' })
    const trip = await activeTrip(d)
    const [r] = await pool.execute(
      `INSERT INTO route_change_requests (school_id, bus_id, route_id, driver_id, change_type, current_stop, requested_stop, reason, est_delay_min) VALUES (?,?,?,?,?,?,?,?,?)`,
      [d.school_id, d.bus_id, trip?.route_id || null, d.id, b.change_type, String(b.current_stop || '').slice(0, 80) || null, String(b.requested_stop || '').slice(0, 80) || null, String(b.reason).slice(0, 300), b.est_delay_min ? parseInt(b.est_delay_min) : null])
    notifyAdmins(d.school_id, { title: 'Route change requested', body: `${d.name} (${d.bus_number}): ${b.change_type}${b.requested_stop ? ' → ' + b.requested_stop : ''}`, data: { type: 'transport_request', id: r.insertId } })
    res.status(201).json({ message: 'Request sent to the transport team.', id: r.insertId })
  } catch (e) { next(e) }
})
router.get('/route-change', driverAuth, async (req, res, next) => {
  try { const [rows] = await pool.execute(`SELECT id, change_type, current_stop, requested_stop, reason, est_delay_min, status, created_at FROM route_change_requests WHERE driver_id=? ORDER BY id DESC LIMIT 20`, [req.driver.id]); res.json({ requests: rows }) } catch (e) { next(e) }
})

const ISSUES = ['Engine problem', 'Flat tyre', 'Brake issue', 'Battery / electrical', 'Overheating', 'Accident', 'Other']
async function savePhoto(file) {
  if (!file) return null
  try {
    if (!process.env.CLOUDINARY_CLOUD_NAME) return null
    const cloudinary = require('cloudinary').v2
    cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET })
    return await new Promise((resolve, reject) => {
      const s = cloudinary.uploader.upload_stream({ folder: 'enrolliq/incidents', resource_type: 'image' }, (e, r) => (e ? reject(e) : resolve(r.secure_url)))
      s.end(file.buffer)
    })
  } catch (e) { console.error('[driver] photo upload failed:', e.message); return null }
}
router.post('/breakdown', driverAuth, needBus, (req, res, next) => (upload ? upload.single('photo')(req, res, (e) => (e ? res.status(400).json({ message: 'Photo too large (max 4 MB).' }) : next())) : next()), async (req, res, next) => {
  try {
    const d = req.driver, b = req.body
    if (!ISSUES.includes(b.issue_type)) return res.status(400).json({ message: 'Choose the issue type.' })
    const trip = await activeTrip(d)
    const photo = await savePhoto(req.file)
    const [r] = await pool.execute(
      `INSERT INTO driver_incidents (school_id, bus_id, driver_id, trip_id, kind, issue_type, description, location_text, latitude, longitude, photo_url) VALUES (?,?,?,?,'breakdown',?,?,?,?,?,?)`,
      [d.school_id, d.bus_id, d.id, trip?.id || null, b.issue_type, String(b.description || '').slice(0, 600) || null, String(b.location_text || '').slice(0, 200) || null, b.latitude || null, b.longitude || null, photo])
    notifyAdmins(d.school_id, { title: `🚌 Breakdown: ${d.bus_number || 'bus'}`, body: `${b.issue_type}${b.location_text ? ' · ' + b.location_text : ''}`, data: { type: 'transport_incident', id: r.insertId } })
    res.status(201).json({ message: 'Report sent. School admin and transport manager have been notified.', id: r.insertId, photo: !!photo })
  } catch (e) { next(e) }
})
router.post('/sos', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver, b = req.body
    const trip = await activeTrip(d)
    const [r] = await pool.execute(
      `INSERT INTO driver_incidents (school_id, bus_id, driver_id, trip_id, kind, issue_type, description, location_text, latitude, longitude) VALUES (?,?,?,?,'sos','SOS','Emergency SOS triggered from the app',?,?,?)`,
      [d.school_id, d.bus_id || null, d.id, trip?.id || null, String(b.location_text || '').slice(0, 200) || null, b.latitude || null, b.longitude || null])
    notifyAdmins(d.school_id, { title: `🚨 SOS — ${d.bus_number || d.name}`, body: `${d.name} triggered an emergency alert${b.location_text ? ' near ' + b.location_text : ''}. Call immediately.`, data: { type: 'transport_sos', id: r.insertId } })
    res.status(201).json({ message: 'SOS sent. Your live location was shared.', id: r.insertId })
  } catch (e) { next(e) }
})

/* ───────────────────────── GPS ───────────────────────── */
router.post('/location', driverAuth, driverOnly, needBus, async (req, res, next) => {
  try {
    const d = req.driver, { latitude, longitude, speed, heading } = req.body
    const lat = Number(latitude), lng = Number(longitude)
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ message: 'Valid latitude and longitude required' })
    const trip = await activeTrip(d)
    if (!trip) return res.status(409).json({ message: 'No active trip', active: false })
    const sp = Number.isFinite(Number(speed)) ? Math.max(Number(speed), 0) : 0
    await pool.execute(
      `INSERT INTO bus_locations (bus_id, latitude, longitude, speed, heading, trip_active, trip_type, driver_name, source) VALUES (?,?,?,?,?,1,?,?,'phone')
       ON DUPLICATE KEY UPDATE
         latitude=IF(source='device' AND updated_at > NOW() - INTERVAL 120 SECOND, latitude, VALUES(latitude)),
         longitude=IF(source='device' AND updated_at > NOW() - INTERVAL 120 SECOND, longitude, VALUES(longitude)),
         speed=IF(source='device' AND updated_at > NOW() - INTERVAL 120 SECOND, speed, VALUES(speed)),
         heading=IF(source='device' AND updated_at > NOW() - INTERVAL 120 SECOND, heading, VALUES(heading)),
         trip_active=1, trip_type=VALUES(trip_type), driver_name=VALUES(driver_name),
         source=IF(source='device' AND updated_at > NOW() - INTERVAL 120 SECOND, 'device', 'phone')`,
      [d.bus_id, lat, lng, sp, Number.isFinite(Number(heading)) ? Number(heading) : 0, trip.trip_type, d.name])
    pool.execute(`INSERT INTO bus_location_history (bus_id, latitude, longitude, speed) VALUES (?,?,?,?)`, [d.bus_id, lat, lng, sp]).catch(() => {})
    res.json({ ok: true })
  } catch (e) { next(e) }
})

/* ───────────────────────── offline sync ───────────────────────── */
router.post('/sync', driverAuth, needBus, async (req, res, next) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 100) : []
    const results = []
    for (const it of items) {
      const body = { ...(it.payload || {}), client_id: it.client_id, at: it.at }
      try {
        let r
        if (it.type === 'board') r = await recordMove(req.driver, body, 'board')
        else if (it.type === 'dropoff') r = await recordMove(req.driver, body, 'drop')
        else if (it.type === 'not_boarding') r = await recordNotBoarding(req.driver, body)
        else r = { status: 400, body: { message: 'Unknown item type' } }
        // 2xx and "already done" conflicts are final; only server errors are retried
        results.push({ client_id: it.client_id, ok: r.status < 300, final: r.status < 500 || r.status === 429 ? r.status !== 429 : false, status: r.status, message: r.body.message || null })
      } catch (e) { results.push({ client_id: it.client_id, ok: false, final: false, status: 500, message: 'Server error' }) }
    }
    res.json({ results, synced: results.filter((x) => x.final).length })
  } catch (e) { next(e) }
})

router.get('/notifications', driverAuth, async (req, res, next) => {
  try {
    const d = req.driver
    const [rc] = await pool.execute(`SELECT id, change_type, requested_stop, status, decided_at, created_at FROM route_change_requests WHERE driver_id=? ORDER BY id DESC LIMIT 10`, [d.id])
    const [inc] = await pool.execute(`SELECT id, kind, issue_type, status, created_at FROM driver_incidents WHERE driver_id=? ORDER BY id DESC LIMIT 10`, [d.id])
    const items = [
      ...rc.map((r) => ({ id: `rc${r.id}`, title: `Route change: ${r.status}`, text: `${r.change_type}${r.requested_stop ? ' → ' + r.requested_stop : ''}`, at: r.decided_at || r.created_at })),
      ...inc.map((r) => ({ id: `in${r.id}`, title: r.kind === 'sos' ? `SOS ${r.status}` : `Breakdown ${r.status}`, text: r.issue_type, at: r.created_at })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 20)
    res.json({ items })
  } catch (e) { next(e) }
})

router.get('/attendance-history', driverAuth, async (req, res, next) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : null
    const [records] = await pool.execute(
      `SELECT ta.*, s.name AS student_name, s.class, s.parent_phone FROM transport_attendance ta JOIN students s ON s.id=ta.student_id
       WHERE ta.driver_id=? AND DATE(ta.scanned_at)=${date ? '?' : 'CURDATE()'} ORDER BY ta.scanned_at DESC`, date ? [req.driver.id, date] : [req.driver.id])
    res.json({ records, date, total: records.length })
  } catch (e) { next(e) }
})

/* ───────────────────────── admin side: incidents + route-change decisions ───────────────────────── */
const adminOnly = (req, res, next) => ['admin', 'principal', 'chairman', 'superadmin'].includes(req.user?.role) ? next() : res.status(403).json({ message: 'Admins only' })
router.get('/admin/incidents', protect, adminOnly, async (req, res, next) => {
  try {
    const [rows] = await pool.execute(
      `SELECT i.*, d.name AS driver_name, d.phone AS driver_phone, b.bus_number FROM driver_incidents i JOIN drivers d ON d.id=i.driver_id LEFT JOIN buses b ON b.id=i.bus_id
       WHERE i.school_id=? ORDER BY i.id DESC LIMIT 100`, [req.user.school_id])
    res.json(rows)
  } catch (e) { next(e) }
})
router.post('/admin/incidents/:id/status', protect, adminOnly, async (req, res, next) => {
  try {
    const st = ['Open', 'Acknowledged', 'Resolved'].includes(req.body.status) ? req.body.status : null
    if (!st) return res.status(400).json({ message: 'Invalid status' })
    const [r] = await pool.execute('UPDATE driver_incidents SET status=? WHERE id=? AND school_id=?', [st, req.params.id, req.user.school_id])
    if (!r.affectedRows) return res.status(404).json({ message: 'Not found' })
    res.json({ message: 'Updated' })
  } catch (e) { next(e) }
})
router.get('/admin/summary', protect, adminOnly, async (req, res, next) => {
  try {
    const sid = req.user.school_id
    const [[a]] = await pool.execute(`SELECT SUM(kind='sos' AND status='Open') AS open_sos, SUM(kind='breakdown' AND status='Open') AS open_breakdowns, MAX(CASE WHEN kind='sos' AND status='Open' THEN id END) AS latest_sos_id FROM driver_incidents WHERE school_id=?`, [sid])
    const [[b]] = await pool.execute(`SELECT COUNT(*) c FROM route_change_requests WHERE school_id=? AND status='Pending'`, [sid])
    res.json({ open_sos: Number(a.open_sos || 0), open_breakdowns: Number(a.open_breakdowns || 0), pending_changes: Number(b.c), latest_sos_id: a.latest_sos_id || null })
  } catch (e) { next(e) }
})
router.get('/admin/route-changes', protect, adminOnly, async (req, res, next) => {
  try {
    const [rows] = await pool.execute(
      `SELECT q.*, d.name AS driver_name, b.bus_number FROM route_change_requests q JOIN drivers d ON d.id=q.driver_id LEFT JOIN buses b ON b.id=q.bus_id WHERE q.school_id=? ORDER BY q.id DESC LIMIT 100`, [req.user.school_id])
    res.json(rows)
  } catch (e) { next(e) }
})
router.post('/admin/route-changes/:id/decide', protect, adminOnly, async (req, res, next) => {
  try {
    const st = ['Approved', 'Rejected'].includes(req.body.status) ? req.body.status : null
    if (!st) return res.status(400).json({ message: 'status must be Approved or Rejected' })
    const [r] = await pool.execute(`UPDATE route_change_requests SET status=?, decided_by=?, decided_at=NOW() WHERE id=? AND school_id=? AND status='Pending'`, [st, req.user.id, req.params.id, req.user.school_id])
    if (!r.affectedRows) return res.status(404).json({ message: 'Request not found or already decided' })
    res.json({ message: `Request ${st.toLowerCase()}` })
  } catch (e) { next(e) }
})

module.exports = { router, driverAuth }