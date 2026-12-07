/**
 * EnrollIQ — hardware GPS tracker ingestion
 * Save as: src/controllers/deviceIngest.js
 *
 * POST /api/tracking/device/ingest   (called only by the GPS listener on the VPS; header x-gps-key)
 */
const crypto = require('crypto')
const { pool } = require('../db/pool')

const lastSaved = new Map()      // bus_id -> { lat, lon, at }  (history throttling, in memory)
const lastAlert = new Map()      // `${bus}:${event}` -> ms     (push throttling)
const ALERT_EVENTS = new Set(['emergency_on', 'tamper', 'main_power_cut', 'wire_cut'])
const ALERT_TEXT = {
  emergency_on: 'Emergency button pressed', tamper: 'Tracker tamper detected',
  main_power_cut: 'Tracker power was disconnected', wire_cut: 'Emergency wire was cut',
}

const keyOk = (given) => {
  const want = process.env.GPS_INGEST_KEY || ''
  if (want.length < 16 || typeof given !== 'string') return false
  const a = crypto.createHash('sha256').update(given).digest()
  const b = crypto.createHash('sha256').update(want).digest()
  return crypto.timingSafeEqual(a, b)
}

const metres = (aLat, aLon, bLat, bLon) => {
  const R = 6371000, r = Math.PI / 180
  const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
const toSql = (iso) => (iso ? iso.slice(0, 19).replace('T', ' ') : null)
const n = (v) => (v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v))

async function notify(bus, event, p) {
  const k = `${bus.id}:${event}`
  if (Date.now() - (lastAlert.get(k) || 0) < 5 * 60 * 1000) return
  lastAlert.set(k, Date.now())
  try {
    const [rows] = await pool.query(
      `SELECT id FROM users WHERE school_id = ? AND role IN ('school_admin','admin','principal') AND is_active = 1`, [bus.school_id])
    if (!rows.length) return
    const { pushToUsers } = require('../services/push')
    pushToUsers('staff', rows.map((r) => r.id), {
      title: `Bus ${bus.bus_number}: ${ALERT_TEXT[event]}`,
      body: p.lat != null ? 'Open Live Tracking to see where the bus is.' : 'No GPS fix at the moment.',
    })
  } catch (e) { /* alerts are best-effort */ }
}

exports.ingestDevicePackets = async (req, res, next) => {
  try {
    if (!keyOk(req.get('x-gps-key'))) return res.status(401).json({ message: 'Unauthorized' })
    const packets = Array.isArray(req.body && req.body.packets) ? req.body.packets.slice(0, 200) : []
    if (!packets.length) return res.json({ ok: true, accepted: 0, unknown: [] })

    const imeis = [...new Set(packets.map((p) => String(p.imei || '')).filter((i) => /^\d{15}$/.test(i)))]
    const unknown = []
    const buses = new Map()
    if (imeis.length) {
      const [rows] = await pool.query(
        `SELECT id, school_id, bus_number, gps_device_id FROM buses WHERE gps_device_id IN (?)`, [imeis])
      rows.forEach((b) => buses.set(b.gps_device_id, b))
    }
    imeis.forEach((i) => { if (!buses.has(i)) unknown.push(i) })

    let accepted = 0
    const now = Date.now()
    for (const p of packets) {
      const bus = buses.get(String(p.imei))
      if (!bus) continue
      const t = p.time ? Date.parse(p.time) : NaN
      const timeOk = Number.isFinite(t) && t < now + 5 * 60 * 1000          // ignore clocks set in the future
      const devTime = timeOk ? toSql(p.time) : null
      const live = p.live !== false
      const hasFix = !!p.fix && n(p.lat) !== null && n(p.lon) !== null
      const speed = n(p.speed) === null ? 0 : n(p.speed)

      try {
        if (!live) {
          // stored history packet: only the breadcrumb, never the live position
          if (hasFix && devTime) {
            await pool.query(
              `INSERT INTO bus_location_history (bus_id, latitude, longitude, speed, recorded_at)
               SELECT ?,?,?,?,? FROM DUAL WHERE NOT EXISTS
                 (SELECT 1 FROM bus_location_history WHERE bus_id = ? AND recorded_at = ?)`,
              [bus.id, p.lat, p.lon, speed, devTime, bus.id, devTime])
          }
          accepted++
          continue
        }

        // live packet. Position columns only move forward in device time; liveness (updated_at) always refreshes.
        const newer = '(device_time IS NULL OR ? IS NULL OR device_time <= ?)'
        const pos = (col) => `${col} = IF(? = 1 AND ${newer}, VALUES(${col}), ${col})`
        const usePos = hasFix ? 1 : 0
        const posArgs = [usePos, devTime, devTime]
        await pool.query(
          `INSERT INTO bus_locations
             (bus_id, latitude, longitude, speed, heading, trip_active, ignition, satellites, battery, source, device_id, device_time, power, updated_at)
           VALUES (?,?,?,?,?,0,?,?,?, 'device', ?, ?, ?, NOW())
           ON DUPLICATE KEY UPDATE
             ${pos('latitude')}, ${pos('longitude')}, ${pos('speed')}, ${pos('heading')},
             ignition = COALESCE(VALUES(ignition), ignition),
             satellites = COALESCE(VALUES(satellites), satellites),
             battery = COALESCE(VALUES(battery), battery),
             power = COALESCE(VALUES(power), power),
             device_id = VALUES(device_id),
             source = 'device',
             updated_at = NOW(),
             device_time = IF(? = 1 AND ${newer}, VALUES(device_time), device_time)`,
          [bus.id, hasFix ? p.lat : 0, hasFix ? p.lon : 0, speed, n(p.heading) === null ? 0 : n(p.heading),
           p.ignition, n(p.satellites), n(p.battery), bus.gps_device_id, devTime,
           p.mainPower === 1 ? 'main' : p.mainPower === 0 ? 'battery' : null,
           ...posArgs, ...posArgs, ...posArgs, ...posArgs, usePos, devTime, devTime])

        if (hasFix) {
          const prev = lastSaved.get(bus.id)
          const moved = !prev || metres(prev.lat, prev.lon, p.lat, p.lon) >= 20
          if (moved || now - prev.at >= 10 * 60 * 1000) {
            lastSaved.set(bus.id, { lat: p.lat, lon: p.lon, at: now })
            await pool.query(
              `INSERT INTO bus_location_history (bus_id, latitude, longitude, speed) VALUES (?,?,?,?)`,
              [bus.id, p.lat, p.lon, speed])
          }
        }

        if (p.event) {
          const ev = String(p.event).slice(0, 30)
          const [r] = await pool.query(
            `INSERT INTO bus_device_events (school_id, bus_id, imei, event, latitude, longitude, speed, device_time)
             SELECT ?,?,?,?,?,?,?,? FROM DUAL WHERE NOT EXISTS
               (SELECT 1 FROM bus_device_events WHERE bus_id = ? AND event = ? AND device_time <=> ?)`,
            [bus.school_id, bus.id, bus.gps_device_id, ev, hasFix ? p.lat : null, hasFix ? p.lon : null,
             speed, devTime, bus.id, ev, devTime])
          const fresh = !devTime || now - Date.parse(p.time) < 10 * 60 * 1000
          if (r.affectedRows && fresh && ALERT_EVENTS.has(ev)) notify(bus, ev, p)
        }
        accepted++
      } catch (e) {
        console.error('[gps ingest] packet failed:', e.message)
      }
    }
    res.json({ ok: true, accepted, unknown })
  } catch (e) { next(e) }
}