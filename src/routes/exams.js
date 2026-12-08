const router = require('express').Router()
const { protect } = require('../middleware/auth')
const { requireRoles, EXAM_STAFF } = require('../middleware/roles')
const { getExams, createExam, updateExam, deleteExam, getClasses, updateSubject, deleteSubject, getSubjects, createSubject, enterMarks, getMarks, generateReportCards, getStudentReportCard, submitMarks, verifyMarks, reopenMarks } = require('../controllers/examsController')
const staffOnly = requireRoles(...EXAM_STAFF)   // accountant / receptionist / transport manager cannot change exam data
router.use(protect)
router.get('/subjects',                     getSubjects)
router.post('/subjects',                    staffOnly, createSubject)
router.put('/subjects/:id',                 staffOnly, updateSubject)
router.delete('/subjects/:id',              deleteSubject)    // checks principal / admin / chairman itself
router.get('/classes',                      getClasses)
router.get('/report-card/:student_id',      getStudentReportCard)
router.get('/',                             getExams)
router.post('/',                            staffOnly, createExam)
router.put('/:id',                          staffOnly, updateExam)
router.delete('/:id',                       deleteExam)       // checks principal / admin / chairman itself
router.post('/:id/marks',                   staffOnly, enterMarks)
router.post('/:id/marks/submit',            staffOnly, submitMarks)
router.post('/:id/marks/verify',            verifyMarks)     // checks principal / admin / chairman itself
router.post('/:id/marks/reopen',            reopenMarks)     // checks principal / admin / chairman itself
router.get('/:id/marks',                    getMarks)
router.post('/:id/generate-report-cards',   staffOnly, generateReportCards)
module.exports = router