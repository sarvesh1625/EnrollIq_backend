/**
 * EnrollIQ — phone push notifications (Expo Push Service → FCM on Android).
 * Parent / teacher / driver apps register their device token; every in-app notification
 * is also pushed to the phone. Nothing here can break the normal notification flow.
 *
 * Optional env:  EXPO_ACCESS_TOKEN  (only if you turn on "enhanced security" in your Expo account)
 */
const { pool } = require('../db/pool')

const EXPO_URL = 'https://exp.host/--/api/v2/push/send'
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10)
const validToken = (t) => /^(Expo|Exponent)PushToken\[[\w-]+\]$/.test(String(t || ''))

let ready = null
function ensure() {
  if (!ready) ready = pool.query(`CREATE TABLE IF NOT EXISTS push_tokens (
      id INT AUTO_INCREMENT PRIMARY KEY,
      token VARCHAR(200) NOT NULL UNIQUE,
      app_role VARCHAR(12) NOT NULL,            -- parent | staff | driver
      phone VARCHAR(10) NULL,                   -- parents: last 10 digits
      user_id INT NULL, school_id INT NULL,
      platform VARCHAR(10) NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_phone (phone), INDEX idx_user (app_role, user_id)
    )`).catch((e) => { ready = null; console.error('[push] table:', e.message) })
  return ready
}

async function registerToken({ token, appRole, phone, userId, schoolId, platform }) {
  if (!validToken(token)) { const e = new Error('Not a valid push token'); e.status = 400; throw e }
  await ensure()
  await pool.execute(
    `INSERT INTO push_tokens (token, app_role, phone, user_id, school_id, platform) VALUES (?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE app_role=VALUES(app_role), phone=VALUES(phone), user_id=VALUES(user_id), school_id=VALUES(school_id), platform=VALUES(platform)`,
    [token, appRole, phone ? last10(phone) : null, userId || null, schoolId || null, platform || null])
}
async function removeToken(token) { await ensure(); await pool.execute('DELETE FROM push_tokens WHERE token=?', [token]) }

async function send(tokens, { title, body, data }) {
  const tickets = []
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100)
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' }
    if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`
    const res = await fetch(EXPO_URL, { method: 'POST', headers,
      body: JSON.stringify(chunk.map((to) => ({ to, title: String(title || '').slice(0, 100), body: String(body || '').slice(0, 240), data: data || {}, sound: 'default', channelId: 'default' }))) })
    const j = await res.json().catch(() => ({}))
    const dead = []
    ;(j.data || []).forEach((t, k) => {
      if (t.status === 'error') {
        // used to be silent — now the real reason (e.g. InvalidCredentials, MismatchSenderId) is written to the server log
        console.error('[push] Expo refused a push:', t.details?.error || '', '-', t.message || '')
        if (t.details?.error === 'DeviceNotRegistered') dead.push(chunk[k])
      }
      tickets.push({ token: chunk[k], ...t })
    })
    if (!res.ok && !(j.data || []).length) console.error('[push] Expo push service answered', res.status, JSON.stringify(j).slice(0, 200))
    if (dead.length) await pool.query('DELETE FROM push_tokens WHERE token IN (?)', [dead])
  }
  return tickets
}

/** Sends a test push to the caller's own phones, waits for Expo's delivery receipts, and says in plain words what happened. */
async function selfTest({ appRole, phone, userId }) {
  await ensure()
  const [rows] = appRole === 'parent'
    ? await pool.query('SELECT token, platform, updated_at FROM push_tokens WHERE app_role=? AND phone=?', ['parent', last10(phone)])
    : await pool.query('SELECT token, platform, updated_at FROM push_tokens WHERE app_role=? AND user_id=?', [appRole, userId])
  if (!rows.length) return { ok: false, devices: 0, message: 'This phone has not registered for notifications. Open the app on the installed build (not Expo Go), allow notifications, log out and log in again.' }
  const tickets = await send(rows.map((r) => r.token), { title: 'EnrollIQ test', body: 'If you can read this, notifications work on this phone.', data: { type: 'test' } })
  const bad = tickets.find((t) => t.status === 'error')
  if (bad) return { ok: false, devices: rows.length, message: explain(bad.details?.error, bad.message) }
  await new Promise((r) => setTimeout(r, 6000))   // receipts are ready a few seconds after sending
  try {
    const ids = tickets.map((t) => t.id).filter(Boolean)
    const res = await fetch('https://exp.host/--/api/v2/push/getReceipts', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ ids }) })
    const j = await res.json().catch(() => ({}))
    const rec = Object.values(j.data || {})
    const fail = rec.find((r) => r.status === 'error')
    if (fail) { console.error('[push] receipt error:', fail.details?.error, fail.message); return { ok: false, devices: rows.length, message: explain(fail.details?.error, fail.message) } }
    if (rec.length) return { ok: true, devices: rows.length, message: 'Sent. The phone should show “EnrollIQ test” within a few seconds.' }
  } catch (e) { console.error('[push] receipts:', e.message) }
  return { ok: true, devices: rows.length, message: 'Sent. Expo has not confirmed delivery yet. If nothing shows in a minute, check the phone’s notification settings for this app.' }
}
function explain(code, raw) {
  if (code === 'DeviceNotRegistered') return 'This phone’s notification token is no longer valid. Log out and log in again in the app.'
  if (code === 'InvalidCredentials' || code === 'MismatchSenderId') return 'Android notification keys are missing or wrong for this app build (Firebase / FCM). The app needs its google-services.json and the FCM key uploaded to Expo.'
  if (code === 'MessageRateExceeded') return 'Too many notifications were sent. Try again in a minute.'
  return `Expo could not deliver the notification${code ? ' (' + code + ')' : ''}${raw ? ': ' + String(raw).slice(0, 120) : ''}.`
}

/** Push to parents by phone number. Never throws. */
async function pushToPhones(phones, msg) {
  try {
    const list = [...new Set((phones || []).map(last10).filter(Boolean))]
    if (!list.length) return 0
    await ensure()
    const [rows] = await pool.query('SELECT token FROM push_tokens WHERE app_role=? AND phone IN (?)', ['parent', list])
    if (!rows.length) return 0
    await send(rows.map((r) => r.token), msg)
    return rows.length
  } catch (e) { console.error('[push] failed:', e.message); return 0 }
}

/** Push to staff / drivers by user id. Never throws. */
async function pushToUsers(appRole, userIds, msg) {
  try {
    const ids = [...new Set((userIds || []).filter(Boolean))]
    if (!ids.length) return 0
    await ensure()
    const [rows] = await pool.query('SELECT token FROM push_tokens WHERE app_role=? AND user_id IN (?)', [appRole, ids])
    if (!rows.length) return 0
    await send(rows.map((r) => r.token), msg)
    return rows.length
  } catch (e) { console.error('[push] failed:', e.message); return 0 }
}

module.exports = { ensure, registerToken, removeToken, pushToPhones, pushToUsers, validToken, selfTest }