/**
 * src/services/textbookService.js
 *
 * Textbook library engine:
 *   - analyse an uploaded PDF page by page (is the built-in text readable, or garbled/scanned?)
 *   - read the unreadable pages with AI vision, a few pages at a time (resumable)
 *   - detect chapters, and fetch the text of chosen chapters for paper generation
 *
 * Needs:  npm install pdf-parse@1.1.1 pdf-lib
 * Start the background reader once, in server.js:
 *   require('./services/textbookService').startWorker()
 */
const fs = require('fs')
const { pool } = require('../db/pool')
// loaded only when a book is actually read, so a missing package can never stop the server from starting
const pdfParse = (...a) => require('pdf-parse')(...a)
const pdfLib = () => require('pdf-lib')
const { readPdfPages, detectChapters: aiDetectChapters } = require('./aiService')

const VISION_BATCH = Number(process.env.TEXTBOOK_VISION_BATCH) || 3   // pages per AI call
const MIN_PAGE_CHARS = 30                                              // fewer characters than this = blank or scanned page
const MAX_SOURCE_CHARS = Number(process.env.TEXTBOOK_MAX_SOURCE_CHARS) || 24000 // text sent to the AI for one paper

/* ── is the built-in text of a page usable? ─────────────────────── */
// Old-style fonts (common in regional-language textbooks) store letters as Latin symbols,
// e.g. "bÕsƒ¡+" for a Telugu word. Real text has almost none of those symbols.
const JUNK = /[¡-¿À-ÿˆ-˝†-•⁄™∀-⋿ﬀ-ﬆ�]/g
function looksReadable(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim()
  if (t.length < MIN_PAGE_CHARS) return false
  const junk = (t.match(JUNK) || []).length
  const letters = (t.match(/[\p{L}\p{M}]/gu) || []).length
  if (junk / t.length > 0.04) return false
  if (letters / t.replace(/\s/g, '').length < 0.5) return false
  return true
}

