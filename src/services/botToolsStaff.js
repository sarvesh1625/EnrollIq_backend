/**
 * EnrollIQ — Admin + Chairman bot tools. Save as: backend/src/services/botToolsStaff.js
 * Scope always comes from ctx.branches ([{id,name}]) — one school for an admin, every branch of the group for a chairman.
 * The model can only NARROW to a branch by name; it can never reach a school that is not in ctx.branches.
 */
const { pool } = require('../db/pool')
const { getCounsellorStats, assignAllUnassigned } = require('./leadAssignment')
let schoolActiveYear = async () => null
try { ({ schoolActiveYear } = require('./academicYear')) } catch { /* older install */ }

const q = async (sql, p = []) => (await pool.query(sql, p))[0]
const one = async (sql, p = []) => (await q(sql, p))[0] || null
const tryq = async (sql, p, fb = []) => { try { return await q(sql, p) } catch (e) { if (['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(e.code)) return fb; throw e } }
const D = (c) => `DATE_FORMAT(${c},'%Y-%m-%d')`
const n = (v) => Number(v || 0)
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null)
const asOf = () => new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true, day: 'numeric', month: 'short' })
const num = (v) => (v == null ? null : Number(v))
const clock = (ageMin) => new Date(Date.now() - Math.max(0, Number(ageMin) || 0) * 60000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true })
const yearId = async (sid) => { try { return (await schoolActiveYear(sid))?.id || null } catch { return null } }

/* run fn(branch) for every branch the user may see (optionally narrowed by name) and add totals */
async function perBranch(ctx, args, fn, { totals = true } = {}) {
  let list = ctx.branches
  const want = String(args?.branch || '').trim().toLowerCase()
  if (want && want !== 'all') {
    const m = list.filter((b) => b.name.toLowerCase().includes(want) || (b.city && b.city.toLowerCase().includes(want)))
    if (!m.length) return { error: 'branch_not_found', message: `No authorised branch matches "${args.branch}".`, available_branches: ctx.branches.map((b) => b.name) }
    list = m
  }
  const rows = await Promise.all(list.map(async (b) => { try { return { branch: b.name, ...(await fn(b)) } } catch (e) { console.error('[bot staff tool]', b.name, e.message); return { branch: b.name, error: 'could not be retrieved' } } }))
  if (rows.length === 1) return { as_of: asOf(), ...rows[0] }
  const out = { as_of: asOf(), branches: rows }
  if (totals) {
    const t = {}; for (const r of rows) for (const [k, v] of Object.entries(r)) { if (typeof v === 'number' && !/percent|ratio|rate/i.test(k)) t[k] = Math.round(((t[k] || 0) + v) * 100) / 100 }
    out.group_totals = t
  }
  return out
}

const branchParam = { branch: { type: 'string', description: 'Optional branch name to narrow to. Omit for all branches you may see.' } }
const T = (name, description, properties, run, roles) => ({ name, description, roles, parameters: { type: 'object', properties: { ...properties }, additionalProperties: false }, run })

/* ───────── per-branch building blocks ───────── */
async function snapshot(b) {
  const id = b.id
  const st = await one(`SELECT COUNT(*) c FROM students WHERE school_id=? AND status='Active' AND (archived=0 OR archived IS NULL)`, [id]).catch(() => one(`SELECT COUNT(*) c FROM students WHERE school_id=? AND status='Active'`, [id]))
  const att = await one(`SELECT COUNT(*) marked, SUM(status='Present') present, SUM(status='Absent') absent FROM class_attendance WHERE school_id=? AND date=CURDATE()`, [id])
  const classes = await q(`SELECT DISTINCT class FROM students WHERE school_id=? AND status='Active' AND class IS NOT NULL`, [id])
  const marked = new Set((await q(`SELECT DISTINCT class_name FROM class_attendance WHERE school_id=? AND date=CURDATE()`, [id])).map((r) => r.class_name))
  const fee = await one(`SELECT COALESCE(SUM(CASE WHEN paid_date=CURDATE() THEN paid_amount END),0) today, COALESCE(SUM(CASE WHEN paid_date>=DATE_FORMAT(CURDATE(),'%Y-%m-01') THEN paid_amount END),0) month,
                                COALESCE(SUM(CASE WHEN status<>'Paid' THEN amount-paid_amount END),0) pending,
                                COALESCE(SUM(CASE WHEN status<>'Paid' AND due_date<CURDATE() THEN amount-paid_amount END),0) overdue FROM payments WHERE school_id=?`, [id])
  const lead = await one(`SELECT SUM(DATE(created_at)=CURDATE()) today, SUM(created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')) month, SUM(status='New') uncontacted,
                                 SUM(ai_label='Hot' AND status NOT IN ('Admission','Lost')) hot, SUM(assigned_to IS NULL AND status IN ('New','Contacted','Campus Visit')) unassigned FROM leads WHERE school_id=?`, [id])
  const adm = await one(`SELECT SUM(DATE(created_at)=CURDATE()) today, SUM(created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')) month, SUM(docs_complete=0) docs_incomplete FROM admissions WHERE school_id=?`, [id])
  const leaves = await tryq(`SELECT COUNT(*) c FROM leave_requests WHERE school_id=? AND status='Pending'`, [id], [{ c: null }])
  const buses = await tryq(`SELECT COUNT(*) total, SUM(trip_active=1 AND updated_at>=DATE_SUB(NOW(), INTERVAL 2 MINUTE)) live FROM bus_locations bl JOIN buses bu ON bu.id=bl.bus_id WHERE bu.school_id=?`, [id], [{ total: null, live: null }])
  const marksPending = await tryq(`SELECT COUNT(*) c FROM exams WHERE school_id=? AND marks_status IN ('open','submitted') AND start_date<=CURDATE()`, [id], [{ c: null }])
  const duties = await tryq(`SELECT COUNT(*) c FROM exam_sessions s WHERE s.school_id=? AND s.session_date>=CURDATE() AND (SELECT COUNT(*) FROM exam_duties d WHERE d.session_id=s.id)<s.invigilators_needed`, [id], [{ c: null }])
  return { students_active: n(st.c),
    attendance_today: { classes_marked: marked.size, classes_total: classes.length, classes_not_marked: classes.map((c) => c.class).filter((c) => !marked.has(c)), students_present: n(att.present), students_absent: n(att.absent), percent_present: pct(n(att.present), n(att.marked)) },
    fees: { collected_today: n(fee.today), collected_this_month: n(fee.month), total_outstanding: n(fee.pending), overdue: n(fee.overdue) },
    leads: { new_today: n(lead.today), new_this_month: n(lead.month), not_yet_contacted: n(lead.uncontacted), hot_open: n(lead.hot), unassigned_open: n(lead.unassigned) },
    admissions: { today: n(adm.today), this_month: n(adm.month), documents_incomplete: n(adm.docs_incomplete) },
    pending_student_leave_requests: num(leaves[0].c), buses_live_now: num(buses[0].live), exams_with_marks_not_verified: num(marksPending[0].c), exam_sessions_short_of_invigilators: num(duties[0].c) }
}

