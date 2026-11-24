/** Mount in server.js:  app.use('/api/exam-duties', require('./routes/examDuties')) */
const router = require('express').Router()
const { protect } = require('../middleware/auth')
const c = require('../controllers/examDutiesController')
router.use(protect)
// teacher
router.get ('/mine',                  c.mine)
router.post('/duties/:id/acknowledge', c.acknowledge)
router.post('/duties/:id/swap',        c.requestSwap)
// admin
router.get   ('/sessions',            c.listSessions)
router.post  ('/sessions',            c.createSession)
router.put   ('/sessions/:id',        c.updateSession)
router.delete('/sessions/:id',        c.deleteSession)
router.post  ('/sessions/:id/assign', c.assign)
router.delete('/duties/:id',          c.removeDuty)
router.post  ('/duties/:id/reassign', c.reassign)
router.get   ('/workload',            c.workload)
router.get   ('/staff',               c.staff)
module.exports = router