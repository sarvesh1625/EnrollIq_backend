// transportExtrasController.js — route stops, student→stop assignment, bus documents.
// Every query is scoped to req.user.school_id.
const { pool } = require('../db/pool')

const DOC_TYPES = ['Fitness Certificate', 'Insurance', 'Registration (RC)', 'Permit', 'Pollution (PUC)', 'Driver Licence', 'Other']

let ready = false
async function ensureTables() {
  if (ready) return
  await pool.query(`CREATE TABLE IF NOT EXISTS bus_documents (
    id INT AUTO_INCREMENT PRIMARY KEY, school_id INT NOT NULL, bus_id INT NOT NULL,
    doc_type VARCHAR(40) NOT NULL, doc_name VARCHAR(100) NULL, expiry_date DATE NULL, file_url VARCHAR(400) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX ix_bd (bus_id)
  )`)
  ready = true
}

const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v))
const hhmm = (v) => { const t = String(v || '').trim(); return /^\d{1,2}:\d{2}(:\d{2})?$/.test(t) ? t.slice(0, 5) : null }

async function ownRoute(req, routeId) {
  const [r] = await pool.execute('SELECT id, bus_id FROM transport_routes WHERE id=? AND school_id=?', [routeId, req.user.school_id])
  return r[0] || null
}
async function ownStop(req, stopId) {
  const [r] = await pool.execute(
    `SELECT rs.id, rs.route_id FROM route_stops rs JOIN transport_routes r ON r.id=rs.route_id WHERE rs.id=? AND r.school_id=?`, [stopId, req.user.school_id])
  return r[0] || null
}
function checkCoords(lat, lng) {
  if (lat == null && lng == null) return null
  if (lat == null || lng == null) return 'Give both latitude and longitude, or leave both empty'
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return 'Latitude / longitude out of range'
  return null
}

// GET /api/transport/routes/:id/stops
async function getStops(req, res, next) {
  try {
    const route = await ownRoute(req, req.params.id)
    if (!route) return res.status(404).json({ message: 'Route not found' })
    const [stops] = await pool.execute(
      `SELECT rs.id, rs.stop_name, rs.stop_order, rs.latitude, rs.longitude, rs.pickup_time,
              (SELECT COUNT(*) FROM student_transport st WHERE st.stop_id=rs.id AND st.status='Active') AS students
       FROM route_stops rs WHERE rs.route_id=? ORDER BY rs.stop_order, rs.id`, [route.id])
    res.json(stops.map((s) => ({ ...s, latitude: s.latitude != null ? Number(s.latitude) : null, longitude: s.longitude != null ? Number(s.longitude) : null, pickup_time: s.pickup_time ? String(s.pickup_time).slice(0, 5) : null, students: Number(s.students) })))
  } catch (e) { next(e) }
}

// POST /api/transport/routes/:id/stops   { stop_name, pickup_time, latitude, longitude }
async function addStop(req, res, next) {
  try {
    const route = await ownRoute(req, req.params.id)
    if (!route) return res.status(404).json({ message: 'Route not found' })
    const name = String(req.body.stop_name || '').trim().slice(0, 150)
    if (!name) return res.status(400).json({ message: 'Stop name is required' })
    const lat = num(req.body.latitude), lng = num(req.body.longitude)
    const bad = checkCoords(lat, lng); if (bad) return res.status(400).json({ message: bad })
    const [[m]] = await pool.execute('SELECT COALESCE(MAX(stop_order),0) AS m FROM route_stops WHERE route_id=?', [route.id])
    const [r] = await pool.execute(
      'INSERT INTO route_stops (route_id, stop_name, stop_order, latitude, longitude, pickup_time) VALUES (?,?,?,?,?,?)',
      [route.id, name, Number(m.m) + 1, lat, lng, hhmm(req.body.pickup_time)])
    res.status(201).json({ id: r.insertId, stop_name: name, stop_order: Number(m.m) + 1 })
  } catch (e) { next(e) }
}

// PUT /api/transport/stops/:id
async function updateStop(req, res, next) {
  try {
    const stop = await ownStop(req, req.params.id)
    if (!stop) return res.status(404).json({ message: 'Stop not found' })
    const name = String(req.body.stop_name || '').trim().slice(0, 150)
    if (!name) return res.status(400).json({ message: 'Stop name is required' })
    const lat = num(req.body.latitude), lng = num(req.body.longitude)
    const bad = checkCoords(lat, lng); if (bad) return res.status(400).json({ message: bad })
    await pool.execute('UPDATE route_stops SET stop_name=?, latitude=?, longitude=?, pickup_time=? WHERE id=?', [name, lat, lng, hhmm(req.body.pickup_time), stop.id])
    res.json({ success: true })
  } catch (e) { next(e) }
}