function tidy(text) {
  return String(text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/* ── 1. analysis: split into readable-text pages and pages needing AI vision ─ */
async function analysePdf(buffer) {
  const pages = []
  const data = await pdfParse(buffer, {
    pagerender: (pg) => pg.getTextContent().then((tc) => {
      let line = '', y = null
      for (const it of tc.items) {
        const iy = it.transform ? it.transform[5] : null
        if (y !== null && iy !== null && Math.abs(iy - y) > 2) line += '\n'
        line += it.str
        y = iy
      }
      pages.push(line)
      return line
    }),
  })
  const pageCount = data.numpages || pages.length
  const readable = [], needVision = []
  for (let i = 0; i < pageCount; i++) {
    if (looksReadable(pages[i])) readable.push({ page_no: i + 1, content: tidy(pages[i]) })
    else needVision.push(i + 1)
  }
  return { pageCount, readable, needVision }
}

/* ── 2. cut a few pages out of the PDF as a small PDF (base64) ───── */
async function sliceBase64(srcDoc, pageNumbers) {
  const out = await pdfLib().PDFDocument.create()
  const copied = await out.copyPages(srcDoc, pageNumbers.map(n => n - 1))
  copied.forEach(p => out.addPage(p))
  const bytes = await out.save()
  return Buffer.from(bytes).toString('base64')
}

/* ── 3. usage / quota (per school, per month, counted in AI-read pages) ─ */
const ym = () => new Date().toISOString().slice(0, 7)
const monthlyLimit = () => Number(process.env.TEXTBOOK_PAGES_PER_MONTH) || 600

async function usageFor(schoolId) {
  const [[u]] = await pool.query('SELECT pages FROM textbook_usage WHERE school_id=? AND ym=?', [schoolId, ym()])
  const used = u ? Number(u.pages) : 0
  return { used, limit: monthlyLimit(), remaining: Math.max(0, monthlyLimit() - used) }
}
async function addUsage(schoolId, pages) {
  await pool.query(
    'INSERT INTO textbook_usage (school_id, ym, pages) VALUES (?,?,?) ON DUPLICATE KEY UPDATE pages = pages + VALUES(pages)',
    [schoolId, ym(), pages])
}

/* ── 4. background worker (one file at a time) ───────────────────── */
let running = false

async function failFile(id, msg) {
  await pool.query("UPDATE textbook_files SET status='Failed', error=? WHERE id=?", [String(msg).slice(0, 480), id])
}

async function finishFile(file) {
  await pool.query("UPDATE textbook_files SET status='Done', error=NULL, pdf_path=NULL WHERE id=?", [file.id])
  if (file.pdf_path) fs.promises.unlink(file.pdf_path).catch(() => {})   // only the text is kept, never the book
}

async function savePages(fileId, rows, method) {
  if (!rows.length) return
  await pool.query(
    'INSERT INTO textbook_pages (file_id, page_no, method, content) VALUES ? ON DUPLICATE KEY UPDATE method=VALUES(method), content=VALUES(content)',
    [rows.map(r => [fileId, r.page_no, method, r.content])])
}

async function doAnalyse(file) {
  if (!file.pdf_path || !fs.existsSync(file.pdf_path)) return failFile(file.id, 'The uploaded file is no longer on the server. Please upload the book again.')
  try {
    const a = await analysePdf(fs.readFileSync(file.pdf_path))
    await savePages(file.id, a.readable, 'text')
    await pool.query('UPDATE textbook_files SET page_count=?, text_pages=?, vision_pages=?, pages_done=?, error=NULL WHERE id=?',
      [a.pageCount, a.readable.length, a.needVision.length, a.readable.length, file.id])
    if (!a.needVision.length) return finishFile({ ...file })                  // free: nothing to read with AI
    await pool.query("UPDATE textbook_files SET status='Analyzed' WHERE id=?", [file.id]) // waits for the school to confirm
  } catch (e) {
    console.error('[textbook] analyse failed', file.id, e.message)
    await failFile(file.id, 'Could not read this PDF (' + e.message + ')')
  }
}

async function doRead(file) {
  if (!file.pdf_path || !fs.existsSync(file.pdf_path)) return failFile(file.id, 'The uploaded file is no longer on the server. Please upload the book again.')
  try {
    const [done] = await pool.query('SELECT page_no FROM textbook_pages WHERE file_id=?', [file.id])
    const have = new Set(done.map(r => r.page_no))
    const todo = []
    for (let p = 1; p <= file.page_count; p++) if (!have.has(p)) todo.push(p)
    if (todo.length) {
      const src = await pdfLib().PDFDocument.load(fs.readFileSync(file.pdf_path), { ignoreEncryption: true })
      for (let i = 0; i < todo.length; i += VISION_BATCH) {
        const batch = todo.slice(i, i + VISION_BATCH)
        let result = null, lastErr = null
        for (let attempt = 0; attempt < 2 && !result; attempt++) {
          try { result = await readPdfPages({ pdfBase64: await sliceBase64(src, batch), pageCount: batch.length }) }
          catch (e) { lastErr = e }
        }
        if (!result) return failFile(file.id, 'AI could not read pages ' + batch[0] + '-' + batch[batch.length - 1] + ': ' + (lastErr && lastErr.message))
        const rows = batch.map((p, k) => {
          const hit = result.find(r => Number(r.page) === k + 1) || result[k]
          return { page_no: p, content: tidy(hit && hit.text) }
        })
        await savePages(file.id, rows, 'vision')
        await pool.query('UPDATE textbook_files SET pages_done = (SELECT COUNT(*) FROM textbook_pages WHERE file_id=?) WHERE id=?', [file.id, file.id])
      }
    }
    await finishFile(file)
  } catch (e) {
    console.error('[textbook] read failed', file.id, e.message)
    await failFile(file.id, e.message)
  }
}

async function tick() {
  if (running) return
  running = true
  try {
    // analysis first (quick), then reading
    for (const [from, run] of [['Analyzing', doAnalyse], ['Queued', doRead]]) {
      const [[f]] = await pool.query('SELECT * FROM textbook_files WHERE status=? ORDER BY id LIMIT 1', [from])
      if (!f) continue
      if (from === 'Queued') {
        const [r] = await pool.query("UPDATE textbook_files SET status='Processing' WHERE id=? AND status='Queued'", [f.id])
        if (!r.affectedRows) continue            // another process took it
      }
      await run(f)
      break
    }
  } catch (e) { console.error('[textbook] worker', e.message) }
  finally { running = false }
}

function startWorker() {
  // after a restart, anything that was mid-way simply continues from the pages already saved
  pool.query("UPDATE textbook_files SET status='Queued' WHERE status='Processing'").catch(() => {})
  setInterval(tick, Number(process.env.TEXTBOOK_POLL_MS) || 4000).unref()
}

/* ── 5. chapters ─────────────────────────────────────────────────── */
async function suggestChapters(fileId, pageCount) {
  const [pages] = await pool.query('SELECT page_no, content FROM textbook_pages WHERE file_id=? ORDER BY page_no', [fileId])
  const toc = pages.slice(0, 8).map(p => `[page ${p.page_no}]\n${p.content.slice(0, 1500)}`).join('\n\n')
  const heads = pages.map(p => `p${p.page_no}: ${p.content.replace(/\s+/g, ' ').slice(0, 90)}`).join('\n')
  const list = await aiDetectChapters({ toc, heads, pageCount })
  return normaliseChapters(list, pageCount)
}

// make any chapter list safe: whole numbers, inside the book, in order, no overlaps
function normaliseChapters(list, pageCount) {
  const rows = (Array.isArray(list) ? list : [])
    .map(c => ({ title: String(c.title || '').trim().slice(0, 200), start: parseInt(c.start_page, 10), end: parseInt(c.end_page, 10) }))
    .filter(c => c.title && c.start >= 1 && c.start <= pageCount)
    .sort((a, b) => a.start - b.start)
  return rows.map((c, i) => {
    const next = rows[i + 1]
    let end = Number.isFinite(c.end) ? c.end : (next ? next.start - 1 : pageCount)
    if (next && end >= next.start) end = next.start - 1
    end = Math.min(Math.max(end, c.start), pageCount)
    return { title: c.title, start_page: c.start, end_page: end }
  })
}

/* ── 6. text of chosen chapters, for paper generation ────────────── */
async function chapterText(schoolId, chapterIds) {
  if (!chapterIds.length) return { text: '', names: [], truncated: false }
  const [chs] = await pool.query(
    `SELECT c.id, c.title, c.start_page, c.end_page, b.title AS book, b.file_id
       FROM textbook_chapters c JOIN textbooks b ON b.id = c.textbook_id
      WHERE c.id IN (?) AND b.school_id = ? ORDER BY b.id, c.chapter_no`, [chapterIds, schoolId])
  if (chs.length !== new Set(chapterIds.map(Number)).size) { const e = new Error('One or more chapters were not found'); e.status = 404; throw e }
  const parts = []
  for (const c of chs) {
    const [rows] = await pool.query(
      'SELECT content FROM textbook_pages WHERE file_id=? AND page_no BETWEEN ? AND ? ORDER BY page_no', [c.file_id, c.start_page, c.end_page])
    parts.push({ name: `${c.book} — ${c.title}`, body: rows.map(r => r.content).join('\n\n') })
  }
  const total = parts.reduce((s, p) => s + p.body.length, 0)
  const truncated = total > MAX_SOURCE_CHARS
  const share = truncated ? MAX_SOURCE_CHARS / total : 1          // every chapter keeps its fair share
  const text = parts.map(p => `## ${p.name}\n${truncated ? p.body.slice(0, Math.floor(p.body.length * share)) : p.body}`).join('\n\n')
  return { text, names: parts.map(p => p.name), truncated }
}

module.exports = { looksReadable, analysePdf, normaliseChapters, suggestChapters, chapterText, usageFor, addUsage, startWorker, tick, MAX_SOURCE_CHARS }