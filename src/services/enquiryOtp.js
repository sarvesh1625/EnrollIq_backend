/**
 * Phone check for the public "Book a free consultation" form, using the MSG91 OTP widget.
 * Save as: backend/src/services/enquiryOtp.js
 *
 * The browser asks MSG91 to send and verify the OTP, and gets back a signed access token.
 * This file confirms that token with MSG91 (using your secret authkey) before the lead is saved.
 *
 * Environment variables (backend, Hostinger → Node.js → Environment variables):
 *   ENQUIRY_OTP=1                turns the check on (anything else = off, form works as before)
 *   MSG91_AUTHKEY=...            SECRET. MSG91 → "Get Authkey". Never goes to the browser.
 *   MSG91_WIDGET_ID=...          the widgetId of the OTP widget
 *   MSG91_WIDGET_TOKEN=...       the widget's tokenAuth (meant for the browser)
 */
const https = require('https')
const crypto = require('crypto')

const enabled = () => process.env.ENQUIRY_OTP === '1' && !!process.env.MSG91_AUTHKEY && !!process.env.MSG91_WIDGET_ID && !!process.env.MSG91_WIDGET_TOKEN
const publicConfig = () => enabled() ? { enabled: true, widgetId: process.env.MSG91_WIDGET_ID, tokenAuth: process.env.MSG91_WIDGET_TOKEN } : { enabled: false }

let post = (url, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body), u = new URL(url)
  const req = https.request({ hostname: u.hostname, path: u.pathname, method: 'POST', timeout: 10000,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
    let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(b) }) } catch { resolve({ status: res.statusCode, json: null }) } })
  })
  req.on('timeout', () => req.destroy(new Error('MSG91 timeout'))); req.on('error', reject); req.write(data); req.end()
})
const _setPost = (fn) => { post = fn }   // for tests

// every string/number in a response, so the verified mobile number is found wherever MSG91 puts it
function collect(v, out = []) {
  if (v == null) return out
  if (typeof v === 'string' || typeof v === 'number') out.push(String(v))
  else if (typeof v === 'object') for (const k of Object.keys(v)) collect(v[k], out)
  return out
}
function jwtPayload(t) { try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString('utf8')) } catch { return null } }
const last10 = (s) => String(s).replace(/\D/g, '').slice(-10)

// a token proves one phone number once: remember used ones for 30 minutes
const used = new Map()
function markUsed(token) {
  const now = Date.now(); for (const [k, t] of used) if (now - t > 30 * 60 * 1000) used.delete(k)
  const h = crypto.createHash('sha256').update(token).digest('hex')
  if (used.has(h)) return false
  used.set(h, now); return true
}

async function check(token, phone) {
  const ph = String(phone || '').replace(/\D/g, '').slice(-10)
  if (!/^[6-9]\d{9}$/.test(ph)) return { ok: false, status: 400, message: 'Enter a valid 10-digit mobile number' }
  if (!token || typeof token !== 'string' || token.length < 20) return { ok: false, status: 400, message: 'Please verify your mobile number with the OTP first' }
  let r
  try { r = await post('https://control.msg91.com/api/v5/widget/verifyAccessToken', { authkey: process.env.MSG91_AUTHKEY, 'access-token': token }) }
  catch { return { ok: false, status: 502, message: 'Could not verify the OTP right now. Please try again.' } }
  const j = r.json
  if (!j || r.status >= 400 || String(j.type || '').toLowerCase() === 'error') {
    console.error('[enquiryOtp] MSG91 verifyAccessToken refused: http', r.status, JSON.stringify(j || null).slice(0, 300))
    return { ok: false, status: 400, message: 'OTP verification failed. Please try again.' }
  }
  // the verified number must be the one on the form
  const seen = [...collect(j), ...collect(jwtPayload(token))].map(last10).filter((d) => d.length === 10 && /^[6-9]/.test(d))
  if (seen.length && !seen.includes(ph)) return { ok: false, status: 400, message: 'The verified number does not match the phone number entered' }
  if (!seen.length) console.warn('[enquiryOtp] MSG91 response had no mobile number to compare; accepted on token validity alone')
  if (!markUsed(token)) return { ok: false, status: 400, message: 'This OTP was already used. Please verify again.' }
  return { ok: true }
}
module.exports = { enabled, publicConfig, check, _setPost }