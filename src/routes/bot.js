/**
 * EnrollIQ — AI chatbot routes. Save as: backend/src/routes/bot.js
 * server.js:   app.use('/api/bot', require('./routes/bot'))      (anywhere above the notFound handler)
 *
 *   POST /api/bot/parent/ask      { question, session_id? }        parent app token
 *   POST /api/bot/admin/ask       { question, session_id? }        admin / principal / chairman token
 *   POST /api/bot/chairman/ask    { question, session_id? }        chairman token
 *   POST /api/bot/:bot/confirm    { id, approve }                  confirm or cancel a proposed action
 *   POST /api/bot/:bot/feedback   { log_id, rating:'up'|'down', note? }
 *   GET  /api/bot/:bot/history?session_id=
 *   POST /api/bot/:bot/clear      { session_id? }                  start a fresh conversation
 *   /api/bot/me/{ask,confirm,feedback,history,clear}   same, picking the admin or chairman bot from the login
 *   GET  /api/bot/usage                                            tokens, errors, thumbs-down answers
 */
const router = require('express').Router()
const jwt = require('jsonwebtoken')
const { protect, requireChairman } = require('../middleware/auth')
const c = require('../controllers/botController')

function parentAuth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1]
  if (!token) return res.status(401).json({ message: 'Not authenticated' })
  try {
    const d = jwt.verify(token, process.env.JWT_SECRET)
    if (d.role !== 'parent') return res.status(403).json({ message: 'Not authorized' })
    req.parent = d; next()
  } catch { res.status(401).json({ message: 'Session expired. Please login again.' }) }
}
const staffOnly = (roles) => (req, res, next) => (roles.includes(req.user?.role) ? next() : res.status(403).json({ message: 'The AI assistant is available to school administrators.' }))
const ADMIN_ROLES = ['admin', 'principal', 'chairman']

for (const [bot, mw] of [['parent', [parentAuth]], ['admin', [protect, staffOnly(ADMIN_ROLES)]], ['chairman', [protect, requireChairman]]]) {
  router.post(`/${bot}/ask`, ...mw, c.ask(bot))
  router.post(`/${bot}/confirm`, ...mw, c.confirm(bot))
  router.post(`/${bot}/feedback`, ...mw, c.feedback(bot))
  router.get(`/${bot}/history`, ...mw, c.history(bot))
  router.post(`/${bot}/clear`, ...mw, c.clear(bot))
}
/* /me/* = "whichever bot matches my role" (chairman → chairman bot, otherwise admin bot) — used by the web page */
const me = (name) => (req, res, next) => c[name](req.user.role === 'chairman' ? 'chairman' : 'admin')(req, res, next)
router.post('/me/ask', protect, staffOnly(ADMIN_ROLES), me('ask'))
router.post('/me/confirm', protect, staffOnly(ADMIN_ROLES), me('confirm'))
router.post('/me/feedback', protect, staffOnly(ADMIN_ROLES), me('feedback'))
router.get('/me/history', protect, staffOnly(ADMIN_ROLES), me('history'))
router.post('/me/clear', protect, staffOnly(ADMIN_ROLES), me('clear'))
router.get('/usage', protect, staffOnly(ADMIN_ROLES), c.usage)

module.exports = router