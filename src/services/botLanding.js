/**
 * EnrollIQ — public Admissions Assistant for a school's landing page (the chat bubble parents see before they enquire).
 * Save as: backend/src/services/botLanding.js
 *
 * Uses the same AI engine as the other bots, but with NO access to school records: it only knows the school's PUBLIC profile
 * (fees range, grades, facilities, timing, contact…) and has ONE action — submit_enquiry — which creates a lead exactly like the
 * "Enquire Now" form does, and only after the visitor has said yes.
 */
const { pool } = require('../db/pool')
const engine = require('./botEngine')
let schoolActiveYear = async () => null
try { ({ schoolActiveYear } = require('./academicYear')) } catch { /* older install */ }

/* ── simple per-IP limits (public endpoint) ── */
const msgHits = new Map(); const leadHits = new Map()
const within = (map, key, max, windowMs) => { const now = Date.now(); const a = (map.get(key) || []).filter((t) => now - t < windowMs); if (a.length >= max) { map.set(key, a); return false } a.push(now); map.set(key, a); return true }

const inr = (n) => '₹' + Number(n).toLocaleString('en-IN')
function parseList(v) {
  if (!v) return []
  if (Array.isArray(v)) return v
  try { const j = JSON.parse(v); if (Array.isArray(j)) return j } catch { /* comma separated */ }
  return String(v).split(',').map((x) => x.trim()).filter(Boolean)
}

async function facts(sc) {
  const faculty = await pool.query(`SELECT name, role, subject, years_experience FROM school_faculty WHERE school_id=? AND is_active=1 ORDER BY sort_order, created_at LIMIT 12`, [sc.id]).then((r) => r[0]).catch(() => [])
  const hl = parseList(sc.highlights).map((h) => (typeof h === 'string' ? h : [h.heading, h.content].filter(Boolean).join(': '))).filter(Boolean)
  const fee = sc.fee_range_min && sc.fee_range_max ? `${inr(sc.fee_range_min)} to ${inr(sc.fee_range_max)} per year (varies by grade)` : sc.fee_range_min ? `from ${inr(sc.fee_range_min)} per year` : 'not published — admissions team shares it'
  const lines = [
    `SCHOOL FACTS (public information about ${sc.name}; this is everything you know):`,
    `Name: ${sc.name}`, sc.tagline && `Tagline: ${sc.tagline}`,
    `Board: ${sc.board || 'not stated'}; Medium: ${sc.medium || 'not stated'}; Grades: ${sc.grades_offered || 'not stated'}`,
    `Fee range: ${fee}`,
    `School timing: ${sc.school_timing || 'not stated'}`,
    `Location: ${[sc.address, sc.area, sc.city].filter(Boolean).join(', ') || 'not stated'}`,
    `Phone: ${sc.phone || 'not published'}${sc.whatsapp_number ? `; WhatsApp: ${sc.whatsapp_number}` : ''}${sc.email ? `; Email: ${sc.email}` : ''}${sc.website ? `; Website: ${sc.website}` : ''}`,
    sc.established_year && `Established: ${sc.established_year}`, sc.affiliation_no && `Affiliation no: ${sc.affiliation_no}`, sc.principal_name && `Principal: ${sc.principal_name}`,
    sc.facilities && `Facilities: ${parseList(sc.facilities).join(', ')}`,
    hl.length && `Highlights: ${hl.join(' | ')}`,
    sc.description && `About: ${String(sc.description).slice(0, 700)}`,
    faculty.length && `Faculty: ${faculty.map((f) => `${f.name}${f.role ? ` (${f.role}` : ' ('}${f.subject ? `${f.role ? ', ' : ''}${f.subject}` : ''}${f.years_experience ? `, ${f.years_experience}+ yrs` : ''})`).join('; ')}`,
    Number(sc.rating) > 0 && `Parent rating: ${sc.rating}/5 from ${sc.review_count || 0} reviews`,
    `Typical admission steps: 1) enquiry (online or this chat), 2) admissions team calls within 24 hours, 3) campus visit, 4) documents and registration fee, 5) admission confirmed. The team confirms exact dates, documents and fees.`,
    'Campus visits are arranged by the admissions team (visitor can suggest a day/time).',
  ].filter(Boolean)
  return lines.join('\n')
}

