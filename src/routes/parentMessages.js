/**
 * EnrollIQ — Parent ⇄ teacher messaging.
 * Save as:  D:\enrooliq\CMR\backend\src\routes\parentMessages.js     (loaded by parentApp.js — no server.js change)
 * Parent side:  /api/parent/messages/...      Teacher / admin side (for the later web + teacher-app screens): /api/parent/staff/threads/...
 */
const router = require('express').Router()
const multer = require('multer')
const { pool } = require('../db/pool')
const { ownChild, wrap } = require('../middleware/parentAuth')
const { protect } = require('../middleware/auth')
const D = require('../services/parentData')

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } })
const ALLOWED_MIME = /^(image\/(jpeg|png|webp)|application\/pdf)$/

async function saveAttachment(file, tag) {
  if (!file) return null
  if (!ALLOWED_MIME.test(file.mimetype)) { const e = new Error('Attach a JPG, PNG, WEBP or PDF file'); e.status = 400; throw e }
  if (!process.env.CLOUDINARY_CLOUD_NAME) { const e = new Error('Attachments are not enabled yet. Send the message without the file.'); e.status = 503; throw e }
  try { return (await require('../services/cloudinaryService').uploadBuffer(file.buffer, 'enrolliq/messages', `${tag}_${Date.now()}`)).url }
  catch (err) { console.error('[message upload]', err.message); const e = new Error('Could not upload the file. Try again.'); e.status = 502; throw e }
}
const sendErr = (res, e) => (e.status ? res.status(e.status).json({ message: e.message }) : null)

// who can this child's parent write to: class teacher + teachers assigned to the class
async function teachersFor(child) {
  const out = new Map()
  const ct = await D.classTeacher(child)
  if (ct) out.set(ct.id, { teacher_id: ct.id, name: ct.name, role: 'Class Teacher', subjects: [] })
  const [rows] = await pool.query(
    `SELECT ta.user_id, ta.subject, u.name FROM teacher_assignments ta JOIN users u ON u.id=ta.user_id
      WHERE u.school_id=? AND ta.class=? AND (ta.section IS NULL OR ta.section='' OR ta.section=?) ORDER BY u.name`, [child.school_id, String(child.class), child.section || ''])
  for (const r of rows) {
    const t = out.get(r.user_id) || { teacher_id: r.user_id, name: r.name, role: 'Subject Teacher', subjects: [] }
    if (r.subject && !t.subjects.includes(r.subject)) t.subjects.push(r.subject)
    out.set(r.user_id, t)
  }
  return [...out.values()]
}

router.get('/messages/teachers', ownChild, wrap(async (req, res) => { res.json({ teachers: await teachersFor(req.child) }) }))

