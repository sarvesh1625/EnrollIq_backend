/**
 * EnrollIQ — SMS sender (OTP). Provider chosen with env SMS_PROVIDER.
 * Save as:  D:\enrooliq\CMR\backend\src\services\smsService.js
 *
 *   SMS_PROVIDER=msg91     MSG91_AUTH_KEY=…   MSG91_OTP_TEMPLATE_ID=…   (DLT-approved template with variable ##OTP## → we send it as "otp")
 *   SMS_PROVIDER=fast2sms  FAST2SMS_API_KEY=…                           (OTP route)
 *   SMS_PROVIDER=console   (development only — prints the code in the server log; refused when NODE_ENV=production)
 *
 * NOTE: provider request formats change; check the exact payload against your provider's dashboard / docs
 * the first time you switch it on (India needs a DLT-registered sender ID + template).
 */
const https = require('https')

function post(host, path, headers, bodyObj, method = 'POST') {
  return new Promise((resolve, reject) => {
    const body = bodyObj ? JSON.stringify(bodyObj) : null
    const req = https.request({ host, path, method, headers: { 'Content-Type': 'application/json', ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...headers }, timeout: 10000 }, (res) => {
      let data = ''; res.on('data', (c) => (data += c))
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve(data) : reject(new Error(`SMS provider HTTP ${res.statusCode}: ${data.slice(0, 200)}`))))
    })
    req.on('timeout', () => req.destroy(new Error('SMS provider timeout')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function sendOtp(phone10, code) {
  const provider = (process.env.SMS_PROVIDER || 'console').toLowerCase()
  if (provider === 'msg91') {
    // the website's enquiry OTP names the same secret MSG91_AUTHKEY — accept either spelling
    const authkey = process.env.MSG91_AUTH_KEY || process.env.MSG91_AUTHKEY
    if (!authkey) throw new Error('MSG91 is not configured: set MSG91_AUTH_KEY (or MSG91_AUTHKEY)')
    if (!process.env.MSG91_OTP_TEMPLATE_ID) throw new Error('MSG91 is not configured: set MSG91_OTP_TEMPLATE_ID')
    await post('control.msg91.com', '/api/v5/flow/', { authkey },
      { template_id: process.env.MSG91_OTP_TEMPLATE_ID, short_url: '0', recipients: [{ mobiles: '91' + phone10, otp: code }] })
    return
  }
  if (provider === 'fast2sms') {
    if (!process.env.FAST2SMS_API_KEY) throw new Error('Fast2SMS is not configured')
    await post('www.fast2sms.com', '/dev/bulkV2', { authorization: process.env.FAST2SMS_API_KEY },
      { route: 'otp', variables_values: code, numbers: phone10 })
    return
  }
  if (provider === 'console') {
    if (process.env.NODE_ENV === 'production') throw new Error('SMS_PROVIDER is not configured')
    console.log(`[parent-otp] ${phone10} → ${code}`)
    return
  }
  throw new Error('Unknown SMS_PROVIDER')
}

module.exports = { sendOtp }