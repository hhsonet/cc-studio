'use strict';

// Marks: the class gradebook, under /api/marks. Nothing here happens by itself: the teacher adds each column (a lab,
// a quiz, attendance...) with its maximum, types the marks in, or imports an exam's results into a column when they
// choose to (and again only when they press Import again). Students see their own marks in published columns only.

const express = require('express');
const { jsonBody } = require('./body');
const { createGuards, csrfGuard } = require('./auth');
const { pointsOf } = require('./exams');

const MAX_COLUMNS = 100;
const isId = (v) => /^\d+$/.test(String(v));
const cleanTitle = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, 60) : '');
const num = (v) => (v === null || v === undefined ? null : Number(v));
const round2 = (n) => Math.round(n * 100) / 100;

function cleanMax(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 10000 ? round2(n) : null;
}

function createMarksRouter({ db, logger = console }) {
  const router = express.Router();
  router.use(jsonBody);
  router.use(csrfGuard);
  const { wrap, requireUser, requireRole } = createGuards(db);
  const teachers = requireRole('teacher', 'superadmin');

  const columnOut = (c) => ({
    id: c.id, title: c.title, maxPoints: num(c.max_points), position: c.position, published: c.published,
    source: c.source || null, createdAt: c.created_at,
  });

  /** :cid must be a column of a class this teacher owns. */
  const ownColumn = wrap(async (req, res, next) => {
    if (!isId(req.params.cid)) return res.status(400).json({ error: 'Bad column id.' });
    const { rows } = await db.query(
      'SELECT m.* FROM mark_columns m JOIN classes c ON c.id = m.class_id WHERE m.id = $1 AND c.teacher_id = $2', [req.params.cid, req.user.id]);
    if (!rows[0]) return res.status(404).json({ error: 'No such column.' });
    req.column = rows[0];
    return next();
  });
  const ownClass = async (classId, teacherId) => isId(classId)
    && (await db.query('SELECT 1 FROM classes WHERE id = $1 AND teacher_id = $2', [classId, teacherId])).rowCount > 0;

  const columnsOf = async (classId, publishedOnly) => (await db.query(
    `SELECT * FROM mark_columns WHERE class_id = $1 ${publishedOnly ? 'AND published' : ''} ORDER BY position, id`, [classId])).rows.map(columnOut);

  /** The whole sheet of a class, as its teacher sees it. */
  async function teacherSheet(classId, columns) {
    const cols = columns || await columnsOf(classId, false);
    const students = (await db.query(
      `SELECT u.id, u.username, u.email, u.full_name AS "fullName", u.student_id AS "studentId"
       FROM class_members m JOIN users u ON u.id = m.user_id WHERE m.class_id = $1
       ORDER BY lower(COALESCE(u.full_name, u.username, u.email))`, [classId])).rows;
    const { rows } = await db.query('SELECT column_id, user_id, points FROM marks WHERE column_id = ANY($1::bigint[])', [cols.map((c) => c.id)]);
    const marks = {};
    for (const r of rows) (marks[r.column_id] ||= {})[r.user_id] = num(r.points);
    return { columns: cols, students, marks };
  }
  /** For lib/mcp.js. The class must already be known to be the teacher's. */
  router.teacher = { sheet: teacherSheet };

  // ---- The gradebook of one class: everything for its teacher, a student's own published marks for a student ----
  router.get('/', requireUser, wrap(async (req, res) => {
    const classId = req.query.class;
    if (!isId(classId)) return res.status(400).json({ error: 'Say which class.' });
    const klass = (await db.query('SELECT id, teacher_id FROM classes WHERE id = $1', [classId])).rows[0];
    const isTeacher = klass && String(klass.teacher_id) === String(req.user.id);
    const isMember = klass && !isTeacher && (await db.query('SELECT 1 FROM class_members WHERE class_id = $1 AND user_id = $2', [klass.id, req.user.id])).rowCount > 0;
    if (!isTeacher && !isMember) return res.status(404).json({ error: 'No such class.' });
    res.set('Cache-Control', 'no-store');
    const columns = await columnsOf(klass.id, !isTeacher);
    if (!isTeacher) {
      const ids = columns.map((c) => c.id);
      const { rows } = await db.query('SELECT column_id, points FROM marks WHERE column_id = ANY($1::bigint[]) AND user_id = $2', [ids, req.user.id]);
      const mine = Object.fromEntries(rows.map((r) => [r.column_id, num(r.points)]));
      return res.json({ role: 'student', columns: columns.map(({ source, ...c }) => ({ ...c, points: mine[c.id] ?? null })) });
    }
    return res.json({ role: 'teacher', ...await teacherSheet(klass.id, columns) });
  }));

  // ---- Teacher: columns ----

  router.post('/columns', teachers, wrap(async (req, res) => {
    const { classId } = req.body || {};
    if (!(await ownClass(classId, req.user.id))) return res.status(404).json({ error: 'No such class.' });
    const title = cleanTitle(req.body.title);
    const maxPoints = cleanMax(req.body.maxPoints);
    if (!title) return res.status(400).json({ error: 'Give the column a name, such as "Lab 1" or "Quiz 2".' });
    if (maxPoints === null) return res.status(400).json({ error: 'The maximum must be a number above 0.' });
    const n = (await db.query('SELECT count(*)::int AS n, COALESCE(max(position), 0) AS p FROM mark_columns WHERE class_id = $1', [classId])).rows[0];
    if (n.n >= MAX_COLUMNS) return res.status(400).json({ error: `A class can have at most ${MAX_COLUMNS} columns.` });
    const { rows } = await db.query(
      'INSERT INTO mark_columns (class_id, title, max_points, position) VALUES ($1, $2, $3, $4) RETURNING *', [classId, title, maxPoints, n.p + 1]);
    res.status(201).json({ column: columnOut(rows[0]) });
  }));

  router.put('/columns/:cid', teachers, ownColumn, wrap(async (req, res) => {
    const b = req.body || {};
    const c = req.column;
    const title = b.title === undefined ? c.title : cleanTitle(b.title);
    const maxPoints = b.maxPoints === undefined ? num(c.max_points) : cleanMax(b.maxPoints);
    if (!title) return res.status(400).json({ error: 'Give the column a name.' });
    if (maxPoints === null) return res.status(400).json({ error: 'The maximum must be a number above 0.' });
    const over = (await db.query('SELECT count(*)::int AS n FROM marks WHERE column_id = $1 AND points > $2', [c.id, maxPoints])).rows[0].n;
    if (over) return res.status(409).json({ error: `${over} mark${over === 1 ? ' is' : 's are'} above ${maxPoints}. Change ${over === 1 ? 'it' : 'them'} first.` });
    const published = b.published === undefined ? c.published : b.published === true;
    if (b.move === 'left' || b.move === 'right') {
      // Swap with the neighbouring column, then number them all 1, 2, 3... again.
      const order = (await db.query('SELECT id FROM mark_columns WHERE class_id = $1 ORDER BY position, id', [c.class_id])).rows.map((r) => String(r.id));
      const i = order.indexOf(String(c.id));
      const j = b.move === 'left' ? i - 1 : i + 1;
      if (j >= 0 && j < order.length) [order[i], order[j]] = [order[j], order[i]];
      for (const [k, id] of order.entries()) await db.query('UPDATE mark_columns SET position = $2 WHERE id = $1', [id, k + 1]);
    }
    const { rows } = await db.query(
      'UPDATE mark_columns SET title = $2, max_points = $3, published = $4 WHERE id = $1 RETURNING *', [c.id, title, maxPoints, published]);
    res.json({ column: columnOut(rows[0]) });
  }));

  router.delete('/columns/:cid', teachers, ownColumn, wrap(async (req, res) => {
    await db.query('DELETE FROM mark_columns WHERE id = $1', [req.column.id]);
    res.json({ ok: true });
  }));

  // ---- Teacher: marks in one column, { userId: points | null } (null clears a mark) ----
  router.put('/columns/:cid/marks', teachers, ownColumn, wrap(async (req, res) => {
    const marks = req.body && req.body.marks;
    if (!marks || typeof marks !== 'object' || Array.isArray(marks)) return res.status(400).json({ error: 'Send the marks as an object.' });
    const entries = Object.entries(marks);
    if (entries.length > 2000) return res.status(400).json({ error: 'Too many marks at once.' });
    const max = num(req.column.max_points);
    const members = new Set((await db.query('SELECT user_id FROM class_members WHERE class_id = $1', [req.column.class_id])).rows.map((r) => String(r.user_id)));
    for (const [uid, v] of entries) {
      if (!members.has(uid)) return res.status(400).json({ error: 'That student is not in this class.' });
      if (v === null || v === '') continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > max) return res.status(400).json({ error: `Marks in "${req.column.title}" must be from 0 to ${max}.` });
    }
    for (const [uid, v] of entries) {
      if (v === null || v === '') await db.query('DELETE FROM marks WHERE column_id = $1 AND user_id = $2', [req.column.id, uid]);
      else {
        await db.query(
          `INSERT INTO marks (column_id, user_id, points) VALUES ($1, $2, $3)
           ON CONFLICT (column_id, user_id) DO UPDATE SET points = EXCLUDED.points, updated_at = now()`, [req.column.id, uid, round2(Number(v))]);
      }
    }
    res.json({ ok: true });
  }));

  // ---- Teacher: bring an exam's results into a column, once, when asked ----

  /** Each student's total in an exam (the marks that count, with the teacher's changes), for students of classId. */
  async function examTotals(examId, classId, teacherId) {
    const exam = (await db.query(
      `SELECT e.id, e.title FROM exams e JOIN classes c ON c.id = e.class_id
       WHERE e.id = $1 AND c.teacher_id = $2 AND EXISTS (SELECT 1 FROM exam_classes x WHERE x.exam_id = e.id AND x.class_id = $3)`,
      [examId, teacherId, classId])).rows[0];
    if (!exam) return null;
    const questions = (await db.query('SELECT id, points, set_id FROM exam_questions WHERE exam_id = $1', [examId])).rows;
    // Out of the biggest paper when the exam has several sets (the shared questions plus one set's own).
    const setIds = (await db.query('SELECT id FROM exam_sets WHERE exam_id = $1', [examId])).rows.map((r) => String(r.id));
    const sum = (list) => list.reduce((n, q) => n + q.points, 0);
    const max = setIds.length ? Math.max(...setIds.map((id) => sum(questions.filter((q) => !q.set_id || String(q.set_id) === id)))) : sum(questions);
    const { rows } = await db.query(
      `SELECT a.user_id, a.grades, a.adjust, a.grading FROM exam_attempts a
       JOIN class_members m ON m.user_id = a.user_id AND m.class_id = $2
       WHERE a.exam_id = $1 AND a.submitted_at IS NOT NULL`, [examId, classId]);
    const totals = {};
    let pending = 0;
    for (const r of rows) {
      if (r.grading !== 'done' && !(r.adjust && Object.keys(r.adjust).length)) { pending += 1; continue; }
      totals[r.user_id] = round2(questions.reduce((n, q) => n + (pointsOf(String(q.id), r.grades, r.adjust) || 0), 0));
    }
    return { exam, max, totals, pending };
  }

  async function fillFromExam(columnId, data) {
    // Only students with a marked submission get a value; the rest of the column is left as it was.
    for (const [uid, points] of Object.entries(data.totals)) {
      await db.query(
        `INSERT INTO marks (column_id, user_id, points) VALUES ($1, $2, $3)
         ON CONFLICT (column_id, user_id) DO UPDATE SET points = EXCLUDED.points, updated_at = now()`, [columnId, uid, points]);
    }
  }

  router.post('/import', teachers, wrap(async (req, res) => {
    const { classId, examId } = req.body || {};
    if (!(await ownClass(classId, req.user.id))) return res.status(404).json({ error: 'No such class.' });
    if (!isId(examId)) return res.status(400).json({ error: 'Pick an exam.' });
    const data = await examTotals(examId, classId, req.user.id);
    if (!data) return res.status(404).json({ error: 'That exam is not given to this class.' });
    if (data.max <= 0) return res.status(400).json({ error: 'That exam has no points to import.' });
    const p = (await db.query('SELECT COALESCE(max(position), 0) AS p FROM mark_columns WHERE class_id = $1', [classId])).rows[0].p;
    const source = { examId: String(data.exam.id), examTitle: data.exam.title, importedAt: new Date().toISOString() };
    const { rows } = await db.query(
      'INSERT INTO mark_columns (class_id, title, max_points, position, source) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [classId, cleanTitle(data.exam.title) || 'Exam', data.max, p + 1, JSON.stringify(source)]);
    await fillFromExam(rows[0].id, data);
    res.status(201).json({ column: columnOut(rows[0]), imported: Object.keys(data.totals).length, pending: data.pending });
  }));

  // Import the same exam again into its column (after re-marking, or when late sittings were marked).
  router.post('/columns/:cid/reimport', teachers, ownColumn, wrap(async (req, res) => {
    const src = req.column.source;
    if (!src || !src.examId) return res.status(400).json({ error: 'This column was not imported from an exam.' });
    const data = await examTotals(src.examId, req.column.class_id, req.user.id);
    if (!data) return res.status(404).json({ error: 'That exam no longer exists or is no longer given to this class.' });
    if (data.max !== num(req.column.max_points)) {
      await db.query('UPDATE mark_columns SET max_points = $2 WHERE id = $1', [req.column.id, data.max]);
    }
    await fillFromExam(req.column.id, data);
    const source = { ...src, examTitle: data.exam.title, importedAt: new Date().toISOString() };
    const { rows } = await db.query('UPDATE mark_columns SET source = $2 WHERE id = $1 RETURNING *', [req.column.id, JSON.stringify(source)]);
    res.json({ column: columnOut(rows[0]), imported: Object.keys(data.totals).length, pending: data.pending });
  }));

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Too much data.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    logger.error('Marks route error:', err);
    return res.status(500).json({ error: 'Something went wrong.' });
  });

  return router;
}

module.exports = { createMarksRouter };
