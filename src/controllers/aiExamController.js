/**
 * src/controllers/aiExamController.js
 *
 *  POST /api/ai-exams/papers                 generate a question paper (AI)
 *  GET  /api/ai-exams/papers/:examId         list papers for an exam
 *  GET  /api/ai-exams/papers/:id/questions   get questions for a paper
 *  PUT  /api/ai-exams/papers/:id/approve     lock a paper (teacher approved it)
 *
 *  POST /api/ai-exams/answer-sheets          upload + AI-grade an answer sheet image
 *  GET  /api/ai-exams/answer-sheets/:examId  list graded sheets for an exam
 *  POST /api/ai-exams/answer-sheets/:id/approve
 *       approve AI marks -> writes into exam_marks (reuses existing marks flow)
 *
 *  GET  /api/ai-exams/insights/:studentId/:examId   get/generate AI insights
 */
const { pool } = require('../db/pool')
const { notifyParent } = require('../services/notificationService')
const { marksGate } = require('../services/marksLock')

function safeParseOptions(v) {
  if (v == null) return null
  if (Array.isArray(v)) return v
  try { return JSON.parse(v) } catch {}
  try { return JSON.parse(JSON.parse(v)) } catch {}
  return null
}
const { generateQuestionPaper, gradeAnswerSheet, generateInsights } = require('../services/aiService')
const { extractTextFromPdf } = require('../services/pdfService')
const { chapterText } = require('../services/textbookService')

function calcGrade(marks, maxMarks = 100) {
  const pct = (marks / maxMarks) * 100
  if (pct >= 90) return 'A+'
  if (pct >= 80) return 'A'
  if (pct >= 70) return 'B+'
  if (pct >= 60) return 'B'
  if (pct >= 50) return 'C'
  if (pct >= 35) return 'D'
  return 'F'
}

/* The AI only gets close to the total marks asked for (103, 84 ...). Scale the question marks so they add up to exactly `total`. */
function fitMarks(marks, total) {
  const m = marks.map(x => (Number(x) > 0 ? Math.round(Number(x)) || 1 : 1))
  const sum = m.reduce((a, b) => a + b, 0)
  total = Math.round(Number(total))
  if (!(total > 0) || sum === total || total < m.length) return m
  const raw = m.map(x => (x * total) / sum)
  const out = raw.map(x => Math.max(1, Math.floor(x)))
  let diff = total - out.reduce((a, b) => a + b, 0)
  const byFraction = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]).map(p => p[1])
  const byValue = out.map((x, i) => [x, i]).sort((a, b) => b[0] - a[0]).map(p => p[1])
  for (let k = 0; diff !== 0 && k < 5000; k++) {
    if (diff > 0) { out[byFraction[k % byFraction.length]]++; diff-- }
    else { const i = byValue[k % byValue.length]; if (out[i] > 1) { out[i]--; diff++ } }
  }
  return out
}

/* ── LESSON PDF -> TOPICS EXTRACTION ─────────────────────────────── */

// POST /api/ai-exams/extract-topics  (multipart/form-data: pdf)
async function extractTopics(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: 'pdf file is required' })
    if (req.file.mimetype !== 'application/pdf') {
      return res.status(400).json({ message: 'Only PDF files are supported here' })
    }

    const topics = await extractTextFromPdf(req.file.buffer)
    res.json({ topics, source_filename: req.file.originalname })
  } catch (err) {
    if (err.message?.includes('No readable text found')) {
      return res.status(422).json({ message: err.message })
    }
    next(err)
  }
}

/* ── QUESTION PAPER GENERATION ─────────────────────────────────── */

