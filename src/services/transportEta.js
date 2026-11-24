/**
 * EnrollIQ — bus ETA + "bus is near your stop" alerts.
 * While a bus has an active trip and a fresh GPS fix, every 30 s we measure the distance to each
 * child's stop and send the parent ONE alert per level per trip:
 *      level 1  "about 10 minutes away"        (ETA ≤ 10 min)
 *      level 2  "arriving now"                 (ETA ≤ 3 min OR within 400 m — the geofence fallback)
 * Only fires while the bus is getting closer, so a bus that already passed the stop stays quiet.
 *
 * Switch on in the live server's environment:  ETA_ALERTS=on     (off by default so a dev machine never alerts parents)
 */
const { pool } = require('../db/pool')
const { notifyParent } = require('./notificationService')

const FRESH_SEC = 120          // GPS older than this = bus is "offline", no alerts
const ROAD = 1.3               // straight line → road distance
const lastDist = new Map()     // `${studentId}` → previous distance (km), to know the bus is approaching

const km = (a, b, c, d) => {
  const R = 6371, rad = (x) => (x * Math.PI) / 180
  const dLat = rad(c - a), dLon = rad(d - b)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
/** minutes to travel `distKm` straight-line at the bus's speed (clamped 12–45 km/h; unknown speed = 20) */
function etaMinutes(distKm, speedKmh) {
  const v = Number(speedKmh) >= 5 ? Math.min(45, Math.max(12, Number(speedKmh))) : 20
  return Math.round(((distKm * ROAD) / v) * 60 * 10) / 10
}
const levelFor = (eta, distKm) => (eta <= 3 || distKm <= 0.4 ? 2 : eta <= 10 ? 1 : 0)

let ready = null
function ensure() {
  if (!ready) ready = pool.query(`CREATE TABLE IF NOT EXISTS transport_alerts (
    id INT AUTO_INCREMENT PRIMARY KEY, student_id INT NOT NULL, alert_date DATE NOT NULL, trip_type VARCHAR(10) NOT NULL, level TINYINT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE KEY uq_alert (student_id, alert_date, trip_type, level))`)
    .catch((e) => { ready = null; throw e })
  return ready
}

async function runEtaAlerts() {
  await ensure()
  const [buses] = await pool.query(
    `SELECT l.bus_id, l.latitude, l.longitude, l.speed, l.trip_type, b.school_id, b.bus_number
       FROM bus_locations l JOIN buses b ON b.id=l.bus_id
      WHERE l.trip_active=1 AND l.latitude IS NOT NULL AND l.updated_at > DATE_SUB(NOW(), INTERVAL ? SECOND)`, [FRESH_SEC])
  let sent = 0
  for (const bus of buses) {
    const [kids] = await pool.query(
      `SELECT s.id AS student_id, s.name, s.parent_phone, rs.stop_name, rs.latitude AS slat, rs.longitude AS slng
         FROM student_transport st JOIN students s ON s.id=st.student_id AND s.school_id=?
         JOIN route_stops rs ON rs.id=st.stop_id
        WHERE st.bus_id=? AND st.status='Active' AND rs.latitude IS NOT NULL AND s.parent_phone IS NOT NULL AND s.parent_phone<>''`, [bus.school_id, bus.bus_id])
    const trip = bus.trip_type === 'Drop' ? 'Drop' : 'Pickup'
    for (const k of kids) {
      const d = km(Number(bus.latitude), Number(bus.longitude), Number(k.slat), Number(k.slng))
      const prev = lastDist.get(k.student_id); lastDist.set(k.student_id, d)
      if (prev !== undefined && d > prev + 0.02) continue                 // moving away from this stop
      const eta = etaMinutes(d, bus.speed), level = levelFor(eta, d)
      if (!level) continue
      const [r] = await pool.query(`INSERT IGNORE INTO transport_alerts (student_id, alert_date, trip_type, level) VALUES (?, CURDATE(), ?, ?)`, [k.student_id, trip, level])
      if (!r.affectedRows) continue                                        // already told them at this level today
      const where = trip === 'Drop' ? 'to drop' : 'to pick up'
      const title = level === 2 ? `Bus arriving now · ${k.name}` : `Bus about ${Math.max(1, Math.round(eta))} min away · ${k.name}`
      const body = level === 2 ? `${bus.bus_number} is at ${k.stop_name} ${where} ${k.name}.` : `${bus.bus_number} will reach ${k.stop_name} in about ${Math.max(1, Math.round(eta))} minutes ${where} ${k.name}.`
      await notifyParent({ schoolId: bus.school_id, studentId: k.student_id, parentPhone: k.parent_phone, type: 'transport', title, body, link: 'transport' })
      sent++
    }
  }
  return sent
}

function startEtaAlerts() {
  if (String(process.env.ETA_ALERTS || 'off').toLowerCase() !== 'on') { console.log('Bus ETA alerts: OFF (set ETA_ALERTS=on on the live server)'); return }
  let busy = false
  setInterval(async () => { if (busy) return; busy = true; try { await runEtaAlerts() } catch (e) { console.error('[eta]', e.message) } finally { busy = false } }, 30 * 1000)
  console.log('Bus ETA alerts: ON')
}
module.exports = { runEtaAlerts, startEtaAlerts, etaMinutes, levelFor, km, ensure }