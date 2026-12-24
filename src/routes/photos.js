/**
 * EnrollIQ — profile photo for the signed-in staff member (teacher app, etc.)
 * Save as:  src/routes/photos.js
 * Mounted in server.js as:  app.use('/api/photos', require('./routes/photos'))
 *
 *   GET    /api/photos/me   → { photo_url }
 *   POST   /api/photos/me   → multipart field "photo" (jpg / png / webp, up to 5 MB) → { photo_url }
 *   DELETE /api/photos/me   → removes the photo
 */
const router = require('express').Router()
const multer = require('multer')
const { pool } = require('../db/pool')
const { protect } = require('../middleware/auth')
const { uploadBuffer, isConfigured } = require('../services/cloudinaryService')

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(/^image\/(jpe?g|png|webp|heic|heif)$/i.test(file.mimetype) ? null : new Error('Please choose a JPG, PNG or WebP picture'), /^image\//i.test(file.mimetype)),
})
const one = (req, res, next) => upload.single('photo')(req, res, (err) => {
  if (!err) return next()
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'That picture is too large. Please choose one under 5 MB.' : err.message
  res.status(400).json({ message: msg })
})

router.use(protect)

router.get('/me', async (req, res, next) => {
  try {
    const [rows] = await pool.execute('SELECT photo_url FROM users WHERE id = ?', [req.user.id])
    res.json({ photo_url: rows[0]?.photo_url || null })
  } catch (e) { next(e) }
})

router.post('/me', one, async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No picture received' })
    if (!isConfigured()) return res.status(503).json({ message: 'Picture upload is not set up on the server yet' })
    const up = await uploadBuffer(req.file.buffer, `enrolliq/staff/${req.user.school_id || 0}`, `u${req.user.id}-${Date.now()}`)
    await pool.execute('UPDATE users SET photo_url = ? WHERE id = ?', [up.url, req.user.id])
    res.json({ photo_url: up.url })
  } catch (e) { next(e) }
})

router.delete('/me', async (req, res, next) => {
  try {
    await pool.execute('UPDATE users SET photo_url = NULL WHERE id = ?', [req.user.id])
    res.json({ photo_url: null })
  } catch (e) { next(e) }
})

module.exports = router