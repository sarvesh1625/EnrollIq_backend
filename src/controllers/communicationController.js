/**
 * EnrollIQ — Communication (admin website)
 * Save as:  backend/src/controllers/communicationController.js
 *
 * What is REAL here:  messages and broadcasts reach parents through the PARENT APP
 * (a notification inside the app + a phone push). No WhatsApp / SMS / Email provider is
 * connected for these, so the channel is always 'App' and is never reported as anything else.
 * Older rows saved as WhatsApp / SMS are still listed as they were.
 */
const { pool } = require('../db/pool')
const { notifyParent } = require('../services/notificationService')
const push = require('../services/push')

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10)
const int = (v, d, max) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : d }
const BODY_MAX = 1000, TITLE_MAX = 200, ANN_MAX = 2000

// the "who has seen the activity feed" marker (one row per admin user) is created the first time it is needed
let seenReady = null
function ensureSeen() {
  if (!seenReady) seenReady = pool.query(`CREATE TABLE IF NOT EXISTS comm_feed_seen (
      user_id INT NOT NULL PRIMARY KEY,
      seen_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch((e) => { seenReady = null; throw e })
  return seenReady
}

// ── Messages ────────────────────────────────────────────────────────────────
async function getMessages(req, res, next) {
  try {
    const { channel, search } = req.query
    const schoolId = req.user.school_id
    const limit = int(req.query.limit, 30, 100), offset = int(req.query.offset, 0, 1000000)
    let where = 'm.school_id = ?'; const params = [schoolId]
    if (channel && channel !== 'All') { where += ' AND m.channel = ?'; params.push(String(channel)) }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`
      where += ' AND (m.recipient_name LIKE ? OR m.recipient_phone LIKE ? OR m.body LIKE ? OR s.name LIKE ?)'
      params.push(q, q, q, q)
    }
    const from = `FROM messages m LEFT JOIN users u ON u.id = m.sent_by LEFT JOIN students s ON s.id = m.student_id`
    const [messages] = await pool.query(
      `SELECT m.*, u.name AS sent_by_name, s.name AS student_name, s.class AS student_class
       ${from} WHERE ${where} ORDER BY m.sent_at DESC, m.id DESC LIMIT ${limit} OFFSET ${offset}`, params)
    const [[count]] = await pool.query(`SELECT COUNT(*) AS total ${from} WHERE ${where}`, params)
    res.json({ messages, total: count.total })
  } catch (err) { next(err) }
}

async function sendMessage(req, res, next) {
  try {
    const schoolId = req.user.school_id
    const { student_id } = req.body
    const body = String(req.body.body || '').trim()
    if (!body) return res.status(400).json({ message: 'Write a message first.' })
    if (body.length > BODY_MAX) return res.status(400).json({ message: `Message is too long (max ${BODY_MAX} characters).` })
    const channel = req.body.channel || 'App'
    if (channel !== 'App') return res.status(400).json({ message: 'Only the parent app is connected for messages. WhatsApp, SMS and Email need a provider set up first.' })
    if (!student_id) return res.status(400).json({ message: 'Choose a student — the message goes to that student’s parent.' })

    const [[st]] = await pool.execute(
      `SELECT id, name, parent_name, parent_phone FROM students WHERE id=? AND school_id=?`, [student_id, schoolId])
    if (!st) return res.status(404).json({ message: 'Student not found.' })
    if (!last10(st.parent_phone)) return res.status(400).json({ message: 'This student has no parent phone number on file. Add one in Students first.' })

    const recipientName = st.parent_name || 'Parent'
    const [result] = await pool.execute(
      `INSERT INTO messages (school_id, sent_by, student_id, recipient_name, recipient_phone, channel, body, status)
       VALUES (?, ?, ?, ?, ?, 'App', ?, 'Sent')`,
      [schoolId, req.user.id, st.id, recipientName, st.parent_phone, body])
    const id = result.insertId

    const preview = body.length > 150 ? body.slice(0, 150) + '…' : body
    const ok = await notifyParent({ schoolId, studentId: st.id, parentPhone: st.parent_phone, type: 'message', title: 'New message from school', body: preview })

    // 'Delivered' = at least one phone is registered for this parent and was sent the push.
    let devices = 0
    if (ok) {
      try { await push.ensure(); const [[c]] = await pool.execute(`SELECT COUNT(*) AS c FROM push_tokens WHERE app_role='parent' AND phone=?`, [last10(st.parent_phone)]); devices = c.c } catch { /* push table unavailable: stay 'Sent' */ }
    }
    const status = !ok ? 'Failed' : devices > 0 ? 'Delivered' : 'Sent'
    await pool.execute('UPDATE messages SET status=? WHERE id=?', [status, id])

    const [[row]] = await pool.execute('SELECT * FROM messages WHERE id=?', [id])
    if (!ok) return res.status(502).json({ message: 'The message could not be delivered to the parent app. It is saved as Failed.', ...row })
    res.status(201).json({ ...row, devices })
  } catch (err) { next(err) }
}

