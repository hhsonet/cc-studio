'use strict';

const express = require('express');
const { jsonBody } = require('./body');
const { createGuards, csrfGuard, createLimiter } = require('./auth');
const { LANGUAGES } = require('./validate');
const { gradeQuestion, autoPoints } = require('./examgrade');

const MAX_QUESTIONS = 20;
const MAX_TESTS = 20;
const MAX_TEXT = 8 * 1024; // a prompt, or one test's input or expected output
const MAX_CODE = 64 * 1024; // one answer, like a file in the editor
const MAX_MINUTES = 600;
const MAX_EVENTS = 300; // what the page may report about one sitting
const GRACE_S = 10; // after the deadline a last save or submit from the student's browser still counts
const EVENT_TYPES = new Set(['away', 'paste', 'copy', 'drop']);
const SWEEP_MS = 30 * 1000;

const isId = (v) => /^\d+$/.test(String(v));
const cleanName = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const crlf = (s) => s.replace(/\r\n?/g, '\n');
const round2 = (n) => Math.round(n * 100) / 100;

function cleanDate(v) {
  if (v === undefined || v === null || v === '') return { value: null };
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? { error: 'A date is not valid.' } : { value: d.toISOString() };
}

function cleanQuestions(list) {
  if (!Array.isArray(list) || list.length === 0) return { error: 'Add at least one question.' };
  if (list.length > MAX_QUESTIONS) return { error: `An exam can have at most ${MAX_QUESTIONS} questions.` };
  const out = [];
  for (const [i, q] of list.entries()) {
    const n = i + 1;
    if (!q || typeof q !== 'object') return { error: `Question ${n} is not valid.` };
    const title = cleanName(q.title, 100) || `Question ${n}`;
    const prompt = typeof q.prompt === 'string' ? crlf(q.prompt) : '';
    if (prompt.length > MAX_TEXT) return { error: `The text of question ${n} is too long.` };
    const language = q.language === undefined ? 'c' : q.language;
    if (!LANGUAGES.includes(language)) return { error: `Question ${n}: the language must be C or C++.` };
    const points = q.points === undefined ? 10 : Number(q.points);
    if (!Number.isInteger(points) || points < 1 || points > 1000) return { error: `Question ${n}: points must be a whole number from 1 to 1000.` };
    const starter = typeof q.starter === 'string' ? crlf(q.starter) : '';
    if (Buffer.byteLength(starter, 'utf8') > MAX_CODE) return { error: `Question ${n}: the starter code is larger than 64 KB.` };
    const rawTests = q.tests === undefined ? [] : q.tests;
    if (!Array.isArray(rawTests) || rawTests.length > MAX_TESTS) return { error: `Question ${n} can have at most ${MAX_TESTS} test cases.` };
    const tests = [];
    for (const [j, t] of rawTests.entries()) {
      if (!t || typeof t.input !== 'string' || typeof t.expected !== 'string') return { error: `Question ${n}, test ${j + 1}: needs an input and an expected output.` };
      if (t.input.length > MAX_TEXT || t.expected.length > MAX_TEXT) return { error: `Question ${n}, test ${j + 1} is too long.` };
      tests.push({ input: crlf(t.input), expected: crlf(t.expected), hidden: t.hidden === true });
    }
    out.push({ title, prompt, language, points, starter, tests });
  }
  return { value: out };
}

