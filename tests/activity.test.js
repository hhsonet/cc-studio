'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');
const { streaks } = require('../lib/activity');

test('streaks count consecutive days; the current one may end yesterday', () => {
  assert.deepEqual(streaks([], '2026-11-30'), { current: 0, longest: 0 });
  assert.deepEqual(streaks(['2026-11-28', '2026-11-29', '2026-11-30'], '2026-11-30'), { current: 3, longest: 3 });
  assert.deepEqual(streaks(['2026-11-28', '2026-11-29'], '2026-11-30'), { current: 2, longest: 2 }); // today not over yet
  assert.deepEqual(streaks(['2026-11-27', '2026-11-28'], '2026-11-30'), { current: 0, longest: 2 });
  assert.deepEqual(streaks(['2026-02-27', '2026-02-28', '2026-03-01', '2026-11-30'], '2026-11-30'), { current: 1, longest: 3 }); // across a month end
});

const DB_URL = process.env.DATABASE_URL;
test('activity: what counts, and the year summary', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_act_${process.pid}`;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DB_URL);
  url.pathname = `/${name}`;
  const db = await createDb(url.toString());
  const app = createApp({ runner: {}, db, logger: { error() {} } });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { app.locals.exams.stopSweeper(); server.close(); await db.close(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });
  const call = async (method, path, body, cookie) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const signup = async (email) => {
    const r = await call('POST', '/api/signup', { email, password: 'password-123', fullName: 'Test Person' });
    return { cookie: r.cookie, id: r.json.user.id };
  };
  const sam = await signup('sam@example.com');
  const other = await signup('other@example.com');
  const flush = () => new Promise((r) => setTimeout(r, 50)); // recording happens in the background

  assert.equal((await call('GET', '/api/activity')).status, 401);
  let a = (await call('GET', '/api/activity', undefined, sam.cookie)).json;
  assert.equal(a.total, 0);
  assert.equal(a.timeZone, 'Asia/Dhaka');
  assert.match(a.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(a.weeks, 15);
  assert.equal(new Date(`${a.from}T00:00:00Z`).getUTCDay(), 0); // starts on a Sunday ...
  const span = (Date.parse(`${a.today}T00:00:00Z`) - Date.parse(`${a.from}T00:00:00Z`)) / 864e5;
  assert.ok(span >= 98 && span <= 104, `${span}`); // ... 14 weeks before this week's Sunday
  assert.deepEqual(a.streak, { current: 0, longest: 0 });

  // Saving counts once per ten minutes, however often the editor saves.
  const ws = { files: { 'main.c': 'int main(){}' } };
  for (let i = 0; i < 3; i++) assert.equal((await call('PUT', '/api/workspace', { workspace: ws }, sam.cookie)).status, 200);
  app.locals.activity.record(sam.id, 'run');
  app.locals.activity.record(sam.id, 'run');
  app.locals.activity.record(sam.id, 'nonsense');
  await flush();
  a = (await call('GET', '/api/activity', undefined, sam.cookie)).json;
  assert.equal(a.total, 3);
  assert.equal(a.activeDays, 1);
  assert.deepEqual(a.days.map((d) => [d.day, d.runs, d.edits, d.count]), [[a.today, 2, 1, 3]]);
  assert.deepEqual(a.totals, { runs: 2, edits: 1, pushes: 0, submits: 0, starts: 0 });
  assert.deepEqual(a.streak, { current: 1, longest: 1 });

  // Earlier days count; days before the 15 weeks are left out.
  await db.query(
    `INSERT INTO activity_days (user_id, day, runs) VALUES ($1, $2::date - 1, 4), ($1, $2::date - 2, 1), ($1, $2::date - 130, 9)`, [sam.id, a.today]);
  a = (await call('GET', '/api/activity', undefined, sam.cookie)).json;
  assert.equal(a.total, 8);
  assert.equal(a.activeDays, 3);
  assert.deepEqual(a.streak, { current: 3, longest: 3 });

  // Copying an assignment's starter code counts.
  await db.query("UPDATE users SET role = 'teacher' WHERE id = $1", [other.id]);
  const klass = (await call('POST', '/api/classes', { name: 'C' }, other.cookie)).json.class;
  await call('POST', '/api/classes/join', { code: klass.code }, sam.cookie);
  const { rows } = await db.query("INSERT INTO assignments (class_id, title, folder, files) VALUES ($1, 'Lab', 'lab', $2) RETURNING id", [klass.id, JSON.stringify({ 'main.c': 'x' })]);
  assert.equal((await call('POST', `/api/classes/${klass.id}/assignments/${rows[0].id}/start`, {}, sam.cookie)).status, 200);
  await flush();
  a = (await call('GET', '/api/activity', undefined, sam.cookie)).json;
  assert.equal(a.totals.starts, 1);

  // Each person sees only their own.
  assert.equal((await call('GET', '/api/activity', undefined, other.cookie)).json.total, 0);

  // Someone else's grid: their teacher and the super admin may; other students and other teachers may not.
  const stranger = await signup('stranger@example.com');
  const otherTeacher = await signup('teacher2@example.com');
  await db.query("UPDATE users SET role = 'teacher' WHERE id = $1", [otherTeacher.id]);
  const boss = await signup('boss@example.com');
  await db.query("UPDATE users SET role = 'superadmin' WHERE id = $1", [boss.id]);
  const seen = await call('GET', `/api/activity/${sam.id}`, undefined, other.cookie);
  assert.equal(seen.status, 200);
  assert.equal(seen.json.total, a.total);
  assert.equal(seen.json.user.name, 'Test Person');
  assert.equal((await call('GET', `/api/activity/${sam.id}`, undefined, boss.cookie)).json.total, a.total);
  assert.equal((await call('GET', `/api/activity/${sam.id}`, undefined, sam.cookie)).status, 200); // their own
  assert.equal((await call('GET', `/api/activity/${sam.id}`, undefined, stranger.cookie)).status, 404);
  assert.equal((await call('GET', `/api/activity/${sam.id}`, undefined, otherTeacher.cookie)).status, 404);
  assert.equal((await call('GET', `/api/activity/${other.id}`, undefined, sam.cookie)).status, 404); // a student cannot look at their teacher
  assert.equal((await call('GET', '/api/activity/99999', undefined, boss.cookie)).status, 404);
  assert.equal((await call('GET', '/api/activity/abc', undefined, boss.cookie)).status, 400);
  assert.equal((await call('GET', `/api/activity/${sam.id}`)).status, 401);

  // The roster strips: the last 12 weeks per student, for the class's teacher only.
  const strips = await call('GET', `/api/activity/class/${klass.id}`, undefined, other.cookie);
  assert.equal(strips.status, 200);
  assert.equal(strips.json.days, 84);
  const mine = strips.json.students[String(sam.id)];
  assert.equal(mine.activeDays, 3); // the day 130 days ago is outside the strip ...
  assert.equal(mine.lastActive, a.today);
  assert.equal(mine.days.reduce((n, d) => n + d.count, 0), a.total);
  assert.equal((await call('GET', `/api/activity/class/${klass.id}`, undefined, otherTeacher.cookie)).status, 404);
  assert.equal((await call('GET', `/api/activity/class/${klass.id}`, undefined, sam.cookie)).status, 404);
  assert.equal((await call('GET', `/api/activity/class/${klass.id}`, undefined, boss.cookie)).status, 200);

  // The super admin's read-only profile of anyone.
  const prof = await call('GET', `/api/admin/users/${sam.id}`, undefined, boss.cookie);
  assert.equal(prof.status, 200);
  assert.equal(prof.json.user.email, 'sam@example.com');
  assert.equal(prof.json.user.fileCount > 0, true);
  assert.equal(prof.json.user.password_hash, undefined);
  assert.deepEqual(prof.json.joined.map((c) => c.name), ['C']);
  assert.deepEqual(prof.json.teaches, []);
  assert.deepEqual(prof.json.exams, []);
  assert.deepEqual((await call('GET', `/api/admin/users/${other.id}`, undefined, boss.cookie)).json.teaches.map((c) => [c.name, c.students]), [['C', 1]]);
  assert.equal((await call('GET', `/api/admin/users/${sam.id}`, undefined, other.cookie)).status, 403);
  assert.equal((await call('GET', '/api/admin/users/99999', undefined, boss.cookie)).status, 404);

  // Exams on the profile: the score counts the teacher's own mark over the test cases' one.
  const exam = (await db.query("INSERT INTO exams (class_id, title, duration_min, published) VALUES ($1, 'Midterm', 30, true) RETURNING id", [klass.id])).rows[0];
  const q1 = (await db.query("INSERT INTO exam_questions (exam_id, position, title, points) VALUES ($1, 1, 'A', 10) RETURNING id", [exam.id])).rows[0];
  const q2 = (await db.query("INSERT INTO exam_questions (exam_id, position, title, points) VALUES ($1, 2, 'B', 5) RETURNING id", [exam.id])).rows[0];
  await db.query(
    `INSERT INTO exam_attempts (exam_id, user_id, deadline_at, submitted_at, grading, grades, adjust)
     VALUES ($1, $2, now() + interval '30 minutes', now(), 'done', $3, $4)`,
    [exam.id, sam.id, JSON.stringify({ [q1.id]: { points: 4 }, [q2.id]: { points: 5 } }), JSON.stringify({ [q1.id]: { points: 7 } })]);
  const ex = (await call('GET', `/api/admin/users/${sam.id}`, undefined, boss.cookie)).json.exams;
  assert.deepEqual(ex.map((x) => [x.title, x.className, x.score, x.outOf]), [['Midterm', 'C', 12, 15]]);
});