// ── Announcements (broadcast) ───────────────────────────────────────────────
async function getAnnouncements(req, res, next) {
  try {
    const schoolId = req.user.school_id
    const limit = int(req.query.limit, 30, 100), offset = int(req.query.offset, 0, 1000000)
    const [announcements] = await pool.query(
      `SELECT a.*, u.name AS sent_by_name FROM announcements a
       LEFT JOIN users u ON u.id = a.sent_by
       WHERE a.school_id = ? ORDER BY a.sent_at DESC, a.id DESC LIMIT ${limit} OFFSET ${offset}`, [schoolId])
    const [[count]] = await pool.execute('SELECT COUNT(*) AS total FROM announcements WHERE school_id = ?', [schoolId])
    res.json({ announcements, total: count.total })
  } catch (err) { next(err) }
}

async function audienceStudents(schoolId, audience, filter) {
  let sql = `SELECT id, class, parent_phone FROM students WHERE school_id=? AND status='Active'`
  const p = [schoolId]
  if (audience === 'Grade-wise') { sql += ' AND class=?'; p.push(filter) }
  const [rows] = await pool.query(sql, p)
  const withPhone = rows.filter((r) => last10(r.parent_phone))
  return { all: rows, withPhone, parents: new Set(withPhone.map((r) => last10(r.parent_phone))).size }
}

// live "who will get this" number for the broadcast form
async function getAudience(req, res, next) {
  try {
    const audience = req.query.audience === 'Grade-wise' ? 'Grade-wise' : 'All'
    const filter = String(req.query.filter || '')
    if (audience === 'Grade-wise' && !filter) return res.json({ parents: 0, students: 0, without_phone: 0 })
    const a = await audienceStudents(req.user.school_id, audience, filter)
    res.json({ parents: a.parents, students: a.withPhone.length, without_phone: a.all.length - a.withPhone.length })
  } catch (err) { next(err) }
}

// the real class names in this school, for the grade picker
async function getClasses(req, res, next) {
  try {
    const [rows] = await pool.execute(`SELECT DISTINCT class FROM students WHERE school_id=? AND status='Active' AND class IS NOT NULL AND class<>''`, [req.user.school_id])
    const num = (s) => { const m = String(s).match(/\d+/); return m ? parseInt(m[0], 10) : 1000 }
    const classes = rows.map((r) => r.class).sort((a, b) => num(a) - num(b) || String(a).localeCompare(String(b)))
    res.json({ classes })
  } catch (err) { next(err) }
}