/** The exam's own fields (and its questions, when sent). Nothing is trusted from the client. */
function cleanExam(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Send the exam as JSON.' };
  const title = cleanName(b.title, 100);
  if (!title) return { error: 'Give the exam a title.' };
  const instructions = typeof b.instructions === 'string' ? crlf(b.instructions) : '';
  if (instructions.length > 5000) return { error: 'The instructions are too long.' };
  const durationMin = Number(b.durationMin);
  if (!Number.isInteger(durationMin) || durationMin < 1 || durationMin > MAX_MINUTES) return { error: `The time limit must be 1 to ${MAX_MINUTES} minutes.` };
  const opens = cleanDate(b.opensAt);
  const closes = cleanDate(b.closesAt);
  if (opens.error || closes.error) return { error: 'A date is not valid.' };
  if (opens.value && closes.value && Date.parse(closes.value) <= Date.parse(opens.value)) return { error: 'The exam must close after it opens.' };
  const value = { title, instructions, durationMin, opensAt: opens.value, closesAt: closes.value, showScores: b.showScores === true };
  if (b.questions !== undefined) {
    const qs = cleanQuestions(b.questions);
    if (qs.error) return qs;
    value.questions = qs.value;
  }
  return { value };
}

/** Points a question ended up with: the teacher's mark if there is one, else what the tests gave. */
function pointsOf(qid, grades, adjust) {
  if (adjust && adjust[qid] && typeof adjust[qid].points === 'number') return adjust[qid].points;
  return grades && grades[qid] ? grades[qid].points : null;
}
const sumPoints = (questions, grades, adjust) => round2(questions.reduce((n, q) => n + (pointsOf(String(q.id), grades, adjust) || 0), 0));

/** What the page reported, boiled down for the teacher: time away, paste attempts, copies. */
function summariseEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const away = list.filter((e) => e.type === 'away');
  return {
    awayCount: away.length,
    awayMs: away.reduce((n, e) => n + (Number(e.ms) || 0), 0),
    pastes: list.filter((e) => e.type === 'paste' || e.type === 'drop').length,
    copies: list.filter((e) => e.type === 'copy').length,
  };
}

/**
 * Exams under /api/exams. A teacher writes an exam for one of their classes (coding questions, each with test cases)
 * and publishes it. A student of that class starts it once: the server fixes the deadline, keeps the answers they
 * save, takes the page's reports (time away, paste attempts), and marks the answers in the sandbox when the exam is
 * submitted or the time runs out. The teacher then reads the code and the test results and can change any mark.
 */
