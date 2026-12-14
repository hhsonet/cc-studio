'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { jsonBody } = require('./body');
const { createGuards, csrfGuard, originGuard, createLimiter, GUEST_PASSWORD, checkProfile } = require('./auth');
const { LANGUAGES } = require('./validate');
const { gradeQuestion, autoPoints, storableJson } = require('./examgrade');
const { comparePairs, sharedLines } = require('./similarity');
const { flagsFor, topLevel } = require('./examflags');

const MAX_QUESTIONS = 20;
const MAX_SETS = 4;
const MAX_PDF = 10 * 1024 * 1024; // the printed paper, as a PDF
const MAX_TESTS = 20;
const MAX_TEXT = 8 * 1024; // a prompt, or one test's input or expected output
const MAX_CODE = 64 * 1024; // one answer, like a file in the editor
const MAX_MINUTES = 600;
const MAX_EVENTS = 1000; // what one sitting may record: the page's reports and the compiles during the exam
const SNAP_EVERY_MS = 10 * 1000; // a copy of an answer at most this often while it changes ...
const SNAP_JUMP = 150; // ... or at once when it grew or shrank by this much
const MAX_SNAPS = 2000; // per answer
const GRACE_S = 10;
const MAX_SUBMISSIONS = 30; // per sitting; the last one counts // after the deadline a last save or submit from the student's browser still counts
const EVENT_TYPES = new Set(['away', 'paste', 'copy', 'drop']);
const SWEEP_MS = 30 * 1000;

const MAX_IPS = 20;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const IP_RE = /^[0-9A-Fa-f:.]{2,45}$/;

/**
 * The student's IP. Behind the Cloudflare tunnel (or Caddy) every request comes from loopback, and the real address is in
 * CF-Connecting-IP (or X-Forwarded-For, which Express already reads into req.ip). Those headers are believed only from
 * loopback, so nobody reaching the port directly can choose what is recorded.
 */
function requestIp(req, trustProxy) {
  const peer = req.socket.remoteAddress || '';
  const cf = req.headers['cf-connecting-ip'];
  if (trustProxy && LOOPBACK.has(peer) && typeof cf === 'string' && IP_RE.test(cf.trim())) return cf.trim();
  const ip = (trustProxy ? req.ip : peer) || peer;
  return String(ip).replace(/^::ffff:/, '').slice(0, 45);
}

// The classes an exam is given to, as SQL for a row of exams e.
const CLASS_NAMES = `(SELECT string_agg(c2.name, ', ' ORDER BY c2.name) FROM exam_classes x2 JOIN classes c2 ON c2.id = x2.class_id WHERE x2.exam_id = e.id)`;
const CLASS_IDS = `(SELECT array_agg(x2.class_id ORDER BY x2.class_id) FROM exam_classes x2 WHERE x2.exam_id = e.id)`;

const MAX_DEVICES = 10;

/**
 * What kind of device a browser says it is, from its User-Agent: { kind: Phone | Tablet | Computer, os, browser, label }.
 * A hint, not proof: a browser can be told to claim something else. iPads report themselves as a Mac by default.
 */
function deviceOf(ua) {
  const u = String(ua || '');
  if (!u) return null;
  const kind = /iPad|Tablet|PlayBook|Silk/.test(u) || (/Android/.test(u) && !/Mobile/.test(u)) ? 'Tablet'
    : /Mobi|iPhone|iPod|Windows Phone|Android/.test(u) ? 'Phone' : 'Computer';
  const os = /Windows Phone/.test(u) ? 'Windows Phone' : /Windows/.test(u) ? 'Windows' : /Android/.test(u) ? 'Android'
    : /iPhone|iPad|iPod/.test(u) ? 'iOS' : /CrOS/.test(u) ? 'ChromeOS' : /Mac OS X|Macintosh/.test(u) ? 'macOS' : /Linux/.test(u) ? 'Linux' : 'Unknown OS';
  const browser = /Edg(e|A|iOS)?\//.test(u) ? 'Edge' : /OPR\/|Opera/.test(u) ? 'Opera' : /SamsungBrowser/.test(u) ? 'Samsung Internet'
    : /Firefox\/|FxiOS/.test(u) ? 'Firefox' : /Chrome\/|CriOS/.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari'
      : /curl|node|python|bot/i.test(u) ? 'Script' : 'Unknown browser';
  return { kind, os, browser, label: `${kind} · ${os} · ${browser}` };
}
const deviceLabel = (req) => { const d = deviceOf(req.headers['user-agent']); return d ? d.label : null; };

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
      const weight = t.weight === undefined || t.weight === null ? 1 : Number(t.weight);
      if (!Number.isInteger(weight) || weight < 1 || weight > 100) return { error: `Question ${n}, test ${j + 1}: the weight must be a whole number from 1 to 100.` };
      tests.push({ input: crlf(t.input), expected: crlf(t.expected), hidden: t.hidden === true, ...(weight === 1 ? {} : { weight }) });
    }
    const set = cleanName(q.set, 20); // the label of the set it belongs to; empty = every set
    out.push({ title, prompt, language, points, starter, tests, set, ignoreExtra: q.ignoreExtra === true });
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
  if (b.requireCode !== undefined) value.requireCode = b.requireCode === true;
  if (b.sets !== undefined) {
    if (!Array.isArray(b.sets) || b.sets.length < 1 || b.sets.length > MAX_SETS) return { error: `An exam has 1 to ${MAX_SETS} sets.` };
    const seen = new Set();
    value.sets = [];
    for (const raw of b.sets) {
      const label = cleanName(raw && raw.label, 20);
      if (!label) return { error: 'Give every set a name, like A or B.' };
      if (seen.has(label.toLowerCase())) return { error: `Two sets are both called "${label}".` };
      seen.add(label.toLowerCase());
      value.sets.push({ id: raw && isId(raw.id) ? String(raw.id) : null, label });
    }
  }
  if (b.questions !== undefined) {
    const qs = cleanQuestions(b.questions);
    if (qs.error) return qs;
    value.questions = qs.value;
  }
  return { value };
}

/** Points a question ended up with: the teacher's mark if there is one, else what the tests gave. */
/** "exam-483920": random, six digits. */
const newExamCode = () => `exam-${String(100000 + Math.floor(Math.random() * 900000))}`;

/**
 * The folder a student's answers are in: the exam's code and the student's ID ("exam-483920-2021001"), or their
 * username if they have no ID, in characters that are safe in a file path. The questions are Q1.c, Q2.cpp ... inside.
 */
function examFolder(code, user) {
  const part = String(user.student_id || user.studentId || user.username || `u${user.id}`).replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^\.+/, '').slice(0, 30) || `u${user.id}`;
  return `${code || 'exam'}-${part}`;
}

