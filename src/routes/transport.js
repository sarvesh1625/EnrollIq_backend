const router = require('express').Router()
const multer = require('multer')
const { protect } = require('../middleware/auth')
const {
  getDashboard, getBuses, createBus, updateBus,
  getRoutes, createRoute, updateRoute,
  getDrivers, createDriver, updateDriver,
  driverLogin, scanStudent,
  getAttendance, enrollStudent,
  updateBusLocation, getBusLocation,
  getNotifications, getEnrolled,
  startDropSession, getStudentsWithStops,
} = require('../controllers/transportController')
const X = require('../controllers/transportExtrasController')

// bus documents: PDF or image, up to 5 MB, kept in memory and sent to Cloudinary
const docUpload = multer({
  storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => (/^(application\/pdf|image\/(jpeg|png|webp))$/.test(file.mimetype) ? cb(null, true) : cb(new Error('Only PDF, JPG, PNG or WEBP files are allowed'))),
})
const takeDoc = (req, res, next) => docUpload.single('file')(req, res, (e) => (e ? res.status(400).json({ message: e.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 5 MB)' : e.message }) : next()))

router.use(protect)

router.get('/dashboard',            getDashboard)
router.get('/buses',                getBuses)
router.post('/buses',               createBus)
router.get('/routes',               getRoutes)
router.post('/routes',              createRoute)
router.get('/drivers',              getDrivers)
router.post('/drivers',             createDriver)
router.post('/driver-login',        driverLogin)
router.post('/scan',                scanStudent)
router.get('/attendance',           getAttendance)
router.post('/enroll-student',      enrollStudent)
router.post('/bus-location',        updateBusLocation)
router.get('/bus-location/:bus_id', getBusLocation)
router.get('/notifications',        getNotifications)
router.get('/enrolled',             getEnrolled)
router.post('/start-drop', startDropSession)
router.get('/students-with-stops', getStudentsWithStops) // in driver routes
router.put('/buses/:id',   updateBus)
router.put('/routes/:id',  updateRoute)
router.put('/drivers/:id', updateDriver)

// route stops + which stop each student uses
router.get('/routes/:id/stops',        X.getStops)
router.post('/routes/:id/stops',       X.addStop)
router.put('/routes/:id/stops-order',  X.reorderStops)
router.put('/stops/:id',               X.updateStop)
router.delete('/stops/:id',            X.deleteStop)
router.put('/students/:studentId/stop', X.setStudentStop)

// bus documents (Cloudinary)
router.get('/buses/:id/documents',     X.getBusDocuments)
router.post('/buses/:id/documents',    takeDoc, X.addBusDocument)
router.delete('/documents/:id',        X.deleteBusDocument)

module.exports = router