/**
 * src/services/aiService.js  (provider-neutral: OpenAI / Groq via services/llm.js)
 *
 * Same functions as before, plus the textbook-library additions:
 *   - generateQuestionPaper accepts an optional `source_text` (chapter text from the school's own book)
 *   - readPdfPages      : AI reads a few PDF pages and returns their real text (for garbled / scanned books)
 *   - detectChapters    : AI finds the chapter list of a book
 *
 * Requires: GROQ_API_KEY, or OPENAI_API_KEY with the default provider (see services/llm.js).
 * The Groq client is created lazily (getGroq()) so a missing key never crashes server start-up.
 */

// All AI calls go through services/llm.js (OpenAI by default; set AI_PROVIDER=groq to switch back).
const { compat, configured, chat } = require('./llm')

function getGroq() {   // name kept so the calls below stay unchanged
  if (!configured()) throw new Error('AI is not configured — set OPENAI_API_KEY (or GROQ_API_KEY with AI_PROVIDER=groq)')
  return compat({ purpose: 'exam' })
}

const TEXT_MODEL   = process.env.GROQ_TEXT_MODEL   || 'openai/gpt-oss-120b'
const VISION_MODEL = process.env.GROQ_VISION_MODEL || 'qwen/qwen3.6-27b'

// Strip stray markdown fences etc, just in case, even though we ask for JSON mode.
function extractJSON(text) {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim()
  return JSON.parse(cleaned)
}

/* ── 1. QUESTION PAPER GENERATION ─────────────────────────────── */
async function generateQuestionPaper({ subject, class_name, topics, difficulty = 'Medium', total_marks = 100, question_mix, source_text }) {
  const mix = question_mix || 'a mix of MCQ, short answer, and long answer questions'

  const sourceBlock = source_text
    ? `\nREFERENCE TEXT — the school's own textbook. Write every question strictly from this text, do not use outside facts, and write the questions in the same language as this text:\n"""\n${source_text}\n"""\n`
    : ''

  const prompt = `You are an experienced school teacher setting an exam paper.

Subject: ${subject}
Class/Grade: ${class_name}
${source_text ? 'Focus (within the reference text)' : 'Topics to cover'}: ${topics || 'the whole reference text'}
Difficulty: ${difficulty}
Total marks: ${total_marks}
Question mix: ${mix}
${sourceBlock}
Generate a well-structured question paper. Respond with ONLY valid JSON in exactly this shape:

{
  "questions": [
    {
      "question_number": 1,
      "question_text": "...",
      "question_type": "MCQ" | "Short Answer" | "Long Answer",
      "options": ["A) ...", "B) ...", "C) ...", "D) ..."] or null,
      "correct_answer": "...",
      "marks": 5
    }
  ]
}

Rules:
- The marks of all questions must add up to EXACTLY ${total_marks}.
- Put the answer choices only in "options". Never repeat the choices inside "question_text", and do not add "A)" style labels inside question_text.
- Every question must be answerable from words alone. Do not ask the student to look at a picture, photo or drawing unless the picture is described in the reference text.
- Keep language age-appropriate for ${class_name}.`

  const completion = await getGroq().chat.completions.create({
    model: TEXT_MODEL,
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' },
    temperature: 0.6,
    max_tokens: 4000,
  })

  const parsed = extractJSON(completion.choices[0].message.content)
  if (!parsed.questions || !Array.isArray(parsed.questions)) {
    throw new Error('AI did not return a valid question list')
  }
  return parsed.questions
}

/* ── 2. ANSWER SHEET GRADING (vision OCR + grading) ───────────── */
async function gradeAnswerSheet({ imageBase64, mediaType, questions, maxMarks }) {
  const questionList = questions
    .map(q => `Q${q.question_number} (${q.marks} marks): ${q.question_text}${q.correct_answer ? `\n   Expected answer: ${q.correct_answer}` : ''}`)
    .join('\n\n')

  const prompt = `You are grading a scanned student answer sheet. Read the handwritten/typed answers in the image and grade them against the question paper below.

QUESTION PAPER:
${questionList}

For each question, extract what the student wrote, compare it to the expected answer, and award partial credit fairly based on correctness and completeness — not just exact wording match.

Respond with ONLY valid JSON in exactly this shape:

{
  "total_marks_awarded": 0,
  "max_marks": ${maxMarks},
  "overall_feedback": "2-3 sentence summary of performance",
  "questions": [
    {
      "question_number": 1,
      "extracted_answer": "what the student wrote, transcribed",
      "marks_awarded": 4,
      "max_marks": 5,
      "reasoning": "why this score was given"
    }
  ]
}`

  const completion = await getGroq().chat.completions.create({
    model: VISION_MODEL,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mediaType};base64,${imageBase64}` } },
      ],
    }],
    response_format: { type: 'json_object' },
    temperature: 0.3,
    max_tokens: 4000,
  })

  return extractJSON(completion.choices[0].message.content)
}

/* ── 2b. TEXT ANSWER GRADING (typed answers, no image) ────────── */
async function gradeTextAnswers({ questions, answers, maxMarks }) {
  // answers: { [question_number]: "typed answer text" }
  const qa = questions.map(q => {
    const studentAns = answers[q.question_number] ?? answers[String(q.question_number)] ?? '(no answer)'
    return `Q${q.question_number} (${q.marks} marks): ${q.question_text}${q.correct_answer ? `\n   Expected answer: ${q.correct_answer}` : ''}\n   Student's answer: ${studentAns}`
  }).join('\n\n')

  const prompt = `You are grading a student's typed exam answers against the question paper. Award partial credit fairly based on correctness and completeness — not exact wording.

${qa}

Respond with ONLY valid JSON in exactly this shape:

{
  "total_marks_awarded": 0,
  "max_marks": ${maxMarks},
  "overall_feedback": "2-3 sentence summary of performance",
  "questions": [
    {
      "question_number": 1,
      "extracted_answer": "the student's answer",
      "marks_awarded": 4,
      "max_marks": 5,
      "reasoning": "why this score was given"
    }
  ]
}`

  const completion = await getGroq().chat.completions.create({
    model: TEXT_MODEL,
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' },
    temperature: 0.3,
    max_tokens: 4000,
  })
  return extractJSON(completion.choices[0].message.content)
}

