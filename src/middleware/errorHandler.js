/**
 * Global error handler — always returns JSON.
 *  • database / network problems never show their technical text to the user
 *  • "database too busy" answers 503 + Retry-After, so the apps can wait and retry
 */
const BUSY = new Set(['ER_CON_COUNT_ERROR', 'ER_TOO_MANY_USER_CONNECTIONS', 'ER_USER_LIMIT_REACHED', 'PROTOCOL_CONNECTION_LOST',
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_DEADLOCK'])
const isBusy = (err) => BUSY.has(err.code) || /Queue limit reached|Pool is closed|connect ETIMEDOUT/i.test(err.message || '')
const isTechnical = (err) => !!(err.sql || err.sqlMessage || err.sqlState || /^ER_/.test(err.code || '') || /^E[A-Z]+$/.test(err.code || ''))

function errorHandler(err, req, res, next) {
  console.error(`[${new Date().toISOString()}] ${req.method} ${req.path} →`, err.message)
  if (res.headersSent) return next(err)

  if (err.name === 'MulterError') {
    return res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large. Please choose a smaller one.' : 'The file could not be uploaded. Please check it and try again.' })
  }
  if (isBusy(err)) {
    res.set('Retry-After', '5')
    return res.status(503).json({ message: 'The server is busy right now. Please try again in a few seconds.' })
  }

  const status = err.status || err.statusCode || 500
  if (status >= 500 && isTechnical(err)) return res.status(500).json({ message: 'Something went wrong on our side. Please try again.' })
  res.status(status).json({ message: err.message || 'Internal server error' })
}

/** 404 handler for unknown routes */
function notFound(req, res) {
  res.status(404).json({ message: `Route ${req.method} ${req.path} not found` })
}

module.exports = { errorHandler, notFound }