const submitEnquiry = {
  name: 'submit_enquiry',
  description: 'Save the visitor\'s enquiry so the admissions team calls them. ONLY call after the visitor has clearly agreed to share their details. Needs real name, a valid 10-digit Indian mobile number and the child\'s grade.',
  parameters: { type: 'object', additionalProperties: false, properties: {
    parent_name: { type: 'string' }, phone: { type: 'string', description: '10-digit mobile number' }, child_grade: { type: 'string', description: 'e.g. LKG, Grade 3' },
    area: { type: 'string' }, preferred_visit: { type: 'string', description: 'Preferred campus-visit day/time if the visitor said one' }, message: { type: 'string', description: 'Anything the visitor specifically asked the school' },
  }, required: ['parent_name', 'phone', 'child_grade'] },
  async run(a, ctx) {
    const phone = String(a.phone || '').replace(/[\s\-+]/g, '').replace(/^(91|0)(?=\d{10}$)/, '')
    const name = String(a.parent_name || '').trim().replace(/\s+/g, ' ')
    const grade = String(a.child_grade || '').trim().slice(0, 30)
    if (!/^[6-9]\d{9}$/.test(phone)) return { ok: false, error: 'invalid_phone', message: 'That is not a valid 10-digit mobile number. Ask the visitor to re-check it.' }
    if (name.length < 2 || name.length > 60 || /[<>\d]/.test(name)) return { ok: false, error: 'invalid_name', message: 'Ask the visitor for their real name.' }
    if (!grade) return { ok: false, error: 'missing_grade', message: 'Ask which grade the child is joining.' }
    if (!within(leadHits, ctx.ip || 'x', 4, 3600e3)) return { ok: false, error: 'too_many', message: 'Too many enquiries from this device. Ask the visitor to call the school or use the Enquire Now button.' }

    // Same phone in the last 30 days. Only the SAME child (same grade) counts as a duplicate; a different grade is another child
    // (a sibling or a second enquiry from the same parent) and gets its own lead.
    const gradeKey = (g) => String(g || '').toLowerCase().replace(/class|grade|std|standard/g, '').replace(/(\d+)(st|nd|rd|th)/g, '$1').replace(/[^a-z0-9]/g, '')
    const [prior] = await pool.query(`SELECT id, child_grade, assigned_to FROM leads WHERE school_id=? AND phone=? AND created_at>DATE_SUB(NOW(), INTERVAL 30 DAY) ORDER BY id DESC`, [ctx.schoolId, phone])
    const same = prior.find((d) => gradeKey(d.child_grade) === gradeKey(grade))
    if (same) {
      // do not lose what the visitor just said: add it to the existing lead and tell the counsellor
      const extra = [`[Chatbot ${new Date().toISOString().slice(0, 10)}] ${name} asked again.`, a.preferred_visit && `Preferred visit: ${String(a.preferred_visit).slice(0, 80)}.`, a.message && `Asked: ${String(a.message).slice(0, 200)}`].filter(Boolean).join(' ')
      try { await pool.query(`UPDATE leads SET notes = LEFT(CONCAT(COALESCE(notes,''), ' | ', ?), 900) WHERE id=? AND school_id=?`, [extra, same.id, ctx.schoolId]) } catch (e) { console.error('[landing bot] note on existing lead failed:', e.message) }
      if (same.assigned_to) { try { await require('./push').pushToUsers('staff', [same.assigned_to], { title: 'Enquirer contacted again', body: `${name} (${phone})${a.preferred_visit ? ' wants a visit: ' + String(a.preferred_visit).slice(0, 60) : ' messaged the website chatbot again'}.`, data: { type: 'lead', id: same.id } }) } catch { /* push is optional */ } }
      return { ok: true, duplicate: true, saved: true, message: 'This enquiry for the same grade already exists. The new details (and any preferred visit time) were added to it and the admissions counsellor has been told. Confirm that to the visitor; do not say a new enquiry was created.', __flags: { lead_created: true, duplicate: true, lead_id: same.id } }
    }

    const asked = (ctx.history || []).filter((m) => m.role === 'user').slice(-3).map((m) => String(m.content).slice(0, 120))
    if (ctx.question) asked.push(String(ctx.question).slice(0, 120))
    const notes = ['Via website chatbot.', prior.length && `Same phone as earlier lead #${prior[0].id} (${prior[0].child_grade || 'grade not noted'}) — possibly a sibling.`, a.preferred_visit && `Preferred visit: ${String(a.preferred_visit).slice(0, 80)}.`, a.message && `Asked: ${String(a.message).slice(0, 200)}`, asked.length && `Visitor's recent messages: ${asked.join(' / ')}`].filter(Boolean).join(' ').slice(0, 900)
    let score = 60 + (['Pre-KG', 'LKG', 'UKG', 'Grade 1', 'Grade 9', 'Grade 10'].some((g) => grade.toLowerCase().includes(g.toLowerCase())) ? 12 : 0) + (a.area ? 5 : 0) + (a.preferred_visit ? 10 : 0)
    score = Math.min(score, 100); const label = score >= 75 ? 'Hot' : score >= 55 ? 'Warm' : 'Cold'
    const ay = await schoolActiveYear(ctx.schoolId).catch(() => null)
    const [r] = await pool.query(
      `INSERT INTO leads (school_id, parent_name, phone, email, child_grade, area, lead_source, notes, ai_score, ai_label, is_duplicate, status, academic_year_id)
       VALUES (?,?,?,?,?,?, 'Discovery', ?,?,?,0,'New',?)`,
      [ctx.schoolId, name, phone, null, grade, a.area ? String(a.area).slice(0, 80) : null, notes, score, label, ay ? ay.id : null])
    try { await require('./leadAssignment').autoAssignLead(r.insertId, ctx.schoolId) } catch (e) { console.error('[landing bot] auto-assign failed:', e.message) }
    return { ok: true, saved: true, message: 'Saved. Confirm to the visitor that the admissions team will call within 24 hours.', __flags: { lead_created: true, lead_id: r.insertId } }
  },
}
const TOOLS = { submit_enquiry: submitEnquiry }

/** → { reply, lead_created?, session_id, log_id } or null if the AI could not answer (caller then uses its rule-based fallback) */
async function landingReply({ school, message, sessionId, ip }) {
  if (!require('./llm').configured()) return null
  if (!within(msgHits, `${ip}:${school.id}`, 40, 600e3)) return { reply: 'You are sending messages very quickly. Please wait a few minutes, or call the school directly.', limited: true }
  sessionId = String(sessionId || '').replace(/[^\w-]/g, '').slice(0, 40) || 'anon-' + (ip || 'x')
  const ctx = { bot: 'landing', schoolId: school.id, ownerKey: `v:${sessionId}`, ip, summaryForPrompt: await facts(school) }
  const r = await engine.ask({ bot: 'landing', ctx, tools: TOOLS, question: String(message).slice(0, 500), sessionId })
  if (r.status !== 200 || r.body.error) return null            // AI down / not configured → rule-based fallback
  return { reply: r.body.answer, lead_created: !!r.body.lead_created, duplicate: !!r.body.duplicate, session_id: sessionId, log_id: r.body.log_id }
}

module.exports = { landingReply }