require('dotenv').config()
const express = require('express')
const cors    = require('cors')
const path    = require('path')

const app  = express()
const PORT = process.env.PORT || 5000
const { auditMiddleware } = require('./services/audit')

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(cors({
  origin: function(origin, callback) {
    // allow non-browser clients (mobile app, curl) with no origin
    if (!origin) return callback(null, true)
    const allowed = [
      'http://localhost:5173',
      'http://localhost:8081',
      'http://localhost:19006',
      'https://enrolliq.io',
      process.env.CLIENT_URL,          // your Hostinger frontend domain
    ].filter(Boolean)
    // allow configured origins + local dev network (Expo on LAN)
    if (allowed.includes(origin) || origin.startsWith('http://192.168.') || origin.startsWith('http://10.')) {
      return callback(null, true)
    }
    // In production, reject unknown origins. Set ALLOW_ALL_ORIGINS=true to relax.
    if (process.env.ALLOW_ALL_ORIGINS === 'true') return callback(null, true)
    return callback(new Error('Not allowed by CORS'))
  },
  credentials: true,
}))
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf } }))   // rawBody is needed to check payment-gateway webhook signatures
app.use(express.urlencoded({ extended: true }))
app.use(auditMiddleware)   // records who changed what (after body parsing)
app.use('/uploads', express.static(path.join(__dirname, '../uploads')))
app.use((req, _res, next) => {
  console.log(`${new Date().toISOString().slice(11,19)}  ${req.method.padEnd(6)} ${req.path}`)
  next()
})

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status:'ok', db:'cmr_of_school', time: new Date().toISOString() })
})

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/api/auth',          require('./routes/auth'))
app.use('/api/leads',         require('./routes/leads'))
app.use('/api/schools',       require('./routes/schools'))
app.use('/api/admissions',    require('./routes/admissions'))
app.use('/api/students',      require('./routes/students'))
app.use('/api/fees',          require('./routes/fees'))
app.use('/api/communication', require('./routes/communication'))
app.use('/api/analytics',     require('./routes/analytics'))
app.use('/api/whatsapp',      require('./routes/whatsapp'))
app.use('/api/transport',     require('./routes/transport'))
app.use('/api/attendance',    require('./routes/attendance'))
app.use('/api/exams',         require('./routes/exams'))
app.use('/api/roles',         require('./routes/roles'))
app.use('/api/ai',            require('./routes/ai'))
app.use('/api/import',        require('./routes/import'))
app.use('/api/discovery',     require('./routes/discovery'))
app.use('/api/ads',           require('./routes/ads'))
app.use('/api/kit', require('./routes/kit'))
app.use('/api/tracking', require('./routes/tracking'))
app.use('/api/academic', require('./routes/academic'))
app.use('/api/assistant', require('./routes/assistant'))
app.use('/api/branches', require('./routes/branches'))
app.use('/api/demo-request', require('./routes/demoRequest'))

const parentRouter                 = require('./routes/parent')
const { router: driverRouter }     = require('./routes/driver')
const { router: superAdminRouter } = require('./routes/superadmin')
app.use('/api/features', require('./routes/features'))
app.use('/api/ai-exams', require('./routes/aiExams'))
app.use('/api/diary', require('./routes/diary'))
app.use('/api/teacher', require('./routes/teacher'))

app.use('/api/parent', require('./routes/parentHomework'))             // parents hand in homework (each route checks the parent login itself)
app.use('/api/parent/transport', require('./routes/parentTransport'))   // must stay ABOVE /api/parent
app.use('/api/parent',     require('./routes/parentApp'))               // NEW parent app (Enroll Connect) — must stay ABOVE the old parent router
app.use('/api/parent',     parentRouter)
app.use('/api/driver',     driverRouter)
app.use('/api/superadmin/data', require('./routes/superadminData'))   // must stay ABOVE /api/superadmin
app.use('/api/superadmin', superAdminRouter)
app.use('/api/group', require('./routes/group'))
app.use('/api/branding', require('./routes/branding'))
app.use('/api/payments', require('./routes/payments'))   // online fee payments
app.use('/api/teacher-plus', require('./routes/teacherPlus'))
app.use('/api/teacher-plus', require('./routes/teacherPlusV2'))   // teacher app v2: leave, calendar, cover, lesson plans, submissions, report cards
app.use('/api/photos', require('./routes/photos'))   // staff profile photo (teacher app)
app.use('/api/timetable', require('./routes/timetable'))
app.use('/api/push', require('./routes/push'))
app.use('/api/exam-duties', require('./routes/examDuties'))
app.use('/api/audit', require('./routes/audit'))
app.use('/api/bot', require('./routes/bot'))
app.use('/api/textbooks', require('./routes/textbooks'))

// ── Error Handlers (must be LAST) ─────────────────────────────────────────────
app.use(require('./middleware/errorHandler').notFound)
app.use(require('./middleware/errorHandler').errorHandler)

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀  Backend running  → http://localhost:${PORT}`)
  console.log(`🗄️   Database        → cmr_of_school (MySQL)`)
  console.log(`🌐  Frontend origin  → ${process.env.CLIENT_URL || 'http://localhost:5173'}\n`)
  require('./services/feeReminders').startFeeReminderScheduler()
  require('./controllers/examDutiesController').startDutyReminders()   // runs only if DUTY_REMINDERS=on
  require('./services/transportEta').startEtaAlerts()          // runs only if ETA_ALERTS=on
  require('./services/textbookService').startWorker()          // reads uploaded textbooks in the background
})