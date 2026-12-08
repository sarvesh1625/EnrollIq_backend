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
module.exports = { requireRoles, EXAM_STAFF }