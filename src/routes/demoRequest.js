const router = require('express').Router()
const jwt = require('jsonwebtoken')
function superOnly(req, res, next) {
  try {
    const d = jwt.verify((req.headers.authorization || '').split(' ')[1] || '', process.env.JWT_SECRET)
    if (d.role !== 'superadmin') return res.status(403).json({ message: 'Super admin access required' })
    next()
  } catch { res.status(401).json({ message: 'Not authenticated' }) }
}
const { createDemoRequest, listDemoRequests } = require('../controllers/demoRequestController')

// PUBLIC — landing page demo form
router.post('/', createDemoRequest)
// (optional) list for super admin — add your superAuth middleware if desired
router.get('/', superOnly, listDemoRequests)

module.exports = router