async function sendAnnouncement(req, res, next) {
  try {
    const schoolId = req.user.school_id
    const title = String(req.body.title || '').trim(), body = String(req.body.body || '').trim()
    if (!title || !body) return res.status(400).json({ message: 'Title and message are required.' })
    if (title.length > TITLE_MAX) return res.status(400).json({ message: `Title is too long (max ${TITLE_MAX} characters).` })
    if (body.length > ANN_MAX) return res.status(400).json({ message: `Message is too long (max ${ANN_MAX} characters).` })
    const channel = req.body.channel || 'App'
    if (channel !== 'App') return res.status(400).json({ message: 'Only the parent app is connected for broadcasts. WhatsApp and SMS need a provider set up first.' })
    const audience = req.body.audience === 'Grade-wise' ? 'Grade-wise' : 'All'
    const filter = audience === 'Grade-wise' ? String(req.body.audience_filter || '').trim() : ''
    if (audience === 'Grade-wise' && !filter) return res.status(400).json({ message: 'Choose which grade to send to.' })

    const a = await audienceStudents(schoolId, audience, filter)
    if (!a.withPhone.length) return res.status(400).json({ message: 'No parent with a phone number was found for this audience, so nothing was sent.' })

    const [result] = await pool.execute(
      `INSERT INTO announcements (school_id, sent_by, title, body, audience, audience_filter, channel, recipient_count, status)
       VALUES (?, ?, ?, ?, ?, ?, 'App', ?, 'Sent')`,
      [schoolId, req.user.id, title, body, audience, filter || null, a.parents])

    // one in-app notification per student (as before), written in bulk instead of one by one
    const preview = body.length > 150 ? body.slice(0, 150) + '…' : body
    for (let i = 0; i < a.withPhone.length; i += 500) {
      const chunk = a.withPhone.slice(i, i + 500).map((s) => [schoolId, s.id, s.parent_phone, 'announcement', title, body, null])
      await pool.query('INSERT INTO notifications (school_id, student_id, parent_phone, type, title, body, link) VALUES ?', [chunk])
    }
    // one phone push per parent (push service sends in batches of 100); never blocks or fails the broadcast
    const phones = [...new Set(a.withPhone.map((s) => last10(s.parent_phone)))]
    push.pushToPhones(phones, { title, body: preview, data: { type: 'announcement', link: null } }).catch(() => {})

    const [[row]] = await pool.execute('SELECT * FROM announcements WHERE id=?', [result.insertId])
    res.status(201).json(row)
  } catch (err) { next(err) }
}

