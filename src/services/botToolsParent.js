/**
 * EnrollIQ — Parent bot tools. Save as: backend/src/services/botToolsParent.js
 * Every tool is scoped to ctx.children (the parent's own children, loaded from the login token — never from the model).
 */
const { pool } = require('../db/pool')
const { km, etaMinutes } = require('./transportEta')

const q = async (sql, p = []) => (await pool.query(sql, p))[0]
const one = async (sql, p = []) => (await q(sql, p))[0] || null
const D = (c) => `DATE_FORMAT(${c},'%Y-%m-%d')`
const DT = (c) => `DATE_FORMAT(${c},'%Y-%m-%d %H:%i')`
const tryq = async (sql, p, fallback = []) => { try { return await q(sql, p) } catch (e) { if (['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(e.code)) return fallback; throw e } }
const asOf = () => new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true, day: 'numeric', month: 'short' })
/* clock time in India from "seconds ago" — independent of the database server's timezone */
const clock = (ageSec) => new Date(Date.now() - Math.max(0, Number(ageSec) || 0) * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true })
const ist = () => new Date(Date.now() + 5.5 * 3600 * 1000)
const isoIST = (offsetDays = 0) => new Date(ist().getTime() + offsetDays * 86400000).toISOString().slice(0, 10)
const dowOf = (iso) => { const d = new Date(iso + 'T00:00:00Z').getUTCDay(); return d === 0 ? 7 : d }

/* which child? → { child } | { all: [...] } | { ask: {...} } */
function pick(ctx, args) {
  const kids = ctx.children
  if (!kids.length) return { ask: { error: 'no_children', message: 'No active child is linked to this phone number.' } }
  const a = String(args.child ?? '').trim().toLowerCase()
  if (['all', 'both', 'every', 'everyone'].includes(a)) return { all: kids }
  if (a) {
    const byId = kids.find((k) => String(k.id) === a); if (byId) return remember(ctx, { child: byId })
    const byName = kids.filter((k) => k.name.toLowerCase().includes(a) || a.includes(k.name.toLowerCase().split(' ')[0]))
    if (byName.length === 1) return remember(ctx, { child: byName[0] })
  }
  if (kids.length === 1) return remember(ctx, { child: kids[0] })
  const f = kids.find((k) => k.id === ctx.focusChild)
  if (f && !a) return { child: f }
  return { ask: { error: 'which_child', message: 'The parent has more than one child. Ask which child they mean.', children: kids.map((k) => `${k.name} (Class ${k.class}${k.section || ''})`) } }
}
const remember = (ctx, r) => { ctx.focusChild = r.child.id; return r }
const eachChild = async (ctx, args, fn) => {
  const p = pick(ctx, args); if (p.ask) return p.ask
  if (p.all) return { as_of: asOf(), children: await Promise.all(p.all.map(async (c) => ({ child: c.name, ...(await fn(c)) }))) }
  return { child: p.child.name, as_of: asOf(), ...(await fn(p.child)) }
}

const childParam = { child: { type: 'string', description: 'Child name or id. Omit if the parent has one child. Use "all" for every child.' } }
const T = (name, description, properties, run) => ({ name, description, parameters: { type: 'object', properties: { ...properties }, additionalProperties: false }, run })

/* published results only */
async function verifiedExamIds(schoolId, studentId) {
  try {
    return (await q(`SELECT DISTINCT e.id FROM exams e JOIN exam_marks m ON m.exam_id=e.id
                      WHERE e.school_id=? AND m.student_id=? AND e.marks_status='verified'`, [schoolId, studentId])).map((r) => r.id)
  } catch (e) {
    if (e.code !== 'ER_BAD_FIELD_ERROR') throw e
    return (await q(`SELECT DISTINCT exam_id id FROM report_cards WHERE school_id=? AND student_id=?`, [schoolId, studentId])).map((r) => r.id)
  }
}

const tools = [
  T('my_children', 'List the parent\'s children (name, class, section, numbers).', {}, async (_a, ctx) => ({
    children: ctx.children.map((c) => ({ id: c.id, name: c.name, class: c.class, section: c.section, roll_or_id_number: c.roll_number, admission_ref: c.admission_id })) })),

  T('child_profile', 'Student profile: class, section, admission/roll number, class teacher, subject teachers, subjects, parent details on file.', childParam, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const ct = await one(`SELECT u.name FROM classes cl JOIN users u ON u.id=cl.teacher_id WHERE cl.school_id=? AND cl.name=? AND (cl.section=? OR ? IS NULL) LIMIT 1`, [c.school_id, c.class, c.section, c.section]).catch(() => null)
      const teachers = await tryq(`SELECT u.name teacher, ta.subject FROM teacher_assignments ta JOIN users u ON u.id=ta.user_id AND u.school_id=? WHERE ta.class=? AND (ta.section=? OR ? IS NULL) ORDER BY ta.subject`, [c.school_id, c.class, c.section, c.section])
      const subjects = await tryq(`SELECT name FROM subjects WHERE school_id=? AND class_name=? ORDER BY name`, [c.school_id, c.class])
      return { class: c.class, section: c.section, roll_or_id_number: c.roll_number, admission_ref: c.admission_id, date_of_birth: c.dob || undefined,
        class_teacher: ct?.name || 'not recorded', subject_teachers: teachers, subjects: subjects.map((s) => s.name),
        parent_on_file: { name: c.parent_name, phone: c.parent_phone }, note: 'Teacher phone numbers are not shared; parents contact teachers through the school office or app messages.' }
    })),

  T('school_info', 'School name, contact details, next academic year start and recent official announcements/events. Timings and holidays are only available if the school posted them.', {}, async (_a, ctx) => {
    const school = await one(`SELECT name, phone, email, city, area FROM schools WHERE id=?`, [ctx.schoolId])
    const nextYear = await one(`SELECT name, ${D('start_date')} start_date FROM academic_years WHERE start_date > CURDATE() ORDER BY start_date LIMIT 1`).catch(() => null)
    const anns = await tryq(`SELECT title, LEFT(body,400) body, audience, ${D('COALESCE(sent_at,created_at)')} date FROM announcements WHERE school_id=? AND (status IS NULL OR LOWER(status)<>'draft') AND (audience IS NULL OR LOWER(audience) NOT IN ('staff','teachers','leads')) ORDER BY COALESCE(sent_at,created_at) DESC LIMIT 8`, [ctx.schoolId])
    const posts = await tryq(`SELECT title, LEFT(caption,300) caption, ${D('event_date')} event_date, ${D('published_at')} published FROM school_posts WHERE school_id=? AND status='published' ORDER BY published_at DESC LIMIT 6`, [ctx.schoolId])
    return { as_of: asOf(), school, next_academic_year: nextYear || 'not scheduled in the system', announcements: anns, posts_and_events: posts,
      unavailable: ['school timings', 'holiday calendar', 'parent-teacher meeting schedule'].map((x) => `${x} (only available if mentioned in announcements/posts above)`) }
  }),

  T('child_attendance', 'Attendance: today (and time marked), this month %, absences this year, last 30 days, absent dates, leave requests and bus boarding today.', { ...childParam, days: { type: 'integer', description: 'Days of history, default 30, max 90' } }, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const days = Math.min(90, Math.max(1, Number(a.days) || 30))
      const today = await one(`SELECT status, TIMESTAMPDIFF(SECOND, created_at, NOW()) age FROM class_attendance WHERE school_id=? AND student_id=? AND date=CURDATE() ORDER BY id DESC LIMIT 1`, [c.school_id, c.id])
      const month = await one(`SELECT COUNT(*) total, SUM(status='Present') present, SUM(status='Absent') absent FROM class_attendance WHERE school_id=? AND student_id=? AND date>=DATE_FORMAT(CURDATE(),'%Y-%m-01')`, [c.school_id, c.id])
      const year = await one(`SELECT COUNT(*) total, SUM(status='Present') present, SUM(status='Absent') absent FROM class_attendance WHERE school_id=? AND student_id=? AND date>=(SELECT COALESCE(MAX(start_date),'2000-01-01') FROM academic_years WHERE start_date<=CURDATE() AND (end_date IS NULL OR end_date>=CURDATE()))`, [c.school_id, c.id])
      const recent = await q(`SELECT ${D('date')} date, status FROM class_attendance WHERE school_id=? AND student_id=? AND date>=DATE_SUB(CURDATE(), INTERVAL ? DAY) ORDER BY date DESC`, [c.school_id, c.id, days])
      const leaves = await tryq(`SELECT ${D('from_date')} from_date, ${D('to_date')} to_date, reason, status, remark FROM leave_requests WHERE school_id=? AND student_id=? ORDER BY id DESC LIMIT 5`, [c.school_id, c.id])
      const bus = await tryq(`SELECT trip_type, status, TIMESTAMPDIFF(SECOND, scanned_at, NOW()) age FROM transport_attendance WHERE student_id=? AND DATE(scanned_at)=CURDATE() ORDER BY scanned_at`, [c.id]).then((r) => r.map((x) => ({ trip_type: x.trip_type, status: x.status, at: clock(x.age) })))
      const pct = (r) => (r.total ? Math.round((Number(r.present) / r.total) * 1000) / 10 : null)
      const dim = new Date(Date.UTC(ist().getUTCFullYear(), ist().getUTCMonth() + 1, 0)).getUTCDate()
      let remaining = 0; for (let d = ist().getUTCDate() + 1; d <= dim; d++) { if (new Date(Date.UTC(ist().getUTCFullYear(), ist().getUTCMonth(), d)).getUTCDay() !== 0) remaining++ }
      return { today: today ? { status: today.status, marked_at: clock(today.age) } : 'attendance not marked yet today',
        this_month: { marked_days: month.total, present: Number(month.present || 0), absent: Number(month.absent || 0), percent: pct(month) },
        this_academic_year: { marked_days: year.total, present: Number(year.present || 0), absent: Number(year.absent || 0), percent: pct(year) },
        below_75_percent_this_month: pct(month) != null ? pct(month) < 75 : null, threshold_note: '75% is a common requirement; the school may set its own.',
        last_days: recent, absent_dates: recent.filter((r) => r.status === 'Absent').map((r) => r.date),
        working_days_remaining_this_month: `${remaining} (Mon–Sat, school holidays not subtracted — not recorded in the system)`,
        leave_requests: leaves, bus_scans_today: bus }
    })),

  T('child_homework', 'Homework/assignments posted by teachers for the child\'s class. scope: today | pending | tomorrow | week. Submission status is not tracked in the system yet.', { ...childParam, scope: { type: 'string', enum: ['today', 'pending', 'tomorrow', 'week'] }, subject: { type: 'string' } }, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const scope = a.scope || 'pending'
      const w = { today: `cp.post_date=CURDATE()`, tomorrow: `cp.due_date=DATE_ADD(CURDATE(), INTERVAL 1 DAY)`, week: `(cp.post_date>=DATE_SUB(CURDATE(), INTERVAL 7 DAY) OR cp.due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 7 DAY))`, pending: `cp.due_date>=CURDATE()` }[scope] || `cp.due_date>=CURDATE()`
      const params = [c.school_id, c.id, c.class, c.section, c.section]; let sub = ''
      if (a.subject) { sub = ' AND cp.subject LIKE ?'; params.push(`%${String(a.subject).slice(0, 40)}%`) }
      const rows = await q(`SELECT cp.title, LEFT(cp.description,500) description, cp.subject, ${D('cp.post_date')} posted, ${D('cp.due_date')} due, cp.posted_by_name teacher
                              FROM class_posts cp WHERE cp.school_id=? AND cp.post_type='homework' AND (cp.student_id=? OR (cp.student_id IS NULL AND cp.class_name=? AND (cp.section IS NULL OR cp.section=? OR ? IS NULL)))
                               AND ${w}${sub} ORDER BY cp.due_date, cp.post_date DESC LIMIT 25`, params)
      return { scope, count: rows.length, homework: rows, submission_tracking: 'not available — the system does not record whether homework was submitted' }
    })),

  T('child_diary', 'Class diary / activities / teacher notes for the child (what was taught, remarks, projects, activities).', { ...childParam, days: { type: 'integer', description: 'default 7' } }, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const days = Math.min(60, Math.max(1, Number(a.days) || 7))
      const rows = await q(`SELECT cp.post_type type, cp.title, LEFT(cp.description,600) text, cp.subject, ${D('cp.post_date')} date, cp.posted_by_name teacher, (cp.student_id IS NOT NULL) personal_note
                              FROM class_posts cp WHERE cp.school_id=? AND cp.post_type IN ('diary','activity') AND cp.post_date>=DATE_SUB(CURDATE(), INTERVAL ? DAY)
                               AND (cp.student_id=? OR (cp.student_id IS NULL AND cp.class_name=? AND (cp.section IS NULL OR cp.section=? OR ? IS NULL))) ORDER BY cp.post_date DESC, cp.id DESC LIMIT 30`, [c.school_id, days, c.id, c.class, c.section, c.section])
      return { entries: rows, note: 'Personal notes from teachers are marked personal_note.' }
    })),

  T('child_timetable', 'Class timetable for a day. day: today | tomorrow | a weekday name | "week".', { ...childParam, day: { type: 'string' } }, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const s = String(a.day || 'tomorrow').toLowerCase(); let dayNo = null
      if (s === 'today') dayNo = dowOf(isoIST(0)); else if (s === 'tomorrow') dayNo = dowOf(isoIST(1))
      else if (s !== 'week') { const i = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].findIndex((d) => s.startsWith(d)); dayNo = i >= 0 ? i + 1 : dowOf(isoIST(1)) }
      const rows = await tryq(`SELECT t.day_of_week day, t.period_no period, TIME_FORMAT(t.start_time,'%h:%i %p') start, TIME_FORMAT(t.end_time,'%h:%i %p') end, t.subject, u.name teacher
                                 FROM timetable t LEFT JOIN users u ON u.id=t.teacher_id WHERE t.school_id=? AND t.class_name=? AND (t.section=? OR ? IS NULL) ${dayNo ? 'AND t.day_of_week=?' : ''} ORDER BY t.day_of_week, t.period_no`,
        dayNo ? [c.school_id, c.class, c.section, c.section, dayNo] : [c.school_id, c.class, c.section, c.section])
      return { day_number_note: '1=Monday … 7=Sunday', day: dayNo || 'week', periods: rows, empty_note: rows.length ? undefined : 'No timetable is recorded for that day.' }
    })),

  T('child_exams', 'Upcoming (and recent) exams for the child\'s class with dates and per-subject exam schedule. Syllabus and instructions are not stored unless in announcements.', childParam, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const exams = await q(`SELECT id, name, exam_type, ${D('start_date')} start_date, ${D('end_date')} end_date, status, DATEDIFF(start_date, CURDATE()) days_left FROM exams WHERE school_id=? AND class_name=? AND end_date>=DATE_SUB(CURDATE(), INTERVAL 30 DAY) ORDER BY start_date LIMIT 10`, [c.school_id, c.class])
      const sched = await tryq(`SELECT ${D('session_date')} date, TIME_FORMAT(start_time,'%h:%i %p') start, TIME_FORMAT(end_time,'%h:%i %p') end, subject, room FROM exam_sessions WHERE school_id=? AND class_name=? AND (section IS NULL OR section=? OR ? IS NULL) AND session_date>=CURDATE() ORDER BY session_date, start_time LIMIT 40`, [c.school_id, c.class, c.section, c.section])
      const next = exams.find((e) => e.days_left >= 0)
      return { exams, next_exam: next || 'no upcoming exam scheduled', days_until_next_exam: next ? next.days_left : null, subject_wise_schedule: sched, unavailable: ['syllabus', 'exam instructions'] }
    })),

  T('child_results', 'Published exam results: subject-wise marks, percentage, comparison with the previous exam, strongest/weakest subjects, rank and teacher remarks. Unpublished results are never returned.', childParam, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const ids = await verifiedExamIds(c.school_id, c.id)
      const unpub = await tryq(`SELECT COUNT(DISTINCT e.id) n FROM exams e JOIN exam_marks m ON m.exam_id=e.id WHERE e.school_id=? AND m.student_id=?`, [c.school_id, c.id])
      if (!ids.length) return { published_exams: [], message: 'No results have been published yet for this child.', exams_with_unpublished_marks: unpub[0]?.n > 0 }
      const rows = await q(`SELECT e.id exam_id, e.name exam, ${D('e.start_date')} date, s.name subject, m.marks, m.max_marks, m.grade, m.remarks FROM exam_marks m JOIN exams e ON e.id=m.exam_id JOIN subjects s ON s.id=m.subject_id WHERE m.student_id=? AND e.school_id=? AND e.id IN (?) ORDER BY e.start_date DESC, s.name`, [c.id, c.school_id, ids])
      const by = {}; for (const r of rows) { (by[r.exam_id] ||= { exam: r.exam, date: r.date, subjects: [], tm: 0, tx: 0 }); by[r.exam_id].subjects.push({ subject: r.subject, marks: r.marks, out_of: r.max_marks, grade: r.grade, remark: r.remarks || undefined }); by[r.exam_id].tm += Number(r.marks || 0); by[r.exam_id].tx += Number(r.max_marks || 0) }
      const list = Object.values(by).map((e) => ({ exam: e.exam, date: e.date, total: e.tm, out_of: e.tx, percentage: e.tx ? Math.round((e.tm / e.tx) * 1000) / 10 : null, subjects: e.subjects.map((s) => ({ ...s, percent: s.out_of ? Math.round((s.marks / s.out_of) * 100) : null })) }))
      const latest = list[0]; const prev = list[1]
      const ranked = latest ? [...latest.subjects].filter((s) => s.percent != null).sort((x, y) => y.percent - x.percent) : []
      const cards = await tryq(`SELECT e.name exam, r.rank_in_class, r.attendance_pct, r.remarks, r.grade FROM report_cards r JOIN exams e ON e.id=r.exam_id WHERE r.school_id=? AND r.student_id=? AND e.id IN (?) ORDER BY e.start_date DESC`, [c.school_id, c.id, ids])
      return { published_exams: list, latest_vs_previous: latest && prev ? { latest: latest.percentage, previous: prev.percentage, change_points: Math.round((latest.percentage - prev.percentage) * 10) / 10 } : 'only one published exam, nothing to compare',
        strongest_subject: ranked[0] || null, needs_attention: ranked.slice(-2).reverse(), report_cards: cards, report_card_available: cards.length > 0,
        download_hint: cards.length ? 'Offer the open_screen tool with screen "results" so the parent can open/download the report card.' : undefined }
    })),

  T('child_fees', 'Fees: pending, next due date, overdue, transport fee, late charges, fee structure, paid so far, recent payments, and whether an online payment is still processing. Never mark anything paid.', { ...childParam }, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const pays = await q(`SELECT id, fee_type, amount, paid_amount, status, ${D('due_date')} due_date, ${D('paid_date')} paid_date, payment_mode, reference_no FROM payments WHERE school_id=? AND student_id=? ORDER BY due_date DESC, id DESC`, [c.school_id, c.id])
      const due = (p) => Math.max(0, Number(p.amount) - Number(p.paid_amount || 0))
      const open = pays.filter((p) => p.status !== 'Paid' && due(p) > 0)
      const sum = (arr, f) => arr.reduce((s, p) => s + f(p), 0)
      const upcoming = open.filter((p) => p.due_date && p.due_date >= isoIST(0)).sort((x, y) => (x.due_date < y.due_date ? -1 : 1))[0]
      const structure = await tryq(`SELECT fee_type, amount, term FROM fee_structures WHERE school_id=? AND class_name=? ORDER BY fee_type`, [c.school_id, c.class])
      const processing = await tryq(`SELECT a.status, a.amount, ${D('a.created_at')} started FROM payment_attempts a JOIN payment_links l ON l.id=a.link_id WHERE l.student_id=? AND l.school_id=? ORDER BY a.id DESC LIMIT 3`, [c.id, c.school_id])
      const latestAttempt = processing[0]
      return { total_pending: sum(open, due), total_paid: sum(pays, (p) => Number(p.paid_amount || 0)), overdue: sum(open.filter((p) => p.status === 'Overdue' || (p.due_date && p.due_date < isoIST(0))), due),
        next_due: upcoming ? { fee_type: upcoming.fee_type, amount: due(upcoming), due_date: upcoming.due_date } : null,
        transport_fee_pending: sum(open.filter((p) => /transport|bus/i.test(p.fee_type || '')), due),
        late_charges_pending: sum(open.filter((p) => /late|fine|penalty/i.test(p.fee_type || '')), due),
        pending_items: open.map((p) => ({ fee_type: p.fee_type, amount: Number(p.amount), paid: Number(p.paid_amount || 0), due: due(p), due_date: p.due_date, status: p.status })),
        installments: structure.some((s) => s.term) ? 'Fees are split by term/instalment as listed in fee_structure; partial payments are recorded as Partial.' : 'Check with the school office whether instalments are allowed.',
        fee_structure: structure.map((s) => ({ ...s, amount: Number(s.amount) })),
        recent_payments: pays.filter((p) => Number(p.paid_amount) > 0).slice(0, 10).map((p) => ({ fee_type: p.fee_type, paid: Number(p.paid_amount), date: p.paid_date, mode: p.payment_mode, reference: p.reference_no })),
        online_payment_status: latestAttempt ? (latestAttempt.status === 'created' ? 'An online payment started and is still processing/unconfirmed. The fee is NOT marked paid until the gateway confirms it.' : `Last online attempt: ${latestAttempt.status}`) : 'no online payment attempts',
        receipts_hint: 'Receipts can be opened from the Fees screen (use open_screen).' }
    })),

  T('child_transport', 'School bus: assigned bus/driver/pickup stop/route timing, today\'s boarding scans, and live status with ETA to the child\'s stop (or last known location and time when the GPS is offline).', childParam, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const asg = await one(`SELECT b.id bus_id, b.bus_number, b.plate_number, r.route_name, r.route_type, TIME_FORMAT(r.start_time,'%h:%i %p') route_start, TIME_FORMAT(r.end_time,'%h:%i %p') route_end,
                                    rs.stop_name, TIME_FORMAT(rs.pickup_time,'%h:%i %p') pickup_time, rs.latitude slat, rs.longitude slng, d.name driver_name, d.phone driver_phone
                               FROM student_transport st LEFT JOIN buses b ON b.id=st.bus_id LEFT JOIN transport_routes r ON r.id=st.route_id LEFT JOIN route_stops rs ON rs.id=st.stop_id
                               LEFT JOIN drivers d ON d.bus_id=st.bus_id AND d.school_id=st.school_id AND d.status='Active' WHERE st.student_id=? AND st.school_id=? AND st.status='Active' LIMIT 1`, [c.id, c.school_id])
      if (!asg) return { assigned: false, message: 'No school bus is assigned to this child.' }
      const scans = (await tryq(`SELECT trip_type, status, TIMESTAMPDIFF(SECOND, scanned_at, NOW()) age FROM transport_attendance WHERE student_id=? AND DATE(scanned_at)=CURDATE() ORDER BY scanned_at`, [c.id])).map((x) => ({ trip_type: x.trip_type, status: x.status, at: clock(x.age) }))
      const loc = await one(`SELECT latitude, longitude, speed, trip_active, trip_type, TIMESTAMPDIFF(SECOND, updated_at, NOW()) age_sec FROM bus_locations WHERE bus_id=?`, [asg.bus_id]).catch(() => null)
      let live
      if (!loc || loc.latitude == null) live = { state: 'no_gps_data', message: 'The bus has not sent any location yet.' }
      else if (loc.trip_active && loc.age_sec <= 120) {
        live = { state: 'on_trip', trip: loc.trip_type, speed_kmh: loc.speed != null ? Math.round(loc.speed) : null, updated: clock(loc.age_sec) }
        if (asg.slat != null) { const dist = km(Number(loc.latitude), Number(loc.longitude), Number(asg.slat), Number(asg.slng)); live.distance_to_child_stop_km = Math.round(dist * 10) / 10; live.eta_minutes = Math.round(etaMinutes(dist, loc.speed)); live.eta_note = 'Estimate from straight-line distance and speed.' }
      } else if (loc.trip_active) live = { state: 'signal_lost', message: 'GPS is offline/stale.', last_known_update: clock(loc.age_sec), minutes_since_update: Math.round(loc.age_sec / 60), last_known_location: { lat: Number(loc.latitude), lng: Number(loc.longitude) } }
      else live = { state: 'not_on_trip', message: 'The bus is not on a trip right now.', last_update: clock(loc.age_sec) }
      return { assigned: true, bus: { number: asg.bus_number, plate: asg.plate_number }, driver: asg.driver_name ? { name: asg.driver_name, phone: asg.driver_phone } : 'not recorded', route: { name: asg.route_name, type: asg.route_type, starts: asg.route_start, ends: asg.route_end },
        pickup_stop: asg.stop_name, pickup_time: asg.pickup_time, today_scans: scans, live, now: asOf(),
        pickup_change: 'To change the pickup location, the parent contacts the transport department/school office (no in-app request exists yet).' }
    })),

  T('child_notifications', 'Recent messages/notifications sent to this parent about the child (teacher messages, diary, homework, transport alerts).', { ...childParam, unread_only: { type: 'boolean' } }, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const rows = await tryq(`SELECT type, title, LEFT(body,300) body, is_read, ${D('created_at')} date FROM notifications WHERE school_id=? AND parent_phone=? AND (student_id=? OR student_id IS NULL) ${a.unread_only ? 'AND is_read=0' : ''} ORDER BY id DESC LIMIT 15`, [c.school_id, ctx.phone, c.id])
      return { unread: rows.filter((r) => !r.is_read).length, items: rows }
    })),

  T('child_day_summary', 'One-call overview of the child\'s day: attendance, bus, homework due, upcoming exam, pending fees, unread notifications.', childParam, (a, ctx) =>
    eachChild(ctx, a, async (c) => {
      const att = await one(`SELECT status, TIMESTAMPDIFF(SECOND, created_at, NOW()) age FROM class_attendance WHERE school_id=? AND student_id=? AND date=CURDATE() ORDER BY id DESC LIMIT 1`, [c.school_id, c.id])
      const scans = (await tryq(`SELECT trip_type, status, TIMESTAMPDIFF(SECOND, scanned_at, NOW()) age FROM transport_attendance WHERE student_id=? AND DATE(scanned_at)=CURDATE() ORDER BY scanned_at`, [c.id])).map((x) => ({ trip_type: x.trip_type, status: x.status, at: clock(x.age) }))
      const hw = await q(`SELECT title, subject, ${D('due_date')} due FROM class_posts WHERE school_id=? AND post_type='homework' AND due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 1 DAY) AND (student_id=? OR (student_id IS NULL AND class_name=? AND (section IS NULL OR section=? OR ? IS NULL)))`, [c.school_id, c.id, c.class, c.section, c.section])
      const ex = await one(`SELECT name, ${D('start_date')} date, DATEDIFF(start_date,CURDATE()) days_left FROM exams WHERE school_id=? AND class_name=? AND start_date>=CURDATE() ORDER BY start_date LIMIT 1`, [c.school_id, c.class])
      const fee = await one(`SELECT COALESCE(SUM(amount-paid_amount),0) due FROM payments WHERE school_id=? AND student_id=? AND status<>'Paid'`, [c.school_id, c.id])
      const un = await tryq(`SELECT COUNT(*) n FROM notifications WHERE school_id=? AND parent_phone=? AND is_read=0 AND (student_id=? OR student_id IS NULL)`, [c.school_id, ctx.phone, c.id])
      return { attendance_today: att ? { status: att.status, marked_at: clock(att.age) } : 'not marked yet', bus_today: scans, homework_due_today_or_tomorrow: hw, next_exam: ex || 'none scheduled', fees_pending: Number(fee.due), unread_notifications: un[0]?.n || 0 }
    })),

  T('open_screen', 'Open a screen in the parent app for the user (fees/payment, bus live map, attendance, results/report card, notifications, posts). Use when the user asks to be taken somewhere or to download/pay.', { ...childParam, screen: { type: 'string', enum: ['fees', 'bus', 'attendance', 'results', 'child', 'notifications', 'posts'] } }, async (a, ctx) => {
    const p = pick(ctx, a); if (p.ask) return p.ask
    const c = p.child || p.all[0]
    return { opened: a.screen, for_child: c.name, __navigate: { screen: a.screen, child_id: c.id } }
  }),

  T('propose_leave_request', 'Prepare a leave request for a child. Shows a confirmation card; the leave is only submitted after the parent confirms. Dates are YYYY-MM-DD.', { ...childParam, from_date: { type: 'string' }, to_date: { type: 'string' }, reason: { type: 'string' } }, async (a, ctx) => {
    const p = pick(ctx, a); if (p.ask) return p.ask; if (!p.child) return { error: 'Choose one child for a leave request.' }
    const iso = /^\d{4}-\d{2}-\d{2}$/
    if (!iso.test(a.from_date || '') || !iso.test(a.to_date || '')) return { error: 'Need valid from_date and to_date (YYYY-MM-DD). Ask the parent for the dates.' }
    if (a.to_date < a.from_date) return { error: 'to_date is before from_date.' }
    if (a.from_date < isoIST(-1)) return { error: 'Leave cannot start in the past.' }
    if ((new Date(a.to_date) - new Date(a.from_date)) / 86400000 > 30) return { error: 'Leave longer than 30 days must be arranged with the school office.' }
    const reason = String(a.reason || '').trim().slice(0, 300); if (reason.length < 3) return { error: 'Ask the parent for a short reason.' }
    return { __pending: { action: 'apply_leave', params: { student_id: p.child.id, from_date: a.from_date, to_date: a.to_date, reason },
      preview: { title: 'Submit leave request', summary: `${p.child.name}: ${a.from_date} to ${a.to_date}`, details: { Child: p.child.name, From: a.from_date, To: a.to_date, Reason: reason } } } }
  }),
]

const parentTools = Object.fromEntries(tools.map((t) => [t.name, t]))

/* run after the parent presses Confirm */
const parentExecutors = {
  async apply_leave(p, ctx) {
    const c = ctx.children.find((k) => k.id === p.student_id)
    if (!c) { const e = new Error('child not linked'); e.userMessage = 'This child is not linked to your account.'; throw e }
    const dup = await one(`SELECT id FROM leave_requests WHERE school_id=? AND student_id=? AND status IN ('Pending','Approved') AND from_date<=? AND to_date>=?`, [ctx.schoolId, c.id, p.to_date, p.from_date])
    if (dup) { const e = new Error('dup'); e.userMessage = 'A leave request already exists for those dates.'; throw e }
    await pool.execute(`INSERT INTO leave_requests (school_id, student_id, parent_phone, from_date, to_date, reason, status) VALUES (?,?,?,?,?,?, 'Pending')`, [ctx.schoolId, c.id, ctx.phone, p.from_date, p.to_date, p.reason])
    return { message: `Leave request for ${c.name} (${p.from_date} to ${p.to_date}) has been submitted to the school. You will be notified when it is reviewed.` }
  },
}

module.exports = { parentTools, parentExecutors }