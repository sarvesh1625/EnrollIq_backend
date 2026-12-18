const router = require('express').Router()
const { protect } = require('../middleware/auth')
const { login, getMe, changePassword } = require('../controllers/authController')

// Mobile-number login, OTP login and forgot/reset password (teacher app). Mobile logins are handled
// there; an email login falls straight through to the original login below.
router.use(require('./authOtp'))

router.post('/login',   login)
router.get('/me',       protect, getMe)
router.put('/password', protect, changePassword)
module.exports = router