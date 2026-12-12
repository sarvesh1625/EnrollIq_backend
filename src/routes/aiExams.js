/**
 * src/routes/aiExams.js
 * Mount in server.js:  app.use('/api/ai-exams', require('./routes/aiExams'))
 *
 * Requires: npm install multer
 */
const router = require('express').Router()
const multer = require('multer')
const { protect } = require('../middleware/auth')
const { requireRoles, requireFeature, EXAM_STAFF } = require('../middleware/roles')
const {
  extractTopics,
  createPaper, listPapers, getPaperQuestions, approvePaper, updateQuestion, deleteQuestion,
  listAnswerSheets, approveAnswerSheet, deleteAnswerSheet,
  getInsights,
} = require('../controllers/aiExamController')
const { uploadAndGradePages, MAX_PAGES } = require('../controllers/multiPageGradeController')

// Lesson PDFs: kept in memory, up to 10 MB.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })
// Answer-sheet photos: at most MAX_PAGES pages, 3 MB each (the app shrinks photos before sending), so one request can never fill the server's memory.
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1000 * 1000, files: MAX_PAGES + 1 } })
const pageUpload = photoUpload.fields([{ name: 'images', maxCount: MAX_PAGES }, { name: 'image', maxCount: 1 }])
const acceptPages = (req, res, next) => pageUpload(req, res, (err) => {
  if (!err) return next()
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'A page is too large. Use photos under 3 MB.'
            : (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT' ? `You can upload up to ${MAX_PAGES} pages at a time.` : 'Could not read the upload.')
  res.status(400).json({ message: msg })
})

router.use(protect)
router.use(requireRoles(...EXAM_STAFF))     // accountant / receptionist / transport manager cannot use the AI exam tools
router.use(requireFeature('ai_exam_system')) // only schools whose plan includes the AI exam system (also stops direct calls that skip the hidden buttons)

router.post('/extract-topics',           upload.single('pdf'), extractTopics)

router.post('/papers',                  createPaper)
router.get('/papers/:examId',            listPapers)
router.get('/papers/:id/questions',      getPaperQuestions)
router.put('/papers/:id/approve',        approvePaper)
router.put('/questions/:id',             updateQuestion)
router.delete('/questions/:id',          deleteQuestion)

router.post('/answer-sheets',            acceptPages, uploadAndGradePages)
router.get('/answer-sheets/:examId',     listAnswerSheets)
router.post('/answer-sheets/:id/approve', approveAnswerSheet)
router.delete('/answer-sheets/:id',      deleteAnswerSheet)

router.get('/insights/:studentId/:examId', getInsights)
router.get('/class-insights', require('../controllers/teacherPlusClassController').classInsights)

module.exports = router