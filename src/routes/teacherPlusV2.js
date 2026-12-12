/**
 * EnrollIQ — Teacher app v2 routes.
 * Save as:  backend/src/routes/teacherPlusV2.js
 * Mount in server.js, on the line right AFTER the existing teacher-plus line:
 *     app.use('/api/teacher-plus', require('./routes/teacherPlusV2'))
 */
const router = require('express').Router()
const { protect } = require('../middleware/auth')
const staff = require('../controllers/teacherPlusStaffController')
const cls = require('../controllers/teacherPlusClassController')

router.use(protect)

// leave
router.get('/leave',                 staff.leave)
router.post('/leave',                staff.applyLeave)
router.post('/leave/:id/cancel',     staff.cancelLeave)
router.get('/leave-admin',           staff.leaveAll)
router.post('/leave/:id/decide',     staff.decideLeave)
// calendar & notices
router.get('/calendar',              staff.calendar)
router.post('/calendar/events',      staff.addEvent)
router.delete('/calendar/events/:id', staff.deleteEvent)
// substitution / cover
router.get('/cover/teachers',        staff.coverTeachers)
router.get('/cover/mine',            staff.myCover)
router.post('/cover',                staff.requestCover)
router.post('/cover/:id/respond',    staff.respondCover)
router.post('/cover/:id/cancel',     staff.cancelCover)
// staff attendance
router.get('/staff-attendance/access', staff.staffAccess)
router.get('/staff-attendance',      staff.staffAttendance)
router.post('/staff-attendance',     staff.saveStaffAttendance)
// lesson plans
router.get('/lesson-plans',          cls.lessonPlans)
router.post('/lesson-plans',         cls.createLessonPlan)
router.patch('/lesson-plans/:id/chapters/:cid', cls.toggleChapter)
router.delete('/lesson-plans/:id',   cls.deleteLessonPlan)
// homework submissions
router.get('/homework/review-summary', cls.reviewSummary)
router.get('/homework/:postId/submissions', cls.submissions)
router.post('/homework/:postId/submissions/:studentId/review', cls.reviewSubmission)
// report cards
router.get('/report-cards/summary',  cls.reportCardSummary)
router.post('/report-cards/generate', cls.reportCardGenerate)
router.post('/report-cards/publish', cls.reportCardPublish)

module.exports = router