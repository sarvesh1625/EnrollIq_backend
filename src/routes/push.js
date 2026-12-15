/**
 * EnrollIQ — device registration for push notifications.
 * Mount in server.js:  app.use('/api/push', require('./routes/push'))
 *   POST   /api/push/register   { token, platform }   (parent, school staff or driver token)
 *   DELETE /api/push/register   { token }              (call on logout)
 *   POST   /api/push/test                              (sends a test notification to the caller's own phones and reports the result)
 */
const router = require('express').Router()
const jwt = require('jsonwebtoken')
const { pool } = require('../db/pool')
const { registerToken, removeToken, selfTest } = require('../services/push')

async function who(req, res, next) {
  try {
    const raw = (req.headers.authorization || '').split(' ')[1]
    if (!raw) return res.status(401).json({ message: 'Not authenticated' })
    let d; try { d = jwt.verify(raw, process.env.JWT_SECRET) } catch { return res.status(401).json({ message: 'Session expired' }) }
    if (d.role === 'parent') req.dev = { appRole: 'parent', phone: d.phone, schoolId: d.school_id }
    else if (d.type === 'driver') req.dev = { appRole: 'driver', userId: d.id, schoolId: d.school_id }
    else if (d.userId) {
      const [[u]] = await pool.query('SELECT id, school_id FROM users WHERE id=? AND is_active=1', [d.userId])
      if (!u) return res.status(401).json({ message: 'User not found' })
      req.dev = { appRole: 'staff', userId: u.id, schoolId: u.school_id }
    } else return res.status(403).json({ message: 'Not allowed' })
    next()
  } catch (e) { next(e) }
}

router.post('/register', who, async (req, res, next) => {
  try {
    await registerToken({ token: req.body?.token, platform: req.body?.platform, ...req.dev })
    res.json({ ok: true })
  } catch (e) { if (e.status) return res.status(e.status).json({ message: e.message }); next(e) }
})
router.delete('/register', who, async (req, res, next) => {
  try { if (req.body?.token) await removeToken(req.body.token); res.json({ ok: true }) } catch (e) { next(e) }
})

router.post('/test', who, async (req, res, next) => {
  try { res.json(await selfTest(req.dev)) } catch (e) { next(e) }
})

module.exports = router