// DELETE /api/transport/stops/:id   (students on it become "no stop")
async function deleteStop(req, res, next) {
  try {
    const stop = await ownStop(req, req.params.id)
    if (!stop) return res.status(404).json({ message: 'Stop not found' })
    await pool.execute('UPDATE student_transport SET stop_id=NULL WHERE stop_id=? AND school_id=?', [stop.id, req.user.school_id])
    await pool.execute('DELETE FROM route_stops WHERE id=?', [stop.id])
    const [rest] = await pool.execute('SELECT id FROM route_stops WHERE route_id=? ORDER BY stop_order, id', [stop.route_id])
    for (let i = 0; i < rest.length; i++) await pool.execute('UPDATE route_stops SET stop_order=? WHERE id=?', [i + 1, rest[i].id])
    res.json({ success: true })
  } catch (e) { next(e) }
}

// PUT /api/transport/routes/:id/stops-order   { ids: [stopId, stopId, ...] }
async function reorderStops(req, res, next) {
  try {
    const route = await ownRoute(req, req.params.id)
    if (!route) return res.status(404).json({ message: 'Route not found' })
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number) : []
    const [have] = await pool.execute('SELECT id FROM route_stops WHERE route_id=?', [route.id])
    if (ids.length !== have.length || !ids.every((i) => have.some((h) => h.id === i))) return res.status(400).json({ message: 'Stop list does not match the route' })
    for (let i = 0; i < ids.length; i++) await pool.execute('UPDATE route_stops SET stop_order=? WHERE id=?', [i + 1, ids[i]])
    res.json({ success: true })
  } catch (e) { next(e) }
}

// PUT /api/transport/students/:studentId/stop   { stop_id }  (null clears it)
async function setStudentStop(req, res, next) {
  try {
    const sid = req.user.school_id
    const [[en]] = await pool.execute(`SELECT id FROM student_transport WHERE student_id=? AND school_id=? AND status='Active'`, [req.params.studentId, sid])
    if (!en) return res.status(404).json({ message: 'This student is not enrolled in transport yet' })
    if (req.body.stop_id == null || req.body.stop_id === '') {
      await pool.execute('UPDATE student_transport SET stop_id=NULL WHERE id=?', [en.id])
      return res.json({ success: true })
    }
    const stop = await ownStop(req, req.body.stop_id)
    if (!stop) return res.status(404).json({ message: 'Stop not found' })
    await pool.execute('UPDATE student_transport SET stop_id=?, route_id=? WHERE id=?', [stop.id, stop.route_id, en.id])
    res.json({ success: true })
  } catch (e) { next(e) }
}

/* ───────────────────── bus documents ───────────────────── */
async function ownBus(req, busId) {
  const [b] = await pool.execute('SELECT id FROM buses WHERE id=? AND school_id=?', [busId, req.user.school_id])
  return b[0] || null
}

// GET /api/transport/buses/:id/documents
async function getBusDocuments(req, res, next) {
  try {
    await ensureTables()
    if (!(await ownBus(req, req.params.id))) return res.status(404).json({ message: 'Bus not found' })
    const [rows] = await pool.execute(
      `SELECT id, doc_type, doc_name, expiry_date, file_url, created_at FROM bus_documents WHERE bus_id=? AND school_id=? ORDER BY doc_type, id DESC`, [req.params.id, req.user.school_id])
    res.json({ types: DOC_TYPES, documents: rows })
  } catch (e) { next(e) }
}

// POST /api/transport/buses/:id/documents   multipart: file, doc_type, doc_name, expiry_date
async function addBusDocument(req, res, next) {
  try {
    await ensureTables()
    if (!(await ownBus(req, req.params.id))) return res.status(404).json({ message: 'Bus not found' })
    const type = DOC_TYPES.includes(req.body.doc_type) ? req.body.doc_type : null
    if (!type) return res.status(400).json({ message: 'Choose a document type' })
    if (!req.file) return res.status(400).json({ message: 'Choose a file to upload (PDF or image, max 5 MB)' })
    const exp = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.expiry_date || '')) ? req.body.expiry_date : null
    const cs = require('../services/cloudinaryService')
    if (!cs.isConfigured()) return res.status(503).json({ message: 'File storage (Cloudinary) is not configured on the server' })
    const up = await cs.uploadBuffer(req.file.buffer, `enrolliq/bus-documents/${req.user.school_id}`, `bus${req.params.id}-${Date.now()}`)
    const name = String(req.body.doc_name || '').trim().slice(0, 100) || req.file.originalname.slice(0, 100)
    const [r] = await pool.execute(
      'INSERT INTO bus_documents (school_id, bus_id, doc_type, doc_name, expiry_date, file_url) VALUES (?,?,?,?,?,?)',
      [req.user.school_id, req.params.id, type, name, exp, up.url])
    res.status(201).json({ id: r.insertId, doc_type: type, doc_name: name, expiry_date: exp, file_url: up.url })
  } catch (e) { next(e) }
}

// DELETE /api/transport/documents/:id
async function deleteBusDocument(req, res, next) {
  try {
    await ensureTables()
    const [r] = await pool.execute('DELETE FROM bus_documents WHERE id=? AND school_id=?', [req.params.id, req.user.school_id])
    if (!r.affectedRows) return res.status(404).json({ message: 'Document not found' })
    res.json({ success: true })
  } catch (e) { next(e) }
}

module.exports = { getStops, addStop, updateStop, deleteStop, reorderStops, setStudentStop, getBusDocuments, addBusDocument, deleteBusDocument }