// POST /api/ai-exams/papers
async function createPaper(req, res, next) {
  try {
    const { exam_id, subject_id, class_name, difficulty, total_marks, question_mix } = req.body
    let topics = req.body.topics
    const schoolId = req.user.school_id

    // chapters picked from the school's textbook library (optional); "topics" then only narrows the focus
    const chapterIds = Array.isArray(req.body.chapter_ids) ? [...new Set(req.body.chapter_ids.map(Number).filter(n => n > 0))].slice(0, 50) : []
    if (!exam_id || !subject_id || (!topics && !chapterIds.length)) {
      return res.status(400).json({ message: 'exam_id, subject_id and either topics or chapters are required' })
    }

    const [[subject]] = await pool.execute('SELECT name FROM subjects WHERE id=? AND school_id=?', [subject_id, schoolId])
    if (!subject) return res.status(404).json({ message: 'Subject not found' })
    const [[exam]] = await pool.execute('SELECT id FROM exams WHERE id=? AND school_id=?', [exam_id, schoolId])
    if (!exam) return res.status(404).json({ message: 'Exam not found' })

    let source = null
    if (chapterIds.length) {
      source = await chapterText(schoolId, chapterIds)
      if (!source.text.trim()) return res.status(422).json({ message: 'The chosen chapters have no readable text yet. Check the book has finished reading.' })
      topics = (source.names.join('; ') + (topics ? ' | Focus: ' + topics : '')).slice(0, 2000)
    }

    const questions = await generateQuestionPaper({
      subject: subject.name, class_name, topics: req.body.topics, difficulty, total_marks, question_mix,
      source_text: source ? source.text : undefined,
    })
    if (!Array.isArray(questions) || !questions.length) throw new Error('AI did not return a valid question list')

    const [paperResult] = await pool.execute(
      `INSERT INTO question_papers (school_id, exam_id, subject_id, class_name, topics, difficulty, total_marks, duration_minutes, generated_by)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [schoolId, exam_id, subject_id, class_name || null, topics, difficulty || 'Medium', total_marks || 100, Math.min(600, Math.max(0, Number(req.body.duration_minutes) || 0)) || null, req.user.id]
    )
    const paperId = paperResult.insertId

    // all questions in ONE statement: either the whole paper is saved or none of it
    try {
      const asText = (v) => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v))
      const fitted = fitMarks(questions.map(q => q.marks), total_marks || 100)
      const rows = questions.map((q, i) => [
        paperId, Number(q.question_number) || i + 1, String(q.question_text || '').slice(0, 5000),
        String(q.question_type || 'Short Answer').slice(0, 20),
        q.options ? JSON.stringify(q.options) : null, asText(q.correct_answer),
        fitted[i],
      ])
      await pool.query(
        'INSERT INTO exam_questions (paper_id, question_number, question_text, question_type, options, correct_answer, marks) VALUES ?', [rows])
    } catch (e) {
      await pool.query('DELETE FROM question_papers WHERE id=?', [paperId]).catch(() => {})
      throw e
    }

    const [savedQuestions] = await pool.execute('SELECT * FROM exam_questions WHERE paper_id=? ORDER BY question_number', [paperId])
    res.status(201).json({ paper_id: paperId, questions: savedQuestions.map(q => ({ ...q, options: safeParseOptions(q.options) })) })
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ message: err.message })
    if (err.message?.includes('did not return a valid question list') || err instanceof SyntaxError) {
      return res.status(502).json({ message: 'AI could not generate a valid question paper. Try again or adjust the topics.' })
    }
    next(err)
  }
}

// GET /api/ai-exams/papers/:examId
async function listPapers(req, res, next) {
  try {
    const [papers] = await pool.execute(`
      SELECT qp.*, sub.name AS subject_name,
             (SELECT COUNT(*) FROM exam_questions eq WHERE eq.paper_id = qp.id) AS question_count
      FROM question_papers qp
      JOIN subjects sub ON sub.id = qp.subject_id
      WHERE qp.exam_id=? AND qp.school_id=?
      ORDER BY qp.created_at DESC
    `, [req.params.examId, req.user.school_id])
    res.json(papers)
  } catch (err) { next(err) }
}

// GET /api/ai-exams/papers/:id/questions
async function getPaperQuestions(req, res, next) {
  try {
    // only papers of the caller's own school
    const [questions] = await pool.execute(
      `SELECT eq.* FROM exam_questions eq JOIN question_papers qp ON qp.id = eq.paper_id
        WHERE eq.paper_id=? AND qp.school_id=? ORDER BY eq.question_number`, [req.params.id, req.user.school_id]
    )
    res.json(questions.map(q => ({ ...q, options: safeParseOptions(q.options) })))
  } catch (err) { next(err) }
}

// PUT /api/ai-exams/questions/:id   { question_text, marks, options, correct_answer }
async function updateQuestion(req, res, next) {
  try {
    const { question_text, marks, options, correct_answer } = req.body
    const text = String(question_text ?? '').trim()
    if (!text) return res.status(400).json({ message: 'Question text cannot be empty' })
    const m = Number(marks)
    if (!Number.isFinite(m) || m < 0 || m > 1000) return res.status(400).json({ message: 'Marks must be a number between 0 and 1000' })
    const [[q]] = await pool.execute(
      `SELECT eq.id FROM exam_questions eq JOIN question_papers qp ON qp.id = eq.paper_id WHERE eq.id=? AND qp.school_id=?`,
      [req.params.id, req.user.school_id])
    if (!q) return res.status(404).json({ message: 'Question not found' })
    const opts = Array.isArray(options) ? options.map(o => String(o)) : null
    await pool.execute(
      'UPDATE exam_questions SET question_text=?, marks=?, options=?, correct_answer=? WHERE id=?',
      [text.slice(0, 5000), Math.round(m), opts ? JSON.stringify(opts) : null, correct_answer == null ? null : String(correct_answer), q.id])
    res.json({ message: 'Question updated' })
  } catch (err) { next(err) }
}

// DELETE /api/ai-exams/questions/:id
async function deleteQuestion(req, res, next) {
  try {
    const [[q]] = await pool.execute(
      `SELECT eq.id FROM exam_questions eq JOIN question_papers qp ON qp.id = eq.paper_id WHERE eq.id=? AND qp.school_id=?`,
      [req.params.id, req.user.school_id])
    if (!q) return res.status(404).json({ message: 'Question not found' })
    await pool.execute('DELETE FROM exam_questions WHERE id=?', [q.id])
    res.json({ message: 'Question deleted' })
  } catch (err) { next(err) }
}

// PUT /api/ai-exams/papers/:id/approve
async function approvePaper(req, res, next) {
  try {
    const [r] = await pool.execute(`UPDATE question_papers SET status='Approved' WHERE id=? AND school_id=?`, [req.params.id, req.user.school_id])
    if (!r.affectedRows) return res.status(404).json({ message: 'Paper not found' })
    // the paper's total is whatever its questions add up to, so answer sheets are graded out of the same number
    await pool.execute(`UPDATE question_papers SET total_marks=(SELECT COALESCE(SUM(marks),0) FROM exam_questions WHERE paper_id=?) WHERE id=? AND school_id=?`, [req.params.id, req.params.id, req.user.school_id])
    res.json({ message: 'Paper approved' })
  } catch (err) { next(err) }
}

/* ── ANSWER SHEET GRADING ──────────────────────────────────────── */

// POST /api/ai-exams/answer-sheets  (multipart/form-data: image, exam_id, student_id, subject_id, paper_id?)
async function uploadAndGrade(req, res, next) {
  try {
    const { exam_id, student_id, subject_id, paper_id } = req.body
    const schoolId = req.user.school_id
    if (!req.file) return res.status(400).json({ message: 'image file is required' })
    if (!exam_id || !student_id || !subject_id) {
      return res.status(400).json({ message: 'exam_id, student_id and subject_id are required' })
    }
    // exam, student and subject must all belong to this school
    {
      const [[own]] = await pool.execute(
        `SELECT (SELECT COUNT(*) FROM exams WHERE id=? AND school_id=?) AS e,
                (SELECT COUNT(*) FROM students WHERE id=? AND school_id=?) AS s,
                (SELECT COUNT(*) FROM subjects WHERE id=? AND school_id=?) AS sub`,
        [exam_id, schoolId, student_id, schoolId, subject_id, schoolId])
      if (!own.e || !own.s || !own.sub) return res.status(404).json({ message: 'Exam, student or subject not found' })
    }

    let questions = []
    let maxMarks = 100
    if (paper_id) {
      const [rows] = await pool.execute('SELECT * FROM exam_questions WHERE paper_id=? ORDER BY question_number', [paper_id])
      questions = rows.map(q => ({ ...q, options: q.options ? JSON.parse(q.options) : null }))
      maxMarks = questions.reduce((sum, q) => sum + Number(q.marks || 0), 0) || 100
    } else {
      const [[sub]] = await pool.execute('SELECT max_marks FROM subjects WHERE id=?', [subject_id])
      maxMarks = sub?.max_marks || 100
    }

    const imageBase64 = req.file.buffer.toString('base64')
    const mediaType = req.file.mimetype

    const result = await gradeAnswerSheet({ imageBase64, mediaType, questions, maxMarks })

    const [insertResult] = await pool.execute(
      `INSERT INTO answer_sheets
         (school_id, exam_id, student_id, subject_id, paper_id, image_path, ai_marks, max_marks, ai_feedback, question_breakdown, status, graded_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,'Graded', NOW())`,
      [schoolId, exam_id, student_id, subject_id, paper_id || null,
       req.file.originalname || null, result.total_marks_awarded, result.max_marks || maxMarks,
       result.overall_feedback || null, JSON.stringify(result.questions || [])]
    )

    const [rows] = await pool.execute('SELECT * FROM answer_sheets WHERE id=?', [insertResult.insertId])
    res.status(201).json({ ...rows[0], question_breakdown: result.questions })
  } catch (err) {
    if (err instanceof SyntaxError) {
      return res.status(502).json({ message: 'AI could not read this answer sheet clearly. Try a clearer photo.' })
    }
    next(err)
  }
}

// GET /api/ai-exams/answer-sheets/:examId
async function listAnswerSheets(req, res, next) {
  try {
    const [sheets] = await pool.execute(`
      SELECT as1.*, s.name AS student_name, s.roll_number, sub.name AS subject_name
      FROM answer_sheets as1
      JOIN students s ON s.id = as1.student_id
      JOIN subjects sub ON sub.id = as1.subject_id
      WHERE as1.exam_id=? AND as1.school_id=?
      ORDER BY as1.created_at DESC
    `, [req.params.examId, req.user.school_id])
    res.json(sheets)
  } catch (err) { next(err) }
}

// POST /api/ai-exams/answer-sheets/:id/approve — teacher confirms AI marks, writes to exam_marks
async function approveAnswerSheet(req, res, next) {
  try {
    const { marks_override } = req.body // optional teacher correction
    const [[sheet]] = await pool.execute('SELECT * FROM answer_sheets WHERE id=? AND school_id=?', [req.params.id, req.user.school_id])
    if (!sheet) return res.status(404).json({ message: 'Answer sheet not found' })

    const gate = await marksGate(sheet.exam_id, req.user.school_id, req.user.role)
    if (gate.message) return res.status(gate.code).json({ message: gate.message })

    // no correction (undefined / null / blank) → keep the AI's marks; a correction must be a number from 0 to the maximum
    const maxMarks = Number(sheet.max_marks) || 100
    let finalMarks = sheet.ai_marks == null ? null : Number(sheet.ai_marks)
    if (marks_override !== undefined && marks_override !== null && marks_override !== '') {
      finalMarks = Number(marks_override)
      if (!Number.isFinite(finalMarks) || finalMarks < 0 || finalMarks > maxMarks)
        return res.status(400).json({ message: `Marks must be between 0 and ${maxMarks}` })
    }
    if (finalMarks === null || !Number.isFinite(finalMarks))
      return res.status(400).json({ message: 'This sheet has no marks to approve yet.' })
    const grade = calcGrade(finalMarks, maxMarks)

    await pool.execute(`
      INSERT INTO exam_marks (school_id, exam_id, student_id, subject_id, marks, max_marks, grade, entered_by)
      VALUES (?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE marks=VALUES(marks), max_marks=VALUES(max_marks), grade=VALUES(grade), entered_by=VALUES(entered_by)
    `, [sheet.school_id, sheet.exam_id, sheet.student_id, sheet.subject_id, finalMarks, maxMarks, grade, req.user.id])

    await pool.execute(`UPDATE answer_sheets SET status='Approved', final_marks=?, reviewed_by=? WHERE id=? AND school_id=?`, [finalMarks, req.user.id, req.params.id, req.user.school_id])

    // notify parent that results are published
    try {
      const [[st]] = await pool.execute('SELECT id, name, parent_phone FROM students WHERE id=?', [sheet.student_id])
      if (st?.parent_phone) {
        Promise.resolve(notifyParent({ schoolId: sheet.school_id, studentId: st.id, parentPhone: st.parent_phone,
          type: 'test_graded', title: `Results published for ${st.name}`,
          body: `Marks: ${finalMarks} · Grade ${grade}`, link: 'results' })).catch(() => {})
      }
    } catch {}

    res.json({ message: 'Marks approved and saved', marks: finalMarks, grade })
  } catch (err) { next(err) }
}

// DELETE /api/ai-exams/answer-sheets/:id — remove a sheet that is not approved yet (retake / re-upload)
async function deleteAnswerSheet(req, res, next) {
  try {
    const [[sheet]] = await pool.execute('SELECT id, status FROM answer_sheets WHERE id=? AND school_id=?', [req.params.id, req.user.school_id])
    if (!sheet) return res.status(404).json({ message: 'Answer sheet not found' })
    if (sheet.status === 'Approved') return res.status(409).json({ message: 'These marks are already approved and saved, so the sheet cannot be removed.' })
    await pool.execute('DELETE FROM answer_sheets WHERE id=? AND school_id=?', [sheet.id, req.user.school_id])
    res.json({ message: 'Removed' })
  } catch (err) { next(err) }
}

/* ── AI INSIGHTS ───────────────────────────────────────────────── */

// GET /api/ai-exams/insights/:studentId/:examId
async function getInsights(req, res, next) {
  try {
    const { studentId, examId } = req.params
    const schoolId = req.user.school_id

    const [[mine]] = await pool.execute('SELECT id FROM students WHERE id=? AND school_id=?', [studentId, schoolId])
    if (!mine) return res.status(404).json({ message: 'Student not found' })
    const [[cached]] = await pool.execute(
      'SELECT * FROM report_card_insights WHERE student_id=? AND exam_id=?', [studentId, examId]
    )
    if (cached && req.query.refresh !== 'true') {
      return res.json({
        ...cached,
        weak_subjects: JSON.parse(cached.weak_subjects || '[]'),
        strong_subjects: JSON.parse(cached.strong_subjects || '[]'),
      })
    }

    const [[student]] = await pool.execute('SELECT name, class FROM students WHERE id=? AND school_id=?', [studentId, schoolId])
    if (!student) return res.status(404).json({ message: 'Student not found' })

    const [currentMarks] = await pool.execute(`
      SELECT em.marks, em.max_marks, sub.name AS subject_name
      FROM exam_marks em JOIN subjects sub ON sub.id = em.subject_id
      WHERE em.student_id=? AND em.exam_id=? AND em.school_id=?
    `, [studentId, examId, schoolId])

    if (!currentMarks.length) {
      return res.status(400).json({ message: 'No marks entered for this exam yet' })
    }

    const [history] = await pool.execute(`
      SELECT rc.percentage, e.name AS exam_name
      FROM report_cards rc JOIN exams e ON e.id = rc.exam_id
      WHERE rc.student_id=? AND rc.school_id=? AND rc.exam_id != ?
      ORDER BY e.start_date DESC LIMIT 5
    `, [studentId, schoolId, examId])

    const insights = await generateInsights({
      student_name: student.name, class_name: student.class, current_marks: currentMarks, history,
    })

    await pool.execute(`
      INSERT INTO report_card_insights (school_id, student_id, exam_id, summary, weak_subjects, strong_subjects, trend, alert_level)
      VALUES (?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE summary=VALUES(summary), weak_subjects=VALUES(weak_subjects),
        strong_subjects=VALUES(strong_subjects), trend=VALUES(trend), alert_level=VALUES(alert_level)
    `, [schoolId, studentId, examId, insights.summary,
        JSON.stringify(insights.weak_subjects || []), JSON.stringify(insights.strong_subjects || []),
        insights.trend || 'Stable', insights.alert_level || 'None'])

    res.json(insights)
  } catch (err) {
    if (err instanceof SyntaxError) {
      return res.status(502).json({ message: 'AI could not analyze this report card. Try again.' })
    }
    next(err)
  }
}

module.exports = {
  extractTopics,
  createPaper, listPapers, getPaperQuestions, approvePaper, updateQuestion, deleteQuestion,
  uploadAndGrade, listAnswerSheets, approveAnswerSheet, deleteAnswerSheet,
  getInsights,
}