// ── Activity feed (live from real events) ───────────────────────────────────
async function getNotifications(req, res, next) {
  try {
    const schoolId = req.user.school_id
    const items = []
    const safe = async (fn) => { try { await fn() } catch (e) { /* a module/table this school does not use */ } }

    await safe(async () => {
      const [rows] = await pool.execute(
        `SELECT id, parent_name, child_grade, lead_source, created_at FROM leads
         WHERE school_id=? AND created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) ORDER BY created_at DESC LIMIT 12`, [schoolId])
      for (const r of rows) items.push({ id: `lead-${r.id}`, type: 'lead_alert', title: `New lead: ${r.parent_name}`,
        body: [r.child_grade, r.lead_source].filter(Boolean).join(' · ') || 'New enquiry', link: '/leads', created_at: r.created_at })
    })
    await safe(async () => {
      const [rows] = await pool.execute(
        `SELECT a.id, a.created_at, COALESCE(a.student_name, s.name) AS name FROM admissions a LEFT JOIN students s ON s.id = a.student_id
         WHERE a.school_id=? AND a.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) ORDER BY a.created_at DESC LIMIT 10`, [schoolId])
      for (const r of rows) items.push({ id: `adm-${r.id}`, type: 'admission_update', title: `New admission${r.name ? ': ' + r.name : ''}`,
        body: 'Admission confirmed', link: '/admissions', created_at: r.created_at })
    })
    await safe(async () => {
      const [rows] = await pool.execute(
        `SELECT p.id, p.paid_amount, p.created_at, s.name FROM payments p LEFT JOIN students s ON s.id = p.student_id
         WHERE p.school_id=? AND p.paid_amount > 0 AND p.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) ORDER BY p.created_at DESC LIMIT 10`, [schoolId])
      for (const r of rows) items.push({ id: `pay-${r.id}`, type: 'fee_reminder', title: `Fee received${r.name ? ': ' + r.name : ''}`,
        body: `₹${Number(r.paid_amount).toLocaleString('en-IN')} paid`, link: '/fees', created_at: r.created_at })
    })
    await safe(async () => {
      const [[a]] = await pool.execute(
        `SELECT COUNT(*) c, TIMESTAMP(CURDATE()) AS day_start FROM class_attendance WHERE school_id=? AND date=CURDATE() AND status='Absent'`, [schoolId])
      if (a && a.c > 0) items.push({ id: 'abs-today', type: 'system', title: `${a.c} student${a.c > 1 ? 's' : ''} absent today`,
        body: 'Check attendance for follow-up', link: '/attendance', created_at: a.day_start })
    })

    // what this admin has already seen (saved, so it survives a refresh)
    let seenAt = null
    try { await ensureSeen(); const [[s]] = await pool.execute('SELECT seen_at FROM comm_feed_seen WHERE user_id=?', [req.user.id]); if (s) seenAt = new Date(s.seen_at) } catch { /* treat all as unread */ }

    items.sort((x, y) => new Date(y.created_at) - new Date(x.created_at))
    const notifications = items.slice(0, 20).map((n) => ({ ...n, is_read: seenAt && new Date(n.created_at) <= seenAt ? 1 : 0 }))
    res.json({ notifications, unread_count: notifications.filter((n) => !n.is_read).length })
  } catch (err) { next(err) }
}

async function markAllRead(req, res, next) {
  try {
    await ensureSeen()
    await pool.execute('INSERT INTO comm_feed_seen (user_id, seen_at) VALUES (?, NOW()) ON DUPLICATE KEY UPDATE seen_at = NOW()', [req.user.id])
    res.json({ message: 'All notifications marked as read' })
  } catch (err) { next(err) }
}

// ── Stats ───────────────────────────────────────────────────────────────────
async function getCommStats(req, res, next) {
  try {
    const schoolId = req.user.school_id
    const [[td]]  = await pool.execute(`SELECT COUNT(*) AS c FROM messages WHERE school_id=? AND DATE(sent_at)=CURDATE()`, [schoolId])
    const [[tot]] = await pool.execute(`SELECT COUNT(*) AS c FROM messages WHERE school_id=?`, [schoolId])
    const [[ann]] = await pool.execute(`SELECT COUNT(*) AS c FROM announcements WHERE school_id=?`, [schoolId])
    const [[fal]] = await pool.execute(`SELECT COUNT(*) AS c FROM messages WHERE school_id=? AND status='Failed'`, [schoolId])
    const out = { sent_today: td.c, total_messages: tot.c, announcements_sent: ann.c, failed: fal.c, parents_total: null, parents_on_app: null }
    try {   // how many parents can actually be reached on a phone
      const [rows] = await pool.execute(`SELECT DISTINCT parent_phone FROM students WHERE school_id=? AND status='Active' AND parent_phone IS NOT NULL AND parent_phone<>''`, [schoolId])
      const phones = [...new Set(rows.map((r) => last10(r.parent_phone)).filter(Boolean))]
      out.parents_total = phones.length
      if (phones.length) {
        await push.ensure()
        const [t] = await pool.query(`SELECT DISTINCT phone FROM push_tokens WHERE app_role='parent' AND phone IN (?)`, [phones])
        out.parents_on_app = t.length
      } else out.parents_on_app = 0
    } catch { /* leave null: the page hides the line */ }
    res.json(out)
  } catch (err) { next(err) }
}

module.exports = { getMessages, sendMessage, getAnnouncements, sendAnnouncement, getAudience, getClasses, getNotifications, markAllRead, getCommStats }