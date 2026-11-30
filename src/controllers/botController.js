/**
 * EnrollIQ — HTTP handlers for the three bots. Save as: backend/src/controllers/botController.js
 * Builds the trusted context (who is asking, which school(s)/children they may see) from the login token,
 * then hands over to the shared engine.
 */
const { pool } = require('../db/pool')
const engine = require('../services/botEngine')
const { parentTools, parentExecutors } = require('../services/botToolsParent')
const { toolsFor, staffExecutors } = require('../services/botToolsStaff')
const { resolveFeatures } = require('./featuresController')
const { branchesForUser } = require('./groupDashboardController')

const send = (res, r) => res.status(r.status).json(r.body)

async function gate(schoolId) {
  try { const { features } = await resolveFeatures(schoolId); if (features && features.ai_assistant === false) return false } catch { /* fail open if features table missing */ }
  return true
}
const NO_PLAN = { message: 'The AI Assistant is not included in your current plan.', gated: true }

/* ── context builders ── */
async function parentCtx(req) {
  const { phone, school_id } = req.parent
  const [children] = await pool.query(
    `SELECT id, school_id, name, class, section, roll_number, admission_id, DATE_FORMAT(dob,'%Y-%m-%d') dob, parent_name, parent_phone
       FROM students WHERE parent_phone=? AND school_id=? AND status='Active' ORDER BY name`, [phone, school_id])
  const summary = children.length
    ? `The parent's children: ${children.map((c) => `${c.name} (Class ${c.class}${c.section ? ' ' + c.section : ''})`).join('; ')}.`
    : 'No active child is linked to this parent\'s phone number.'
  return { bot: 'parent', schoolId: school_id, phone, ownerKey: `p:${phone}`, children, summaryForPrompt: summary }
}
async function adminCtx(req) {
  const [[s]] = await pool.query('SELECT name FROM schools WHERE id=?', [req.user.school_id])
  return { bot: 'admin', schoolId: req.user.school_id, userId: req.user.id, role: req.user.role, ownerKey: `u:${req.user.id}`,
    branches: [{ id: req.user.school_id, name: s?.name || 'School' }], summaryForPrompt: `You are helping ${req.user.name} (${req.user.role}) of ${s?.name || 'the school'}.` }
}
async function chairmanCtx(req) {
  const branches = await branchesForUser(req.user.id)
  return { bot: 'chairman', schoolId: req.user.school_id, userId: req.user.id, role: req.user.role, ownerKey: `u:${req.user.id}`,
    branches: branches.map((b) => ({ id: b.id, name: b.name, city: b.city })),
    summaryForPrompt: `You are helping chairman ${req.user.name}. Branches you may see: ${branches.map((b) => b.name).join('; ')}.` }
}

const BOTS = {
  parent:   { ctx: parentCtx,   tools: () => parentTools,           exec: parentExecutors, schoolOf: (req) => req.parent.school_id },
  admin:    { ctx: adminCtx,    tools: () => toolsFor('admin'),     exec: staffExecutors,   schoolOf: (req) => req.user.school_id },
  chairman: { ctx: chairmanCtx, tools: () => toolsFor('chairman'),  exec: staffExecutors,   schoolOf: (req) => req.user.home_school_id || req.user.school_id },
}

const ask = (bot) => async (req, res, next) => {
  try {
    const B = BOTS[bot]
    if (!(await gate(B.schoolOf(req)))) return res.status(403).json(NO_PLAN)
    const ctx = await B.ctx(req)
    if (bot === 'chairman' && !ctx.branches.length) return res.json({ answer: "I couldn't find any branches on your account." })
    send(res, await engine.ask({ bot, ctx, tools: B.tools(), question: req.body.question, sessionId: req.body.session_id }))
  } catch (e) { next(e) }
}
const confirm = (bot) => async (req, res, next) => {
  try { const B = BOTS[bot]; send(res, await engine.confirm({ bot, ctx: await B.ctx(req), executors: B.exec, id: String(req.body.id || ''), approve: req.body.approve !== false })) } catch (e) { next(e) }
}
const feedback = (bot) => async (req, res, next) => {
  try { const B = BOTS[bot]; send(res, await engine.feedback({ bot, ctx: await B.ctx(req), logId: Number(req.body.log_id), rating: req.body.rating, note: req.body.note })) } catch (e) { next(e) }
}
const history = (bot) => async (req, res, next) => {
  try {
    await engine.ensure(); const B = BOTS[bot]; const ctx = await B.ctx(req)
    const [[r]] = await pool.execute(`SELECT messages FROM bot_conversations WHERE bot=? AND owner_key=? AND session_id=?`, [bot, ctx.ownerKey, String(req.query.session_id || 'default').slice(0, 60)])
    let msgs = []; try { msgs = r ? JSON.parse(r.messages || '[]') : [] } catch {}
    res.json({ messages: msgs.filter((m) => m.role === 'user' || m.role === 'assistant') })
  } catch (e) { next(e) }
}
const clear = (bot) => async (req, res, next) => {
  try { await engine.ensure(); const ctx = await BOTS[bot].ctx(req); await pool.execute(`DELETE FROM bot_conversations WHERE bot=? AND owner_key=? AND session_id=?`, [bot, ctx.ownerKey, String(req.body.session_id || 'default').slice(0, 60)]); res.json({ ok: true }) } catch (e) { next(e) }
}

/* GET /api/bot/usage — AI cost + answer quality for the school (admin / chairman) */
async function usage(req, res, next) {
  try {
    await engine.ensure()
    const ids = req.user.role === 'chairman' ? (await branchesForUser(req.user.id)).map((b) => b.id) : [req.user.school_id]
    if (!ids.length) return res.json({ by_day: [], by_bot: [], low_rated: [] })
    const [byDay] = await pool.query(`SELECT DATE_FORMAT(created_at,'%Y-%m-%d') day, bot, COUNT(*) questions, SUM(prompt_tokens) prompt_tokens, SUM(completion_tokens) completion_tokens FROM bot_logs WHERE school_id IN (?) AND created_at>=DATE_SUB(CURDATE(), INTERVAL 30 DAY) GROUP BY day, bot ORDER BY day DESC`, [ids])
    const [byBot] = await pool.query(`SELECT bot, COUNT(*) questions, SUM(prompt_tokens+completion_tokens) tokens, SUM(error IS NOT NULL) errors, SUM(rating='up') thumbs_up, SUM(rating='down') thumbs_down, ROUND(AVG(ms)) avg_ms FROM bot_logs WHERE school_id IN (?) AND created_at>=DATE_SUB(CURDATE(), INTERVAL 30 DAY) GROUP BY bot`, [ids])
    const [low] = await pool.query(`SELECT id, bot, question, LEFT(answer,300) answer, tools, rating_note, DATE_FORMAT(created_at,'%Y-%m-%d %H:%i') at FROM bot_logs WHERE school_id IN (?) AND rating='down' ORDER BY id DESC LIMIT 20`, [ids])
    res.json({ by_day: byDay, by_bot: byBot, low_rated: low })
  } catch (e) { next(e) }
}

module.exports = { ask, confirm, feedback, history, clear, usage, BOTS }