const tools = [
  T('ops_snapshot', 'Today\'s school-wide snapshot: strength, attendance, classes not marked, fee collection, outstanding, leads, admissions, leave requests, buses, exam readiness. Use first for "what needs attention", daily reports, morning briefing, comparisons with yesterday are NOT included.', { ...branchParam },
    (a, ctx) => perBranch(ctx, a, snapshot)),

  T('leads_report', 'Lead/enquiry analytics: counts by status, source, AI label, counsellor workload; unassigned, uncontacted, stale (>N days with no activity), lost reasons if noted. period: today|week|month|all', { ...branchParam, period: { type: 'string', enum: ['today', 'week', 'month', 'all'] }, stale_days: { type: 'integer' } }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const w = { today: 'AND DATE(l.created_at)=CURDATE()', week: 'AND l.created_at>=DATE_SUB(CURDATE(), INTERVAL 7 DAY)', month: `AND l.created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')`, all: '' }[a.period || 'month']
      const stale = Math.min(60, Math.max(1, Number(a.stale_days) || 3))
      const base = [b.id]
      const total = await one(`SELECT COUNT(*) c, SUM(l.status='Admission') admitted, SUM(l.status='Lost') lost FROM leads l WHERE l.school_id=? ${w}`, base)
      const byStatus = await q(`SELECT l.status, COUNT(*) c FROM leads l WHERE l.school_id=? ${w} GROUP BY l.status`, base)
      const bySource = await q(`SELECT COALESCE(l.lead_source,'Unknown') source, COUNT(*) leads, SUM(l.status='Admission') admissions FROM leads l WHERE l.school_id=? ${w} GROUP BY l.lead_source ORDER BY leads DESC`, base)
      const byLabel = await q(`SELECT COALESCE(l.ai_label,'Unscored') label, COUNT(*) c FROM leads l WHERE l.school_id=? ${w} GROUP BY l.ai_label`, base)
      const unassigned = await one(`SELECT COUNT(*) c FROM leads WHERE school_id=? AND assigned_to IS NULL AND status IN ('New','Contacted','Campus Visit')`, base)
      const staleRow = await one(`SELECT COUNT(*) c FROM leads l WHERE l.school_id=? AND l.status IN ('New','Contacted','Campus Visit') AND COALESCE((SELECT MAX(i.created_at) FROM lead_interactions i WHERE i.lead_id=l.id), l.created_at) < DATE_SUB(NOW(), INTERVAL ? DAY)`, [b.id, stale])
      const counsellors = await q(`SELECT u.name, COUNT(*) open_leads, SUM(COALESCE((SELECT MAX(i.created_at) FROM lead_interactions i WHERE i.lead_id=l.id), l.created_at) < DATE_SUB(NOW(), INTERVAL ? DAY)) overdue_followups
                                      FROM leads l JOIN users u ON u.id=l.assigned_to WHERE l.school_id=? AND l.status IN ('New','Contacted','Campus Visit') GROUP BY u.id, u.name ORDER BY overdue_followups DESC`, [stale, b.id])
      const t = n(total.c)
      return { period: a.period || 'month', total_leads: t, admitted: n(total.admitted), lost: n(total.lost), conversion_percent: pct(n(total.admitted), t), by_status: byStatus, by_source: bySource.map((s) => ({ ...s, admissions: n(s.admissions) })), by_ai_label: byLabel,
        unassigned_open_leads: n(unassigned.c), open_leads_without_activity: { days: stale, count: n(staleRow.c) }, counsellor_workload: counsellors.map((c) => ({ name: c.name, open_leads: n(c.open_leads), overdue_followups: n(c.overdue_followups) })),
        unavailable: ['reasons for lost admissions are only available if staff typed them in lead notes', 'campus-visit appointment dates are not stored'] }
    })),

  T('leads_list', 'List individual leads. filter: new | hot | unassigned | uncontacted | stale | lost | source:<name>. Returns name, phone, grade, source, status, assigned counsellor.', { ...branchParam, filter: { type: 'string' }, limit: { type: 'integer' } }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const f = String(a.filter || 'new').toLowerCase(); let w = ''; const p = [b.id]
      if (f === 'hot') w = `AND l.ai_label='Hot' AND l.status NOT IN ('Admission','Lost')`
      else if (f === 'unassigned') w = `AND l.assigned_to IS NULL AND l.status IN ('New','Contacted','Campus Visit')`
      else if (f === 'uncontacted') w = `AND l.status='New'`
      else if (f === 'lost') w = `AND l.status='Lost'`
      else if (f === 'stale') w = `AND l.status IN ('New','Contacted','Campus Visit') AND COALESCE((SELECT MAX(i.created_at) FROM lead_interactions i WHERE i.lead_id=l.id), l.created_at) < DATE_SUB(NOW(), INTERVAL 3 DAY)`
      else if (f.startsWith('source:')) { w = 'AND l.lead_source LIKE ?'; p.push(`%${f.slice(7).slice(0, 40)}%`) }
      else w = `AND l.created_at>=DATE_SUB(CURDATE(), INTERVAL 7 DAY)`
      const rows = await q(`SELECT l.parent_name, l.phone, l.child_grade grade, l.lead_source source, l.status, l.ai_label, ${D('l.created_at')} created, u.name counsellor FROM leads l LEFT JOIN users u ON u.id=l.assigned_to WHERE l.school_id=? ${w} ORDER BY l.created_at DESC LIMIT ?`, [...p, Math.min(50, Math.max(1, Number(a.limit) || 20))])
      return { filter: f, shown: rows.length, leads: rows }
    }, { totals: false })),

  T('admissions_report', 'Admissions: today/this month/this year, by grade and status, incomplete documents, awaiting admission fee. Seat capacity per class is not stored.', { ...branchParam }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const ay = await yearId(b.id); const yl = ay ? 'AND academic_year_id=?' : ''; const pp = ay ? [b.id, ay] : [b.id]
      const tot = await one(`SELECT COUNT(*) total, SUM(DATE(created_at)=CURDATE()) today, SUM(created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')) month, SUM(docs_complete=0) docs_incomplete FROM admissions WHERE school_id=? ${yl}`, pp).catch(() => one(`SELECT COUNT(*) total, SUM(DATE(created_at)=CURDATE()) today, SUM(created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')) month, SUM(docs_complete=0) docs_incomplete FROM admissions WHERE school_id=?`, [b.id]))
      const byGrade = await q(`SELECT grade_applied grade, COUNT(*) admissions FROM admissions WHERE school_id=? GROUP BY grade_applied ORDER BY admissions DESC`, [b.id])
      const byStatus = await q(`SELECT status, COUNT(*) c FROM admissions WHERE school_id=? GROUP BY status`, [b.id])
      const docs = await q(`SELECT student_name, grade_applied grade, parent_phone FROM admissions WHERE school_id=? AND docs_complete=0 ORDER BY created_at DESC LIMIT 15`, [b.id])
      return { academic_year_total: n(tot.total), today: n(tot.today), this_month: n(tot.month), documents_incomplete: n(tot.docs_incomplete), by_grade: byGrade, by_status: byStatus, incomplete_documents_list: docs, unavailable: ['seat capacity per class', 'annual admission target (ask the chairman to provide one if you need target-vs-actual)'] }
    })),

  T('students_report', 'Student strength and data quality: by class/section, missing parent phone, no section, transport users, exited/discontinued this year, newly joined. Optional list of names for a filter.', { ...branchParam, filter: { type: 'string', enum: ['summary', 'missing_parent_phone', 'no_section', 'new_this_month', 'exited', 'transport'] }, limit: { type: 'integer' } }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const f = a.filter || 'summary'; const lim = Math.min(40, Math.max(1, Number(a.limit) || 20))
      if (f === 'summary') {
        const tot = await one(`SELECT COUNT(*) active, SUM(parent_phone IS NULL OR parent_phone='') no_phone, SUM(section IS NULL OR section='') no_section, SUM(created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')) new_month FROM students WHERE school_id=? AND status='Active' AND (archived=0 OR archived IS NULL)`, [b.id]).catch(() => ({}))
        const byClass = await q(`SELECT class, section, COUNT(*) c FROM students WHERE school_id=? AND status='Active' GROUP BY class, section ORDER BY class, section`, [b.id])
        const transport = await tryq(`SELECT COUNT(DISTINCT student_id) c FROM student_transport WHERE school_id=? AND status='Active'`, [b.id], [{ c: null }])
        const exited = await tryq(`SELECT COUNT(*) c FROM students WHERE school_id=? AND archived=1`, [b.id], [{ c: null }])
        return { students_active: n(tot.active), missing_parent_phone: n(tot.no_phone), without_section: n(tot.no_section), joined_this_month: n(tot.new_month), using_school_transport: num(transport[0].c), exited_archived_total: num(exited[0].c), by_class_section: byClass.map((r) => ({ class: r.class, section: r.section, students: r.c })), unavailable: ['pending ID cards', 'transfer-certificate status', 'duplicate-record detection beyond name+phone checks'] }
      }
      const w = { missing_parent_phone: `AND (s.parent_phone IS NULL OR s.parent_phone='') AND s.status='Active'`, no_section: `AND (s.section IS NULL OR s.section='') AND s.status='Active'`, new_this_month: `AND s.created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')`, exited: `AND s.archived=1`, transport: `AND s.id IN (SELECT student_id FROM student_transport WHERE status='Active')` }[f]
      const rows = await q(`SELECT s.name, s.class, s.section, s.roll_number, s.parent_phone FROM students s WHERE s.school_id=? ${w} ORDER BY s.name LIMIT ?`, [b.id, lim])
      return { filter: f, shown: rows.length, students: rows }
    }, { totals: false })),

  T('attendance_report', 'Student attendance: school-wide %, class-wise today, classes not yet marked, students absent 3+ consecutive days, students under 75% (this month), pending leave requests.', { ...branchParam, date: { type: 'string', description: 'YYYY-MM-DD, default today' } }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(a.date || '') ? a.date : null; const dd = date ? '?' : 'CURDATE()'; const dp = date ? [date] : []
      const byClass = await q(`SELECT class_name class, COUNT(*) marked, SUM(status='Present') present, SUM(status='Absent') absent FROM class_attendance WHERE school_id=? AND date=${dd} GROUP BY class_name ORDER BY class_name`, [b.id, ...dp])
      const classes = (await q(`SELECT DISTINCT class FROM students WHERE school_id=? AND status='Active' AND class IS NOT NULL`, [b.id])).map((r) => r.class)
      const done = new Set(byClass.map((r) => r.class))
      const tp = byClass.reduce((s, r) => s + n(r.present), 0); const tm = byClass.reduce((s, r) => s + n(r.marked), 0)
      const consec = await q(`SELECT s.name, s.class, s.section FROM students s WHERE s.school_id=? AND s.status='Active' AND (SELECT COUNT(*) FROM class_attendance a WHERE a.student_id=s.id AND a.status='Absent' AND a.date IN (CURDATE(), DATE_SUB(CURDATE(), INTERVAL 1 DAY), DATE_SUB(CURDATE(), INTERVAL 2 DAY)))=3 LIMIT 30`, [b.id])
      const low = await q(`SELECT s.name, s.class, s.section, ROUND(100*SUM(a.status='Present')/COUNT(*),1) percent, COUNT(*) days FROM class_attendance a JOIN students s ON s.id=a.student_id WHERE a.school_id=? AND a.date>=DATE_FORMAT(CURDATE(),'%Y-%m-01') GROUP BY s.id, s.name, s.class, s.section HAVING days>=5 AND percent<75 ORDER BY percent LIMIT 30`, [b.id])
      const leaves = await tryq(`SELECT s.name, s.class, ${D('l.from_date')} from_date, ${D('l.to_date')} to_date, l.reason FROM leave_requests l JOIN students s ON s.id=l.student_id WHERE l.school_id=? AND l.status='Pending' ORDER BY l.id DESC LIMIT 20`, [b.id])
      return { date: date || 'today', school_percent_present: pct(tp, tm), present: tp, absent: byClass.reduce((s, r) => s + n(r.absent), 0), by_class: byClass.map((r) => ({ class: r.class, marked: n(r.marked), present: n(r.present), absent: n(r.absent) })),
        classes_not_marked: date ? undefined : classes.filter((c) => !done.has(c)), absent_three_days_running: consec, below_75_percent_this_month: low, pending_leave_requests: leaves,
        unavailable: ['late arrivals (not recorded)', 'which teacher is responsible for a class\'s attendance'] }
    })),

  T('staff_report', 'Staff and teachers: headcount by role, teaching assignments, timetable workload per teacher, classes with no class teacher, incomplete staff profiles. Staff attendance and staff leave are not recorded in the system.', { ...branchParam }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const byRole = await q(`SELECT role, COUNT(*) c FROM users WHERE school_id=? AND is_active=1 GROUP BY role`, [b.id])
      const load = await tryq(`SELECT u.name, COUNT(*) periods_per_week FROM timetable t JOIN users u ON u.id=t.teacher_id WHERE t.school_id=? GROUP BY u.id, u.name ORDER BY periods_per_week DESC LIMIT 15`, [b.id])
      const noTeacher = await tryq(`SELECT name class, section FROM classes WHERE school_id=? AND teacher_id IS NULL`, [b.id])
      const noSubjTeacher = await tryq(`SELECT DISTINCT t.class_name class, t.section, t.subject FROM timetable t WHERE t.school_id=? AND t.teacher_id IS NULL LIMIT 20`, [b.id])
      const incomplete = await tryq(`SELECT u.name, u.role FROM users u LEFT JOIN staff_users s ON s.user_id=u.id WHERE u.school_id=? AND u.is_active=1 AND (s.id IS NULL OR s.designation IS NULL OR s.designation='') LIMIT 20`, [b.id])
      const students = await one(`SELECT COUNT(*) c FROM students WHERE school_id=? AND status='Active'`, [b.id])
      const teachers = n(byRole.find((r) => r.role === 'teacher')?.c)
      return { headcount_by_role: byRole, teacher_count: teachers, student_teacher_ratio: teachers ? Math.round((n(students.c) / teachers) * 10) / 10 : null, highest_timetable_workload: load, classes_without_class_teacher: noTeacher, timetable_slots_without_teacher: noSubjTeacher, incomplete_profiles: incomplete,
        unavailable: ['staff attendance today', 'staff leave requests', 'teacher-wise homework publishing stats', 'staff meetings'] }
    })),

  T('exams_report', 'Examinations: this month / upcoming exams, marks status (open/submitted/verified), results awaiting verification, report cards generated, exam-duty coverage (sessions short of invigilators, unacknowledged duties, workload per teacher).', { ...branchParam }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const exams = await tryq(`SELECT name, class_name, ${D('start_date')} start_date, ${D('end_date')} end_date, status, marks_status FROM exams WHERE school_id=? AND end_date>=DATE_SUB(CURDATE(), INTERVAL 30 DAY) AND start_date<=DATE_ADD(CURDATE(), INTERVAL 60 DAY) ORDER BY start_date LIMIT 30`, [b.id])
      const rc = await tryq(`SELECT e.name exam, COUNT(DISTINCT r.student_id) report_cards FROM exams e LEFT JOIN report_cards r ON r.exam_id=e.id WHERE e.school_id=? AND e.start_date>=DATE_SUB(CURDATE(), INTERVAL 90 DAY) GROUP BY e.id, e.name`, [b.id])
      const short = await tryq(`SELECT ${D('s.session_date')} date, s.class_name class, s.subject, s.invigilators_needed needed, (SELECT COUNT(*) FROM exam_duties d WHERE d.session_id=s.id) assigned FROM exam_sessions s WHERE s.school_id=? AND s.session_date>=CURDATE() HAVING assigned<needed ORDER BY s.session_date LIMIT 20`, [b.id])
      const unack = await tryq(`SELECT u.name, ${D('s.session_date')} date, d.status FROM exam_duties d JOIN exam_sessions s ON s.id=d.session_id JOIN users u ON u.id=d.user_id WHERE d.school_id=? AND s.session_date>=CURDATE() AND d.status<>'acknowledged' ORDER BY s.session_date LIMIT 25`, [b.id])
      const work = await tryq(`SELECT u.name, COUNT(*) duties FROM exam_duties d JOIN users u ON u.id=d.user_id WHERE d.school_id=? GROUP BY u.id, u.name ORDER BY duties DESC LIMIT 10`, [b.id])
      const pendingMarks = await tryq(`SELECT e.name exam, e.class_name class, e.marks_status FROM exams e WHERE e.school_id=? AND e.marks_status IN ('open','submitted') AND e.start_date<=CURDATE() ORDER BY e.start_date DESC LIMIT 15`, [b.id])
      return { exams_around_now: exams, marks_not_yet_verified: pendingMarks, report_cards_by_exam: rc, sessions_short_of_invigilators: short, duties_not_acknowledged: unack, duty_workload_top: work,
        unavailable: ['exam hall allocation', 'question-paper approval status', 'seating arrangements', 'per-teacher pending evaluation counts', 'students appearing tomorrow (use students_report by class)'] }
    })),

  T('fees_report', 'Fees & finance. view: summary | by_class | by_type | by_mode | overdue_students | transport_pending | due_next_7_days | online_issues | reminders. Shows collected (today/month/year), outstanding, overdue.', { ...branchParam, view: { type: 'string', enum: ['summary', 'by_class', 'by_type', 'by_mode', 'overdue_students', 'transport_pending', 'due_next_7_days', 'online_issues', 'reminders'] }, limit: { type: 'integer' } }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const v = a.view || 'summary'; const lim = Math.min(40, Math.max(1, Number(a.limit) || 20)); const id = b.id
      if (v === 'summary') {
        const s = await one(`SELECT COALESCE(SUM(paid_amount),0) paid_total, COALESCE(SUM(amount),0) expected_total, COALESCE(SUM(CASE WHEN paid_date=CURDATE() THEN paid_amount END),0) today, COALESCE(SUM(CASE WHEN paid_date>=DATE_FORMAT(CURDATE(),'%Y-%m-01') THEN paid_amount END),0) month,
                                      COALESCE(SUM(CASE WHEN paid_date>=DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL 1 MONTH),'%Y-%m-01') AND paid_date<DATE_FORMAT(CURDATE(),'%Y-%m-01') THEN paid_amount END),0) last_month,
                                      COALESCE(SUM(CASE WHEN status<>'Paid' THEN amount-paid_amount END),0) outstanding, COALESCE(SUM(CASE WHEN status<>'Paid' AND due_date<CURDATE() THEN amount-paid_amount END),0) overdue,
                                      COALESCE(SUM(CASE WHEN status<>'Paid' AND due_date<DATE_SUB(CURDATE(), INTERVAL 90 DAY) THEN amount-paid_amount END),0) overdue_90_days,
                                      COALESCE(SUM(CASE WHEN status<>'Paid' AND due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 7 DAY) THEN amount-paid_amount END),0) due_next_7_days FROM payments WHERE school_id=?`, [id])
        return { collected_today: n(s.today), collected_this_month: n(s.month), collected_last_month: n(s.last_month), total_collected_all_time: n(s.paid_total), total_expected_all_time: n(s.expected_total), collection_percent: pct(n(s.paid_total), n(s.expected_total)), outstanding: n(s.outstanding), overdue: n(s.overdue), overdue_over_90_days: n(s.overdue_90_days), due_next_7_days: n(s.due_next_7_days),
          unavailable: ['refund requests', 'approved concessions', 'fee-wise expenses'] }
      }
      if (v === 'by_class') return { by_class: (await q(`SELECT s.class, COUNT(DISTINCT s.id) students, COALESCE(SUM(p.amount-p.paid_amount),0) pending FROM payments p JOIN students s ON s.id=p.student_id WHERE p.school_id=? AND p.status<>'Paid' GROUP BY s.class ORDER BY pending DESC`, [id])).map((r) => ({ class: r.class, students_with_dues: r.students, pending: n(r.pending) })) }
      if (v === 'by_type') return { by_type: (await q(`SELECT fee_type, COALESCE(SUM(paid_amount),0) collected, COALESCE(SUM(CASE WHEN status<>'Paid' THEN amount-paid_amount END),0) pending FROM payments WHERE school_id=? GROUP BY fee_type ORDER BY collected DESC`, [id])).map((r) => ({ fee_type: r.fee_type, collected: n(r.collected), pending: n(r.pending) })) }
      if (v === 'by_mode') return { by_mode_this_month: (await q(`SELECT COALESCE(payment_mode,'Unknown') mode, COUNT(*) payments, COALESCE(SUM(paid_amount),0) amount FROM payments WHERE school_id=? AND paid_amount>0 AND paid_date>=DATE_FORMAT(CURDATE(),'%Y-%m-01') GROUP BY payment_mode`, [id])).map((r) => ({ ...r, amount: n(r.amount) })) }
      if (v === 'overdue_students' || v === 'transport_pending') {
        const extra = v === 'transport_pending' ? `AND p.fee_type REGEXP 'ransport|bus|Bus'` : ''
        const rows = await q(`SELECT s.name, s.class, s.section, s.parent_phone, SUM(p.amount-p.paid_amount) due, MIN(${D('p.due_date')}) oldest_due FROM payments p JOIN students s ON s.id=p.student_id WHERE p.school_id=? AND p.status<>'Paid' AND p.due_date<CURDATE() ${extra} GROUP BY s.id, s.name, s.class, s.section, s.parent_phone ORDER BY due DESC LIMIT ?`, [id, lim])
        return { view: v, shown: rows.length, students: rows.map((r) => ({ ...r, due: n(r.due) })) }
      }
      if (v === 'due_next_7_days') {
        const rows = await q(`SELECT s.name, s.class, p.fee_type, ${D('p.due_date')} due_date, p.amount-p.paid_amount due FROM payments p JOIN students s ON s.id=p.student_id WHERE p.school_id=? AND p.status<>'Paid' AND p.due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 7 DAY) ORDER BY p.due_date LIMIT ?`, [id, lim])
        return { items: rows.map((r) => ({ ...r, due: n(r.due) })) }
      }
      if (v === 'online_issues') {
        const rows = await tryq(`SELECT s.name, a.status, a.amount, a.provider, ${D('a.created_at')} date, LEFT(a.error,120) error FROM payment_attempts a JOIN payment_links l ON l.id=a.link_id JOIN students s ON s.id=l.student_id WHERE a.school_id=? AND (a.status='failed' OR (a.status='created' AND a.created_at<DATE_SUB(NOW(), INTERVAL 1 HOUR))) AND a.created_at>=DATE_SUB(CURDATE(), INTERVAL 14 DAY) ORDER BY a.id DESC LIMIT ?`, [id, lim])
        return { failed_or_unconfirmed_online_payments_last_14_days: rows.map((r) => ({ ...r, amount: n(r.amount) })), note: '"created" older than 1 hour = unconfirmed and may need reconciliation with the gateway.' }
      }
      if (v === 'reminders') {
        const rows = await tryq(`SELECT COUNT(*) sent, MAX(sent_at) last_sent FROM fee_reminder_log WHERE school_id=?`, [id], [{ sent: null, last_sent: null }])
        return { reminders_logged: rows[0].sent, last_reminder: rows[0].last_sent, note: 'Eligible parents = students with overdue dues and a parent phone (use overdue_students).' }
      }
      return { error: 'unknown view' }
    })),

  T('transport_report', 'Transport: buses and drivers, live GPS status (running, offline), seat usage per bus, students on transport, boarded/not boarded today, routes. Incidents, vehicle-document expiry and route-deviation data are not recorded.', { ...branchParam }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const buses = await q(`SELECT bu.bus_number, bu.capacity, bu.status, (SELECT COUNT(*) FROM student_transport st WHERE st.bus_id=bu.id AND st.status='Active') students_assigned, bl.trip_active, bl.trip_type, TIMESTAMPDIFF(MINUTE, bl.updated_at, NOW()) gps_age_min, d.name driver
                               FROM buses bu LEFT JOIN bus_locations bl ON bl.bus_id=bu.id LEFT JOIN drivers d ON d.bus_id=bu.id AND d.status='Active' WHERE bu.school_id=?`, [b.id])
      const onTrip = buses.filter((x) => x.trip_active && x.gps_age_min != null && x.gps_age_min <= 2)
      const offline = buses.filter((x) => x.trip_active && (x.gps_age_min == null || x.gps_age_min > 2))
      const scans = await tryq(`SELECT trip_type, COUNT(DISTINCT student_id) students FROM transport_attendance WHERE school_id=? AND DATE(scanned_at)=CURDATE() GROUP BY trip_type`, [b.id])
      const enrolled = await tryq(`SELECT COUNT(DISTINCT student_id) c FROM student_transport WHERE school_id=? AND status='Active'`, [b.id], [{ c: null }])
      const notBoarded = await tryq(`SELECT s.name, s.class, bu.bus_number FROM student_transport st JOIN students s ON s.id=st.student_id JOIN buses bu ON bu.id=st.bus_id WHERE st.school_id=? AND st.status='Active' AND NOT EXISTS (SELECT 1 FROM transport_attendance ta WHERE ta.student_id=st.student_id AND DATE(ta.scanned_at)=CURDATE()) LIMIT 30`, [b.id])
      const routes = await tryq(`SELECT route_name, route_type, TIME_FORMAT(start_time,'%h:%i %p') start, status FROM transport_routes WHERE school_id=?`, [b.id])
      return { buses_total: buses.length, buses_on_trip_now: onTrip.length, buses_on_trip_with_gps_offline: offline.map((x) => ({ bus: x.bus_number, last_gps: x.gps_age_min != null ? clock(x.gps_age_min) : null, minutes_ago: x.gps_age_min, driver: x.driver })), buses: buses.map((x) => ({ bus: x.bus_number, status: x.status, driver: x.driver, seats: x.capacity, assigned: n(x.students_assigned), seats_free: x.capacity != null ? x.capacity - n(x.students_assigned) : null, gps_last: x.gps_age_min != null ? clock(x.gps_age_min) : null })),
        students_on_transport: num(enrolled[0].c), scanned_today_by_trip: scans, students_with_no_scan_today: notBoarded, routes,
        unavailable: ['transport incidents', 'vehicle document expiry', 'route deviation reports', 'pending pickup-location change requests', 'driver check-in status'] }
    })),

  T('marketing_report', 'Admissions marketing: campaigns and budgets, enquiries and admissions by lead source (this month and all time), message delivery failures. Real ad spend / cost-per-lead is only available if ad spend is synced into the system.', { ...branchParam }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const camps = await tryq(`SELECT campaign_name, status, monthly_budget, landing_slug FROM school_ads WHERE school_id=?`, [b.id])
      const src = await q(`SELECT COALESCE(lead_source,'Unknown') source, SUM(created_at>=DATE_FORMAT(CURDATE(),'%Y-%m-01')) leads_this_month, COUNT(*) leads_all_time, SUM(status='Admission') admissions_all_time FROM leads WHERE school_id=? GROUP BY lead_source ORDER BY leads_all_time DESC`, [b.id])
      const msgs = await tryq(`SELECT channel, status, COUNT(*) c FROM messages WHERE school_id=? AND created_at>=DATE_SUB(CURDATE(), INTERVAL 30 DAY) GROUP BY channel, status`, [b.id])
      return { campaigns: camps.map((c) => ({ ...c, monthly_budget: c.monthly_budget != null ? n(c.monthly_budget) : null })), planned_monthly_budget_total: camps.reduce((s, c) => s + n(c.monthly_budget), 0),
        leads_by_source: src.map((s) => ({ source: s.source, leads_this_month: n(s.leads_this_month), leads_all_time: s.leads_all_time, admissions_all_time: n(s.admissions_all_time), conversion_percent: pct(n(s.admissions_all_time), s.leads_all_time) })), messages_last_30_days: msgs,
        unavailable: ['actual Google/Meta spend and cost-per-lead (budgets above are plans, not spend)', 'landing-page conversion rates', 'pending campaign approvals', 'parent complaints (not recorded)'] }
    })),

  T('student_lookup', 'Look up one student by name: class, parent, attendance %, fees due and recent PUBLISHED results.', { ...branchParam, name: { type: 'string' } }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const nm = String(a.name || '').trim().slice(0, 60); if (nm.length < 2) return { error: 'Need a student name (at least 2 letters).' }
      const rows = await q(`SELECT id, name, class, section, roll_number, status, parent_name, parent_phone FROM students WHERE school_id=? AND name LIKE ? ORDER BY name LIMIT 6`, [b.id, `%${nm}%`])
      const out = []
      for (const s of rows) {
        const att = await one(`SELECT COUNT(*) t, SUM(status='Present') p FROM class_attendance WHERE student_id=? AND school_id=?`, [s.id, b.id])
        const fee = await one(`SELECT COALESCE(SUM(paid_amount),0) paid, COALESCE(SUM(CASE WHEN status<>'Paid' THEN amount-paid_amount END),0) due FROM payments WHERE student_id=? AND school_id=?`, [s.id, b.id])
        const marks = await tryq(`SELECT e.name exam, sub.name subject, m.marks, m.max_marks FROM exam_marks m JOIN exams e ON e.id=m.exam_id AND e.marks_status='verified' LEFT JOIN subjects sub ON sub.id=m.subject_id WHERE m.student_id=? AND e.school_id=? ORDER BY m.id DESC LIMIT 8`, [s.id, b.id])
        out.push({ name: s.name, class: s.class, section: s.section, id_number: s.roll_number, status: s.status, parent: s.parent_name, parent_phone: s.parent_phone, attendance_percent: pct(n(att.p), n(att.t)), fees_paid: n(fee.paid), fees_due: n(fee.due), published_results: marks })
      }
      return { matches: out, none_found: !out.length }
    }, { totals: false })),

  T('compare_branches', 'CHAIRMAN ONLY. Side-by-side branch comparison: students, enquiries & admissions (30 days) and conversion, fee collected (month) and outstanding, attendance today, staff, student:teacher ratio, transport users. Use for any "which branch…" question, scorecards and rankings.', {}, async (a, ctx) => {
    const ids = ctx.branches.map((b) => b.id); const ph = ids.map(() => '?').join(',')
    const g = async (sql) => { const rows = await q(sql, ids); const m = {}; rows.forEach((r) => { m[r.school_id] = r }); return m }
    const [stu, lead, fee, att, stf, trn] = await Promise.all([
      g(`SELECT school_id, COUNT(*) c FROM students WHERE school_id IN (${ph}) AND status='Active' GROUP BY school_id`),
      g(`SELECT school_id, COUNT(*) enq, SUM(status='Admission') adm, SUM(status NOT IN ('Admission','Lost') AND COALESCE((SELECT MAX(i.created_at) FROM lead_interactions i WHERE i.lead_id=leads.id), created_at) < DATE_SUB(NOW(), INTERVAL 3 DAY)) overdue_followups FROM leads WHERE school_id IN (${ph}) AND created_at>DATE_SUB(NOW(), INTERVAL 30 DAY) GROUP BY school_id`),
      g(`SELECT school_id, COALESCE(SUM(CASE WHEN paid_date>=DATE_FORMAT(CURDATE(),'%Y-%m-01') THEN paid_amount END),0) month_collected, COALESCE(SUM(CASE WHEN status<>'Paid' THEN amount-paid_amount END),0) outstanding, COALESCE(SUM(paid_amount),0) paid, COALESCE(SUM(amount),0) expected FROM payments WHERE school_id IN (${ph}) GROUP BY school_id`),
      g(`SELECT school_id, COUNT(*) marked, SUM(status='Present') present FROM class_attendance WHERE school_id IN (${ph}) AND date=CURDATE() GROUP BY school_id`),
      g(`SELECT school_id, SUM(is_active=1) staff, SUM(role='teacher' AND is_active=1) teachers FROM users WHERE school_id IN (${ph}) GROUP BY school_id`),
      g(`SELECT school_id, COUNT(DISTINCT student_id) c FROM student_transport WHERE school_id IN (${ph}) AND status='Active' GROUP BY school_id`).catch(() => ({})),
    ])
    const rows = ctx.branches.map((b) => { const s = n(stu[b.id]?.c); const l = lead[b.id] || {}; const f = fee[b.id] || {}; const at = att[b.id] || {}; const sf = stf[b.id] || {}
      return { branch: b.name, students: s, enquiries_30d: n(l.enq), admissions_30d: n(l.adm), conversion_percent_30d: pct(n(l.adm), n(l.enq)), overdue_followups: n(l.overdue_followups), fees_collected_this_month: n(f.month_collected), fees_outstanding: n(f.outstanding), collection_efficiency_percent: pct(n(f.paid), n(f.expected)), attendance_today_percent: pct(n(at.present), n(at.marked)), staff: n(sf.staff), teachers: n(sf.teachers), student_teacher_ratio: n(sf.teachers) ? Math.round((s / n(sf.teachers)) * 10) / 10 : null, students_using_transport: n(trn[b.id]?.c) } })
    return { as_of: asOf(), branches: rows, unavailable: ['branch targets', 'parent complaints', 'retention/withdrawal by branch beyond students marked exited', 'marketing spend by branch'] }
  }, ['chairman']),

  T('admission_forecast', 'PROJECTION of admissions to the end of the academic year from the last 6 months of actual admissions and the current enquiry funnel. Clearly a projection, not confirmed data. Pass target if the chairman states one.', { ...branchParam, target: { type: 'integer', description: 'Annual admission target stated by the user, if any' } }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const months = await q(`SELECT DATE_FORMAT(created_at,'%Y-%m') m, COUNT(*) c FROM admissions WHERE school_id=? AND created_at>=DATE_SUB(DATE_FORMAT(CURDATE(),'%Y-%m-01'), INTERVAL 6 MONTH) GROUP BY m ORDER BY m`, [b.id])
      const ay = await schoolActiveYear(b.id).catch(() => null)
      const yearRow = ay ? await one(`SELECT ${D('end_date')} end_date FROM academic_years WHERE id=?`, [ay.id]) : null
      const yr = await one(`SELECT COUNT(*) c FROM admissions WHERE school_id=?${ay ? ' AND academic_year_id=?' : ''}`, ay ? [b.id, ay.id] : [b.id]).catch(() => ({ c: 0 }))
      const funnel = await one(`SELECT COUNT(*) enq, SUM(status='Admission') adm, SUM(status IN ('New','Contacted','Campus Visit')) open_leads FROM leads WHERE school_id=? AND created_at>=DATE_SUB(CURDATE(), INTERVAL 90 DAY)`, [b.id])
      const complete = months.filter((m) => m.m < new Date().toISOString().slice(0, 7)); const last3 = complete.slice(-3)
      const avg = last3.length ? last3.reduce((s, m) => s + m.c, 0) / last3.length : null
      const remMonths = yearRow?.end_date ? Math.max(0, Math.round((new Date(yearRow.end_date) - new Date()) / (30.4 * 86400000))) : null
      const conv = n(funnel.enq) ? n(funnel.adm) / n(funnel.enq) : null
      const out = { kind: 'PROJECTION — not confirmed data', admissions_so_far_this_year: n(yr.c), monthly_admissions_last_6_months: months, average_per_complete_month_last_3: avg != null ? Math.round(avg * 10) / 10 : null, months_left_in_year: remMonths, open_leads_now: n(funnel.open_leads), conversion_percent_90d: conv != null ? Math.round(conv * 1000) / 10 : null,
        projected_additional_from_pace: avg != null && remMonths != null ? Math.round(avg * remMonths) : null, projected_additional_from_open_leads: conv != null ? Math.round(n(funnel.open_leads) * conv) : null, assumptions: 'Assumes recent monthly pace continues and open leads convert at the last 90-day rate. Seasonality (admission season peaks) is not modelled.' }
      if (!months.length || avg == null) out.limitation = 'Not enough monthly admission history to project reliably.'
      if (a.target) { out.target = a.target; out.gap_to_target_so_far = a.target - n(yr.c) }
      else out.target_note = 'No annual target is stored in the system; ask the user for one to compute the gap.'
      return out
    })),

  T('fee_forecast', 'PROJECTION of fee inflow for the next 30 days: amounts falling due times this school\'s historical on-time collection rate. Clearly a projection.', { ...branchParam }, (a, ctx) =>
    perBranch(ctx, a, async (b) => {
      const due = await one(`SELECT COALESCE(SUM(amount-paid_amount),0) due30, COUNT(*) items FROM payments WHERE school_id=? AND status<>'Paid' AND due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 30 DAY)`, [b.id])
      const overdue = await one(`SELECT COALESCE(SUM(amount-paid_amount),0) v FROM payments WHERE school_id=? AND status<>'Paid' AND due_date<CURDATE()`, [b.id])
      const hist = await one(`SELECT COALESCE(SUM(paid_amount),0) paid, COALESCE(SUM(amount),0) amt, COUNT(*) items FROM payments WHERE school_id=? AND due_date BETWEEN DATE_SUB(CURDATE(), INTERVAL 180 DAY) AND DATE_SUB(CURDATE(), INTERVAL 15 DAY)`, [b.id])
      const rate = n(hist.amt) ? n(hist.paid) / n(hist.amt) : null
      return { kind: 'PROJECTION — not confirmed data', amount_falling_due_next_30_days: n(due.due30), items: due.items, already_overdue_not_included: n(overdue.v), historical_collection_rate_percent: rate != null ? Math.round(rate * 1000) / 10 : null, projected_inflow_next_30_days: rate != null ? Math.round(n(due.due30) * rate) : null, assumptions: 'Uses the share of fees collected for items that fell due 15–180 days ago. Late payments of overdue items would add to this.', limitation: rate == null ? 'No payment history to base a rate on.' : undefined }
    })),

  T('propose_assign_unassigned_leads', 'Prepare to auto-assign all unassigned open leads to the available counsellors (uses the school\'s existing fair-share logic). Shows a confirmation card first.', { ...branchParam }, async (a, ctx) => {
    const list = String(a.branch || '').trim() ? ctx.branches.filter((b) => b.name.toLowerCase().includes(a.branch.toLowerCase())) : (ctx.branches.length === 1 ? ctx.branches : ctx.branches.filter((b) => b.id === ctx.schoolId))
    if (list.length !== 1) return { error: 'Name exactly one branch for this action.', available_branches: ctx.branches.map((b) => b.name) }
    const b = list[0]
    const un = await one(`SELECT COUNT(*) c FROM leads WHERE school_id=? AND assigned_to IS NULL AND status IN ('New','Contacted','Campus Visit')`, [b.id])
    const { counsellors } = await getCounsellorStats(b.id, { onlyAvailable: true })
    if (!n(un.c)) return { message: 'There are no unassigned open leads.' }
    if (!counsellors.length) return { error: 'No counsellor is marked available. Set counsellors on the Leads → Counsellors page first.' }
    return { __pending: { action: 'assign_leads', params: { school_id: b.id }, preview: { title: 'Assign unassigned leads', summary: `${un.c} leads → ${counsellors.length} counsellors (${b.name})`, details: { Branch: b.name, 'Unassigned leads': String(un.c), Counsellors: counsellors.map((c) => c.name).join(', ') } } } }
  }),
]

const allStaffTools = Object.fromEntries(tools.map((t) => [t.name, t]))
const toolsFor = (role) => Object.fromEntries(Object.entries(allStaffTools).filter(([, t]) => !t.roles || t.roles.includes(role)))

const staffExecutors = {
  async assign_leads(p, ctx) {
    if (!ctx.branches.some((b) => b.id === p.school_id)) { const e = new Error('scope'); e.userMessage = 'You are not authorised for that branch.'; throw e }
    const r = await assignAllUnassigned(p.school_id, ctx.userId)
    return { message: `Done. ${r.assigned} of ${r.checked} unassigned leads were assigned to counsellors.` }
  },
}

module.exports = { toolsFor, staffExecutors }