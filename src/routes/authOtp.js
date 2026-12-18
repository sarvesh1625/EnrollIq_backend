/**
 * EnrollIQ — Staff (teacher app "Enroll Teach") sign-in by mobile number:
 *   POST /api/auth/login            { identifier|mobile|email, password }   (mobile number here; email still goes to the old login)
 *   POST /api/auth/otp/request      { mobile, purpose: 'login' | 'reset' }
 *   POST /api/auth/otp/verify       { mobile, code, purpose }   → login: { token, user }   reset: { reset_token }
 *   POST /api/auth/reset-password   { reset_token, new_password }
 * Mounted from routes/auth.js. Uses users.phone (last 10 digits) and the same SMS sender as the parent app.
 */
const router = require('express').Router()
const crypto = require('crypto')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const { pool } = require('../db/pool')
const { sendOtp } = require('../services/smsService')

const APP_ROLES = ['teacher', 'admin']
const cleanPhone = (p) => String(p || '').replace(/\D/g, '').slice(-10)
const validPhone = (p) => /^[6-9]\d{9}$/.test(p)
const hmac = (phone, code) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`staff:${phone}:${code}`).digest('hex')
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10)
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
const signToken = (userId) => jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' })
const pwOk = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 64 && /[A-Za-z]/.test(p) && /\d/.test(p)

/* tiny in-memory limiter (per server process) */
const hits = new Map()
function limited(key, max, windowMs) {
  const now = Date.now()
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs)
  arr.push(now); hits.set(key, arr)
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k)
  return arr.length > max
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim()

