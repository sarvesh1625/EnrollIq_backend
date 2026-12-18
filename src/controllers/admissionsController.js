const { pool } = require('../db/pool')
const { schoolActiveYear } = require('../services/academicYear')

// Documents checklist. Built-in types + extra types each school adds (table admission_doc_types).
// admissions.docs_checklist holds the received keys as JSON; docs_complete = every REQUIRED type received.
const DEFAULT_TYPES = [
  { key: 'birth_certificate',    label: 'Birth certificate',                              req: true  },
  { key: 'student_aadhaar',      label: 'Student Aadhaar card',                           req: true  },
  { key: 'parent_id',            label: 'Parent / guardian ID proof',                     req: true  },
  { key: 'photos',               label: 'Passport-size photos',                           req: true  },
  { key: 'address_proof',        label: 'Address proof',                                  req: true  },
  { key: 'transfer_certificate', label: 'Transfer certificate (if from another school)',  req: false },
  { key: 'marks_card',           label: 'Previous class marks card',                      req: false },
  { key: 'immunization',         label: 'Immunization / health record',                   req: false },
  { key: 'category_cert',        label: 'Caste / category certificate',                   req: false },
]
let docsReady = false
async function ensureDocsColumn() {
  if (docsReady) return
  const [r] = await pool.query(`SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='admissions' AND COLUMN_NAME='docs_checklist'`)
  if (!r[0].c) await pool.query('ALTER TABLE admissions ADD COLUMN docs_checklist TEXT NULL')
  await pool.query(`CREATE TABLE IF NOT EXISTS admission_doc_types (
    id INT AUTO_INCREMENT PRIMARY KEY, school_id INT NOT NULL, label VARCHAR(100) NOT NULL,
    required TINYINT NOT NULL DEFAULT 0, active TINYINT NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX ix_adt (school_id, active)
  )`)
  docsReady = true
}
async function getTypes(schoolId) {
  await ensureDocsColumn()
  const [rows] = await pool.execute('SELECT id, label, required FROM admission_doc_types WHERE school_id=? AND active=1 ORDER BY id', [schoolId])
  return [...DEFAULT_TYPES.map((d) => ({ ...d, custom: false })), ...rows.map((r) => ({ key: `custom_${r.id}`, id: r.id, label: r.label, req: !!r.required, custom: true }))]
}
async function cleanDocs(schoolId, v) {
  if (!Array.isArray(v)) return null
  const types = await getTypes(schoolId)
  const keys = [...new Set(v.filter((k) => types.some((t) => t.key === k)))]
  return { json: JSON.stringify(keys), complete: types.filter((t) => t.req).every((t) => keys.includes(t.key)) }
}

// GET /api/admissions/doc-types
async function getDocTypes(req, res, next) { try { res.json({ types: await getTypes(req.user.school_id) }) } catch (e) { next(e) } }
// POST /api/admissions/doc-types   { label, required }
async function addDocType(req, res, next) {
  try {
    await ensureDocsColumn()
    const label = String(req.body.label || '').trim().slice(0, 100)
    if (!label) return res.status(400).json({ message: 'Enter the document name' })
    const types = await getTypes(req.user.school_id)
    if (types.some((t) => t.label.toLowerCase() === label.toLowerCase())) return res.status(409).json({ message: 'This document is already in the list' })
    if (types.filter((t) => t.custom).length >= 20) return res.status(400).json({ message: 'You can add up to 20 extra documents' })
    const [r] = await pool.execute('INSERT INTO admission_doc_types (school_id, label, required) VALUES (?,?,?)', [req.user.school_id, label, req.body.required ? 1 : 0])
    res.status(201).json({ id: r.insertId, key: `custom_${r.insertId}`, label, req: !!req.body.required, custom: true })
  } catch (e) { next(e) }
}
// PUT /api/admissions/doc-types/:id   { label?, required? }
async function updateDocType(req, res, next) {
  try {
    await ensureDocsColumn()
    const label = req.body.label != null ? String(req.body.label).trim().slice(0, 100) : null
    const [r] = await pool.execute('UPDATE admission_doc_types SET label=COALESCE(?, label), required=COALESCE(?, required) WHERE id=? AND school_id=? AND active=1',
      [label || null, req.body.required == null ? null : (req.body.required ? 1 : 0), req.params.id, req.user.school_id])
    if (!r.affectedRows) return res.status(404).json({ message: 'Document type not found' })
    res.json({ success: true })
  } catch (e) { next(e) }
}
// DELETE /api/admissions/doc-types/:id  (hidden, not erased: old checklists stay valid)
async function deleteDocType(req, res, next) {
  try {
    await ensureDocsColumn()
    const [r] = await pool.execute('UPDATE admission_doc_types SET active=0 WHERE id=? AND school_id=?', [req.params.id, req.user.school_id])
    if (!r.affectedRows) return res.status(404).json({ message: 'Document type not found' })
    res.json({ success: true })
  } catch (e) { next(e) }
}