router.get('/messages/threads', wrap(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT t.id, t.student_id, t.subject, t.last_message_at, t.parent_unread, s.name AS student_name, u.name AS teacher_name,
            (SELECT body FROM pt_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_body,
            (SELECT attachment_url FROM pt_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_att
       FROM pt_threads t JOIN students s ON s.id=t.student_id LEFT JOIN users u ON u.id=t.teacher_id
      WHERE t.school_id=? AND t.parent_phone=? ORDER BY t.last_message_at DESC LIMIT 100`, [req.parent.school_id, req.parent.phone])
  res.json({
    threads: rows.map((r) => ({ id: r.id, subject: r.subject, student: { id: r.student_id, name: r.student_name }, teacher: r.teacher_name || 'Teacher',
      preview: r.last_body || (r.last_att ? 'Attachment' : ''), last_message_at: r.last_message_at, unread: r.parent_unread })),
    unread: rows.reduce((a, r) => a + r.parent_unread, 0),
  })
}))

async function ownThread(req, res) {
  const [[t]] = await pool.query(
    `SELECT t.*, s.name AS student_name, u.name AS teacher_name FROM pt_threads t JOIN students s ON s.id=t.student_id LEFT JOIN users u ON u.id=t.teacher_id
      WHERE t.id=? AND t.school_id=? AND t.parent_phone=?`, [req.params.id, req.parent.school_id, req.parent.phone])
  if (!t) { res.status(404).json({ message: 'Conversation not found' }); return null }
  return t
}

router.get('/messages/threads/:id', wrap(async (req, res) => {
  const t = await ownThread(req, res); if (!t) return
  const [msgs] = await pool.query(`SELECT id, sender_type, sender_name, body, attachment_url, created_at FROM pt_messages WHERE thread_id=? ORDER BY id ASC LIMIT 500`, [t.id])
  await pool.query(`UPDATE pt_threads SET parent_unread=0 WHERE id=?`, [t.id])
  res.json({ thread: { id: t.id, subject: t.subject, student: { id: t.student_id, name: t.student_name }, teacher: t.teacher_name || 'Teacher' }, messages: msgs })
}))

async function rateOk(phone) {
  const [[n]] = await pool.query(`SELECT COUNT(*) AS c FROM pt_messages m JOIN pt_threads t ON t.id=m.thread_id WHERE t.parent_phone=? AND m.sender_type='parent' AND m.created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)`, [phone])
  return n.c < 30
}

router.post('/messages/threads', upload.single('attachment'), wrap(async (req, res) => {
  const child_id = Number(req.body?.child_id), teacher_id = Number(req.body?.teacher_id)
  const subject = String(req.body?.subject || '').trim(), body = String(req.body?.body || '').trim()
  const [[child]] = await pool.query(`SELECT * FROM students WHERE id=? AND parent_phone=? AND school_id=?`, [child_id, req.parent.phone, req.parent.school_id])
  if (!child) return res.status(403).json({ message: 'Not authorized' })
  const teacher = (await teachersFor(child)).find((t) => t.teacher_id === teacher_id)
  if (!teacher) return res.status(400).json({ message: 'Choose a teacher from the list' })
  if (subject.length < 3 || subject.length > 140) return res.status(400).json({ message: 'Subject must be 3–140 characters' })
  if (body.length < 1 || body.length > 2000) return res.status(400).json({ message: 'Write a message (up to 2000 characters)' })
  if (!(await rateOk(req.parent.phone))) return res.status(429).json({ message: 'You have sent many messages in the last hour. Please wait a little.' })
  let att; try { att = await saveAttachment(req.file, 'pt') } catch (e) { if (sendErr(res, e)) return; throw e }
  const [t] = await pool.query(`INSERT INTO pt_threads (school_id, student_id, parent_phone, teacher_id, subject, teacher_unread) VALUES (?,?,?,?,?,1)`, [child.school_id, child.id, req.parent.phone, teacher_id, subject])
  await pool.query(`INSERT INTO pt_messages (thread_id, sender_type, sender_name, body, attachment_url) VALUES (?,?,?,?,?)`, [t.insertId, 'parent', child.parent_name || 'Parent', body, att])
  res.status(201).json({ id: t.insertId })
}))

router.post('/messages/threads/:id/reply', upload.single('attachment'), wrap(async (req, res) => {
  const t = await ownThread(req, res); if (!t) return
  const body = String(req.body?.body || '').trim()
  if (!body && !req.file) return res.status(400).json({ message: 'Write a message' })
  if (body.length > 2000) return res.status(400).json({ message: 'Message is too long (2000 characters max)' })
  if (!(await rateOk(req.parent.phone))) return res.status(429).json({ message: 'You have sent many messages in the last hour. Please wait a little.' })
  let att; try { att = await saveAttachment(req.file, 'pt') } catch (e) { if (sendErr(res, e)) return; throw e }
  const [[p]] = await pool.query(`SELECT parent_name FROM students WHERE id=?`, [t.student_id])
  await pool.query(`INSERT INTO pt_messages (thread_id, sender_type, sender_name, body, attachment_url) VALUES (?,?,?,?,?)`, [t.id, 'parent', p?.parent_name || 'Parent', body || null, att])
  await pool.query(`UPDATE pt_threads SET last_message_at=NOW(), teacher_unread=teacher_unread+1 WHERE id=?`, [t.id])
  res.status(201).json({ message: 'Sent' })
}))

/* ───────── teacher / admin side (UI comes in the next round, API is ready) ───────── */
const STAFF = ['teacher', 'admin', 'principal', 'chairman']
const needStaff = (req, res, next) => (STAFF.includes(req.user?.role) ? next() : res.status(403).json({ message: 'Staff access required' }))
const scope = (u) => (u.role === 'teacher' ? ['t.school_id=? AND t.teacher_id=?', [u.school_id, u.id]] : ['t.school_id=?', [u.school_id]])

router.get('/staff/threads', protect, needStaff, wrap(async (req, res) => {
  const [w, p] = scope(req.user)
  const [rows] = await pool.query(
    `SELECT t.id, t.subject, t.last_message_at, t.teacher_unread, t.teacher_id, s.name AS student_name, s.class, s.section, s.parent_name,
            (SELECT body FROM pt_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_body
       FROM pt_threads t JOIN students s ON s.id=t.student_id WHERE ${w} ORDER BY t.last_message_at DESC LIMIT 200`, p)
  res.json({ threads: rows })
}))
async function staffThread(req, res) {
  const [w, p] = scope(req.user)
  const [[t]] = await pool.query(`SELECT t.* FROM pt_threads t WHERE t.id=? AND ${w}`, [req.params.id, ...p])
  if (!t) { res.status(404).json({ message: 'Conversation not found' }); return null }
  return t
}
router.get('/staff/threads/:id', protect, needStaff, wrap(async (req, res) => {
  const t = await staffThread(req, res); if (!t) return
  const [msgs] = await pool.query(`SELECT id, sender_type, sender_name, body, attachment_url, created_at FROM pt_messages WHERE thread_id=? ORDER BY id`, [t.id])
  await pool.query(`UPDATE pt_threads SET teacher_unread=0 WHERE id=?`, [t.id])
  res.json({ thread: t, messages: msgs })
}))
router.post('/staff/threads/:id/reply', protect, needStaff, wrap(async (req, res) => {
  const t = await staffThread(req, res); if (!t) return
  const body = String(req.body?.body || '').trim()
  if (!body || body.length > 2000) return res.status(400).json({ message: 'Write a message (up to 2000 characters)' })
  await pool.query(`INSERT INTO pt_messages (thread_id, sender_type, sender_name, body) VALUES (?,?,?,?)`, [t.id, 'teacher', req.user.name, body])
  await pool.query(`UPDATE pt_threads SET last_message_at=NOW(), parent_unread=parent_unread+1 WHERE id=?`, [t.id])
  await pool.query(`INSERT INTO notifications (school_id, student_id, parent_phone, type, title, body, link) VALUES (?,?,?,?,?,?,?)`,
    [t.school_id, t.student_id, t.parent_phone, 'message', `New message from ${req.user.name}`, body.slice(0, 120), 'messages']).catch(() => {})
  res.status(201).json({ message: 'Sent' })
}))

module.exports = router