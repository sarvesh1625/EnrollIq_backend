/**
 * EnrollIQ — audit log viewer.   GET /api/audit?entity=&user=&method=&from=&to=&q=&page=
 * Mount in server.js:  app.use('/api/audit', require('./routes/audit'))
 */
const router = require('express').Router()
const { protect } = require('../middleware/auth')
const { pool } = require('../db/pool')
const { ensure, describe, label } = require('../services/audit')

router.use(protect)
router.use((req, res, next) => ['admin', 'chairman', 'principal'].includes(req.user.role) ? next() : res.status(403).json({ message: 'Only the admin, chairman or principal can see the audit log.' }))

router.get('/', async (req, res, next) => {
  try {
    await ensure()
    const { entity, user, method, from, to, q } = req.query
    const page = Math.max(1, parseInt(req.query.page) || 1), size = 50
    // background calls (phone registration, token refresh, notification read marks) are not shown, including older rows
    const where = ['school_id = ?', "path NOT LIKE '/push/%'", "path NOT LIKE '/auth/logout%'", "path NOT LIKE '/auth/refresh%'", "path NOT LIKE '/communication/notifications/read-all%'"], p = [req.user.school_id]
    if (entity) { where.push('entity = ?'); p.push(entity) }
    if (user)   { where.push('user_id = ?'); p.push(Number(user)) }
    if (method) { where.push('method = ?'); p.push(String(method).toUpperCase()) }
    if (from)   { where.push('created_at >= ?'); p.push(from) }
    if (to)     { where.push('created_at < DATE_ADD(?, INTERVAL 1 DAY)'); p.push(to) }
    if (q)      { where.push('(path LIKE ? OR details LIKE ? OR user_name LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`) }
    const W = where.join(' AND ')
    const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM audit_logs WHERE ${W}`, p)
    const [rows] = await pool.query(`SELECT id, user_id, user_name, role, method, path, entity, entity_id, status, ip, details, created_at
      FROM audit_logs WHERE ${W} ORDER BY id DESC LIMIT ? OFFSET ?`, [...p, size, (page - 1) * size])
    const [entities] = await pool.query('SELECT DISTINCT entity FROM audit_logs WHERE school_id=? AND entity<>\'\' ORDER BY entity', [req.user.school_id])
    const [users] = await pool.query('SELECT DISTINCT user_id, user_name FROM audit_logs WHERE school_id=? AND user_id IS NOT NULL ORDER BY user_name', [req.user.school_id])
    const names = entities.map((e) => e.entity)
    res.json({ rows: rows.map(describe), total, page, pages: Math.ceil(total / size), entities: names,
      entity_labels: Object.fromEntries(names.map((n) => [n, label(n)])), users })
  } catch (e) { next(e) }
})

module.exports = router