/**
 * EnrollIQ — one place that talks to the AI provider (OpenAI by default, Groq optional).
 * Save as:  backend/src/services/llm.js
 *
 * .env
 *   AI_PROVIDER=openai            (or groq; if unset: openai when OPENAI_API_KEY exists, else groq)
 *   OPENAI_API_KEY=sk-...
 *   OPENAI_MODEL=gpt-4.1-mini     (chat + tools; any chat model your key can use)
 *   OPENAI_VISION_MODEL=gpt-4.1-mini   (answer-sheet reading; must accept images)
 *   OPENAI_BASE_URL=              (optional: a proxy / Azure-compatible endpoint, ends with /v1)
 *   GROQ_API_KEY / GROQ_TEXT_MODEL / GROQ_VISION_MODEL   (only if AI_PROVIDER=groq)
 *
 * chat()    → used by the chatbots (supports tool calling).
 * compat()  → a drop-in for the old groq-sdk client:  compat().chat.completions.create({...})
 *             so aiService / posterAiService / multiPageGrading keep working unchanged.
 */
const { pool } = require('../db/pool')

const P = {
  openai: { url: () => (process.env.OPENAI_BASE_URL ? process.env.OPENAI_BASE_URL.replace(/\/$/, '') : 'https://api.openai.com/v1') + '/chat/completions', key: () => process.env.OPENAI_API_KEY,
            text: () => process.env.OPENAI_MODEL || 'gpt-4.1-mini',
            vision: () => process.env.OPENAI_VISION_MODEL || process.env.OPENAI_MODEL || 'gpt-4.1-mini' },
  groq:   { url: () => 'https://api.groq.com/openai/v1/chat/completions', key: () => process.env.GROQ_API_KEY,
            text: () => process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b',
            vision: () => process.env.GROQ_VISION_MODEL || 'qwen/qwen3.6-27b' },
}

function providerName() {
  const p = (process.env.AI_PROVIDER || '').toLowerCase()
  if (P[p]) return p
  return process.env.OPENAI_API_KEY ? 'openai' : process.env.GROQ_API_KEY ? 'groq' : 'openai'
}
const configured = () => !!P[providerName()].key()
const hasImages = (messages) => messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c?.type === 'image_url'))
const isReasoning = (m) => /^(o\d|gpt-5)/i.test(m)           // these reject a custom temperature

/* ── usage table (AI cost management) ── */
let usageReady = null
function ensureUsage() {
  if (!usageReady) usageReady = pool.query(`CREATE TABLE IF NOT EXISTS ai_usage (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, school_id INT NULL, bot VARCHAR(20) NULL, purpose VARCHAR(40) NULL,
    provider VARCHAR(12) NULL, model VARCHAR(60) NULL, prompt_tokens INT NOT NULL DEFAULT 0, completion_tokens INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_u (school_id, created_at))`).catch((e) => { usageReady = null; throw e })
  return usageReady
}
async function recordUsage(meta, provider, model, usage) {
  try { await ensureUsage()
    await pool.execute(`INSERT INTO ai_usage (school_id, bot, purpose, provider, model, prompt_tokens, completion_tokens) VALUES (?,?,?,?,?,?,?)`,
      [meta.schoolId || null, meta.bot || null, meta.purpose || null, provider, model, usage?.prompt_tokens || 0, usage?.completion_tokens || 0])
  } catch { /* usage logging must never break an answer */ }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function chat({ messages, tools, tool_choice, json, temperature, max_tokens, model, timeout_ms, meta = {} }) {
  const name = providerName(); const prov = P[name]
  const key = prov.key()
  if (!key) throw Object.assign(new Error(`AI is not configured (${name === 'groq' ? 'GROQ_API_KEY' : 'OPENAI_API_KEY'} missing)`), { code: 'AI_NOT_CONFIGURED' })
  const mdl = model || (hasImages(messages) ? prov.vision() : prov.text())
  const body = { model: mdl, messages }
  if (tools?.length) { body.tools = tools; body.tool_choice = tool_choice || 'auto' }
  if (json) body.response_format = { type: 'json_object' }
  if (temperature != null && !(name === 'openai' && isReasoning(mdl))) body.temperature = temperature
  if (max_tokens) body[name === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = max_tokens

  let lastErr
  for (let attempt = 0; attempt < 3; attempt++) {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeout_ms || 60000)   // timeout_ms: long jobs (reading book pages) ask for more
    try {
      const resp = await fetch(prov.url(), { method: 'POST', signal: ac.signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      clearTimeout(t)
      if (resp.ok) {
        const data = await resp.json()
        const choice = data.choices?.[0]
        recordUsage(meta, name, mdl, data.usage)
        return { message: choice?.message || { role: 'assistant', content: '' }, finish_reason: choice?.finish_reason, usage: data.usage || {}, model: mdl, provider: name }
      }
      const text = await resp.text()
      lastErr = Object.assign(new Error(`AI provider error ${resp.status}: ${text.slice(0, 300)}`), { status: resp.status })
      if (![429, 500, 502, 503, 504].includes(resp.status)) break
    } catch (e) { clearTimeout(t); lastErr = Object.assign(new Error(`AI provider unreachable: ${e.message}`), { status: 0 }) }
    await sleep(600 * (attempt + 1) ** 2)
  }
  throw lastErr
}

/* drop-in for groq-sdk:  client.chat.completions.create({ model, messages, response_format, temperature, max_tokens }) */
function compat(meta = {}) {
  return { chat: { completions: { create: async (p) => {
    const r = await chat({ messages: p.messages, tools: p.tools, json: p.response_format?.type === 'json_object',
      temperature: p.temperature, max_tokens: p.max_tokens, meta: { purpose: 'feature', ...meta } })
    return { choices: [{ message: r.message, finish_reason: r.finish_reason }], usage: r.usage, model: r.model }
  } } } }
}

module.exports = { chat, compat, providerName, configured }