async function getAdmissions(req, res, next) {
  try {
    await ensureDocsColumn()
    const { status, search, offset = 0 } = req.query
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 200, 1), 500)
    const schoolId = req.user.school_id
    const activeYear = await schoolActiveYear(req.user.school_id)
    let where = 'a.school_id = ?', params = [schoolId]
    if (activeYear) { where += ' AND (a.academic_year_id = ? OR a.academic_year_id IS NULL)'; params.push(activeYear.id) }   // old rows without a year stay visible

    if (status && status !== 'All') { where += ' AND a.status = ?'; params.push(status) }
    if (search) {
      where += ' AND (a.student_name LIKE ? OR a.parent_name LIKE ? OR a.parent_phone LIKE ?)'
      params.push(`%${search}%`, `%${search}%`, `%${search}%`)
    }

    const [admissions] = await pool.execute(
      `SELECT a.*, l.ai_score, l.ai_label, l.lead_source FROM admissions a
       LEFT JOIN leads l ON l.id = a.lead_id
       WHERE ${where} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, parseInt(offset) || 0]
    )
    const [count] = await pool.execute(`SELECT COUNT(*) AS total FROM admissions a WHERE ${where}`, params)
    res.json({ admissions, total: count[0].total })
  } catch (err) { next(err) }
}

async function getAdmissionStats(req, res, next) {
  try {
    const schoolId = req.user.school_id
    const month    = new Date().toISOString().slice(0, 7)

    const [[tot]] = await pool.execute(`SELECT COUNT(*) AS c FROM admissions WHERE school_id=?`, [schoolId])
    const [[pen]] = await pool.execute(`SELECT COUNT(*) AS c FROM admissions WHERE school_id=? AND status IN ('New','Under Review','Interview Scheduled')`, [schoolId])
    const [[adm]] = await pool.execute(`SELECT COUNT(*) AS c FROM admissions WHERE school_id=? AND status='Admitted'`, [schoolId])
    const [[mon]] = await pool.execute(`SELECT COUNT(*) AS c FROM admissions WHERE school_id=? AND DATE_FORMAT(created_at,'%Y-%m')=?`, [schoolId, month])
    const [[lea]] = await pool.execute(`SELECT COUNT(*) AS c FROM leads WHERE school_id=?`, [schoolId])

    const totalLeads = lea.c
    res.json({
      total_applications: tot.c, pending_review: pen.c,
      admitted_this_year: adm.c, this_month: mon.c,
      conversion_rate: totalLeads > 0 ? Math.round((adm.c / totalLeads) * 100) : 0,
    })
  } catch (err) { next(err) }
}

async function getAdmission(req, res, next) {
  try {
    const [rows] = await pool.execute(
      `SELECT a.*, l.phone AS parent_phone_lead, l.lead_source, l.ai_score, l.ai_label, l.keyword
       FROM admissions a LEFT JOIN leads l ON l.id = a.lead_id
       WHERE a.id = ? AND a.school_id = ?`,
      [req.params.id, req.user.school_id]
    )
    if (!rows.length) return res.status(404).json({ message: 'Admission not found' })
    res.json(rows[0])
  } catch (err) { next(err) }
}

async function createAdmission(req, res, next) {
  try {
    const { lead_id, student_name, date_of_birth, grade_applied, parent_name, parent_phone, parent_email, notes } = req.body
    const schoolId = req.user.school_id
    if (!student_name || !grade_applied) return res.status(400).json({ message: 'student_name and grade_applied are required' })
    const admYear = await schoolActiveYear(req.user.school_id)

    const [result] = await pool.execute(
      `INSERT INTO admissions (school_id, lead_id, student_name, date_of_birth, grade_applied, parent_name, parent_phone, parent_email, notes, academic_year_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [schoolId, lead_id||null, student_name, date_of_birth||null, grade_applied, parent_name ?? null, parent_phone ?? null, parent_email ?? null, notes ?? null, (admYear ? admYear.id : null)]
    )
    if (lead_id) await pool.execute(`UPDATE leads SET status='Admission' WHERE id=? AND school_id=?`, [lead_id, schoolId])
    const [rows] = await pool.execute('SELECT * FROM admissions WHERE id = ?', [result.insertId])
    res.status(201).json(rows[0])
  } catch (err) { next(err) }
}

