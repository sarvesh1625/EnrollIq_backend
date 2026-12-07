/**
 * EnrollIQ — Live Tracking + Cameras routes
 * Save as: src/routes/tracking.js
 *
 * Wire in server.js:
 *   app.use('/api/tracking', require('./routes/tracking'))
 */
const express = require('express')
const router  = express.Router()
const ctrl    = require('../controllers/trackingController')
const { ingestDevicePackets } = require('../controllers/deviceIngest')
const { protect } = require('../middleware/auth')
const jwt = require('jsonwebtoken')
const { pool } = require('../db/pool')

// Who may post a bus location / start a trip?
//   • a driver token (from /api/driver/login) — only for the bus on that token
//   • a school staff token — only for a bus of their own school
async function busWriter(req, res, next) {
  try {
    const raw = (req.headers.authorization || '').split(' ')[1]
    if (!raw) return res.status(401).json({ message: 'Not authenticated' })
    let decoded
    try { decoded = jwt.verify(raw, process.env.JWT_SECRET) } catch { return res.status(401).json({ message: 'Session expired' }) }
    const [[bus]] = await pool.execute('SELECT id, school_id FROM buses WHERE id=?', [req.params.busId])
    if (!bus) return res.status(404).json({ message: 'Bus not found' })
    if (decoded.type === 'driver') {
      if (Number(decoded.bus_id) !== bus.id || Number(decoded.school_id) !== bus.school_id)
        return res.status(403).json({ message: 'This is not your bus' })
      return next()
    }
    return protect(req, res, () => {
      if (req.user.school_id !== bus.school_id) return res.status(403).json({ message: 'Not your school\'s bus' })
      next()
    })
  } catch (e) { next(e) }
}

// Driver device posting location + trip toggle — now needs a driver (or staff) token.
router.post('/buses/:busId/location', busWriter, ctrl.updateLocation)
router.post('/buses/:busId/trip',     busWriter, ctrl.setTrip)

// Admin views (protected)
router.get('/buses',        protect, ctrl.listLiveBuses)
router.get('/buses/:busId', protect, ctrl.getBus)

// Cameras (protected)
router.get   ('/cameras',     protect, ctrl.listCameras)
router.post  ('/cameras',     protect, ctrl.createCamera)
router.put   ('/cameras/:id', protect, ctrl.updateCamera)
router.delete('/cameras/:id', protect, ctrl.deleteCamera)
router.post('/device/ingest', ingestDevicePackets)

module.exports = router