/** A 4-digit code, "0042" included, that no other set of the same exam has. */
function newSetCode(taken = []) {
  for (let i = 0; i < 200; i++) {
    const c = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    if (!taken.includes(c)) return c;
  }
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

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

/** For the results table: the IP to show (the submitting one, else the last seen) and how many different IPs there were. */
function ipSummary(s) {
  const list = Array.isArray(s.ips) ? s.ips : [];
  return {
    ip: s.submitIp || (list.length ? list[list.length - 1].ip : s.startIp) || null,
    ipCount: list.length || (s.startIp ? 1 : 0),
  };
}

/** For the results table: the device to show (the submitting one, else the last seen) and how many different ones there were. */
function deviceSummary(s) {
  const list = Array.isArray(s.devices) ? s.devices : [];
  return {
    device: s.submitDevice || (list.length ? list[list.length - 1].label : s.startDevice) || null,
    deviceCount: list.length || (s.startDevice ? 1 : 0),
  };
}

/**
 * Exams under /api/exams. A teacher writes an exam for one of their classes (coding questions, each with test cases)
 * and publishes it. A student of that class starts it once: the server fixes the deadline, keeps the answers they
 * save, takes the page's reports (time away, paste attempts), and marks the answers in the sandbox when the exam is
 * submitted or the time runs out. The teacher then reads the code and the test results and can change any mark.
 */
function createExamsRouter({ db, runner, logger = console, trustProxy = true, activity = { record() {} } }) {
  const router = express.Router();
  // The PDF of a printed paper is uploaded as raw bytes, not JSON (it still gets the cross-site check).
  const isPdfUpload = (req) => req.method === 'PUT' && /^\/\d+\/sets\/\d+\/pdf$/.test(req.path);
  router.use((req, res, next) => (isPdfUpload(req) ? next() : jsonBody(req, res, next)));
  router.use((req, res, next) => (isPdfUpload(req) ? originGuard(req, res, next) : csrfGuard(req, res, next)));
  const { wrap, requireUser, requireRole, loadUser, startSession } = createGuards(db);
  const enterLimiter = createLimiter({ max: 150, windowMs: 10 * 60 * 1000 }); // a whole room may share one address
  // Someone who typed a right code early waits on screen and enters when the exam starts. Their pass (proof they already
  // had that code) keeps the automatic entry out of the guessing limit above, so a big room does not lock itself out.
  const passKey = crypto.randomBytes(32);
  const passFor = (code) => crypto.createHmac('sha256', passKey).update(code).digest('base64url');
  const waitLimiter = createLimiter({ max: 600, windowMs: 10 * 60 * 1000 });
  const teachers = requireRole('teacher', 'superadmin');
  const students = requireRole('student');
  const checkLimiter = createLimiter({ max: 30, windowMs: 10 * 60 * 1000 });
  const eventLimiter = createLimiter({ max: 120, windowMs: 60 * 1000 });
  const submitLimiter = createLimiter({ max: 6, windowMs: 60 * 1000 });

  // ---- Marking queue: one attempt at a time, so a submit rush does not starve people using the editor ----
  const queued = new Set();
  const again = new Set(); // submitted again while waiting or being marked: mark once more afterwards
  let chain = Promise.resolve();
  function queueGrade(attemptId) {
    const id = String(attemptId);
    if (queued.has(id)) { again.add(id); return; }
    queued.add(id);
    chain = chain
      .then(() => gradeAttempt(id))
      .catch((err) => logger.error('Exam grading failed:', err))
      .finally(() => {
        queued.delete(id);
        if (again.delete(id)) queueGrade(id);
      });
  }

  async function gradeAttempt(id) {
    const a = (await db.query('SELECT id, exam_id, set_id, final_answers AS answers FROM exam_attempts WHERE id = $1 AND submitted_at IS NOT NULL', [id])).rows[0];
    if (!a) return;
    await db.query("UPDATE exam_attempts SET grading = 'running' WHERE id = $1", [id]);
    try {
      if (!(await runner.available())) throw new Error('runner unavailable');
      const questions = (await db.query(
        'SELECT id, language, points, tests, ignore_extra AS "ignoreExtra" FROM exam_questions WHERE exam_id = $1 AND ($2::bigint IS NULL OR set_id IS NULL OR set_id = $2) ORDER BY position, id', [a.exam_id, a.set_id])).rows;
      const grades = {};
      for (const q of questions) {
        const g = await gradeQuestion(runner, q, (a.answers || {})[q.id] || '');
        grades[q.id] = { passed: g.passed, total: g.total, points: autoPoints(q, g.earned, g.weight), compile: g.compile, results: g.results };
      }
      // Only if these are still the answers that count (a newer submission gets marked by its own run).
      await db.query("UPDATE exam_attempts SET grades = $2, grading = 'done' WHERE id = $1 AND submitted_at IS NOT NULL AND final_answers = $3::jsonb",
        [id, storableJson(grades), JSON.stringify(a.answers || {})]);
    } catch (err) {
      logger.error('Exam grading error:', err.message);
      await db.query("UPDATE exam_attempts SET grading = 'error' WHERE id = $1", [id]);
    }
  }

  /**
   * Submit every sitting whose time ran out without the student ever pressing Submit (they closed the tab, the browser
   * died): what they had saved counts. A sitting that was submitted keeps its last submission.
   */
  async function expireDue() {
    const { rows } = await db.query(
      `UPDATE exam_attempts SET submitted_at = deadline_at, auto_submitted = true, grading = 'pending', final_answers = answers,
         submissions = submissions || jsonb_build_array(jsonb_build_object('at', deadline_at, 'ip', NULL, 'auto', true, 'answers', answers))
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

  // ---- How answers grow: snapshots while the student writes ----
  const lastSnap = new Map(); // `${attempt}:${question}` -> { at, code, n }
  async function snapshot(attemptId, answers, force = false) {
    const now = Date.now();
    for (const [qid, code] of Object.entries(answers)) {
      const key = `${attemptId}:${qid}`;
      let last = lastSnap.get(key);
      if (!last) {
        const r = (await db.query(
          'SELECT code, at, (SELECT count(*)::int FROM exam_snapshots WHERE attempt_id = $1 AND question_id = $2) AS n FROM exam_snapshots WHERE attempt_id = $1 AND question_id = $2 ORDER BY at DESC LIMIT 1',
          [attemptId, qid])).rows[0];
        last = r ? { at: r.at.getTime(), code: r.code, n: r.n } : { at: 0, code: null, n: 0 };
      }
      if (code === last.code || last.n >= MAX_SNAPS) { lastSnap.set(key, last); continue; }
      const big = last.code !== null && Math.abs(code.length - last.code.length) >= SNAP_JUMP;
      if (!force && !big && now - last.at < SNAP_EVERY_MS) { lastSnap.set(key, last); continue; }
      await db.query('INSERT INTO exam_snapshots (attempt_id, question_id, code) VALUES ($1, $2, $3)', [attemptId, qid, code]);
      lastSnap.set(key, { at: now, code, n: last.n + 1 });
    }
    if (lastSnap.size > 50000) lastSnap.clear();
  }

  /**
   * A compile in the editor (lib/interactive.js) by someone sitting an exam: when it was one of the exam's files
   * (exam-483920-2021001/Q1.c, ...), it goes into the sitting's record, so the teacher sees how often each answer was compiled.
   */
  router.noteRun = async (userId, { entry, ok }) => {
    const m = /^exam-\d+-[^/]+\/Q(\d+)\.(?:c|cpp)$/.exec(entry || '') || /^q(\d+)\//.exec(entry || ''); // (the second is the older naming)
    if (!m) return;
    const { rows } = await db.query(
      `SELECT a.id, (SELECT q.id FROM exam_questions q WHERE q.exam_id = a.exam_id AND (a.set_id IS NULL OR q.set_id IS NULL OR q.set_id = a.set_id)
                     ORDER BY q.position, q.id OFFSET $2 LIMIT 1) AS qid
       FROM exam_attempts a WHERE a.user_id = $1 AND a.deadline_at > now()`, [userId, Number(m[1]) - 1]);
    for (const r of rows) {
      if (!r.qid) continue;
      const ev = [{ type: 'run', q: String(r.qid), ok: Boolean(ok), at: new Date().toISOString() }];
      await db.query('UPDATE exam_attempts SET events = events || $2::jsonb WHERE id = $1 AND jsonb_array_length(events) < $3', [r.id, JSON.stringify(ev), MAX_EVENTS]);
    }
  };

  /**
   * The exam a student is sitting right now: started, and its time not up (even after submitting, since they may submit
   * again). While it runs, the regular editor is switched off for them: it would be a second place to write and test the
   * answers. Resolves to { id, title, deadlineAt } or null.
   */
  async function sittingOf(userId) {
    const { rows } = await db.query(
      `SELECT e.id, e.title, a.deadline_at AS "deadlineAt" FROM exam_attempts a JOIN exams e ON e.id = a.exam_id
       WHERE a.user_id = $1 AND a.deadline_at > now() ORDER BY a.deadline_at LIMIT 1`, [userId]);
    return rows[0] || null;
  }
  router.sittingOf = sittingOf;

  /** For the run socket: a message to refuse this run with while an exam is running, or null. The exam's page sends its exam id and runs its own files (exam-483920-2021001/Q1.c ...). */
  router.runBlock = async (userId, { exam, entry }) => {
    const { rows } = await db.query('SELECT e.id, e.title, e.code FROM exam_attempts a JOIN exams e ON e.id = a.exam_id WHERE a.user_id = $1 AND a.deadline_at > now()', [userId]);
    if (!rows.length) {
      const g = (await db.query('SELECT guest FROM users WHERE id = $1', [userId])).rows[0];
      return g && g.guest ? 'Guests can run code only during their exam.' : null;
    }
    const file = String(entry || '');
    const examFile = (r) => String(r.id) === String(exam) && ((file.startsWith(`${r.code}-`) && /\/Q\d+\.(?:c|cpp)$/.test(file)) || /^q\d+\//.test(file)); // (the second is the older naming)
    if (rows.some(examFile)) return null;
    return `You have an exam in progress ("${rows[0].title}"). Running code outside the exam is turned off until its time is up.`;
  };

  /** Unusual-activity flags for every sitting of an exam: Map of user id -> flags (lib/examflags.js). */
  async function examFlags(examId, questions) {
    const attempts = (await db.query(
      `SELECT a.id, a.user_id, a.set_id, a.started_at, a.submitted_at, a.events, a.devices, a.ips, a.grading, a.grades, a.adjust,
              CASE WHEN a.submitted_at IS NOT NULL THEN a.final_answers ELSE a.answers END AS answers,
              COALESCE(u.full_name, u.username, u.email) AS name
       FROM exam_attempts a JOIN users u ON u.id = a.user_id WHERE a.exam_id = $1`, [examId])).rows;
    const snapRows = (await db.query(
      `SELECT s.attempt_id, s.question_id, (extract(epoch FROM s.at) * 1000)::bigint AS at, length(s.code) AS len
       FROM exam_snapshots s JOIN exam_attempts a ON a.id = s.attempt_id WHERE a.exam_id = $1 ORDER BY s.at`, [examId])).rows;
    const snaps = new Map(); // attempt id -> { questionId: [{ at, len }] }
    for (const r of snapRows) {
      const byQ = snaps.get(String(r.attempt_id)) || {};
      (byQ[r.question_id] ||= []).push({ at: Number(r.at), len: r.len });
      snaps.set(String(r.attempt_id), byQ);
    }
    // The closest other answer to each question (60% alike or more).
    const names = new Map(attempts.map((a) => [String(a.user_id), a.name]));
    const best = new Map(); // `${user}:${question}` -> { score, with }
    for (const q of questions) {
      const list = attempts.filter((a) => a.answers && typeof a.answers[q.id] === 'string' && a.answers[q.id].trim())
        .map((a) => ({ key: String(a.user_id), code: a.answers[q.id] }));
      for (const p of comparePairs(list, q.starter, { minScore: 0.6 })) {
        for (const [me, other] of [[p.a, p.b], [p.b, p.a]]) {
          const k = `${me}:${q.id}`;
          if (!best.has(k) || best.get(k).score < p.score) best.set(k, { questionId: q.id, score: p.score, with: names.get(other) });
        }
      }
    }
    // Full marks far faster than the class: a third of the typical time, when at least four have submitted.
    const mine = (a) => questions.filter((q) => !a.set_id || !q.setId || String(q.setId) === String(a.set_id)); // the questions of this sitting's set
    const mins = (a) => (a.submitted_at - a.started_at) / 60000;
    const done = attempts.filter((a) => a.submitted_at);
    const sorted = done.map(mins).sort((x, y) => x - y);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    const out = new Map();
    for (const a of attempts) {
      const qs = mine(a);
      const totalPoints = qs.reduce((n, q) => n + q.points, 0);
      const full = a.submitted_at && a.grading === 'done' && totalPoints > 0 && sumPoints(qs, a.grades, a.adjust) >= totalPoints;
      const fastFinish = full && done.length >= 4 && mins(a) <= median / 3 ? { minutes: Math.max(1, Math.round(mins(a))), median: Math.round(median) } : null;
      out.set(String(a.user_id), flagsFor({
        startedAt: a.started_at.getTime(),
        endedAt: (a.submitted_at || new Date()).getTime(),
        questions: qs,
        snaps: snaps.get(String(a.id)) || {},
        events: a.events,
        answers: a.answers || {},
        devices: a.devices,
        ips: a.ips,
        similar: questions.map((q) => best.get(`${a.user_id}:${q.id}`)).filter(Boolean),
        fastFinish,
      }));
    }
    return out;
  }
  /** For lib/mcp.js: the teacher's actions, without a web request. */
  router.teacher = {
    findOwnExam, createExam, updateExam, publishExam, setEntry, examDetail, examResults, examSitting,
    listExams: (teacherId) => teacherExams(teacherId, null),
    /** How many students are sitting this exam right now. */
    sitting: async (examId) => (await db.query('SELECT count(*)::int AS n FROM exam_attempts WHERE exam_id = $1 AND deadline_at > now()', [examId])).rows[0].n,
  };
  router.idle = async () => { let c; do { c = chain; await c; } while (c !== chain); }; // for tests: wait until marking is done

  // ---- Loading ----

  /** Load :id and make sure the signed-in teacher owns the class it belongs to. */
  /** The exam with this id when it is this teacher's, else null. */
  async function findOwnExam(id, teacherId) {
    const { rows } = await db.query(
      `SELECT e.*, COALESCE(${CLASS_NAMES}, '') AS class_name, COALESCE(${CLASS_IDS}, '{}') AS class_ids
       FROM exams e WHERE e.id = $1 AND COALESCE(e.owner_id, (SELECT c4.teacher_id FROM classes c4 WHERE c4.id = e.class_id)) = $2`, [id, teacherId]);
    return rows[0] || null;
  }

  const ownExam = wrap(async (req, res, next) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: 'Bad exam id.' });
    req.exam = await findOwnExam(req.params.id, req.user.id);
    if (!req.exam) return res.status(404).json({ error: 'No such exam.' });
    return next();
  });

  /** Load :id for a student of the exam's class (the exam must be published). */
  const sitExam = wrap(async (req, res, next) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: 'Bad exam id.' });
    const { rows } = await db.query(
      `SELECT e.*, COALESCE(c.name, '') AS class_name, c.id AS my_class_id FROM exams e
       LEFT JOIN LATERAL (SELECT c2.id, c2.name FROM exam_classes x JOIN class_members m ON m.class_id = x.class_id AND m.user_id = $2
                          JOIN classes c2 ON c2.id = x.class_id WHERE x.exam_id = e.id ORDER BY c2.id LIMIT 1) c ON true
       WHERE e.id = $1 AND e.published
         AND (c.id IS NOT NULL OR EXISTS (SELECT 1 FROM exam_attempts a WHERE a.exam_id = e.id AND a.user_id = $2))`, [req.params.id, req.user.id]);
    if (!rows[0]) return res.status(404).json({ error: 'No such exam.' });
    req.exam = rows[0];
    return next();
  });

  const attemptOf = async (examId, userId) => (await db.query(
    'SELECT *, deadline_at < now() - make_interval(secs => $3) AS closed FROM exam_attempts WHERE exam_id = $1 AND user_id = $2',
    [examId, userId, GRACE_S])).rows[0];

  /** The student's sitting, while its time lasts (submitted or not: they may change it and submit again). */
  const openAttempt = wrap(async (req, res, next) => {
    await expireDue();
    const a = await attemptOf(req.exam.id, req.user.id);
    if (!a) return res.status(404).json({ error: 'You have not started this exam.' });
    if (a.closed) return res.status(409).json({ error: 'The time is up. Your last submission counts.', submitted: true });
    req.clientIp = requestIp(req, trustProxy);
    req.device = deviceLabel(req);
    // One device at a time: the sitting belongs to the sign-in that opened it last. Older sittings (no holder yet) go to whoever asks first.
    if (a.session_hash && a.session_hash !== req.user.session_hash) {
      return res.status(409).json({ code: 'moved', error: 'This exam was opened on another device, so it is closed here. Everything you wrote before that is saved.' });
    }
    if (!a.session_hash) await db.query('UPDATE exam_attempts SET session_hash = $2, session_device = $3, session_ip = $4 WHERE id = $1 AND session_hash IS NULL', [a.id, req.user.session_hash, req.device, req.clientIp]);
    req.attempt = a;
    await noteSeen(a.id, req.clientIp, req.device, req.headers['user-agent']);
    return next();
  });

  /** Add the request's IP, and its device, to the sitting's lists the first time each is seen. Writes nothing otherwise. */
  async function noteSeen(attemptId, ip, device, ua) {
    const ipIn = "ips @> jsonb_build_array(jsonb_build_object('ip', $2::text))";
    const devIn = "devices @> jsonb_build_array(jsonb_build_object('label', $3::text))";
    await db.query(
      `UPDATE exam_attempts SET
         ips = CASE WHEN $2::text IS NULL OR ${ipIn} OR jsonb_array_length(ips) >= $4 THEN ips
                    ELSE ips || jsonb_build_array(jsonb_build_object('ip', $2::text, 'at', now())) END,
         devices = CASE WHEN $3::text IS NULL OR ${devIn} OR jsonb_array_length(devices) >= $5 THEN devices
                        ELSE devices || jsonb_build_array(jsonb_build_object('label', $3::text, 'ua', $6::text, 'ip', $2::text, 'at', now())) END
       WHERE id = $1 AND (($2::text IS NOT NULL AND NOT ${ipIn}) OR ($3::text IS NOT NULL AND NOT ${devIn}))`,
      [attemptId, ip || null, device || null, MAX_IPS, MAX_DEVICES, String(ua || '').slice(0, 300)]);
  }

  /** An exam's questions; with a set id, only that set's (and the shared ones). Without one, all of them, each with its set's label. */
  const questionsOf = async (examId, setId) => (await db.query(
    `SELECT q.id, q.title, q.prompt, q.language, q.points, q.starter, q.tests, q.ignore_extra AS "ignoreExtra", q.set_id AS "setId", s.label AS "set"
     FROM exam_questions q LEFT JOIN exam_sets s ON s.id = q.set_id
     WHERE q.exam_id = $1 AND ($2::bigint IS NULL OR q.set_id IS NULL OR q.set_id = $2) ORDER BY q.position, q.id`, [examId, setId || null])).rows;
  const setsOf = async (examId) => (await db.query(
    `SELECT id, label, code, position, pdf_name AS "pdfName" FROM exam_sets WHERE exam_id = $1 ORDER BY position, id`, [examId])).rows;

  const ENTRY_LIVE = '(e.entry_open AND (e.entry_until IS NULL OR e.entry_until > now()))';

  // ---- A class's exams: everything for its teacher, the published ones with my own state for a student ----
  // The exam lists, for one class (?class=ID) or for all of a person's classes (/mine, the Home page).
  // With several sets, the size of the biggest paper (the shared questions plus one set's own).
  const paperOf = (col) => `(SELECT COALESCE(max(t.v), 0)::int FROM (
      SELECT (SELECT ${col} FROM exam_questions q WHERE q.exam_id = e.id AND (q.set_id IS NULL OR q.set_id = s.id)) AS v FROM exam_sets s WHERE s.exam_id = e.id
      UNION ALL SELECT (SELECT ${col} FROM exam_questions q WHERE q.exam_id = e.id) WHERE NOT EXISTS (SELECT 1 FROM exam_sets s WHERE s.exam_id = e.id)) t)`;
  const examCounts = `${paperOf('count(*)')} AS "questionCount", ${paperOf('COALESCE(sum(q.points), 0)')} AS "totalPoints"`;
  const examFields = `e.id, e.code, e.title, e.duration_min AS "durationMin", e.opens_at AS "opensAt",
                      e.closes_at AS "closesAt", e.published, e.show_scores AS "showScores",
                      e.require_code AS "requireCode", ${ENTRY_LIVE} AS "entryOpen", e.entry_until AS "entryUntil"`;

  /** A teacher's exams: in one class, or in every class they teach. */
  async function teacherExams(teacherId, classId) {
    const { rows } = await db.query(
      `SELECT ${examFields}, ${examCounts}, COALESCE(e.class_id, (SELECT c3.id FROM classes c3 WHERE c3.teacher_id = e.owner_id ORDER BY c3.id LIMIT 1)) AS "classId",
              COALESCE(${CLASS_NAMES}, 'No class') AS "className", COALESCE(${CLASS_IDS}, '{}') AS "classIds",
              (SELECT count(*)::int FROM exam_attempts a WHERE a.exam_id = e.id) AS attempts,
              (SELECT count(*)::int FROM exam_attempts a WHERE a.exam_id = e.id AND a.submitted_at IS NOT NULL) AS submitted,
              (SELECT count(*)::int FROM exam_attempts a WHERE a.exam_id = e.id AND a.deadline_at > now()) AS sitting
       FROM exams e
       WHERE COALESCE(e.owner_id, (SELECT c4.teacher_id FROM classes c4 WHERE c4.id = e.class_id)) = $1 AND ($2::bigint IS NULL OR EXISTS (SELECT 1 FROM exam_classes x WHERE x.exam_id = e.id AND x.class_id = $2)
                                  OR NOT EXISTS (SELECT 1 FROM exam_classes x WHERE x.exam_id = e.id)) -- an exam with no class is listed in every class's tab
       ORDER BY e.id DESC`, [teacherId, classId]);
    return rows;
  }

  /** A student's published exams, with where they stand: in one class, or in every class they are in. */
  async function studentExams(userId, classId) {
    const { rows } = await db.query(
      `SELECT ${examFields}, ${examCounts}, c.id AS "classId", COALESCE(c.name, '') AS "className", a.started_at AS "startedAt", a.deadline_at AS "deadlineAt", a.submitted_at AS "submittedAt",
              a.grading, a.grades, a.adjust, a.deadline_at > now() AS "open", jsonb_array_length(a.submissions) AS "submissionCount",
              now() AS "serverNow"
       FROM exams e
       LEFT JOIN LATERAL (SELECT c2.id, c2.name FROM exam_classes x JOIN class_members m ON m.class_id = x.class_id AND m.user_id = $1
                          JOIN classes c2 ON c2.id = x.class_id WHERE x.exam_id = e.id AND ($2::bigint IS NULL OR x.class_id = $2) ORDER BY c2.id LIMIT 1) c ON true
       LEFT JOIN exam_attempts a ON a.exam_id = e.id AND a.user_id = $1
       WHERE e.published AND (c.id IS NOT NULL OR (a.id IS NOT NULL AND $2::bigint IS NULL)) ORDER BY e.id DESC`, [userId, classId]);
    const exams = [];
    for (const e of rows) {
      let state = 'open';
      if (e.submittedAt) state = 'submitted';
      else if (e.startedAt) state = 'in_progress';
      else if (e.opensAt && e.serverNow < e.opensAt) state = 'upcoming';
      else if (e.closesAt && e.serverNow >= e.closesAt) state = 'closed';
      else if (e.requireCode && !e.entryOpen) state = 'waiting'; // the invigilator has not opened entry yet
      const out = { ...e, state, score: null };
      if (e.showScores && e.submittedAt && e.grading === 'done') {
        out.score = sumPoints(await questionsOf(e.id), e.grades, e.adjust);
      }
      delete out.grades; delete out.adjust; delete out.serverNow;
      exams.push(out);
    }
    return exams;
  }

  // ---- A class's exams: everything for its teacher, the published ones with my own state for a student ----
  router.get('/', requireUser, wrap(async (req, res) => {
    if (!isId(req.query.class)) return res.status(400).json({ error: 'Say which class.' });
    const klass = (await db.query('SELECT id, teacher_id FROM classes WHERE id = $1', [req.query.class])).rows[0];
    const isTeacher = klass && String(klass.teacher_id) === String(req.user.id);
    const isMember = klass && !isTeacher && (await db.query('SELECT 1 FROM class_members WHERE class_id = $1 AND user_id = $2', [klass.id, req.user.id])).rowCount > 0;
    if (!isTeacher && !isMember) return res.status(404).json({ error: 'No such class.' });
    await expireDue();
    res.set('Cache-Control', 'no-store');
    if (isTeacher) return res.json({ role: 'teacher', exams: await teacherExams(req.user.id, klass.id) });
    return res.json({ role: 'student', exams: await studentExams(req.user.id, klass.id) });
  }));

  // ---- Every exam across my classes (the Home page) ----
  router.get('/mine', requireUser, wrap(async (req, res) => {
    await expireDue();
    res.set('Cache-Control', 'no-store');
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    if (req.user.role === 'teacher' || req.user.role === 'superadmin') {
      return res.json({ role: 'teacher', serverNow: now, exams: await teacherExams(req.user.id, null) });
    }
    return res.json({ role: 'student', serverNow: now, exams: await studentExams(req.user.id, null) });
  }));

  // ---- The student's top bar: the exam they are sitting, one they can start now, or one that opens within the hour ----
  const SOON_MS = 60 * 60 * 1000;
  router.get('/next', requireUser, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    if (req.user.role !== 'student') return res.json({ serverNow: now, role: req.user.role, exams: [], sitting: null });
    const rank = { in_progress: 0, open: 1, upcoming: 2 };
    const exams = (await studentExams(req.user.id, null))
      .filter((e) => (e.state === 'in_progress' && e.open) || e.state === 'open' || (e.state === 'upcoming' && Date.parse(e.opensAt) - Date.parse(now) <= SOON_MS))
      .sort((a, b) => rank[a.state] - rank[b.state] || Date.parse(a.opensAt || a.startedAt || 0) - Date.parse(b.opensAt || b.startedAt || 0))
      .slice(0, 3)
      .map((e) => ({ id: e.id, title: e.title, className: e.className, state: e.state, requireCode: e.requireCode, durationMin: e.durationMin, opensAt: e.opensAt, closesAt: e.closesAt, deadlineAt: e.deadlineAt }));
    return res.json({ serverNow: now, role: 'student', exams, sitting: await sittingOf(req.user.id) });
  }));


  // ---- Entry: a 4-digit code (for a student with an account or a guest without one) ----

  /**
   * The published exams, for the banner on every page, signed in or not: what is open now, or opens within the hour.
   * Names no class and never a code. entryOpen says whether a code would let people in right now.
   */
  router.get('/open', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await expireDue();
    const { rows } = await db.query(
      `SELECT e.id, e.title, e.require_code AS "requireCode", ${ENTRY_LIVE} AS "entryOpen", e.opens_at AS "opensAt", e.closes_at AS "closesAt"
       FROM exams e
       WHERE e.published AND (e.closes_at IS NULL OR e.closes_at > now()) AND (e.opens_at IS NULL OR e.opens_at <= now() + interval '1 hour')
       ORDER BY e.id DESC LIMIT 5`);
    res.json({ exams: rows, serverNow: (await db.query('SELECT now() AS now')).rows[0].now });
  }));

  // ---- The Exams page: the codes of the teacher's code exams. A code is kept until it clashes with another exam
  // whose entry is open, so it can be printed; it only lets people in while entry is open (see entryOpen). ----
  router.get('/codes', teachers, wrap(async (req, res) => {
    await expireDue();
    res.set('Cache-Control', 'no-store');
    const exams = (await teacherExams(req.user.id, null)).filter((e) => e.requireCode);
    const out = [];
    for (const e of exams) {
      const sets = (await setsOf(e.id)).map((x) => ({ id: x.id, label: x.label, code: x.code }));
      out.push({ id: e.id, title: e.title, published: e.published, entryOpen: e.entryOpen, entryUntil: e.entryUntil, sets });
    }
    res.json({ exams: out });
  }));

  /** What a guest must tell us: name, student ID and section. */
  function guestDetails(b) {
    const p = checkProfile({ fullName: b && b.fullName, studentId: b && b.studentId });
    if (p.error) return p;
    if (!p.studentId) return { error: 'Enter your student ID.' };
    const section = typeof (b && b.section) === 'string' ? b.section.replace(/\s+/g, ' ').trim() : '';
    if (!/^[\p{L}\p{N} ._/-]{1,32}$/u.test(section)) return { error: 'Enter your section (letters and digits, up to 32 characters).' };
    return { fullName: p.fullName, studentId: p.studentId, section };
  }

  // What the waiting screen watches. Public, like /open: no code, no questions, just when this exam lets people in.
  router.get('/:id/gate', wrap(async (req, res) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: 'Bad exam id.' });
    res.set('Cache-Control', 'no-store');
    const e = (await db.query(
      `SELECT ${ENTRY_LIVE} AS "entryOpen", e.opens_at AS "opensAt", e.closes_at AS "closesAt", now() AS "serverNow"
       FROM exams e WHERE e.id = $1 AND e.published AND e.require_code`, [req.params.id])).rows[0];
    if (!e) return res.status(404).json({ error: 'This exam is no longer available.' });
    res.json(e);
  }));

  router.post('/enter', wrap(async (req, res) => {
    const code = String((req.body && req.body.code) ?? '').trim();
    const waited = Boolean(req.body) && req.body.pass === passFor(code);
    const ip = requestIp(req, trustProxy);
    if (!(waited ? waitLimiter.take(`wait:${ip}`) : enterLimiter.take(`enter:${ip}`))) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    if (!/^\d{4}$/.test(code)) return res.status(400).json({ error: 'The code is 4 digits.' });
    const e = (await db.query(
      `SELECT e.*, s.id AS set_id, s.label AS set_label FROM exam_sets s JOIN exams e ON e.id = s.exam_id
       WHERE s.code = $1 AND e.published AND e.require_code AND ${ENTRY_LIVE} ORDER BY e.id DESC LIMIT 1`, [code])).rows[0];
    // Too early: say when it opens, whether or not entry is open yet, so the page can count down and enter by itself.
    // A guest's details are checked now, not when the countdown ends.
    const early = async (exam) => {
      const who = await loadUser(req);
      if (who && who.role !== 'student') return res.status(403).json({ error: 'Only students sit exams. Log out to try it as a guest.' });
      const g = who ? {} : guestDetails(req.body);
      if (g.error) return res.status(400).json({ error: g.error });
      const serverNow = (await db.query('SELECT now() AS now')).rows[0].now;
      return res.status(403).json({ code: 'early', error: 'This exam has not opened yet.', examId: exam.id, title: exam.title, opensAt: exam.opens_at, serverNow, pass: passFor(code) });
    };
    if (!e) {
      const next = (await db.query(
        `SELECT e.id, e.title, e.opens_at FROM exam_sets s JOIN exams e ON e.id = s.exam_id
         WHERE s.code = $1 AND e.published AND e.require_code AND e.opens_at > now() AND (e.closes_at IS NULL OR e.closes_at > now())
         ORDER BY e.opens_at LIMIT 1`, [code])).rows[0];
      if (next) return early(next);
      return res.status(404).json({ error: 'That code is not valid, or entry is closed.' });
    }
    const set = { id: e.set_id, label: e.set_label };
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    if (e.opens_at && now < e.opens_at) return early(e);
    if (e.closes_at && now >= e.closes_at) return res.status(403).json({ error: 'This exam is closed.' });

    let user = await loadUser(req);
    if (user) {
      if (user.role !== 'student') return res.status(403).json({ error: 'Only students sit exams. Log out to try it as a guest.' });
    } else {
      const g = guestDetails(req.body);
      if (g.error) return res.status(400).json({ error: g.error });
      // One sitting per student ID in an exam. Typing someone else's ID must not take their sitting over, so a second entry
      // with the same ID is refused until the teacher lets that guest back in.
      const dup = (await db.query(
        `SELECT a.id, a.reentry, u.id AS user_id, u.guest, lower(u.full_name) AS name FROM exam_attempts a JOIN users u ON u.id = a.user_id
         WHERE a.exam_id = $1 AND lower(u.student_id) = lower($2) LIMIT 1`, [e.id, g.studentId])).rows[0];
      let userId;
      if (dup) {
        if (!(dup.guest && dup.reentry && dup.name === g.fullName.toLowerCase())) {
          return res.status(409).json({ code: 'taken', error: 'Someone has already entered with that ID. If that was you and you lost your place, ask the invigilator to let you back in.' });
        }
        await db.query('UPDATE exam_attempts SET reentry = false WHERE id = $1', [dup.id]);
        userId = dup.user_id;
      } else {
        userId = (await db.query(
          `INSERT INTO users (password_hash, full_name, student_id, section, role, guest) VALUES ($1, $2, $3, $4, 'student', true) RETURNING id`,
          [GUEST_PASSWORD, g.fullName, g.studentId, g.section])).rows[0].id;
      }
      await startSession(req, res, userId, { days: 2 });
      user = { id: userId };
    }
    const have = await attemptOf(e.id, user.id);
    if (!have) {
      const made = await createAttempt(e, set, user.id, req);
      if (made.error) return res.status(made.status).json({ error: made.error });
    }
    res.json({ ok: true, examId: e.id });
  }));

  // ---- Teacher: write, change, publish, delete ----

  /**
   * Make the exam's sets match the list (keeping the code and PDF of a set that stays; a new set gets a fresh code), and
   * return a map of lower-case label -> set id. Run before the questions are written, because they point at the sets.
   */
  async function writeSets(client, examId, list) {
    const have = (await client.query('SELECT id, label, code FROM exam_sets WHERE exam_id = $1', [examId])).rows;
    const keep = new Set(list.filter((x) => x.id && have.some((h) => String(h.id) === x.id)).map((x) => x.id));
    for (const h of have) if (!keep.has(String(h.id))) await client.query('DELETE FROM exam_sets WHERE id = $1', [h.id]);
    const taken = have.filter((h) => keep.has(String(h.id))).map((h) => h.code);
    const ids = new Map();
    for (const [i, x] of list.entries()) {
      if (x.id && keep.has(x.id)) {
        await client.query('UPDATE exam_sets SET label = $2, position = $3 WHERE id = $1', [x.id, x.label, i]);
        ids.set(x.label.toLowerCase(), x.id);
      } else {
        const code = newSetCode(taken);
        taken.push(code);
        const r = await client.query('INSERT INTO exam_sets (exam_id, label, code, position) VALUES ($1, $2, $3, $4) RETURNING id', [examId, x.label, code, i]);
        ids.set(x.label.toLowerCase(), String(r.rows[0].id));
      }
    }
    return ids;
  }

  async function writeExam(client, examId, v) {
    let ids;
    if (v.sets) ids = await writeSets(client, examId, v.sets);
    else ids = new Map((await client.query('SELECT id, label FROM exam_sets WHERE exam_id = $1', [examId])).rows.map((r) => [r.label.toLowerCase(), String(r.id)]));
    if (!v.questions) return;
    for (const q of v.questions) {
      if (q.set && !ids.has(q.set.toLowerCase())) throw Object.assign(new Error(`A question belongs to set "${q.set}", which this exam does not have.`), { status: 400 });
    }
    await client.query('DELETE FROM exam_questions WHERE exam_id = $1', [examId]);
    for (const [i, q] of v.questions.entries()) {
      await client.query(
        'INSERT INTO exam_questions (exam_id, position, title, prompt, language, points, starter, tests, set_id, ignore_extra) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [examId, i + 1, q.title, q.prompt, q.language, q.points, q.starter, JSON.stringify(q.tests), q.set ? ids.get(q.set.toLowerCase()) : null, q.ignoreExtra]);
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

  /**
   * The classes to give an exam to: classIds (or a single classId), every one a class this teacher owns.
   * Resolves to { value: [ids] } or { error, status }.
   */
  async function ownClasses(body, teacherId) {
    const raw = body && Array.isArray(body.classIds) ? body.classIds : (body && body.classId !== undefined ? [body.classId] : null);
    if (!raw) return { status: 400, error: 'Pick a class, or none for an exam anyone can enter with a code.' };
    const ids = [...new Set(raw.map(String))];
    if (ids.length > 50 || !ids.every(isId)) return { status: 400, error: 'Pick a class, or none.' };
    if (ids.length === 0) return { value: [] };
    const { rows } = await db.query('SELECT id FROM classes WHERE id = ANY($1::bigint[]) AND teacher_id = $2', [ids, teacherId]);
    if (rows.length !== ids.length) return { status: 404, error: 'No such class.' };
    return { value: ids };
  }
  async function setClasses(client, examId, ids) {
    await client.query('DELETE FROM exam_classes WHERE exam_id = $1 AND NOT (class_id = ANY($2::bigint[]))', [examId, ids]);
    await client.query('INSERT INTO exam_classes (exam_id, class_id) SELECT $1, unnest($2::bigint[]) ON CONFLICT DO NOTHING', [examId, ids]);
    // The home class must stay one of them (none when the exam has no class).
    await client.query('UPDATE exams SET class_id = $2 WHERE id = $1 AND class_id IS DISTINCT FROM $2 AND (class_id IS NULL OR NOT (class_id = ANY($3::bigint[])))', [examId, ids[0] || null, ids]);
  }

  // What a teacher does to an exam, apart from the web request: these also serve Claude (lib/mcp.js).
  // Each resolves to { status, json }.
  const refuse = (status, error) => ({ status, json: { error } });
  const send = (res, r) => res.status(r.status).json(r.json);

  async function createExam(teacherId, input) {
    const cls = await ownClasses(input, teacherId);
    if (cls.error) return refuse(cls.status, cls.error);
    const c = cleanExam(input);
    if (c.error) return refuse(400, c.error);
    if (!c.value.questions) return refuse(400, 'Add at least one question.');
    c.value.sets = c.value.sets || [{ id: null, label: 'A' }];
    if (c.value.sets.length > 1 && !c.value.requireCode) return refuse(400, 'An exam with several sets needs entry codes, so that each student gets their own set.');
    if (cls.value.length === 0 && !c.value.requireCode) return refuse(400, 'An exam with no class needs entry codes: that is how students get in.');
    let id = null;
    for (let tries = 0; id === null && tries < 8; tries++) {
      try {
        id = await inTransaction(async (client) => {
          const { rows } = await client.query(
            `INSERT INTO exams (class_id, title, instructions, duration_min, opens_at, closes_at, show_scores, code, require_code, owner_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
            [cls.value[0] || null, c.value.title, c.value.instructions, c.value.durationMin, c.value.opensAt, c.value.closesAt, c.value.showScores, newExamCode(), Boolean(c.value.requireCode), teacherId]);
          await setClasses(client, rows[0].id, cls.value);
          await writeExam(client, rows[0].id, c.value);
          return rows[0].id;
        });
      } catch (err) {
        if (err.status === 400) return refuse(400, err.message);
        if (err.code !== '23505' || !/exams_code/.test(err.constraint || err.message)) throw err; // a code collision: draw another
      }
    }
    if (id === null) return refuse(500, 'Could not make an exam code. Try again.');
    return { status: 201, json: { exam: { id } } };
  }
  router.post('/', teachers, wrap(async (req, res) => send(res, await createExam(req.user.id, req.body))));

  async function examDetail(e) {
    const attempts = (await db.query('SELECT count(*)::int AS n FROM exam_attempts WHERE exam_id = $1', [e.id])).rows[0].n;
    return { status: 200, json: {
      exam: {
        id: e.id, code: e.code, classId: e.class_id, classIds: e.class_ids || [], className: e.class_name, title: e.title, instructions: e.instructions, durationMin: e.duration_min,
        opensAt: e.opens_at, closesAt: e.closes_at, published: e.published, showScores: e.show_scores, attempts,
        requireCode: e.require_code, entryOpen: Boolean(e.entry_open && (!e.entry_until || e.entry_until > new Date())), entryUntil: e.entry_until,
      },
      sets: await setsOf(e.id),
      questions: await questionsOf(e.id),
    } };
  }
  router.get('/:id', teachers, ownExam, wrap(async (req, res) => send(res.set('Cache-Control', 'no-store'), await examDetail(req.exam))));

  async function updateExam(exam, teacherId, input) {
    const c = cleanExam(input);
    if (c.error) return refuse(400, c.error);
    const v = c.value;
    if (v.questions || v.sets) {
      const n = (await db.query('SELECT count(*)::int AS n FROM exam_attempts WHERE exam_id = $1', [exam.id])).rows[0].n;
      if (n > 0) return refuse(409, 'Students have already started this exam, so its questions and sets can no longer change.');
    }
    const requireCode = v.requireCode === undefined ? Boolean(exam.require_code) : v.requireCode;
    const setCount = v.sets ? v.sets.length : (await db.query('SELECT count(*)::int AS n FROM exam_sets WHERE exam_id = $1', [exam.id])).rows[0].n;
    if (setCount > 1 && !requireCode) return refuse(400, 'An exam with several sets needs entry codes, so that each student gets their own set.');
    const classCount = input && (input.classIds !== undefined || input.classId !== undefined)
      ? (Array.isArray(input.classIds) ? new Set(input.classIds.map(String)).size : 1)
      : (exam.class_ids || []).length;
    if (classCount === 0 && !requireCode) return refuse(400, 'An exam with no class needs entry codes: that is how students get in.');
    let classIds = null;
    if (input && (input.classIds !== undefined || input.classId !== undefined)) {
      const cls = await ownClasses(input, teacherId);
      if (cls.error) return refuse(cls.status, cls.error);
      classIds = cls.value;
      // A class can be taken off only while none of its students (who are not also in a class that stays) has started.
      const { rows } = await db.query(
        `SELECT DISTINCT c.name FROM exam_attempts a
         JOIN class_members m ON m.user_id = a.user_id JOIN classes c ON c.id = m.class_id
         JOIN exam_classes x ON x.class_id = m.class_id AND x.exam_id = a.exam_id
         WHERE a.exam_id = $1 AND NOT (m.class_id = ANY($2::bigint[]))
           AND NOT EXISTS (SELECT 1 FROM class_members m2 WHERE m2.user_id = a.user_id AND m2.class_id = ANY($2::bigint[]))`,
        [exam.id, classIds]);
      if (rows.length) return refuse(409, `Students in ${rows.map((r) => r.name).join(', ')} have already started this exam, so that class cannot be taken off.`);
    }
    try {
      await inTransaction(async (client) => {
        if (classIds) await setClasses(client, exam.id, classIds);
        await client.query(
          'UPDATE exams SET title = $2, instructions = $3, duration_min = $4, opens_at = $5, closes_at = $6, show_scores = $7, require_code = $8 WHERE id = $1',
          [exam.id, v.title, v.instructions, v.durationMin, v.opensAt, v.closesAt, v.showScores, requireCode]);
        if (v.questions || v.sets) await writeExam(client, exam.id, v);
      });
    } catch (err) {
      if (err.status === 400) return refuse(400, err.message);
      throw err;
    }
    return { status: 200, json: { ok: true } };
  }
  router.put('/:id', teachers, ownExam, wrap(async (req, res) => send(res, await updateExam(req.exam, req.user.id, req.body))));

  async function publishExam(exam, input) {
    const published = Boolean(input && input.published);
    if (published) {
      const n = (await db.query('SELECT count(*)::int AS n FROM exam_questions WHERE exam_id = $1', [exam.id])).rows[0].n;
      if (n === 0) return refuse(400, 'Add a question first.');
    }
    await db.query('UPDATE exams SET published = $2 WHERE id = $1', [exam.id, published]);
    return { status: 200, json: { ok: true, published } };
  }
  router.post('/:id/publish', teachers, ownExam, wrap(async (req, res) => send(res, await publishExam(req.exam, req.body))));

  router.delete('/:id', teachers, ownExam, wrap(async (req, res) => {
    await db.query('DELETE FROM exams WHERE id = $1', [req.exam.id]);
    res.json({ ok: true });
  }));


  // ---- Teacher: entry switch, set codes, and the PDF of each set's printed paper ----

  /** Is this code in use by another exam whose entry is open right now? (Only those can clash: a code just has to pick one exam.) */
  const codeClash = async (code, examId) => (await db.query(
    `SELECT 1 FROM exam_sets s JOIN exams e ON e.id = s.exam_id WHERE s.code = $1 AND e.id <> $2 AND ${ENTRY_LIVE} LIMIT 1`, [code, examId])).rowCount > 0;

  /** Give the exam's sets codes that differ from each other and from every exam open for entry. Resolves to the sets. */
  async function freshCodes(examId, onlySetId) {
    const sets = await setsOf(examId);
    const used = sets.map((x) => x.code);
    for (const x of sets) {
      if (onlySetId && String(x.id) !== String(onlySetId)) continue;
      let code = x.code;
      if (onlySetId) { used.splice(used.indexOf(x.code), 1); code = newSetCode(used); } // asked for a new one
      for (let i = 0; i < 50 && (await codeClash(code, examId)); i++) code = newSetCode(used);
      if (code !== x.code) { await db.query('UPDATE exam_sets SET code = $2 WHERE id = $1', [x.id, code]); x.code = code; }
      used.push(code);
    }
    return sets;
  }

  /** Open entry (for N minutes, then it closes by itself) or close it. Nobody can enter with a code while it is closed. */
  async function setEntry(e, input) {
    if (!(input && input.open)) {
      await db.query('UPDATE exams SET entry_open = false, entry_until = NULL WHERE id = $1', [e.id]);
      return { status: 200, json: { ok: true, entryOpen: false } };
    }
    if (!e.require_code) return refuse(400, 'This exam does not use entry codes. Turn them on in the exam settings first.');
    if (!e.published) return refuse(400, 'Publish the exam first.');
    const minutes = input.minutes === undefined ? 15 : Number(input.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return refuse(400, 'Keep entry open for 1 to 240 minutes.');
    const sets = await freshCodes(e.id);
    const { rows } = await db.query("UPDATE exams SET entry_open = true, entry_until = now() + make_interval(mins => $2) WHERE id = $1 RETURNING entry_until", [e.id, minutes]);
    return { status: 200, json: { ok: true, entryOpen: true, entryUntil: rows[0].entry_until, sets: sets.map(({ id, label, code }) => ({ id, label, code })) } };
  }
  router.post('/:id/entry', teachers, ownExam, wrap(async (req, res) => send(res, await setEntry(req.exam, req.body))));

  router.post('/:id/sets/:sid/code', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.sid)) return res.status(400).json({ error: 'Bad set id.' });
    if (!(await setsOf(req.exam.id)).some((x) => String(x.id) === req.params.sid)) return res.status(404).json({ error: 'No such set.' });
    const sets = await freshCodes(req.exam.id, req.params.sid);
    res.json({ ok: true, code: sets.find((x) => String(x.id) === req.params.sid).code });
  }));

  const sendPdf = (res, name, buf) => {
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${String(name || 'paper.pdf').replace(/[^\w. -]+/g, '_')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "frame-ancestors 'self'", // the exam page shows it in a frame; nothing else may
    });
    res.send(buf);
  };

  router.put('/:id/sets/:sid/pdf', teachers, ownExam, express.raw({ type: 'application/pdf', limit: MAX_PDF }), wrap(async (req, res) => {
    if (!isId(req.params.sid)) return res.status(400).json({ error: 'Bad set id.' });
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) return res.status(415).json({ error: 'Send a PDF file.' });
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return res.status(400).json({ error: 'That file is not a PDF.' });
    let name = 'paper.pdf';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')).replace(/[\u0000-\u001f<>"\\/]/g, '').trim().slice(0, 100) || name; } catch { /* keep the default */ }
    const r = await db.query('UPDATE exam_sets SET pdf_name = $3, pdf = $4 WHERE id = $1 AND exam_id = $2 RETURNING id', [req.params.sid, req.exam.id, name, buf]);
    if (!r.rowCount) return res.status(404).json({ error: 'No such set.' });
    res.json({ ok: true, pdfName: name, size: buf.length });
  }));

  router.delete('/:id/sets/:sid/pdf', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.sid)) return res.status(400).json({ error: 'Bad set id.' });
    const r = await db.query('UPDATE exam_sets SET pdf_name = NULL, pdf = NULL WHERE id = $1 AND exam_id = $2 RETURNING id', [req.params.sid, req.exam.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'No such set.' });
    res.json({ ok: true });
  }));

  router.get('/:id/sets/:sid/pdf', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.sid)) return res.status(400).json({ error: 'Bad set id.' });
    const r = (await db.query('SELECT pdf_name, pdf FROM exam_sets WHERE id = $1 AND exam_id = $2 AND pdf IS NOT NULL', [req.params.sid, req.exam.id])).rows[0];
    if (!r) return res.status(404).json({ error: 'That set has no PDF.' });
    sendPdf(res, r.pdf_name, r.pdf);
  }));

  /** Let a guest back in: they lost their browser's sign-in, and the next entry with their ID and name takes the sitting over. */
  router.post('/:id/attempts/:uid/reentry', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad student id.' });
    const r = await db.query(
      'UPDATE exam_attempts a SET reentry = true FROM users u WHERE a.exam_id = $1 AND a.user_id = $2 AND u.id = a.user_id AND u.guest RETURNING a.id', [req.exam.id, req.params.uid]);
    if (!r.rowCount) return res.status(404).json({ error: 'Only a guest who has started can be let back in this way. A student with an account just logs in again.' });
    res.json({ ok: true });
  }));

  // ---- Student: sit the exam ----

  /** Everything a student's page needs: the questions (hidden tests withheld), their saved answers, the deadline. */
  async function paperFor(e, a, userId) {
    const qs = await questionsOf(e.id, a.set_id);
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    const user = (await db.query('SELECT id, student_id, username FROM users WHERE id = $1', [userId])).rows[0] || { id: userId };
    const sets = await setsOf(e.id);
    const mySet = sets.find((x) => String(x.id) === String(a.set_id)) || null;
    return {
      folder: examFolder(e.code, user),
      set: mySet && sets.length > 1 ? mySet.label : null, // shown to the student only when the exam has more than one
      hasPdf: Boolean(mySet && mySet.pdfName),
      exam: { id: e.id, classId: e.my_class_id || e.class_id, title: e.title, instructions: e.instructions, className: e.class_name, durationMin: e.duration_min },
      deadlineAt: a.deadline_at,
      serverNow: now,
      questions: qs.map((q) => ({
        id: q.id, title: q.title, prompt: q.prompt, language: q.language, points: q.points, starter: q.starter,
        examples: q.tests.filter((t) => !t.hidden).map(({ input, expected }) => ({ input, expected })),
        hiddenTests: q.tests.filter((t) => t.hidden).length,
      })),
      answers: a.answers,
      // The last submission (it counts), so the page can tell the student when they have changed something since.
      submittedAt: a.submitted_at,
      submissionCount: a.submissions.length,
      submitted: a.submitted_at && !a.auto_submitted ? a.final_answers : null,
    };
  }

  /**
   * Begin a sitting for `userId` in `set`: the server fixes the deadline. Resolves to { attempt } or { error, status }.
   * The exam's opening and closing times are checked here, for both ways in (Start, and typing a code).
   */
  async function createAttempt(e, set, userId, req) {
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    if (e.opens_at && now < e.opens_at) return { status: 403, error: 'This exam has not opened yet.' };
    if (e.closes_at && now >= e.closes_at) return { status: 403, error: 'This exam is closed.' };
    // LEAST ignores a missing closing time, so the sitting ends at the time limit or the closing time, whichever is first.
    let a = (await db.query(
      `INSERT INTO exam_attempts (exam_id, user_id, deadline_at, start_ip, start_device, set_id)
       VALUES ($1, $2, LEAST(now() + make_interval(mins => $3), $4::timestamptz), $5, $6, $7)
       ON CONFLICT (exam_id, user_id) DO NOTHING RETURNING *`, [e.id, userId, e.duration_min, e.closes_at, requestIp(req, trustProxy), deviceLabel(req), set ? set.id : null])).rows[0];
    if (!a) a = (await db.query('SELECT * FROM exam_attempts WHERE exam_id = $1 AND user_id = $2', [e.id, userId])).rows[0];
    return { attempt: a };
  }

  router.get('/:id/paper.pdf', students, sitExam, openAttempt, wrap(async (req, res) => {
    const r = (await db.query('SELECT pdf_name, pdf FROM exam_sets WHERE id = $1 AND pdf IS NOT NULL', [req.attempt.set_id])).rows[0];
    if (!r) return res.status(404).json({ error: 'There is no PDF for this paper.' });
    sendPdf(res, r.pdf_name, r.pdf);
  }));

  // Starting is also how a student comes back to a sitting in progress: the clock never restarts. An exam with entry
  // codes is entered with the code instead (POST /enter), which begins the sitting; Start then only returns to it.
  router.post('/:id/start', students, sitExam, wrap(async (req, res) => {
    const e = req.exam;
    await expireDue();
    let a = await attemptOf(e.id, req.user.id);
    if (a && a.closed) return res.status(409).json({ error: 'The time is up. Your last submission counts.', submitted: true });
    if (!a) {
      if (e.require_code) return res.status(403).json({ code: 'code', error: 'Enter the exam code to start.' });
      const set = (await db.query('SELECT id FROM exam_sets WHERE exam_id = $1 ORDER BY position, id LIMIT 1', [e.id])).rows[0] || null;
      const made = await createAttempt(e, set, req.user.id, req);
      if (made.error) return res.status(made.status).json({ error: made.error });
      a = made.attempt;
    }
    // coming back from another network or device shows up in the lists
    const ip = requestIp(req, trustProxy);
    const device = deviceLabel(req);
    await noteSeen(a.id, ip, device, req.headers['user-agent']);
    // The newest device takes the sitting over, and the earlier one is refused from now on. Moving to a different device
    // or network is written to the sitting's log (and flagged); signing in again in the same place is not.
    if (a.session_hash !== req.user.session_hash) {
      const moved = a.session_hash && (a.session_device !== device || a.session_ip !== ip);
      await db.query(
        `UPDATE exam_attempts SET session_hash = $2, session_device = $3, session_ip = $4${moved ? ', events = events || $5::jsonb' : ''} WHERE id = $1`,
        [a.id, req.user.session_hash, device, ip, ...(moved ? [JSON.stringify([{ type: 'moved', at: new Date().toISOString(), device, ip, from: a.session_device || null }])] : [])]);
    }
    res.set('Cache-Control', 'no-store');
    res.json(await paperFor(e, a, req.user.id));
  }));

  async function cleanAnswers(examId, answers, setId) {
    if (answers === undefined) return { value: {} };
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return { error: 'answers must be an object.' };
    const ids = new Set((await db.query('SELECT id FROM exam_questions WHERE exam_id = $1 AND ($2::bigint IS NULL OR set_id IS NULL OR set_id = $2)', [examId, setId || null])).rows.map((r) => String(r.id)));
    const out = {};
    for (const [qid, code] of Object.entries(answers)) {
      if (!ids.has(qid)) return { error: 'That question is not part of this exam.' };
      if (typeof code !== 'string') return { error: 'An answer must be text.' };
      if (Buffer.byteLength(code, 'utf8') > MAX_CODE) return { error: 'An answer can be at most 64 KB.' };
      out[qid] = code;
    }
    return { value: out };
  }

  // The page asks every few seconds, so extra time from the teacher shows up even while the student is not typing.
  router.get('/:id/attempt', students, sitExam, openAttempt, wrap(async (req, res) => {
    const now = (await db.query('SELECT now() AS now')).rows[0].now;
    res.set('Cache-Control', 'no-store');
    res.json({ deadlineAt: req.attempt.deadline_at, serverNow: now });
  }));

  router.put('/:id/attempt', students, sitExam, openAttempt, wrap(async (req, res) => {
    const c = await cleanAnswers(req.exam.id, req.body && req.body.answers, req.attempt.set_id);
    if (c.error) return res.status(400).json({ error: c.error });
    await db.query('UPDATE exam_attempts SET answers = answers || $2::jsonb WHERE id = $1', [req.attempt.id, JSON.stringify(c.value)]);
    await snapshot(req.attempt.id, c.value);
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
    const q = (await db.query('SELECT id, language, points, tests, ignore_extra AS "ignoreExtra" FROM exam_questions WHERE id = $1 AND exam_id = $2 AND ($3::bigint IS NULL OR set_id IS NULL OR set_id = $3)', [questionId, req.exam.id, req.attempt.set_id])).rows[0];
    if (!q) return res.status(404).json({ error: 'No such question.' });
    const visible = q.tests.filter((t) => !t.hidden);
    if (visible.length === 0) return res.json({ passed: 0, total: 0, results: [] });
    if (!(await runner.available())) return res.status(503).json({ error: 'The code runner is not available.' });
    const g = await gradeQuestion(runner, q, code, { tests: visible });
    // Kept in the sitting's log next to the compiles and submissions: when they checked, which question, how it went.
    await db.query('UPDATE exam_attempts SET events = events || $2::jsonb WHERE id = $1 AND jsonb_array_length(events) < $3',
      [req.attempt.id, JSON.stringify([{ type: 'check', q: String(q.id), passed: g.passed, total: g.total, at: new Date().toISOString() }]), MAX_EVENTS]);
    res.json({
      passed: g.passed, total: g.total, compile: g.compile,
      results: g.results.map(({ ok, status, input, expected, got }) => ({ ok, status, input, expected, got })),
    });
  }));

  // Submitting does not end the sitting: until the time is up the student may change their answers and submit again.
  // Every submission is kept for the teacher; the last one is the one that counts and is marked.
  router.post('/:id/attempt/submit', students, sitExam, openAttempt, wrap(async (req, res) => {
    const a = req.attempt;
    // The page submits by itself when the clock reaches zero. If the student had already submitted, that submission stands.
    if (req.body && req.body.auto === true && a.submitted_at && !a.auto_submitted) {
      return res.json({ ok: true, kept: true, submittedAt: a.submitted_at, count: a.submissions.length });
    }
    if (a.submissions.length >= MAX_SUBMISSIONS) {
      return res.status(409).json({ error: `You can submit at most ${MAX_SUBMISSIONS} times. Your last submission counts.`, limit: true });
    }
    if (!submitLimiter.take(`submit:${req.user.id}`)) return res.status(429).json({ error: 'Wait a few seconds before submitting again.' });
    const c = await cleanAnswers(req.exam.id, req.body && req.body.answers, a.set_id);
    if (c.error) return res.status(400).json({ error: c.error });
    const auto = Boolean(req.body && req.body.auto === true);
    const { rows } = await db.query(
      `UPDATE exam_attempts SET answers = answers || $2::jsonb, final_answers = answers || $2::jsonb, submitted_at = now(),
         auto_submitted = $4, grading = 'pending', submit_ip = $3, submit_device = $5,
         submissions = submissions || jsonb_build_array(jsonb_build_object('at', now(), 'ip', $3::text, 'device', $5::text, 'auto', $4::boolean, 'answers', answers || $2::jsonb))
       WHERE id = $1 RETURNING id, submitted_at, jsonb_array_length(submissions) AS count`,
      [a.id, JSON.stringify(c.value), req.clientIp, auto, req.device]);
    queueGrade(rows[0].id);
    await snapshot(a.id, c.value, true);
    if (!auto) activity.record(req.user.id, 'submit');
    res.json({ ok: true, submittedAt: rows[0].submitted_at, count: rows[0].count, deadlineAt: a.deadline_at });
  }));

  // ---- Teacher: results ----

  /**
   * How long each student worked: from their start to the last change in their code that was submitted, in seconds,
   * read from the saved copies of their answers (to within SNAP_EVERY_MS). -> Map user id -> seconds
   * A copy made by pressing Submit (or by time running out) holds a change made just after the copy before it, not at
   * that moment: any later save would have made its own copy. Untouched starter code is not a change.
   */
  async function timesTaken(examId) {
    const { rows } = await db.query(
      `WITH c AS (
         SELECT s.attempt_id, s.at, lag(s.at) OVER w AS prev_at,
                replace(s.code, E'\\r\\n', E'\\n') AS code, replace(COALESCE(lag(s.code) OVER w, q.starter), E'\\r\\n', E'\\n') AS before
         FROM exam_snapshots s JOIN exam_attempts a ON a.id = s.attempt_id JOIN exam_questions q ON q.id = s.question_id
         WHERE a.exam_id = $1
         WINDOW w AS (PARTITION BY s.attempt_id, s.question_id ORDER BY s.at, s.id))
       SELECT a.user_id, extract(epoch FROM max(
                CASE WHEN c.at - c.prev_at > make_interval(secs => $2)
                      AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.submissions) x WHERE abs(extract(epoch FROM c.at - (x->>'at')::timestamptz)) < 2)
                     THEN c.prev_at ELSE c.at END) - a.started_at) AS seconds
       FROM c JOIN exam_attempts a ON a.id = c.attempt_id
       WHERE c.code IS DISTINCT FROM c.before AND c.at <= a.submitted_at + interval '2 seconds'
       GROUP BY a.user_id, a.started_at`, [examId, (SNAP_EVERY_MS + 2000) / 1000]);
    return new Map(rows.map((r) => [String(r.user_id), Math.max(0, Math.round(Number(r.seconds)))]));
  }

  async function examResults(e) {
    await expireDue();
    const questions = await questionsOf(e.id);
    const { rows } = await db.query(
      `SELECT u.id, u.username, u.email, u.full_name AS "fullName", u.student_id AS "studentId", u.guest, u.section,
              (SELECT string_agg(c.name, ', ' ORDER BY c.name) FROM class_members m JOIN exam_classes x ON x.class_id = m.class_id AND x.exam_id = $1
               JOIN classes c ON c.id = m.class_id WHERE m.user_id = u.id) AS "className",
              a.set_id AS "setId", st.label AS "setLabel", a.reentry,
              a.started_at AS "startedAt", a.deadline_at AS "deadlineAt", a.submitted_at AS "submittedAt", a.auto_submitted AS "autoSubmitted",
              a.grading, a.grades, a.adjust, a.events, a.start_ip AS "startIp", a.submit_ip AS "submitIp", a.ips, a.start_device AS "startDevice", a.submit_device AS "submitDevice", a.devices,
              a.deadline_at > now() AS "open", COALESCE(jsonb_array_length(a.submissions), 0) AS "submissionCount"
       FROM users u LEFT JOIN exam_attempts a ON a.exam_id = $1 AND a.user_id = u.id LEFT JOIN exam_sets st ON st.id = a.set_id
       WHERE u.id IN (SELECT m.user_id FROM class_members m JOIN exam_classes x ON x.class_id = m.class_id WHERE x.exam_id = $1)
          OR u.id IN (SELECT a2.user_id FROM exam_attempts a2 WHERE a2.exam_id = $1)
       ORDER BY lower(COALESCE(u.full_name, u.username, u.email))`, [e.id]);
    // Each student is marked out of their own set's questions; the table's columns are all of them.
    const mine = (s) => questions.filter((q) => !s.setId || !q.setId || String(q.setId) === String(s.setId));
    const outOf = (qs) => qs.reduce((n, q) => n + q.points, 0);
    const sets = await setsOf(e.id);
    const totalPoints = Math.max(0, ...(sets.length ? sets : [{ id: null }]).map((x) => outOf(questions.filter((q) => !x.id || !q.setId || String(q.setId) === String(x.id)))));
    const flags = await examFlags(e.id, questions);
    const taken = await timesTaken(e.id);
    const roster = rows.map((s) => {
      const f = flags.get(String(s.id)) || [];
      const state = s.submittedAt ? 'submitted' : (s.startedAt ? 'in_progress' : 'not_started');
      const marked = state === 'submitted' && s.grading === 'done';
      return {
        id: s.id, username: s.username, email: s.email, fullName: s.fullName, studentId: s.studentId, className: s.className,
        guest: Boolean(s.guest), section: s.section || null, set: sets.length > 1 ? s.setLabel || null : null, outOf: outOf(mine(s)), reentry: Boolean(s.reentry),
        state, startedAt: s.startedAt, deadlineAt: s.deadlineAt, submittedAt: s.submittedAt, autoSubmitted: Boolean(s.autoSubmitted), grading: s.grading || 'none',
        open: Boolean(s.open), submissionCount: s.submissionCount,
        timeTakenSec: state === 'submitted' ? taken.get(String(s.id)) ?? null : null,
        points: Object.fromEntries(mine(s).map((q) => [q.id, state === 'submitted' ? pointsOf(String(q.id), s.grades, s.adjust) : null])),
        total: marked || (s.adjust && Object.keys(s.adjust).length) ? sumPoints(mine(s), s.grades, s.adjust) : null,
        ...summariseEvents(s.events),
        ...ipSummary(s),
        ...deviceSummary(s),
        flagLevel: topLevel(f), flagCount: f.length, flags: f.slice(0, 6).map((x) => ({ level: x.level, code: x.code, text: x.text })),
      };
    });
    return { status: 200, json: {
      exam: { id: e.id, title: e.title, className: e.class_name, classCount: (e.class_ids || []).length, published: e.published, durationMin: e.duration_min, totalPoints },
      questions: questions.map((q) => ({ id: q.id, title: q.title, points: q.points, set: sets.length > 1 ? q.set || null : null })),
      sets: sets.map(({ id, label }) => ({ id, label })),
      students: roster,
    } };
  }
  router.get('/:id/results', teachers, ownExam, wrap(async (req, res) => send(res.set('Cache-Control', 'no-store'), await examResults(req.exam))));

  /** One student's sitting: their code, the test results, the page's reports. */
  async function examSitting(exam, uid) {
    if (!isId(uid)) return refuse(400, 'Bad student id.');
    await expireDue();
    const { rows } = await db.query(
      `SELECT u.id, u.username, u.email, u.full_name AS "fullName", u.student_id AS "studentId", u.guest, u.section, a.set_id AS "setId", a.reentry,
              (SELECT label FROM exam_sets WHERE id = a.set_id) AS "setLabel",
              a.started_at AS "startedAt", a.deadline_at AS "deadlineAt", a.submitted_at AS "submittedAt", a.auto_submitted AS "autoSubmitted",
              a.grading, a.grades, a.adjust, a.events, a.start_ip AS "startIp", a.submit_ip AS "submitIp", a.ips, a.start_device AS "startDevice", a.submit_device AS "submitDevice", a.devices,
              a.deadline_at > now() AS "open",
              -- the answers that count: the last submission, or the saved work while nothing was submitted yet
              CASE WHEN a.submitted_at IS NOT NULL THEN a.final_answers ELSE a.answers END AS answers, a.submissions
       FROM exam_attempts a JOIN users u ON u.id = a.user_id WHERE a.exam_id = $1 AND a.user_id = $2`, [exam.id, uid]);
    if (!rows[0]) return refuse(404, 'That student has not started this exam.');
    const { answers, grades, adjust, events, submissions, ...rest } = rows[0];
    const allQuestions = await questionsOf(exam.id);
    const questions = await questionsOf(exam.id, rest.setId); // this student's paper
    const flags = (await examFlags(exam.id, allQuestions)).get(String(uid)) || [];
    return { status: 200, json: {
      student: rest, answers, grades, adjust, events, submissions, summary: summariseEvents(events), flags,
      total: sumPoints(questions, grades, adjust), totalPoints: questions.reduce((n, q) => n + q.points, 0),
      exam: { id: exam.id, code: exam.code, title: exam.title, className: exam.class_name },
      hasSets: (await setsOf(exam.id)).length > 1,
      folder: examFolder(exam.code, { id: rest.id, student_id: rest.studentId, username: rest.username }),
      questions,
    } };
  }
  router.get('/:id/attempts/:uid', teachers, ownExam, wrap(async (req, res) => send(res.set('Cache-Control', 'no-store'), await examSitting(req.exam, req.params.uid))));

  /** How each answer was written: every snapshot, in time order, for the replay. */
  router.get('/:id/attempts/:uid/history', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad student id.' });
    const a = (await db.query('SELECT id, started_at FROM exam_attempts WHERE exam_id = $1 AND user_id = $2', [req.exam.id, req.params.uid])).rows[0];
    if (!a) return res.status(404).json({ error: 'That student has not started this exam.' });
    const { rows } = await db.query('SELECT question_id AS "questionId", at, code FROM exam_snapshots WHERE attempt_id = $1 ORDER BY at, id', [a.id]);
    res.set('Cache-Control', 'no-store');
    res.json({ startedAt: a.started_at, snapshots: rows });
  }));

  // ---- Teacher: answers that look alike (a hint to look closer, never proof) ----

  const answeredBy = async (examId) => (await db.query(
    `SELECT u.id, u.username, u.email, u.full_name AS "fullName", u.student_id AS "studentId",
            CASE WHEN a.submitted_at IS NOT NULL THEN a.final_answers ELSE a.answers END AS answers
     FROM exam_attempts a JOIN users u ON u.id = a.user_id WHERE a.exam_id = $1`, [examId])).rows;
  const hasAnswer = (r, qid) => r.answers && typeof r.answers[qid] === 'string' && r.answers[qid].trim() !== '';

  router.get('/:id/similarity', teachers, ownExam, wrap(async (req, res) => {
    const questions = await questionsOf(req.exam.id);
    const rows = await answeredBy(req.exam.id);
    const students = Object.fromEntries(rows.map(({ answers, ...u }) => [String(u.id), u]));
    res.set('Cache-Control', 'no-store');
    res.json({
      students,
      questions: questions.map((q) => {
        const answers = rows.filter((r) => hasAnswer(r, q.id)).map((r) => ({ key: String(r.id), code: r.answers[q.id] }));
        return { id: q.id, title: q.title, answers: answers.length, pairs: comparePairs(answers, q.starter).slice(0, 50) };
      }),
    });
  }));

  /** Two students' answers to one question side by side, with the lines they share. */
  router.get('/:id/similarity/:qid/:a/:b', teachers, ownExam, wrap(async (req, res) => {
    const { qid, a, b } = req.params;
    if (![qid, a, b].every(isId)) return res.status(400).json({ error: 'Bad id.' });
    const q = (await questionsOf(req.exam.id)).find((x) => String(x.id) === qid);
    if (!q) return res.status(404).json({ error: 'No such question.' });
    const rows = (await answeredBy(req.exam.id)).filter((r) => String(r.id) === a || String(r.id) === b);
    const ra = rows.find((r) => String(r.id) === a);
    const rb = rows.find((r) => String(r.id) === b);
    if (!ra || !rb || !hasAnswer(ra, q.id) || !hasAnswer(rb, q.id)) return res.status(404).json({ error: 'One of them has no answer to this question.' });
    const lines = sharedLines(ra.answers[q.id], rb.answers[q.id], q.starter);
    const strip = ({ answers, ...u }) => u;
    res.set('Cache-Control', 'no-store');
    res.json({
      question: { id: q.id, title: q.title },
      a: { student: strip(ra), code: ra.answers[q.id], lines: lines.a },
      b: { student: strip(rb), code: rb.answers[q.id], lines: lines.b },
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

  /**
   * Give a student more time. Time left: the minutes are added to it (their page picks up the new deadline within
   * seconds). Time up: the sitting opens again for that many minutes, with their answers kept. Either way it may run
   * past the exam's closing time.
   */
  router.post('/:id/attempts/:uid/reopen', teachers, ownExam, wrap(async (req, res) => {
    if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad student id.' });
    const minutes = Number(req.body && req.body.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return res.status(400).json({ error: 'Give 1 to 240 minutes.' });
    const { rows } = await db.query(
      `UPDATE exam_attempts SET
         deadline_at = CASE WHEN deadline_at > now() THEN deadline_at ELSE now() END + make_interval(mins => $3),
         -- A submission the server made when the time ran out is set aside, so the new time ends the same way.
         -- A submission the student made stays and keeps counting unless they submit again.
         submitted_at = CASE WHEN auto_submitted THEN NULL ELSE submitted_at END,
         submit_ip = CASE WHEN auto_submitted THEN NULL ELSE submit_ip END,
         submit_device = CASE WHEN auto_submitted THEN NULL ELSE submit_device END,
         grading = CASE WHEN auto_submitted THEN 'none' ELSE grading END,
         auto_submitted = false
       WHERE exam_id = $1 AND user_id = $2 RETURNING id, deadline_at`, [req.exam.id, req.params.uid, minutes]);
    if (!rows[0]) return res.status(404).json({ error: 'That student has not started this exam.' });
    res.json({ ok: true, deadlineAt: rows[0].deadline_at });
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

module.exports = { createExamsRouter, examFolder, cleanExam, summariseEvents, pointsOf, requestIp, ipSummary, deviceOf, deviceSummary };
