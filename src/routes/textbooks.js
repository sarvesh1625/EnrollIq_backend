/**
 * src/routes/textbooks.js
 * Mount in server.js:  app.use('/api/textbooks', require('./routes/textbooks'))
 * Requires: npm install multer pdf-parse@1.1.1 pdf-lib
 */
const router = require('express').Router()
const multer = require('multer')
const path = require('path')
const { protect } = require('../middleware/auth')
const { requireRoles, requireFeature, EXAM_STAFF } = require('../middleware/roles')
const c = require('../controllers/textbookController')

// books go to disk (not memory): a whole book can be tens of MB
const MAX_MB = Number(process.env.TEXTBOOK_MAX_MB) || 60
const upload = multer({
  storage: multer.diskStorage({
    destination: c.STORE_DIR,
    filename: (req, file, cb) => cb(null, 'upload-' + Date.now() + '-' + Math.round(Math.random() * 1e9) + '.part'),
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
})
const acceptBook = (req, res, next) => upload.single('pdf')(req, res, (err) => {
  if (!err) return next()
  res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? `The PDF is larger than ${MAX_MB} MB.` : 'Could not read the upload.' })
})

router.use(protect)
router.use(requireRoles(...EXAM_STAFF))
router.use(requireFeature('ai_exam_system'))

router.get('/',                      c.listBooks)
router.post('/',                     acceptBook, c.createBook)
router.get('/:id',                   c.getBook)
router.put('/:id',                   c.updateBook)
router.delete('/:id',                c.deleteBook)
router.post('/:id/start',            c.startBook)
router.get('/:id/pages/:n',          c.getPage)
router.post('/:id/detect-chapters',  c.detectChapters)
router.put('/:id/chapters',          c.saveChapters)

module.exports = router