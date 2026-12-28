/**
 * EnrollIQ — small in-memory request limiter (no extra package needed).
 *
 *   const { limit, onlyPost } = require('./middleware/rateLimit')
 *   app.use('/api/auth/login', onlyPost(limit({ name: 'login', max: 10, windowMs: 15 * 60e3, key: (req) => req.body?.email })))
 *
 * Counts are kept per server process. That is right while the backend runs as ONE Node process
 * (the Hostinger default). If you ever run several copies, move the counters to the database or Redis.
 * Without `key`, the visitor's IP is used. Set  TRUST_PROXY  correctly (see server.js) so every
 * visitor has their own IP, not the proxy's.
 */
const buckets = new Map()

const ipOf = (req) => req.ip || req.socket?.remoteAddress || 'unknown'

function limit({ name, max, windowMs, key, message }) {
  return function limiter(req, res, next) {
    let id
    try { id = key ? key(req) : ipOf(req) } catch { id = null }
    id = String(id == null || id === '' ? ipOf(req) : id).toLowerCase().slice(0, 120)
    const k = `${name}:${id}`
    const now = Date.now()
    let b = buckets.get(k)
    if (!b || now > b.reset) { b = { n: 0, reset: now + windowMs }; buckets.set(k, b) }
    b.n += 1
    if (b.n > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((b.reset - now) / 1000))))
      return res.status(429).json({ message: message || 'Too many attempts. Please wait a few minutes and try again.' })
    }
    next()
  }
}

// run a limiter only for POST requests (so reading a page is never counted)
const onlyPost = (mw) => (req, res, next) => (req.method === 'POST' ? mw(req, res, next) : next())

// forget finished windows, so memory never grows
setInterval(() => {
  const now = Date.now()
  for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k)
}, 60 * 1000).unref()

module.exports = { limit, onlyPost }