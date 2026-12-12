/**
 * EnrollIQ — parents hand in homework from the parent app (feeds the teacher's "Submissions" screen).
 * Save as:  backend/src/routes/parentHomework.js
 * Mount in server.js ABOVE the two existing  app.use('/api/parent', …)  lines:
 *     app.use('/api/parent', require('./routes/parentHomework'))
 * (Each route carries its own parent login check, so the parent login routes are untouched.)
 */
const router = require('express').Router()
const multer = require('multer')
const { pool } = require('../db/pool')
const { parentAuth, ownChild, wrap } = require('../middleware/parentAuth')
const D = require('../services/parentData')

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 5 } })
const ALLOWED = /^(image\/(jpeg|png|webp)|application\/pdf)$/

async function visiblePost(req, res) {
  const [[post]] = await pool.query(
    `SELECT cp.* FROM class_posts cp WHERE cp.id=? AND cp.school_id=? AND cp.post_type='homework' AND ${D.POST_VISIBLE_SQL}`,
    [req.params.postId, req.child.school_id, ...D.postVisibleParams(req.child)])
  if (!post) { res.status(404).json({ message: 'Homework not found' }); return null }
  return post
}

// GET /api/parent/homework/:postId/submission?child_id=
router.get('/homework/:postId/submission', parentAuth, ownChild, wrap(async (req, res) => {
  const post = await visiblePost(req, res); if (!post) return
  const [[s]] = await pool.query(`SELECT status, note, files, remark, submitted_at FROM homework_submissions WHERE post_id=? AND student_id=?`, [post.id, req.child.id])
  let files = []; try { files = JSON.parse(s?.files || '[]') } catch {}
  res.json(s ? { submitted: true, status: s.status, note: s.note, files, remark: s.remark, submitted_at: s.submitted_at } : { submitted: false })
}))

// POST /api/parent/homework/:postId/submit   (multipart: child_id, note?, files[])
router.post('/homework/:postId/submit', parentAuth, upload.array('files', 5), ownChild, wrap(async (req, res) => {
  const post = await visiblePost(req, res); if (!post) return
  const note = String(req.body?.note || '').trim().slice(0, 1000)
  const [[old]] = await pool.query(`SELECT status, files FROM homework_submissions WHERE post_id=? AND student_id=?`, [post.id, req.child.id])
  if (old && old.status === 'reviewed') return res.status(409).json({ message: 'The teacher has already checked this homework.' })
  const files = req.files || []
  if (!files.length && !note) return res.status(400).json({ message: 'Attach a photo or write a note.' })
  if (files.some(f => !ALLOWED.test(f.mimetype))) return res.status(400).json({ message: 'Attach JPG, PNG, WEBP or PDF files only.' })
  let urls = []
  if (files.length) {
    if (!process.env.CLOUDINARY_CLOUD_NAME) return res.status(503).json({ message: 'File upload is not enabled yet. Send a note instead.' })
    try { urls = await Promise.all(files.map((f, i) => require('../services/cloudinaryService').uploadBuffer(f.buffer, 'enrolliq/homework', `hw${post.id}_${req.child.id}_${Date.now()}_${i}`).then(r => r.url))) }
    catch (e) { console.error('[homework upload]', e.message); return res.status(502).json({ message: 'Could not upload the files. Try again.' }) }
  } else if (old) { try { urls = JSON.parse(old.files || '[]') } catch {} }
  await pool.query(
    `INSERT INTO homework_submissions (school_id, post_id, student_id, note, files, status, submitted_at) VALUES (?,?,?,?,?,'submitted',NOW())
     ON DUPLICATE KEY UPDATE note=VALUES(note), files=VALUES(files), status='submitted', submitted_at=NOW()`,
    [req.child.school_id, post.id, req.child.id, note || null, JSON.stringify(urls)])
  res.status(201).json({ message: 'Homework submitted' })
}))

module.exports = router