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
  /^\/api\/auth\/login/, /^\/api\/demo-request/, /^\/api\/audit/, /^\/api\/superadmin\/data\/pack\/.+\/chunk/, /^\/api\/driver\/(login|scan)/,
  // background calls that are not a person changing school data
  /^\/api\/push\//, /^\/api\/auth\/(logout|refresh|me)/, /^\/api\/communication\/notifications\/read-all/]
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

// Keeps the log readable and small: files / images / long text become short markers, empty values are dropped.
const FILE_LIKE = /^(data:[^;]+;base64,|\/9j\/|iVBOR)/
function clean(v, depth = 0) {
  if (v == null || v === '') return undefined
  if (depth > 3) return '\u2026'
  if (Array.isArray(v)) return v.length > 5 ? `${v.length} items` : v.map((x) => clean(x, depth + 1)).filter((x) => x !== undefined)
  if (typeof v === 'object') {
    const o = {}
    for (const [k, x] of Object.entries(v)) {
      const val = SECRET_KEY.test(k) ? '[hidden]' : clean(x, depth + 1)
      if (val !== undefined) o[k] = val
    }
    return o
  }
  if (typeof v === 'string') {
    if (FILE_LIKE.test(v) || v.length > 400 && !/\s/.test(v.slice(0, 200))) return '[file]'
    return v.length > 120 ? v.slice(0, 120) + '\u2026' : v
  }
  return v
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
    let details = JSON.stringify(clean({ ...(req.query || {}), ...(typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) }) || {})
    if (details.length > 1500) details = JSON.stringify({ note: 'Large change \u2014 details not stored' })
    if (details === '{}') details = null
    ensure().then(() => pool.execute(
      `INSERT INTO audit_logs (school_id, user_id, user_name, role, method, path, entity, entity_id, status, ip, details) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [w.school_id || null, w.user_id || null, (w.name || '').slice(0, 120) || null, w.role || null, req.method, path.slice(0, 200),
       (segs[0] || '').slice(0, 40), idSeg || null, res.statusCode, (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].slice(0, 60), details]
    )).catch((e) => console.error('[audit] write failed:', e.message))
  })
  next()
}


// ── Readable wording, used by the viewer (works on old rows too — nothing stored changes) ──
const ENTITY_LABEL = { leads: 'Leads', admissions: 'Admissions', students: 'Students', fees: 'Fees', communication: 'Communication', whatsapp: 'WhatsApp',
  transport: 'Transport', attendance: 'Attendance', exams: 'Exams', roles: 'Staff & roles', ai: 'AI tools', import: 'Data import', discovery: 'Discovery',
  ads: 'Ads', kit: 'School kit', academic: 'Academics', assistant: 'Assistant', branches: 'Branches', features: 'Features', 'ai-exams': 'AI exams',
  diary: 'Diary & homework', teacher: 'Teacher app', 'teacher-plus': 'Teacher app', parent: 'Parent app', driver: 'Driver app', superadmin: 'Super admin',
  group: 'Group', branding: 'Branding', payments: 'Payments', timetable: 'Timetable', 'exam-duties': 'Exam duties', textbooks: 'Textbooks', schools: 'School settings', auth: 'Account' }
const VERB = { POST: 'Added', PUT: 'Updated', PATCH: 'Updated', DELETE: 'Deleted' }
const SPECIAL = { approve: 'Approved', reject: 'Rejected', publish: 'Published', send: 'Sent', assign: 'Assigned', import: 'Imported', generate: 'Generated', cancel: 'Cancelled',
  convert: 'Converted', upload: 'Uploaded', reset: 'Reset', enable: 'Enabled', disable: 'Disabled', pay: 'Paid', 'mark-all': 'Marked', verify: 'Verified', delete: 'Deleted' }
const SUMMARY_KEYS = ['name', 'student_name', 'title', 'class', 'section', 'subject', 'date', 'amount', 'paid_amount', 'status', 'month', 'mode', 'reason', 'role', 'route_name', 'bus_no']
const label = (e) => ENTITY_LABEL[e] || (e ? e.replace(/-/g, ' ').replace(/^./, (m) => m.toUpperCase()) : 'Other')

/** A row from audit_logs -> same row plus { action, entity_label, summary } and a tidied details string. */
function describe(r) {
  const segs = String(r.path || '').split('/').filter(Boolean).filter((x) => x !== ':id')
  const rest = segs.slice(1)
  const last = rest[rest.length - 1]
  const verb = SPECIAL[last] || VERB[r.method] || r.method
  const noun = rest.filter((x) => !SPECIAL[x] || x !== last).map((x) => x.replace(/-/g, ' ')).join(' \u203a ')
  const action = `${verb} ${[label(r.entity), noun].filter(Boolean).join(' \u203a ')}`
  let d = null; try { d = r.details ? JSON.parse(r.details) : null } catch { d = null }
  d = d ? clean(d) : null
  const summary = d && typeof d === 'object' ? SUMMARY_KEYS.filter((k) => d[k] !== undefined && typeof d[k] !== 'object').slice(0, 4).map((k) => `${k.replace(/_/g, ' ')}: ${String(d[k]).slice(0, 40)}`).join(' \u00b7 ') : ''
  return { ...r, action, entity_label: label(r.entity), summary, details: d && Object.keys(d).length ? JSON.stringify(d) : null }
}

module.exports = { auditMiddleware, ensure, describe, label, ENTITY_LABEL }