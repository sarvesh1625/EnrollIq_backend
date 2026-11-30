// Kept so the existing admin chat keeps working: same URL, now served by the new AI engine.
const router = require('express').Router()
const { protect } = require('../middleware/auth')
const c = require('../controllers/botController')

// POST /api/assistant/ask  { question }  →  { answer, cards, confirm, ... }
router.post('/ask', protect, (req, res, next) => (['admin', 'principal', 'chairman'].includes(req.user.role) ? c.ask('admin')(req, res, next) : res.status(403).json({ message: 'The AI assistant is available to school administrators.' })))

module.exports = router