/**
 * src/controllers/textbookController.js
 * A school's textbook library: upload a book once, let the server read it, split it into chapters,
 * then build question papers from the chapters you pick.
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { pool } = require('../db/pool')
const svc = require('../services/textbookService')

const MAX_BOOKS = Number(process.env.TEXTBOOK_MAX_BOOKS) || 200       // per school
const STORE_DIR = process.env.TEXTBOOK_DIR || path.join(__dirname, '../../storage/textbooks')
fs.mkdirSync(STORE_DIR, { recursive: true })

const bad = (res, code, message) => res.status(code).json({ message })

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject)
  })
}

const BOOK_SQL = `
  SELECT b.id, b.title, b.class_name, b.subject_id, sub.name AS subject_name, b.original_name, b.created_at,
         f.id AS file_id, f.status, f.error, f.page_count, f.text_pages, f.vision_pages, f.pages_done,
         (SELECT COUNT(*) FROM textbook_chapters c WHERE c.textbook_id = b.id) AS chapter_count
    FROM textbooks b
    JOIN textbook_files f ON f.id = b.file_id
    LEFT JOIN subjects sub ON sub.id = b.subject_id`

async function loadBook(id, schoolId) {
  const [[b]] = await pool.query(BOOK_SQL + ' WHERE b.id=? AND b.school_id=?', [id, schoolId])
  return b || null
}

// the screen shows plain words, not database statuses
function view(b) {
  let state = b.status
  if (b.status === 'Analyzed') state = 'NeedsConfirm'
  return { ...b, state, ready: b.status === 'Done' }
}

// GET /api/textbooks?class_name=&subject_id=
async function listBooks(req, res, next) {
  try {
    const where = ['b.school_id=?'], p = [req.user.school_id]
    if (req.query.class_name) { where.push('b.class_name=?'); p.push(req.query.class_name) }
    if (req.query.subject_id) { where.push('b.subject_id=?'); p.push(req.query.subject_id) }
    const [rows] = await pool.query(BOOK_SQL + ' WHERE ' + where.join(' AND ') + ' ORDER BY b.class_name, b.title LIMIT 500', p)
    res.json({ books: rows.map(view), usage: await svc.usageFor(req.user.school_id) })
  } catch (e) { next(e) }
}

// POST /api/textbooks  (multipart: pdf, title, class_name, subject_id?)
async function createBook(req, res, next) {
  const tmp = req.file && req.file.path
  const cleanup = () => { if (tmp) fs.promises.unlink(tmp).catch(() => {}) }
  try {
    if (!req.file) return bad(res, 400, 'Choose a PDF file')
    if (req.file.mimetype !== 'application/pdf') { cleanup(); return bad(res, 400, 'Only PDF files are supported') }
    const schoolId = req.user.school_id
    const class_name = String(req.body.class_name || '').trim()
    if (!class_name) { cleanup(); return bad(res, 400, 'Class is required') }
    const title = String(req.body.title || '').trim().slice(0, 200) || req.file.originalname.replace(/\.pdf$/i, '').slice(0, 200)

    let subjectId = null
    if (req.body.subject_id) {
      const [[s]] = await pool.query('SELECT id FROM subjects WHERE id=? AND school_id=?', [req.body.subject_id, schoolId])
      if (!s) { cleanup(); return bad(res, 404, 'Subject not found') }
      subjectId = s.id
    }
    const [[cnt]] = await pool.query('SELECT COUNT(*) n FROM textbooks WHERE school_id=?', [schoolId])
    if (cnt.n >= MAX_BOOKS) { cleanup(); return bad(res, 403, `Your library is full (${MAX_BOOKS} books). Delete a book you no longer use.`) }

    // identical file already known (this school or any other)? then nothing needs reading again
    const hash = await sha256File(tmp)
    let [[file]] = await pool.query('SELECT * FROM textbook_files WHERE sha256=?', [hash])
    if (!file) {
      try {
        const [ins] = await pool.query("INSERT INTO textbook_files (sha256, status) VALUES (?, 'Analyzing')", [hash])
        const dest = path.join(STORE_DIR, ins.insertId + '.pdf')
        await fs.promises.rename(tmp, dest)
        await pool.query('UPDATE textbook_files SET pdf_path=? WHERE id=?', [dest, ins.insertId])
        ;[[file]] = await pool.query('SELECT * FROM textbook_files WHERE id=?', [ins.insertId])
      } catch (e) {
        if (e.code !== 'ER_DUP_ENTRY') throw e
        ;[[file]] = await pool.query('SELECT * FROM textbook_files WHERE sha256=?', [hash])
        cleanup()
      }
    } else if (file.status === 'Failed' && !(file.pdf_path && fs.existsSync(file.pdf_path))) {
      // an earlier attempt lost its PDF: use this upload to start again (pages already read are kept)
      const dest = path.join(STORE_DIR, file.id + '.pdf')
      await fs.promises.rename(tmp, dest)
      await pool.query("UPDATE textbook_files SET pdf_path=?, status='Analyzing', error=NULL WHERE id=?", [dest, file.id])
    } else cleanup()

    try {
      const [b] = await pool.query(
        'INSERT INTO textbooks (school_id, file_id, title, class_name, subject_id, original_name, created_by) VALUES (?,?,?,?,?,?,?)',
        [schoolId, file.id, title, class_name, subjectId, String(req.file.originalname).slice(0, 255), req.user.id])
      res.status(201).json(view(await loadBook(b.insertId, schoolId)))
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return bad(res, 409, 'This book is already in your library.')
      throw e
    }
  } catch (e) { cleanup(); next(e) }
}

// POST /api/textbooks/:id/start   — confirm reading the pages that need AI
async function startBook(req, res, next) {
  try {
    const schoolId = req.user.school_id
    const b = await loadBook(req.params.id, schoolId)
    if (!b) return bad(res, 404, 'Book not found')

    if (b.status === 'Analyzed') {
      const u = await svc.usageFor(schoolId)
      if (b.vision_pages > u.remaining) {
        return bad(res, 402, `This book needs ${b.vision_pages} pages read by AI, but your plan has ${u.remaining} left this month (limit ${u.limit}).`)
      }
      const [r] = await pool.query("UPDATE textbook_files SET status='Queued' WHERE id=? AND status='Analyzed'", [b.file_id])
      if (r.affectedRows) await svc.addUsage(schoolId, b.vision_pages)   // charged once, never on retries
    } else if (b.status === 'Failed') {
      const [[f]] = await pool.query('SELECT pdf_path FROM textbook_files WHERE id=?', [b.file_id])
      if (!(f && f.pdf_path && fs.existsSync(f.pdf_path))) return bad(res, 409, 'The file is no longer on the server. Please delete this book and upload it again.')
      await pool.query("UPDATE textbook_files SET status='Queued', error=NULL WHERE id=? AND status='Failed'", [b.file_id])
    }
    res.json(view(await loadBook(b.id, schoolId)))
  } catch (e) { next(e) }
}

// GET /api/textbooks/:id
async function getBook(req, res, next) {
  try {
    const b = await loadBook(req.params.id, req.user.school_id)
    if (!b) return bad(res, 404, 'Book not found')
    const [chapters] = await pool.query('SELECT id, chapter_no, title, start_page, end_page FROM textbook_chapters WHERE textbook_id=? ORDER BY chapter_no', [b.id])
    res.json({ ...view(b), chapters })
  } catch (e) { next(e) }
}

// GET /api/textbooks/:id/pages/:n   — look at what the server read from a page
async function getPage(req, res, next) {
  try {
    const b = await loadBook(req.params.id, req.user.school_id)
    if (!b) return bad(res, 404, 'Book not found')
    const n = parseInt(req.params.n, 10)
    const [[p]] = await pool.query('SELECT page_no, method, content FROM textbook_pages WHERE file_id=? AND page_no=?', [b.file_id, n])
    if (!p) return bad(res, 404, 'This page has not been read yet')
    res.json(p)
  } catch (e) { next(e) }
}

// POST /api/textbooks/:id/detect-chapters   — AI suggestion; replaces the current list
async function detectChapters(req, res, next) {
  try {
    const b = await loadBook(req.params.id, req.user.school_id)
    if (!b) return bad(res, 404, 'Book not found')
    if (b.status !== 'Done') return bad(res, 409, 'The book is still being read. Try again when it is ready.')
    const list = await svc.suggestChapters(b.file_id, b.page_count)
    if (!list.length) return bad(res, 422, 'Could not find chapters automatically. Add them by hand.')
    await replaceChapters(b.id, list)
    const [chapters] = await pool.query('SELECT id, chapter_no, title, start_page, end_page FROM textbook_chapters WHERE textbook_id=? ORDER BY chapter_no', [b.id])
    res.json({ chapters })
  } catch (e) { next(e) }
}

async function replaceChapters(bookId, list) {
  await pool.query('DELETE FROM textbook_chapters WHERE textbook_id=?', [bookId])
  if (list.length) {
    await pool.query('INSERT INTO textbook_chapters (textbook_id, chapter_no, title, start_page, end_page) VALUES ?',
      [list.map((c, i) => [bookId, i + 1, c.title, c.start_page, c.end_page])])
  }
}

// PUT /api/textbooks/:id/chapters   body: { chapters: [{title, start_page, end_page}] }
async function saveChapters(req, res, next) {
  try {
    const b = await loadBook(req.params.id, req.user.school_id)
    if (!b) return bad(res, 404, 'Book not found')
    if (!b.page_count) return bad(res, 409, 'The book is not analysed yet')
    const input = Array.isArray(req.body.chapters) ? req.body.chapters : null
    if (!input || input.length > 200) return bad(res, 400, 'chapters must be a list (up to 200)')
    for (const c of input) {
      const s = parseInt(c.start_page, 10), e = parseInt(c.end_page, 10)
      if (!String(c.title || '').trim()) return bad(res, 400, 'Every chapter needs a name')
      if (!(s >= 1 && e >= s && e <= b.page_count)) return bad(res, 400, `"${c.title}": pages must be between 1 and ${b.page_count}, start before end`)
    }
    await replaceChapters(b.id, input.map(c => ({ title: String(c.title).trim().slice(0, 200), start_page: parseInt(c.start_page, 10), end_page: parseInt(c.end_page, 10) })))
    const [chapters] = await pool.query('SELECT id, chapter_no, title, start_page, end_page FROM textbook_chapters WHERE textbook_id=? ORDER BY chapter_no', [b.id])
    res.json({ chapters })
  } catch (e) { next(e) }
}

// PUT /api/textbooks/:id   body: { title, class_name, subject_id }
async function updateBook(req, res, next) {
  try {
    const b = await loadBook(req.params.id, req.user.school_id)
    if (!b) return bad(res, 404, 'Book not found')
    const title = String(req.body.title ?? b.title).trim().slice(0, 200)
    const class_name = String(req.body.class_name ?? b.class_name).trim()
    if (!title || !class_name) return bad(res, 400, 'Title and class are required')
    let subjectId = b.subject_id
    if ('subject_id' in req.body) {
      subjectId = req.body.subject_id || null
      if (subjectId) {
        const [[s]] = await pool.query('SELECT id FROM subjects WHERE id=? AND school_id=?', [subjectId, req.user.school_id])
        if (!s) return bad(res, 404, 'Subject not found')
      }
    }
    await pool.query('UPDATE textbooks SET title=?, class_name=?, subject_id=? WHERE id=?', [title, class_name, subjectId, b.id])
    res.json(view(await loadBook(b.id, req.user.school_id)))
  } catch (e) { next(e) }
}

// DELETE /api/textbooks/:id   — the shared text is removed only when no school uses the file any more
async function deleteBook(req, res, next) {
  try {
    const b = await loadBook(req.params.id, req.user.school_id)
    if (!b) return bad(res, 404, 'Book not found')
    await pool.query('DELETE FROM textbook_chapters WHERE textbook_id=?', [b.id])
    await pool.query('DELETE FROM textbooks WHERE id=?', [b.id])
    const [[left]] = await pool.query('SELECT COUNT(*) n FROM textbooks WHERE file_id=?', [b.file_id])
    if (!left.n && !['Analyzing', 'Processing', 'Queued'].includes(b.status)) {
      const [[f]] = await pool.query('SELECT pdf_path FROM textbook_files WHERE id=?', [b.file_id])
      await pool.query('DELETE FROM textbook_pages WHERE file_id=?', [b.file_id])
      await pool.query('DELETE FROM textbook_files WHERE id=?', [b.file_id])
      if (f && f.pdf_path) fs.promises.unlink(f.pdf_path).catch(() => {})
    }
    res.json({ ok: true })
  } catch (e) { next(e) }
}

module.exports = { listBooks, createBook, startBook, getBook, getPage, detectChapters, saveChapters, updateBook, deleteBook, STORE_DIR }