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
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100)
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' }
    if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`
    const res = await fetch(EXPO_URL, { method: 'POST', headers,
      body: JSON.stringify(chunk.map((to) => ({ to, title: String(title || '').slice(0, 100), body: String(body || '').slice(0, 240), data: data || {}, sound: 'default', channelId: 'default' }))) })
    const j = await res.json().catch(() => ({}))
    const dead = []
    ;(j.data || []).forEach((t, k) => { if (t.status === 'error' && t.details?.error === 'DeviceNotRegistered') dead.push(chunk[k]) })
    if (dead.length) await pool.query('DELETE FROM push_tokens WHERE token IN (?)', [dead])
  }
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

module.exports = { ensure, registerToken, removeToken, pushToPhones, pushToUsers, validToken }