function createExamsRouter({ db, runner, logger = console }) {
  const router = express.Router();
  router.use(jsonBody);
  router.use(csrfGuard);
  const { wrap, requireUser, requireRole } = createGuards(db);
  const teachers = requireRole('teacher', 'superadmin');
  const students = requireRole('student');
  const checkLimiter = createLimiter({ max: 30, windowMs: 10 * 60 * 1000 });
  const eventLimiter = createLimiter({ max: 120, windowMs: 60 * 1000 });

  // ---- Marking queue: one attempt at a time, so a submit rush does not starve people using the editor ----
  const queued = new Set();
  let chain = Promise.resolve();
  function queueGrade(attemptId) {
    const id = String(attemptId);
    if (queued.has(id)) return;
    queued.add(id);
    chain = chain
      .then(() => gradeAttempt(id))
      .catch((err) => logger.error('Exam grading failed:', err))
      .finally(() => queued.delete(id));
  }

  async function gradeAttempt(id) {
    const a = (await db.query('SELECT id, exam_id, answers FROM exam_attempts WHERE id = $1 AND submitted_at IS NOT NULL', [id])).rows[0];
    if (!a) return;
    await db.query("UPDATE exam_attempts SET grading = 'running' WHERE id = $1", [id]);
    try {
      if (!(await runner.available())) throw new Error('runner unavailable');
      const questions = (await db.query('SELECT id, language, points, tests FROM exam_questions WHERE exam_id = $1 ORDER BY position, id', [a.exam_id])).rows;
      const grades = {};
      for (const q of questions) {
        const g = await gradeQuestion(runner, q, a.answers[q.id] || '');
        grades[q.id] = { passed: g.passed, total: g.total, points: autoPoints(q, g.passed, g.total), compile: g.compile, results: g.results };
      }
      await db.query("UPDATE exam_attempts SET grades = $2, grading = 'done' WHERE id = $1 AND submitted_at IS NOT NULL", [id, JSON.stringify(grades)]);
    } catch (err) {
      logger.error('Exam grading error:', err.message);
      await db.query("UPDATE exam_attempts SET grading = 'error' WHERE id = $1", [id]);
    }
  }

  /** Submit every sitting whose time ran out (the student closed the tab, or the browser died). */
  async function expireDue() {
    const { rows } = await db.query(
      `UPDATE exam_attempts SET submitted_at = deadline_at, auto_submitted = true, grading = 'pending'
       WHERE submitted_at IS NULL AND deadline_at < now() - make_interval(secs => $1) RETURNING id`, [GRACE_S]);
    for (const r of rows) queueGrade(r.id);
    return rows.length;
  }

  async function sweep() {
    await expireDue();
    const { rows } = await db.query("SELECT id FROM exam_attempts WHERE submitted_at IS NOT NULL AND grading IN ('pending', 'running')");
    for (const r of rows) queueGrade(r.id);
  }
  let sweeper = null;
  router.startSweeper = () => {
    if (sweeper) return;
    sweep().catch((err) => logger.error('Exam sweep failed:', err));
    sweeper = setInterval(() => sweep().catch((err) => logger.error('Exam sweep failed:', err)), SWEEP_MS);
    sweeper.unref();
  };
  router.stopSweeper = () => { clearInterval(sweeper); sweeper = null; };
  router.sweep = sweep;
  router.idle = async () => { let c; do { c = chain; await c; } while (c !== chain); }; // for tests: wait until marking is done

  // ---- Loading ----

  /** Load :id and make sure the signed-in teacher owns the class it belongs to. */
  const ownExam = wrap(async (req, res, next) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: 'Bad exam id.' });
    const { rows } = await db.query(
      'SELECT e.*, c.name AS class_name FROM exams e JOIN classes c ON c.id = e.class_id WHERE e.id = $1 AND c.teacher_id = $2', [req.params.id, req.user.id]);
    if (!rows[0]) return res.status(404).json({ error: 'No such exam.' });
    req.exam = rows[0];
    return next();
  });

  /** Load :id for a student of the exam's class (the exam must be published). */
  const sitExam = wrap(async (req, res, next) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: 'Bad exam id.' });
    const { rows } = await db.query(
      `SELECT e.*, c.name AS class_name FROM exams e JOIN classes c ON c.id = e.class_id
       JOIN class_members m ON m.class_id = e.class_id AND m.user_id = $2 WHERE e.id = $1 AND e.published`, [req.params.id, req.user.id]);
    if (!rows[0]) return res.status(404).json({ error: 'No such exam.' });
    req.exam = rows[0];
    return next();
  });

  /** The student's running sitting. Late requests (past the grace time) submit it instead. */
  const openAttempt = wrap(async (req, res, next) => {
    await expireDue();
    const a = (await db.query('SELECT * FROM exam_attempts WHERE exam_id = $1 AND user_id = $2', [req.exam.id, req.user.id])).rows[0];
    if (!a) return res.status(404).json({ error: 'You have not started this exam.' });
    if (a.submitted_at) return res.status(409).json({ error: 'This exam was already submitted.', submitted: true });
    req.attempt = a;
    return next();
  });

  const questionsOf = async (examId) => (await db.query(
    'SELECT id, title, prompt, language, points, starter, tests FROM exam_questions WHERE exam_id = $1 ORDER BY position, id', [examId])).rows;

  // ---- A class's exams: everything for its teacher, the published ones with my own state for a student ----
  router.get('/', requireUser, wrap(async (req, res) => {
    if (!isId(req.query.class)) return res.status(400).json({ error: 'Say which class.' });
    const klass = (await db.query('SELECT id, teacher_id FROM classes WHERE id = $1', [req.query.class])).rows[0];
    const isTeacher = klass && String(klass.teacher_id) === String(req.user.id);
    const isMember = klass && !isTeacher && (await db.query('SELECT 1 FROM class_members WHERE class_id = $1 AND user_id = $2', [klass.id, req.user.id])).rowCount > 0;
    if (!isTeacher && !isMember) return res.status(404).json({ error: 'No such class.' });
    await expireDue();
    res.set('Cache-Control', 'no-store');
    const counts = `(SELECT count(*)::int FROM exam_questions q WHERE q.exam_id = e.id) AS "questionCount",
                    (SELECT COALESCE(sum(points), 0)::int FROM exam_questions q WHERE q.exam_id = e.id) AS "totalPoints"`;
    const fields = `e.id, e.title, e.duration_min AS "durationMin", e.opens_at AS "opensAt", e.closes_at AS "closesAt", e.published, e.show_scores AS "showScores"`;
    if (isTeacher) {
      const { rows } = await db.query(
        `SELECT ${fields}, ${counts},
                (SELECT count(*)::int FROM exam_attempts a WHERE a.exam_id = e.id) AS attempts,
                (SELECT count(*)::int FROM exam_attempts a WHERE a.exam_id = e.id AND a.submitted_at IS NOT NULL) AS submitted
         FROM exams e WHERE e.class_id = $1 ORDER BY e.id DESC`, [klass.id]);
      return res.json({ role: 'teacher', exams: rows });
    }
    const { rows } = await db.query(
      `SELECT ${fields}, ${counts}, a.started_at AS "startedAt", a.deadline_at AS "deadlineAt", a.submitted_at AS "submittedAt", a.grading, a.grades, a.adjust,
              now() AS "serverNow"
       FROM exams e LEFT JOIN exam_attempts a ON a.exam_id = e.id AND a.user_id = $2
       WHERE e.class_id = $1 AND e.published ORDER BY e.id DESC`, [klass.id, req.user.id]);
    const exams = [];
    for (const e of rows) {
      let state = 'open';
      if (e.submittedAt) state = 'submitted';
      else if (e.startedAt) state = 'in_progress';
      else if (e.opensAt && e.serverNow < e.opensAt) state = 'upcoming';
      else if (e.closesAt && e.serverNow >= e.closesAt) state = 'closed';
      const out = { ...e, state, score: null };
      if (e.showScores && e.submittedAt && e.grading === 'done') {
        out.score = sumPoints(await questionsOf(e.id), e.grades, e.adjust);
      }
      delete out.grades; delete out.adjust; delete out.serverNow;
      exams.push(out);
    }
    return res.json({ role: 'student', exams });
  }));

  // ---- Teacher: write, change, publish, delete ----

  async function writeExam(client, examId, v) {
    await client.query('DELETE FROM exam_questions WHERE exam_id = $1', [examId]);
    for (const [i, q] of v.questions.entries()) {
      await client.query(
        'INSERT INTO exam_questions (exam_id, position, title, prompt, language, points, starter, tests) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [examId, i + 1, q.title, q.prompt, q.language, q.points, q.starter, JSON.stringify(q.tests)]);
    }
  }
  async function inTransaction(fn) {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  router.post('/', teachers, wrap(async (req, res) => {
    const classId = req.body && req.body.classId;
    if (!isId(classId)) return res.status(400).json({ error: 'Say which class.' });
    const klass = (await db.query('SELECT id FROM classes WHERE id = $1 AND teacher_id = $2', [classId, req.user.id])).rows[0];
    if (!klass) return res.status(404).json({ error: 'No such class.' });
    const c = cleanExam(req.body);
    if (c.error) return res.status(400).json({ error: c.error });
    if (!c.value.questions) return res.status(400).json({ error: 'Add at least one question.' });
    const id = await inTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO exams (class_id, title, instructions, duration_min, opens_at, closes_at, show_scores)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [klass.id, c.value.title, c.value.instructions, c.value.durationMin, c.value.opensAt, c.value.closesAt, c.value.showScores]);
      await writeExam(client, rows[0].id, c.value);
      return rows[0].id;
    });
    res.status(201).json({ exam: { id } });
  }));

  router.get('/:id', teachers, ownExam, wrap(async (req, res) => {
    const e = req.exam;
    const attempts = (await db.query('SELECT count(*)::int AS n FROM exam_attempts WHERE exam_id = $1', [e.id])).rows[0].n;
    res.set('Cache-Control', 'no-store');
    res.json({
      exam: {
        id: e.id, classId: e.class_id, className: e.class_name, title: e.title, instructions: e.instructions, durationMin: e.duration_min,
        opensAt: e.opens_at, closesAt: e.closes_at, published: e.published, showScores: e.show_scores, attempts,
      },
      questions: await questionsOf(e.id),
    });
  }));

  router.put('/:id', teachers, ownExam, wrap(async (req, res) => {
    const c = cleanExam(req.body);
    if (c.error) return res.status(400).json({ error: c.error });
    const v = c.value;
    if (v.questions) {
      const n = (await db.query('SELECT count(*)::int AS n FROM exam_attempts WHERE exam_id = $1', [req.exam.id])).rows[0].n;
      if (n > 0) return res.status(409).json({ error: 'Students have already started this exam, so its questions can no longer change.' });
    }
    await inTransaction(async (client) => {
      await client.query(
        'UPDATE exams SET title = $2, instructions = $3, duration_min = $4, opens_at = $5, closes_at = $6, show_scores = $7 WHERE id = $1',
        [req.exam.id, v.title, v.instructions, v.durationMin, v.opensAt, v.closesAt, v.showScores]);
      if (v.questions) await writeExam(client, req.exam.id, v);
    });
    res.json({ ok: true });
  }));

  router.post('/:id/publish', teachers, ownExam, wrap(async (req, res) => {
    const published = Boolean(req.body && req.body.published);
    if (published) {
      const n = (await db.query('SELECT count(*)::int AS n FROM exam_questions WHERE exam_id = $1', [req.exam.id])).rows[0].n;
      if (n === 0) return res.status(400).json({ error: 'Add a question first.' });
    }
    await db.query('UPDATE exams SET published = $2 WHERE id = $1', [req.exam.id, published]);
    res.json({ ok: true, published });
  }));

  router.delete('/:id', teachers, ownExam, wrap(async (req, res) => {
    await db.query('DELETE FROM exams WHERE id = $1', [req.exam.id]);
    res.json({ ok: true });
  }));

  // ---- Student: sit the exam ----

  /** Everything a student's page needs: the questions (hidden tests withheld), their saved answers, the deadline. */
  async function paperFor(e, a) {
    const qs = await questionsOf(e.id);
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    return {
      exam: { id: e.id, classId: e.class_id, title: e.title, instructions: e.instructions, className: e.class_name, durationMin: e.duration_min },
      deadlineAt: a.deadline_at,
      serverNow: now,
      questions: qs.map((q) => ({
        id: q.id, title: q.title, prompt: q.prompt, language: q.language, points: q.points, starter: q.starter,
        examples: q.tests.filter((t) => !t.hidden).map(({ input, expected }) => ({ input, expected })),
        hiddenTests: q.tests.filter((t) => t.hidden).length,
      })),
      answers: a.answers,
    };
  }

  // Starting is also how a student comes back to a sitting in progress: the clock never restarts.
  router.post('/:id/start', students, sitExam, wrap(async (req, res) => {
    const e = req.exam;
    await expireDue();
    let a = (await db.query('SELECT * FROM exam_attempts WHERE exam_id = $1 AND user_id = $2', [e.id, req.user.id])).rows[0];
    if (a && a.submitted_at) return res.status(409).json({ error: 'You already submitted this exam.', submitted: true });
    if (!a) {
      const now = (await db.query('SELECT now() AS now')).rows[0].now;
      if (e.opens_at && now < e.opens_at) return res.status(403).json({ error: 'This exam has not opened yet.' });
      if (e.closes_at && now >= e.closes_at) return res.status(403).json({ error: 'This exam is closed.' });
      // LEAST ignores a missing closing time, so the sitting ends at the time limit or the closing time, whichever is first.
      a = (await db.query(
        `INSERT INTO exam_attempts (exam_id, user_id, deadline_at) VALUES ($1, $2, LEAST(now() + make_interval(mins => $3), $4::timestamptz))
         ON CONFLICT (exam_id, user_id) DO NOTHING RETURNING *`, [e.id, req.user.id, e.duration_min, e.closes_at])).rows[0];
      if (!a) a = (await db.query('SELECT * FROM exam_attempts WHERE exam_id = $1 AND user_id = $2', [e.id, req.user.id])).rows[0];
    }
    res.set('Cache-Control', 'no-store');
    res.json(await paperFor(e, a));
  }));

  async function cleanAnswers(examId, answers) {
    if (answers === undefined) return { value: {} };
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return { error: 'answers must be an object.' };
    const ids = new Set((await db.query('SELECT id FROM exam_questions WHERE exam_id = $1', [examId])).rows.map((r) => String(r.id)));
    const out = {};
    for (const [qid, code] of Object.entries(answers)) {
      if (!ids.has(qid)) return { error: 'That question is not part of this exam.' };
      if (typeof code !== 'string') return { error: 'An answer must be text.' };
      if (Buffer.byteLength(code, 'utf8') > MAX_CODE) return { error: 'An answer can be at most 64 KB.' };
      out[qid] = code;
    }
    return { value: out };
  }

  router.put('/:id/attempt', students, sitExam, openAttempt, wrap(async (req, res) => {
    const c = await cleanAnswers(req.exam.id, req.body && req.body.answers);
    if (c.error) return res.status(400).json({ error: c.error });
    await db.query('UPDATE exam_attempts SET answers = answers || $2::jsonb WHERE id = $1', [req.attempt.id, JSON.stringify(c.value)]);
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    res.json({ ok: true, deadlineAt: req.attempt.deadline_at, serverNow: now });
  }));

  router.post('/:id/attempt/events', students, sitExam, openAttempt, wrap(async (req, res) => {
    if (!eventLimiter.take(`ev:${req.user.id}`)) return res.status(429).json({ error: 'Too many reports.' });
    const list = Array.isArray(req.body && req.body.events) ? req.body.events.slice(0, 20) : [];
    const at = new Date().toISOString();
    const events = list.filter((e) => e && EVENT_TYPES.has(e.type)).map((e) => ({
      type: e.type, at, ...(Number.isFinite(e.ms) && { ms: Math.min(Math.max(0, Math.round(e.ms)), 24 * 3600 * 1000) }),
      ...(Number.isFinite(e.n) && { n: Math.min(Math.max(0, Math.round(e.n)), 1e6) }),
    }));
    if (events.length) {
      await db.query(
        'UPDATE exam_attempts SET events = events || $2::jsonb WHERE id = $1 AND jsonb_array_length(events) + $3 <= $4',
        [req.attempt.id, JSON.stringify(events), events.length, MAX_EVENTS]);
    }
    res.json({ ok: true });
  }));

  // Run the visible examples against the code in the editor, so a student can see where they stand. Hidden tests are not run.
  router.post('/:id/attempt/check', students, sitExam, openAttempt, wrap(async (req, res) => {
    if (!checkLimiter.take(`check:${req.user.id}`)) return res.status(429).json({ error: 'Too many checks. Wait a few minutes.' });
    const { questionId, code } = req.body || {};
    if (!isId(questionId) || typeof code !== 'string' || Buffer.byteLength(code, 'utf8') > MAX_CODE) return res.status(400).json({ error: 'Nothing to check.' });
    const q = (await db.query('SELECT id, language, points, tests FROM exam_questions WHERE id = $1 AND exam_id = $2', [questionId, req.exam.id])).rows[0];
    if (!q) return res.status(404).json({ error: 'No such question.' });
    const visible = q.tests.filter((t) => !t.hidden);
    if (visible.length === 0) return res.json({ passed: 0, total: 0, results: [] });
    if (!(await runner.available())) return res.status(503).json({ error: 'The code runner is not available.' });
    const g = await gradeQuestion(runner, q, code, { tests: visible });
    res.json({
      passed: g.passed, total: g.total, compile: g.compile,
      results: g.results.map(({ ok, status, input, expected, got }) => ({ ok, status, input, expected, got })),
    });
  }));

  router.post('/:id/attempt/submit', students, sitExam, openAttempt, wrap(async (req, res) => {
    const c = await cleanAnswers(req.exam.id, req.body && req.body.answers);
    if (c.error) return res.status(400).json({ error: c.error });
    const { rows } = await db.query(
      `UPDATE exam_attempts SET answers = answers || $2::jsonb, submitted_at = now(), auto_submitted = false, grading = 'pending'
       WHERE id = $1 AND submitted_at IS NULL RETURNING id, submitted_at`, [req.attempt.id, JSON.stringify(c.value)]);
    if (!rows[0]) return res.status(409).json({ error: 'This exam was already submitted.', submitted: true });
    queueGrade(rows[0].id);
    res.json({ ok: true, submittedAt: rows[0].submitted_at });
  }));

  // ---- Teacher: results ----

  router.get('/:id/results', teachers, ownExam, wrap(async (req, res) => {
    await expireDue();
    const e = req.exam;
    const questions = await questionsOf(e.id);
    const { rows } = await db.query(
      `SELECT u.id, u.username, u.email, u.full_name AS "fullName", u.student_id AS "studentId",
              a.started_at AS "startedAt", a.deadline_at AS "deadlineAt", a.submitted_at AS "submittedAt", a.auto_submitted AS "autoSubmitted",
              a.grading, a.grades, a.adjust, a.events
       FROM class_members m JOIN users u ON u.id = m.user_id
       LEFT JOIN exam_attempts a ON a.exam_id = $1 AND a.user_id = u.id
       WHERE m.class_id = $2 ORDER BY lower(COALESCE(u.full_name, u.username, u.email))`, [e.id, e.class_id]);
    const totalPoints = questions.reduce((n, q) => n + q.points, 0);
    const roster = rows.map((s) => {
      const state = s.submittedAt ? 'submitted' : (s.startedAt ? 'in_progress' : 'not_started');
      const marked = state === 'submitted' && s.grading === 'done';
      return {
        id: s.id, username: s.username, email: s.email, fullName: s.fullName, studentId: s.studentId,
        state, startedAt: s.startedAt, deadlineAt: s.deadlineAt, submittedAt: s.submittedAt, autoSubmitted: Boolean(s.autoSubmitted), grading: s.grading || 'none',
        points: Object.fromEntries(questions.map((q) => [q.id, state === 'submitted' ? pointsOf(String(q.id), s.grades, s.adjust) : null])),
        total: marked || (s.adjust && Object.keys(s.adjust).length) ? sumPoints(questions, s.grades, s.adjust) : null,
        ...summariseEvents(s.events),
      };
    });
    res.set('Cache-Control', 'no-store');
    res.json({
      exam: { id: e.id, title: e.title, className: e.class_name, published: e.published, durationMin: e.duration_min, totalPoints },
      questions: questions.map((q) => ({ id: q.id, title: q.title, points: q.points })),
      students: roster,
    });
  }));

  /** One student's sitting: their code, the test results, the page's reports. */
  router.get('/:id/attempts/:uid', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad student id.' });
    await expireDue();
    const { rows } = await db.query(
      `SELECT u.id, u.username, u.email, u.full_name AS "fullName", u.student_id AS "studentId",
              a.started_at AS "startedAt", a.deadline_at AS "deadlineAt", a.submitted_at AS "submittedAt", a.auto_submitted AS "autoSubmitted",
              a.grading, a.answers, a.grades, a.adjust, a.events
       FROM exam_attempts a JOIN users u ON u.id = a.user_id WHERE a.exam_id = $1 AND a.user_id = $2`, [req.exam.id, req.params.uid]);
    if (!rows[0]) return res.status(404).json({ error: 'That student has not started this exam.' });
    const { answers, grades, adjust, events, ...rest } = rows[0];
    const questions = await questionsOf(req.exam.id);
    res.set('Cache-Control', 'no-store');
    res.json({
      student: rest, answers, grades, adjust, events, summary: summariseEvents(events),
      total: sumPoints(questions, grades, adjust), totalPoints: questions.reduce((n, q) => n + q.points, 0),
      exam: { id: req.exam.id, title: req.exam.title, className: req.exam.class_name },
      questions,
    });
  }));

  /** The teacher's own marks: { questionId: { points, note } }. points: null takes the mark back to what the tests gave. */
  router.put('/:id/attempts/:uid/marks', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad student id.' });
    const marks = req.body && req.body.marks;
    if (!marks || typeof marks !== 'object' || Array.isArray(marks)) return res.status(400).json({ error: 'Send the marks as an object.' });
    const a = (await db.query('SELECT id, submitted_at, adjust FROM exam_attempts WHERE exam_id = $1 AND user_id = $2', [req.exam.id, req.params.uid])).rows[0];
    if (!a) return res.status(404).json({ error: 'That student has not started this exam.' });
    if (!a.submitted_at) return res.status(409).json({ error: 'The student has not submitted yet.' });
    const questions = new Map((await questionsOf(req.exam.id)).map((q) => [String(q.id), q]));
    const adjust = { ...a.adjust };
    for (const [qid, m] of Object.entries(marks)) {
      const q = questions.get(qid);
      if (!q || !m || typeof m !== 'object') return res.status(400).json({ error: 'That question is not part of this exam.' });
      const note = typeof m.note === 'string' ? m.note.trim().slice(0, 1000) : '';
      if (m.points === null || m.points === '' || m.points === undefined) {
        if (note) adjust[qid] = { note }; else delete adjust[qid];
        continue;
      }
      const points = Number(m.points);
      if (!Number.isFinite(points) || points < 0 || points > q.points) return res.status(400).json({ error: `Points for "${q.title}" must be from 0 to ${q.points}.` });
      adjust[qid] = { points: round2(points), note };
    }
    await db.query('UPDATE exam_attempts SET adjust = $2 WHERE id = $1', [a.id, JSON.stringify(adjust)]);
    res.json({ ok: true });
  }));

  router.post('/:id/attempts/:uid/regrade', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad student id.' });
    const { rows } = await db.query(
      "UPDATE exam_attempts SET grading = 'pending' WHERE exam_id = $1 AND user_id = $2 AND submitted_at IS NOT NULL RETURNING id", [req.exam.id, req.params.uid]);
    if (!rows[0]) return res.status(404).json({ error: 'No submitted sitting to mark.' });
    queueGrade(rows[0].id);
    res.json({ ok: true });
  }));

  /** Give a student more time (their laptop died, the Wi-Fi dropped): the sitting is open again and ends in `minutes`. */
  router.post('/:id/attempts/:uid/reopen', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad student id.' });
    const minutes = Number(req.body && req.body.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return res.status(400).json({ error: 'Give 1 to 240 minutes.' });
    const { rows } = await db.query(
      `UPDATE exam_attempts SET submitted_at = NULL, auto_submitted = false, grading = 'none', deadline_at = now() + make_interval(mins => $3)
       WHERE exam_id = $1 AND user_id = $2 RETURNING id`, [req.exam.id, req.params.uid, minutes]);
    if (!rows[0]) return res.status(404).json({ error: 'That student has not started this exam.' });
    res.json({ ok: true });
  }));

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Too much data.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    logger.error('Exam route error:', err);
    return res.status(500).json({ error: 'Something went wrong.' });
  });

  return router;
}

module.exports = { createExamsRouter, cleanExam, summariseEvents, pointsOf };
