/**
 * EnrollIQ — audit log: who changed what, when.
 * One middleware records every successful change (POST / PUT / PATCH / DELETE) made by a logged-in
 * school user, driver or super admin. Passwords, tokens and keys are never stored.
 *
 * server.js:   const { auditMiddleware } = require('./services/audit')
 *              app.use(auditMiddleware)          // put it right after express.json(), before the routes
 */
const { pool } = require('../db/pool')

const SKIP = [/^\/api\/bot\//, /^\/api\/assistant\//, /^\/api\/group\/assistant\//, /^\/api\/tracking\//, /^\/api\/gps\//, /^\/api\/payments\/public\//, /^\/api\/payments\/webhook\//,
  /^\/api\/auth\/login/, /^\/api\/demo-request/, /^\/api\/audit/, /^\/api\/superadmin\/data\/pack\/.+\/chunk/, /^\/api\/driver\/(login|scan)/]
const SECRET_KEY = /pass|pwd|token|secret|key|otp|credential|authorization|signature/i

let ready = null
function ensure() {
  if (!ready) ready = pool.query(`CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      school_id INT NULL, user_id INT NULL, user_name VARCHAR(120) NULL, role VARCHAR(30) NULL,
      method VARCHAR(8) NOT NULL, path VARCHAR(200) NOT NULL, entity VARCHAR(40) NULL, entity_id VARCHAR(40) NULL,
      status SMALLINT NULL, ip VARCHAR(60) NULL, details TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_school_time (school_id, created_at), INDEX idx_entity (school_id, entity, entity_id), INDEX idx_user (school_id, user_id)
    )`).catch((e) => { ready = null; console.error('[audit] table:', e.message) })
  return ready
}

function clean(v, depth = 0) {
  if (v == null || depth > 3) return v == null ? v : '…'
  if (Array.isArray(v)) return v.slice(0, 10).map((x) => clean(x, depth + 1)).concat(v.length > 10 ? [`…+${v.length - 10} more`] : [])
  if (typeof v === 'object') {
    const o = {}
    for (const [k, x] of Object.entries(v)) o[k] = SECRET_KEY.test(k) ? '[hidden]' : clean(x, depth + 1)
    return o
  }
  return typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : v
}

function who(req) {
  if (req.user) return { school_id: req.user.school_id, user_id: req.user.id, name: req.user.name, role: req.user.role }
  if (req.driver) return { school_id: req.driver.school_id, user_id: req.driver.id, name: req.driver.name, role: 'driver' }
  if (req.superAdmin) return { school_id: null, user_id: req.superAdmin.id || null, name: req.superAdmin.name || 'Super admin', role: 'superadmin' }
  return null
}

function auditMiddleware(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next()
  const url = req.originalUrl.split('?')[0]
  if (SKIP.some((r) => r.test(url))) return next()
  res.on('finish', () => {
    if (res.statusCode >= 400) return
    const w = who(req); if (!w) return
    const segs = url.replace(/^\/api\//, '').split('/').filter(Boolean)
    const idSeg = segs.find((s) => /^\d+$/.test(s))
    const path = '/' + segs.map((s) => (/^\d+$/.test(s) ? ':id' : s)).join('/')
    const details = JSON.stringify(clean({ ...(req.query || {}), ...(typeof req.body === 'object' ? req.body : {}) })).slice(0, 2000)
    ensure().then(() => pool.execute(
      `INSERT INTO audit_logs (school_id, user_id, user_name, role, method, path, entity, entity_id, status, ip, details) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [w.school_id || null, w.user_id || null, (w.name || '').slice(0, 120) || null, w.role || null, req.method, path.slice(0, 200),
       (segs[0] || '').slice(0, 40), idSeg || null, res.statusCode, (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].slice(0, 60), details]
    )).catch((e) => console.error('[audit] write failed:', e.message))
  })
  next()
}

module.exports = { auditMiddleware, ensure }