/**
 * EnrollIQ — parent live bus view.
 * Mount in server.js:  app.use('/api/parent/transport', require('./routes/parentTransport'))
 *   GET /api/parent/transport/child/:id/live   → bus position, ETA to this child's stop, the route
 */
const router = require('express').Router()
const jwt = require('jsonwebtoken')
const { pool } = require('../db/pool')
const { km, etaMinutes } = require('../services/transportEta')

function parentAuth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1]
  if (!token) return res.status(401).json({ message: 'Not authenticated' })
  try {
    const d = jwt.verify(token, process.env.JWT_SECRET)
    if (d.role !== 'parent') return res.status(403).json({ message: 'Not authorized' })
    req.parent = d; next()
  } catch { res.status(401).json({ message: 'Session expired. Please login again.' }) }
}

router.get('/child/:id/live', parentAuth, async (req, res, next) => {
  try {
    const [[row]] = await pool.query(
      `SELECT s.id, s.name, s.school_id, st.bus_id, st.route_id, rs.stop_name, rs.latitude AS slat, rs.longitude AS slng,
              b.bus_number, b.plate_number
         FROM students s JOIN student_transport st ON st.student_id=s.id AND st.status='Active'
         LEFT JOIN route_stops rs ON rs.id=st.stop_id LEFT JOIN buses b ON b.id=st.bus_id
        WHERE s.id=? AND s.parent_phone=? AND s.school_id=?`, [req.params.id, req.parent.phone, req.parent.school_id])
    if (!row) return res.status(404).json({ message: 'No bus is assigned to this child.' })

    const [[loc]] = await pool.query(
      `SELECT latitude, longitude, speed, heading, trip_active, trip_type, driver_name, updated_at,
              TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS age_sec FROM bus_locations WHERE bus_id=?`, [row.bus_id])
    const [stops] = row.route_id ? await pool.query(
      `SELECT stop_name, stop_order, latitude, longitude, pickup_time FROM route_stops WHERE route_id=? AND latitude IS NOT NULL ORDER BY stop_order`, [row.route_id]) : [[]]

    const live = !!(loc && loc.trip_active && loc.latitude != null && loc.age_sec <= 120)
    let eta = null, dist = null
    if (live && row.slat != null) {
      dist = km(Number(loc.latitude), Number(loc.longitude), Number(row.slat), Number(row.slng))
      eta = etaMinutes(dist, loc.speed)
    }
    res.json({
      child: { id: row.id, name: row.name },
      bus: { number: row.bus_number, plate: row.plate_number, driver: loc?.driver_name || null },
      state: live ? 'on_trip' : (loc && loc.trip_active ? 'signal_lost' : 'not_running'),
      trip_type: live ? loc.trip_type : null,
      location: loc && loc.latitude != null ? { lat: Number(loc.latitude), lng: Number(loc.longitude), heading: loc.heading != null ? Number(loc.heading) : null, speed: loc.speed != null ? Number(loc.speed) : null, age_sec: loc.age_sec } : null,
      stop: row.slat != null ? { name: row.stop_name, lat: Number(row.slat), lng: Number(row.slng) } : { name: row.stop_name || null },
      eta_minutes: eta !== null ? Math.max(1, Math.round(eta)) : null,
      distance_km: dist !== null ? Math.round(dist * 10) / 10 : null,
      route: stops.map((s) => ({ name: s.stop_name, lat: Number(s.latitude), lng: Number(s.longitude), time: s.pickup_time ? String(s.pickup_time).slice(0, 5) : null })),
    })
  } catch (e) { next(e) }
})

// GET /api/parent/transport/child/:id/guardian-pin — the 4-digit PIN the parent (or an authorised person) tells the bus attendant at drop-off.
router.get('/child/:id/guardian-pin', parentAuth, async (req, res, next) => {
  try {
    const [[row]] = await pool.query(
      `SELECT st.id AS stid, st.guardian_pin, s.name FROM students s JOIN student_transport st ON st.student_id=s.id AND st.status='Active'
        WHERE s.id=? AND s.parent_phone=? AND s.school_id=?`, [req.params.id, req.parent.phone, req.parent.school_id])
    if (!row) return res.status(404).json({ message: 'No bus is assigned to this child.' })
    let pin = row.guardian_pin
    if (!pin) { pin = String(Math.floor(1000 + Math.random() * 9000)); await pool.query('UPDATE student_transport SET guardian_pin=? WHERE id=? AND guardian_pin IS NULL', [pin, row.stid]) ; const [[r2]] = await pool.query('SELECT guardian_pin FROM student_transport WHERE id=?', [row.stid]); pin = r2.guardian_pin }
    res.json({ child: row.name, pin, note: 'Share this PIN only with the person who will receive your child at the bus stop.' })
  } catch (e) { next(e) }
})

module.exports = router