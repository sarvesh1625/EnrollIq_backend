/**
 * EnrollIQ — shared data helpers for the parent app routes.
 * Save as:  D:\enrooliq\CMR\backend\src\services\parentData.js
 */
const { pool } = require('../db/pool')
const R = require('../utils/attendanceRange')

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100
const DUE_STATUSES = ['Pending', 'Partial', 'Overdue']

async function feeSummary(studentId, schoolId) {
  const [rows] = await pool.query(
    `SELECT id, fee_type, amount, paid_amount, status, DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date,
            DATE_FORMAT(paid_date,'%Y-%m-%d') AS paid_date, payment_mode, reference_no
       FROM payments WHERE school_id=? AND student_id=? ORDER BY due_date ASC, id ASC`, [schoolId, studentId])
  const today = R.todayIST()
  let total = 0, paid = 0, outstanding = 0
  const due = [], receipts = []
  for (const p of rows) {
    const amt = Number(p.amount) || 0, pd = Number(p.paid_amount) || 0
    total += amt; paid += pd
    if (DUE_STATUSES.includes(p.status)) {
      const left = Math.max(amt - pd, 0)
      outstanding += left
      due.push({ id: p.id, fee_type: p.fee_type, amount: r2(amt), paid: r2(pd), due: r2(left), due_date: p.due_date, overdue: !!(p.due_date && p.due_date < today) })
    }
    if (pd > 0) receipts.push({ id: p.id, fee_type: p.fee_type, amount: r2(pd), paid_date: p.paid_date, mode: p.payment_mode, reference_no: p.reference_no, status: p.status })
  }
  const upcoming = due.filter((d) => d.due_date).sort((a, b) => (a.due_date < b.due_date ? -1 : 1))[0] || null
  receipts.sort((a, b) => ((b.paid_date || '') < (a.paid_date || '') ? -1 : 1))
  return {
    total: r2(total), paid: r2(paid), outstanding: r2(outstanding), discount: 0,
    next_due: upcoming ? { date: upcoming.due_date, amount: upcoming.due, fee_type: upcoming.fee_type } : null,
    due, receipts,
  }
}

function categorize(title, body, stored) {
  if (stored) return stored
  const t = `${title || ''} ${body || ''}`.toLowerCase()
  if (/holiday|vacation|closed|no school|off on/.test(t)) return 'holiday'
  if (/circular|fee|policy|rule|uniform|notice|guideline|regulation/.test(t)) return 'circular'
  return 'update'
}

// announcements this parent should see: audience All, or Grade-wise for one of their children's classes
async function noticesFor(parent, children, { limit = 50 } = {}) {
  const classes = [...new Set(children.map((c) => String(c.class)))]
  const params = [parent.phone, parent.school_id]
  let aud = `a.audience='All'`
  if (classes.length) { aud += ` OR (a.audience='Grade-wise' AND a.audience_filter IN (${classes.map(() => '?').join(',')}))`; params.push(...classes) }
  params.push(Number(limit))
  const [rows] = await pool.query(
    `SELECT a.id, a.title, a.body, a.audience, a.audience_filter, a.category,
            COALESCE(a.sent_at, a.created_at) AS sent_at,
            (SELECT 1 FROM notice_reads nr WHERE nr.announcement_id=a.id AND nr.parent_phone=?) AS is_read
       FROM announcements a
      WHERE a.school_id=? AND (a.status='Sent' OR a.status IS NULL) AND (${aud})
      ORDER BY COALESCE(a.sent_at, a.created_at) DESC, a.id DESC LIMIT ?`,
    params)
  return rows.map((r) => ({
    id: r.id, title: r.title, body: r.body, category: categorize(r.title, r.body, r.category),
    sent_at: r.sent_at, audience: r.audience, is_read: !!r.is_read,
  }))
}

// class_posts visible to a student (class + optional section, or targeted at the student)
const POST_VISIBLE_SQL = `(cp.student_id=? OR (cp.student_id IS NULL AND cp.class_name=? AND (cp.section IS NULL OR cp.section='' OR cp.section=?)))`
const postVisibleParams = (s) => [s.id, String(s.class), s.section || '']

function parseAtt(v) {
  if (!v) return []
  if (Array.isArray(v)) return v
  try { const j = JSON.parse(v); return Array.isArray(j) ? j : [] } catch { return [] }
}

async function classTeacher(child) {
  const [[r]] = await pool.query(
    `SELECT u.id, u.name FROM classes c JOIN users u ON u.id=c.teacher_id
      WHERE c.school_id=? AND c.name=? AND (c.section=? OR c.section IS NULL OR c.section='' OR ?='') ORDER BY (c.section=?) DESC LIMIT 1`,
    [child.school_id, String(child.class), child.section || '', child.section || '', child.section || ''])
  return r || null
}

// Parent notification preferences (Settings → Notification Preferences). Call from any push sender:
//   if (await prefAllows(phone, type)) sendPush(...)
const PREF_GROUP = { message: 'messages', event: 'events', absent: 'alerts', fee: 'alerts', transport: 'alerts', sos: 'alerts', alert: 'alerts' }
async function prefAllows(phone, type) {
  const g = PREF_GROUP[type] || 'updates'
  const [[p]] = await pool.query('SELECT updates, messages, events, alerts FROM parent_prefs WHERE phone=?', [phone])
  return !p || !!p[g]
}

module.exports = { prefAllows, r2, DUE_STATUSES, feeSummary, categorize, noticesFor, POST_VISIBLE_SQL, postVisibleParams, parseAtt, classTeacher }