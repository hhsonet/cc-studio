'use strict';

// Activity: a count per person per day of what they did in cc-studio, for the GitHub-style "contributions" grid on
// the Profile and Home pages. What counts as one contribution:
//   run     compiling and running a program (the Compile button)
//   edit    a stretch of editing that got saved (at most one per EDIT_GAP_MS: typing all afternoon is not 500 points)
//   push    a push to GitHub
//   submit  submitting an exam (the time-up submit by the server does not count)
//   start   copying an assignment's starter code into your files
// Days are counted in ACTIVITY_TZ (Bangladesh time by default), so "today" matches the students' clocks.

const express = require('express');
const { createGuards, csrfGuard } = require('./auth');

const KINDS = { run: 'runs', edit: 'edits', push: 'pushes', submit: 'submits', start: 'starts' }; // kind -> column
const EDIT_GAP_MS = 10 * 60 * 1000;
const WEEKS = 15; // the grid shows this week and the 14 before it (Sunday to Saturday columns)
const STRIP_DAYS = 84; // 12 weeks: the small strip next to each student on the roster
const TZ_RE = /^[A-Za-z_]+(?:\/[A-Za-z_+-]+){0,2}$/;
const isId = (v) => /^\d+$/.test(String(v));

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (dayStr, n) => { const d = new Date(`${dayStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

/** Current and longest run of consecutive active days, given the active days (YYYY-MM-DD) and today. */
function streaks(activeDays, today) {
  const set = new Set(activeDays);
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of [...set].sort()) {
    run = prev && addDays(prev, 1) === d ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }
  // The current streak may end today or yesterday (today is not over yet).
  let current = 0;
  let d = set.has(today) ? today : addDays(today, -1);
  while (set.has(d)) { current += 1; d = addDays(d, -1); }
  return { current, longest };
}

/**
 * createActivity({ db }): record(userId, kind) adds one to today's count (never throws, never waits for the caller),
 * edited(userId) records an edit at most once per EDIT_GAP_MS, and router() serves GET /api/activity.
 */
function createActivity({ db, logger = console, timeZone = process.env.ACTIVITY_TZ || 'Asia/Dhaka' }) {
  const tz = TZ_RE.test(timeZone) ? timeZone : 'Asia/Dhaka';
  const lastEdit = new Map(); // user id -> time of the last edit counted

  async function add(userId, kind) {
    const col = KINDS[kind];
    if (!col || !userId) return;
    await db.query(
      `INSERT INTO activity_days (user_id, day, ${col}) VALUES ($1, (now() AT TIME ZONE $2)::date, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET ${col} = activity_days.${col} + 1`, [userId, tz]);
  }
  function record(userId, kind) {
    add(userId, kind).catch((err) => logger.error('Activity not recorded:', err.message));
  }
  function edited(userId) {
    const now = Date.now();
    const key = String(userId);
    if (now - (lastEdit.get(key) || 0) < EDIT_GAP_MS) return;
    lastEdit.set(key, now);
    if (lastEdit.size > 20000) for (const [k, t] of lastEdit) if (now - t > EDIT_GAP_MS) lastEdit.delete(k);
    record(userId, 'edit');
  }

  const todayIn = async () => (await db.query('SELECT to_char((now() AT TIME ZONE $1)::date, \'YYYY-MM-DD\') AS d', [tz])).rows[0].d;

  /** The last WEEKS weeks for one person: one entry per active day, plus totals and streaks (within those weeks). */
  async function summary(userId) {
    const today = await todayIn();
    const from = addDays(today, -((WEEKS - 1) * 7) - new Date(`${today}T00:00:00Z`).getUTCDay()); // a Sunday
    const { rows } = await db.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, runs, edits, pushes, submits, starts
       FROM activity_days WHERE user_id = $1 AND day >= $2::date ORDER BY day`, [userId, from]);
    const days = rows.map((r) => ({ ...r, count: r.runs + r.edits + r.pushes + r.submits + r.starts })).filter((r) => r.count > 0);
    const totals = { runs: 0, edits: 0, pushes: 0, submits: 0, starts: 0 };
    for (const r of days) for (const k of Object.keys(totals)) totals[k] += r[k];
    return {
      today, from, weeks: WEEKS, timeZone: tz, days,
      total: days.reduce((n, r) => n + r.count, 0),
      activeDays: days.length,
      totals,
      streak: streaks(days.map((r) => r.day), today),
    };
  }

  /**
   * May `viewer` see `userId`'s grid? Themselves, the super admin (anyone), or a teacher who has them in one of
   * their classes. Students never see each other's.
   */
  async function canSee(viewer, userId) {
    if (String(viewer.id) === String(userId) || viewer.role === 'superadmin') return true;
    if (viewer.role !== 'teacher') return false;
    const { rowCount } = await db.query(
      'SELECT 1 FROM class_members m JOIN classes c ON c.id = m.class_id WHERE c.teacher_id = $1 AND m.user_id = $2 LIMIT 1', [viewer.id, userId]);
    return rowCount > 0;
  }

  /** The last STRIP_DAYS days of every student in a class (counts only), for the roster. */
  async function classStrips(classId) {
    const today = await todayIn();
    const from = addDays(today, -(STRIP_DAYS - 1));
    const { rows } = await db.query(
      `SELECT m.user_id::text AS id, to_char(a.day, 'YYYY-MM-DD') AS day, a.runs + a.edits + a.pushes + a.submits + a.starts AS count
       FROM class_members m JOIN activity_days a ON a.user_id = m.user_id AND a.day >= $2::date
       WHERE m.class_id = $1 ORDER BY a.day`, [classId, from]);
    const last = (await db.query(
      `SELECT m.user_id::text AS id, to_char(max(a.day), 'YYYY-MM-DD') AS day
       FROM class_members m JOIN activity_days a ON a.user_id = m.user_id WHERE m.class_id = $1 GROUP BY m.user_id`, [classId])).rows;
    const students = {};
    const of = (id) => (students[id] = students[id] || { days: [], activeDays: 0, lastActive: null });
    for (const r of rows) if (r.count > 0) { of(r.id).days.push({ day: r.day, count: r.count }); of(r.id).activeDays += 1; }
    for (const r of last) of(r.id).lastActive = r.day;
    return { today, from, days: STRIP_DAYS, students };
  }

  function router() {
    const r = express.Router();
    const { wrap, requireUser } = createGuards(db);
    r.use(csrfGuard);
    r.get('/', requireUser, wrap(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await summary(req.user.id));
    }));
    // The roster's strips: the class's teacher (or the super admin) only.
    r.get('/class/:cid', requireUser, wrap(async (req, res) => {
      if (!isId(req.params.cid)) return res.status(400).json({ error: 'Bad class id.' });
      const { rows } = await db.query('SELECT teacher_id FROM classes WHERE id = $1', [req.params.cid]);
      if (!rows[0] || (String(rows[0].teacher_id) !== String(req.user.id) && req.user.role !== 'superadmin')) return res.status(404).json({ error: 'No such class.' });
      res.set('Cache-Control', 'no-store');
      res.json(await classStrips(req.params.cid));
    }));
    // Someone else's full grid. The same answer for "no such user" and "not yours to see".
    r.get('/:uid', requireUser, wrap(async (req, res) => {
      if (!isId(req.params.uid)) return res.status(400).json({ error: 'Bad user id.' });
      const { rows } = await db.query('SELECT id, full_name AS "fullName", username, email FROM users WHERE id = $1', [req.params.uid]);
      if (!rows[0] || !(await canSee(req.user, req.params.uid))) return res.status(404).json({ error: 'No such user.' });
      const u = rows[0];
      res.set('Cache-Control', 'no-store');
      res.json({ ...(await summary(u.id)), user: { id: u.id, name: u.fullName || u.username || u.email } });
    }));
    return r;
  }

  return { record, edited, summary, router };
}

/** Stand-in when there is no database: nothing is recorded. */
const noActivity = { record() {}, edited() {} };

module.exports = { createActivity, noActivity, streaks, KINDS };
