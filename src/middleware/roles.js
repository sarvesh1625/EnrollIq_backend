/**
 * EnrollIQ — role guard for the exam screens
 * Save as: backend/src/middleware/roles.js
 */
// who may create exams / subjects, enter marks, run the AI exam tools
const EXAM_STAFF = ['admin', 'chairman', 'principal', 'exam_coordinator', 'super_admin', 'teacher', 'staff']

function requireRoles(...roles) {
  return (req, res, next) => {
    if (roles.includes(req.user && req.user.role)) return next()
    res.status(403).json({ message: 'You do not have access to this.' })
  }
}
// the school's plan (or a super-admin override) must include the feature — same rule the app uses to show or hide the menu
function requireFeature(key) {
  return async (req, res, next) => {
    try {
      const { resolveFeatures } = require('../controllers/featuresController')
      const { features } = await resolveFeatures(req.user.school_id)
      if (features[key]) return next()
      res.status(403).json({ message: "This feature is not included in your school's plan." })
    } catch (e) { next(e) }
  }
}
module.exports = { requireRoles, requireFeature, EXAM_STAFF }