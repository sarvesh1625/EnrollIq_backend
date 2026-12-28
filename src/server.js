require('dotenv').config()
const express = require('express')
const cors    = require('cors')
const path    = require('path')

const app  = express()
const PORT = process.env.PORT || 5000
const { auditMiddleware } = require('./services/audit')
const { limit, onlyPost } = require('./middleware/rateLimit')

// ── Safety: a stray error in one request must never take the whole platform down ─────────────────
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack ? e.stack : e))
process.on('uncaughtException', (e) => { console.error('[uncaughtException]', e && e.stack ? e.stack : e); setTimeout(() => process.exit(1), 500).unref() })

// The backend sits behind Hostinger's proxy. Trust it, so req.ip is each visitor's real address
// (otherwise every visitor looks like the same IP and shared limits lock everybody out together).
// TRUST_PROXY = number of proxies in front of Node (default 1; use 2 if Cloudflare sits in front too).
app.disable('x-powered-by')
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1))
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
  next()
})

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

// ── Brute-force and spam protection (counted per visitor; many people sharing one school Wi-Fi are NOT blocked together) ──
const MIN15 = 15 * 60e3, HOUR = 60 * 60e3
const lc = (v) => String(v || '').trim().toLowerCase()
app.use('/api/auth/login',          onlyPost(limit({ name: "staff-login-id", max: 10, windowMs: MIN15, key: (r) => r.body?.email || r.body?.identifier || r.body?.mobile })))   // per account
app.use('/api/auth/login',          onlyPost(limit({ name: 'staff-login-ip', max: 300, windowMs: MIN15 })))                                                                  // flood guard per IP
app.use('/api/superadmin/login',    onlyPost(limit({ name: 'super-login', max: 10, windowMs: MIN15 })))
app.use('/api/parent/login',        onlyPost(limit({ name: 'parent-login-id', max: 15, windowMs: MIN15, key: (r) => String(r.body?.phone || '').replace(/\D/g, '').slice(-10) })))
app.use('/api/parent/login',        onlyPost(limit({ name: 'parent-login-ip', max: 300, windowMs: MIN15 })))
app.use('/api/discovery/enquire',   onlyPost(limit({ name: 'enquire', max: 10, windowMs: HOUR, message: 'Too many enquiries from this device. Please call the school directly.' })))
app.use('/api/demo-request',        onlyPost(limit({ name: 'demo', max: 5, windowMs: HOUR, message: 'Too many requests. Please try again later.' })))
app.use('/api/payments/public',     limit({ name: 'pay-public', max: 120, windowMs: 10 * 60e3 }))
app.use(auditMiddleware)   // records who changed what (after body parsing)
app.use('/uploads', express.static(path.join(__dirname, '../uploads')))
app.use((req, _res, next) => {
  if (req.path === '/health') return next()
  console.log(`${new Date().toISOString().slice(11,19)}  ${req.method.padEnd(6)} ${req.path}`)
  next()
})

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  // "ip" is the address this server sees for YOU. It must be your own public IP and differ between Wi-Fi and mobile data
  // (if it is always the same address, TRUST_PROXY is wrong and visitors share limits).
  res.json({ status:'ok', db:'cmr_of_school', time: new Date().toISOString(), ip: req.ip })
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
const server = app.listen(PORT, () => {
  console.log(`\n🚀  Backend running  → http://localhost:${PORT}`)
  console.log(`🗄️   Database        → cmr_of_school (MySQL)`)
  console.log(`🌐  Frontend origin  → ${process.env.CLIENT_URL || 'http://localhost:5173'}\n`)
  require('./services/feeReminders').startFeeReminderScheduler()
  require('./controllers/examDutiesController').startDutyReminders()   // runs only if DUTY_REMINDERS=on
  require('./services/transportEta').startEtaAlerts()          // runs only if ETA_ALERTS=on
  require('./services/textbookService').startWorker()          // reads uploaded textbooks in the background
})

// Long uploads and slow mobile networks are allowed, but connections can no longer hang forever.
server.keepAliveTimeout = 65 * 1000
server.headersTimeout   = 70 * 1000
server.requestTimeout   = 120 * 1000

// Restarts / redeploys: finish the requests in progress, then close the database cleanly.
function shutdown(sig) {
  console.log(`[${sig}] shutting down…`)
  server.close(() => { require('./db/pool').pool.end().catch(() => {}).finally(() => process.exit(0)) })
  setTimeout(() => process.exit(0), 10000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT',  () => shutdown('SIGINT'))