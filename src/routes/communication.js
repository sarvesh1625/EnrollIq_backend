/**
 * EnrollIQ — Communication routes
 * Save as:  backend/src/routes/communication.js   (already mounted in server.js as /api/communication)
 *
 * Sending and reading parent messages / broadcasts is limited to school management and office staff.
 * Stats and the activity feed stay open to any signed-in user (the admin dashboard uses the feed).
 */
const router = require('express').Router()
const { protect } = require('../middleware/auth')
const { requireRoles } = require('../middleware/roles')
const {
  getMessages, sendMessage,
  getAnnouncements, sendAnnouncement, getAudience, getClasses,
  getNotifications, markAllRead,
  getCommStats,
} = require('../controllers/communicationController')

const COMM_STAFF = requireRoles('admin', 'chairman', 'principal', 'super_admin', 'staff')

router.use(protect)
router.get('/stats',                    getCommStats)
router.get('/notifications',            getNotifications)
router.patch('/notifications/read-all', markAllRead)

router.get('/messages',                 COMM_STAFF, getMessages)
router.post('/messages',                COMM_STAFF, sendMessage)
router.get('/announcements',            COMM_STAFF, getAnnouncements)
router.post('/announcements',           COMM_STAFF, sendAnnouncement)
router.get('/audience',                 COMM_STAFF, getAudience)
router.get('/classes',                  COMM_STAFF, getClasses)

module.exports = router