/* table + phone column are checked once */
let ready = null
function ensure() {
  if (!ready) ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS staff_otps (
      id INT AUTO_INCREMENT PRIMARY KEY, phone VARCHAR(15) NOT NULL, purpose VARCHAR(10) NOT NULL DEFAULT 'login',
      code_hash VARCHAR(100) NOT NULL, expires_at DATETIME NOT NULL, used TINYINT(1) NOT NULL DEFAULT 0,
      attempts INT NOT NULL DEFAULT 0, ip VARCHAR(60) NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_staff_otps_phone (phone, id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`)
    const [c] = await pool.query(`SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='phone'`)
    return c[0].n > 0
  })().catch((e) => { ready = null; throw e })
  return ready
}

// active teacher/admin accounts that have this mobile number
async function usersByPhone(phone) {
  if (!(await ensure())) return []
  const [rows] = await pool.query(
    `SELECT u.id, u.school_id, u.name, u.email, u.phone, u.password_hash, u.role, u.must_change_password, u.is_counsellor, s.name AS school_name
     FROM users u LEFT JOIN schools s ON s.id = u.school_id
     WHERE u.is_active = 1 AND u.role IN (?) AND u.phone IS NOT NULL AND RIGHT(REGEXP_REPLACE(u.phone, '[^0-9]', ''), 10) = ?
     ORDER BY u.id`, [APP_ROLES, phone])
  return rows
}
const publicUser = (u) => ({ id: u.id, school_id: u.school_id, name: u.name, email: u.email, role: u.role, school_name: u.school_name, is_counsellor: !!u.is_counsellor, must_change_password: !!u.must_change_password })

// POST /login — mobile number + password. Anything with "@" is passed on to the old email login untouched.
router.post('/login', wrap(async (req, res, next) => {
  const raw = String(req.body?.identifier ?? req.body?.mobile ?? req.body?.email ?? '').trim()
  if (!raw || raw.includes('@')) return next()
  const phone = cleanPhone(raw)
  const password = req.body?.password
  if (!validPhone(phone) || !password) return res.status(400).json({ message: 'Enter your 10-digit mobile number and password' })
  if (limited('stl:' + clientIp(req), 40, 15 * 60e3) || limited('stp:' + phone, 10, 15 * 60e3)) return res.status(429).json({ message: 'Too many attempts. Try again in 15 minutes, or use Login with OTP.' })
  const users = await usersByPhone(phone)
  let match = null
  for (const u of users) if (await bcrypt.compare(String(password), u.password_hash)) { match = u; break }
  if (!users.length) await bcrypt.compare(String(password), DUMMY_HASH)
  if (!match) return res.status(401).json({ message: 'Invalid mobile number or password' })
  await pool.execute('UPDATE users SET last_login = NOW(), must_change_password = 0 WHERE id = ?', [match.id])
  res.json({ token: signToken(match.id), user: publicUser(match) })
}))

// POST /otp/request { mobile, purpose } — same answer whether or not the number is registered
router.post('/otp/request', wrap(async (req, res) => {
  const phone = cleanPhone(req.body?.mobile)
  const purpose = req.body?.purpose === 'reset' ? 'reset' : 'login'
  if (!validPhone(phone)) return res.status(400).json({ message: 'Enter a valid 10-digit mobile number' })
  if (limited('sto:' + clientIp(req), 20, 3600e3)) return res.status(429).json({ message: 'Too many requests. Try again later.' })
  await ensure()
  const [[last]] = await pool.query(`SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age FROM staff_otps WHERE phone=? ORDER BY id DESC LIMIT 1`, [phone])
  if (last && last.age < 30) return res.status(429).json({ message: `Please wait ${30 - last.age}s before requesting another code.`, retry_after: 30 - last.age })
  const [[cnt]] = await pool.query(`SELECT COUNT(*) AS c FROM staff_otps WHERE phone=? AND created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)`, [phone])
  if (cnt.c >= 5) return res.status(429).json({ message: 'Too many codes requested for this number. Try again in an hour.' })

  const known = (await usersByPhone(phone)).length > 0
  const code = String(crypto.randomInt(100000, 1000000))
  await pool.query(`INSERT INTO staff_otps (phone, purpose, code_hash, expires_at, used, ip) VALUES (?,?,?, DATE_ADD(NOW(), INTERVAL 5 MINUTE), ?, ?)`,
    [phone, purpose, known ? hmac(phone, code) : 'none', known ? 0 : 1, clientIp(req).slice(0, 60)])
  if (known) {
    try { await sendOtp(phone, code) }
    catch (e) { console.error('[staff otp] send failed:', e.message); return res.status(502).json({ message: 'Could not send the SMS right now. Please try again shortly.' }) }
  }
  res.json({ message: 'If this number is registered with your school, a 6-digit code has been sent by SMS.', resend_in: 30, expires_in: 300 })
}))

// POST /otp/verify { mobile, code, purpose }
router.post('/otp/verify', wrap(async (req, res) => {
  const phone = cleanPhone(req.body?.mobile)
  const code = String(req.body?.code || '').replace(/\D/g, '')
  const purpose = req.body?.purpose === 'reset' ? 'reset' : 'login'
  if (!validPhone(phone) || code.length !== 6) return res.status(400).json({ message: 'Enter the 6-digit code' })
  if (limited('stv:' + clientIp(req), 60, 3600e3)) return res.status(429).json({ message: 'Too many attempts. Try again later.' })
  await ensure()
  const [[row]] = await pool.query(`SELECT * FROM staff_otps WHERE phone=? AND purpose=? AND used=0 AND expires_at > NOW() ORDER BY id DESC LIMIT 1`, [phone, purpose])
  if (!row) return res.status(400).json({ message: 'Invalid or expired code. Request a new one.' })
  if (row.attempts >= 5) return res.status(400).json({ message: 'Too many wrong attempts. Request a new code.' })
  const a = Buffer.from(hmac(phone, code)), b = Buffer.from(row.code_hash)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    await pool.query(`UPDATE staff_otps SET attempts=attempts+1 WHERE id=?`, [row.id])
    return res.status(400).json({ message: 'Incorrect code. Please check and try again.' })
  }
  const [done] = await pool.query(`UPDATE staff_otps SET used=1 WHERE id=? AND used=0`, [row.id])
  if (!done.affectedRows) return res.status(400).json({ message: 'Invalid or expired code. Request a new one.' })
  const users = await usersByPhone(phone)
  if (!users.length) return res.status(401).json({ message: 'This number is not linked to a teacher account. Contact your school admin.' })
  if (users.length > 1) return res.status(409).json({ message: 'This mobile number is on more than one account. Please log in with your email and password.' })
  const u = users[0]
  if (purpose === 'reset') {
    const reset_token = jwt.sign({ userId: u.id, purpose: 'staff_reset' }, process.env.JWT_SECRET, { expiresIn: '10m' })
    return res.json({ reset_token })
  }
  await pool.execute('UPDATE users SET last_login = NOW() WHERE id = ?', [u.id])
  res.json({ token: signToken(u.id), user: publicUser(u) })
}))

// POST /reset-password { reset_token, new_password }
router.post('/reset-password', wrap(async (req, res) => {
  const { reset_token, new_password } = req.body || {}
  let d
  try { d = jwt.verify(String(reset_token || ''), process.env.JWT_SECRET) } catch { return res.status(400).json({ message: 'This reset link has expired. Please start again.' }) }
  if (d.purpose !== 'staff_reset' || !d.userId) return res.status(400).json({ message: 'This reset link is not valid. Please start again.' })
  if (!pwOk(new_password)) return res.status(400).json({ message: 'Password must be 8–64 characters and include letters and a number.' })
  const hash = await bcrypt.hash(String(new_password), 10)
  const [r] = await pool.execute('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ? AND is_active = 1', [hash, d.userId])
  if (!r.affectedRows) return res.status(400).json({ message: 'Could not update the password. Contact your school admin.' })
  res.json({ message: 'Password updated. You can log in now.' })
}))

module.exports = router