/* ── 3. REPORT CARD INSIGHTS ──────────────────────────────────── */
async function generateInsights({ student_name, class_name, current_marks, history }) {
  const currentSummary = current_marks
    .map(m => `${m.subject_name}: ${m.marks}/${m.max_marks} (${((m.marks / m.max_marks) * 100).toFixed(0)}%)`)
    .join(', ')

  const historySummary = history.length
    ? history.map(h => `${h.exam_name}: ${h.percentage}%`).join(', ')
    : 'No prior exam history available.'

  const prompt = `You are a school academic counselor reviewing a student's exam performance.

Student: ${student_name}, ${class_name}
Current exam marks: ${currentSummary}
Past exam trend: ${historySummary}

Analyze this and respond with ONLY valid JSON in exactly this shape:

{
  "summary": "2-3 sentence plain-language summary for a parent/teacher",
  "weak_subjects": ["Subject A", "Subject B"],
  "strong_subjects": ["Subject C"],
  "trend": "Improving" | "Declining" | "Stable",
  "alert_level": "None" | "Watch" | "Urgent"
}

Use "Urgent" only if a subject is failing (below 35%) or there's a sharp, consistent decline. Use "Watch" for a single weak subject or early signs of decline.`

  const completion = await getGroq().chat.completions.create({
    model: TEXT_MODEL,
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' },
    temperature: 0.4,
    max_tokens: 1000,
  })

  return extractJSON(completion.choices[0].message.content)
}

/* ── 4. TEXTBOOK: read a few PDF pages ────────────────────────── */
// pdfBase64 is a small PDF holding just the pages to read. Returns [{ page: 1, text }, ...] in order.
async function readPdfPages({ pdfBase64, pageCount }) {
  const prompt = `The attached PDF has ${pageCount} page(s) from a school textbook.
Transcribe ALL the text visible on each page exactly as printed, in its original language and script. Do not translate, summarise or correct it.
The PDF may contain a hidden text layer that is garbled — ignore it and read what you can SEE on the page.
Keep headings, numbering, poems and exercise questions on separate lines. Leave out page numbers and decorations.
For a picture that matters to the lesson, add one short line like [picture: a banyan tree].

Respond with ONLY valid JSON: {"pages":[{"page":1,"text":"..."}]} — one entry per page, in order, page numbers starting at 1.`

  // Goes straight to llm.js chat() so it can use a longer timeout. Needs OpenAI (Groq cannot read PDF files).
  // Model: TEXTBOOK_VISION_MODEL if set, otherwise your normal OPENAI_MODEL (gpt-4.1-mini reads PDFs fine).
  if (!configured()) throw new Error('AI is not configured')
  const r = await chat({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'file', file: { filename: 'pages.pdf', file_data: `data:application/pdf;base64,${pdfBase64}` } },
      ],
    }],
    json: true, temperature: 0, max_tokens: 12000, timeout_ms: 240000,
    model: process.env.TEXTBOOK_VISION_MODEL || undefined,
    meta: { purpose: 'textbook' },
  })
  const parsed = extractJSON(r.message.content || '')
  if (!parsed.pages || !Array.isArray(parsed.pages)) throw new Error('AI did not return page text')
  return parsed.pages
}

/* ── 5. TEXTBOOK: find the chapters ───────────────────────────── */
async function detectChapters({ toc, heads, pageCount }) {
  const prompt = `Below is text from a school textbook of ${pageCount} PDF pages: first the opening pages (contents list, if any), then the first words of every page.
Find the chapters / lessons of the book. Use the book's own chapter names in their original language. Page numbers must be PDF page numbers (the "p12" / "[page 12]" labels), NOT the numbers printed in the book. Ignore the cover, preface, and blank pages.

OPENING PAGES:
${toc}

FIRST WORDS OF EVERY PAGE:
${heads}

Respond with ONLY valid JSON: {"chapters":[{"title":"...","start_page":5,"end_page":14}]} in book order. If you cannot find chapters, return {"chapters":[]}.`

  const completion = await getGroq().chat.completions.create({
    model: TEXT_MODEL,
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' },
    temperature: 0,
    max_tokens: 4000,
  })
  const parsed = extractJSON(completion.choices[0].message.content)
  return Array.isArray(parsed.chapters) ? parsed.chapters : []
}

module.exports = { generateQuestionPaper, gradeAnswerSheet, gradeTextAnswers, generateInsights, readPdfPages, detectChapters }