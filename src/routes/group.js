const router = require('express').Router()
const { protect, requireChairman } = require('../middleware/auth')
const { getOverview, listBranches } = require('../controllers/groupDashboardController')
const c = require('../controllers/botController')

router.use(protect, requireChairman)
router.get ('/overview',       getOverview)
router.get ('/branches',       listBranches)
router.post('/assistant/ask',  c.ask('chairman'))   // chairman chat, now served by the new AI engine

module.exports = router