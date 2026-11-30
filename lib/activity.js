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
const DAYS = 371; // 53 weeks, like GitHub
const TZ_RE = /^[A-Za-z_]+(?:\/[A-Za-z_+-]+){0,2}$/;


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

  /** The last 53 weeks for one person: one entry per active day, plus totals and streaks. */
  async function summary(userId) {
    const today = (await db.query('SELECT to_char((now() AT TIME ZONE $1)::date, \'YYYY-MM-DD\') AS d', [tz])).rows[0].d;
    const from = addDays(today, -(DAYS - 1));
    const { rows } = await db.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, runs, edits, pushes, submits, starts
       FROM activity_days WHERE user_id = $1 AND day >= $2::date ORDER BY day`, [userId, from]);
    const days = rows.map((r) => ({ ...r, count: r.runs + r.edits + r.pushes + r.submits + r.starts })).filter((r) => r.count > 0);
    const totals = { runs: 0, edits: 0, pushes: 0, submits: 0, starts: 0 };
    for (const r of days) for (const k of Object.keys(totals)) totals[k] += r[k];
    return {
      today, from, timeZone: tz, days,
      total: days.reduce((n, r) => n + r.count, 0),
      activeDays: days.length,
      totals,
      streak: streaks(days.map((r) => r.day), today),
    };
  }

  function router() {
    const r = express.Router();
    const { wrap, requireUser } = createGuards(db);
    r.use(csrfGuard);
    r.get('/', requireUser, wrap(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(await summary(req.user.id));
    }));
    return r;
  }

  return { record, edited, summary, router };
}

/** Stand-in when there is no database: nothing is recorded. */
const noActivity = { record() {}, edited() {} };

module.exports = { createActivity, noActivity, streaks, KINDS };