async function updateAdmission(req, res, next) {
  try {
    await ensureDocsColumn()
    const { student_name, date_of_birth, grade_applied, parent_name, parent_phone, parent_email, docs_complete, status, admission_date, notes, docs_checklist } = req.body
    const dc = await cleanDocs(req.user.school_id, docs_checklist)

    const [result] = await pool.execute(
      `UPDATE admissions SET
        student_name   = COALESCE(?, student_name),
        date_of_birth  = COALESCE(?, date_of_birth),
        grade_applied  = COALESCE(?, grade_applied),
        parent_name    = COALESCE(?, parent_name),
        parent_phone   = COALESCE(?, parent_phone),
        parent_email   = COALESCE(?, parent_email),
        docs_complete  = COALESCE(?, docs_complete),
        docs_checklist = COALESCE(?, docs_checklist),
        status         = COALESCE(?, status),
        admission_date = COALESCE(?, admission_date),
        notes          = COALESCE(?, notes)
       WHERE id = ? AND school_id = ?`,
      [student_name||null, date_of_birth||null, grade_applied||null, parent_name||null,
       parent_phone||null, parent_email||null,
       dc ? (dc.complete ? 1 : 0) : (docs_complete != null ? (docs_complete ? 1 : 0) : null),
       dc ? dc.json : null,
       status||null, admission_date||null, notes||null, req.params.id, req.user.school_id]
    )
    if (result.affectedRows === 0) return res.status(404).json({ message: 'Admission not found' })

    // NOTE: marking an admission "Admitted" no longer auto-creates a student.
    // The student is created ONLY by the explicit "Enroll as Student" action
    // (convert-to-student), which prevents duplicate student records.

    const [rows] = await pool.execute('SELECT * FROM admissions WHERE id = ?', [req.params.id])
    res.json(rows[0])
  } catch (err) { next(err) }
}

async function deleteAdmission(req, res, next) {
  try {
    const [result] = await pool.execute('DELETE FROM admissions WHERE id = ? AND school_id = ?', [req.params.id, req.user.school_id])
    if (result.affectedRows === 0) return res.status(404).json({ message: 'Admission not found' })
    res.json({ message: 'Deleted', id: parseInt(req.params.id) })
  } catch (err) { next(err) }
}

module.exports = { ensureDocsColumn, cleanDocs, getDocTypes, addDocType, updateDocType, deleteDocType, getAdmissions, getAdmissionStats, getAdmission, createAdmission, updateAdmission, deleteAdmission }