'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');

const DB_URL = process.env.DATABASE_URL;
test('exams/next: what the student top bar shows', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_next_${process.pid}`;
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
  const signup = async (email, role) => {
    const r = await call('POST', '/api/signup', { email, password: 'password-123', fullName: `Name of ${email}` });
    if (role) await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, r.json.user.id]);
    return { cookie: r.cookie, id: r.json.user.id };
  };
  const teacher = await signup('t@example.com', 'teacher');
  const ann = await signup('ann@example.com');
  const outsider = await signup('out@example.com');
  const klass = (await call('POST', '/api/classes', { name: 'CS101' }, teacher.cookie)).json.class;
  await call('POST', '/api/classes/join', { code: klass.code }, ann.cookie);
  const next = async (who) => (await call('GET', '/api/exams/next', undefined, who && who.cookie)).json;

  let seq = 0;
  const add = async (title, { opens = null, closes = null, published = true } = {}) => {
    const r = await db.query(
      `INSERT INTO exams (class_id, title, duration_min, opens_at, closes_at, published, code)
       VALUES ($1, $2, 30, now() + $3::interval, now() + $4::interval, $5, $6) RETURNING id`,
      [klass.id, title, opens, closes, published, `exam-${String(100000 + (seq += 1))}`]);
    await db.query('INSERT INTO exam_classes (exam_id, class_id) VALUES ($1, $2)', [r.rows[0].id, klass.id]);
    await db.query("INSERT INTO exam_questions (exam_id, position, title, points) VALUES ($1, 1, 'Q', 10)", [r.rows[0].id]);
    return r.rows[0].id;
  };

  assert.equal((await call('GET', '/api/exams/next')).status, 401);
  assert.deepEqual((await next(ann)).exams, []);

  // Only what is near: an exam that opens in 3 hours, a draft, and one for other students stay off the bar.
  await add('Far away', { opens: '3 hours' });
  await add('Draft', { opens: '10 minutes', published: false });
  assert.deepEqual((await next(ann)).exams, []);

  const soon = await add('Opens soon', { opens: '40 minutes' });
  let n = await next(ann);
  assert.deepEqual(n.exams.map((e) => [e.title, e.state]), [['Opens soon', 'upcoming']]);
  assert.ok(Date.parse(n.serverNow) > 0);
  assert.deepEqual((await next(outsider)).exams, []); // not in the class
  assert.deepEqual((await next(teacher)).exams, []); // teachers get nothing

  // Open now (no window set), listed before the one that is still coming up.
  const open = await add('Open now');
  n = await next(ann);
  assert.deepEqual(n.exams.map((e) => [e.title, e.state]), [['Open now', 'open'], ['Opens soon', 'upcoming']]);

  // Once started it is "in progress" and comes first, with its deadline for the clock.
  assert.equal((await call('POST', `/api/exams/${open}/start`, {}, ann.cookie)).status, 200);
  n = await next(ann);
  assert.equal(n.exams[0].state, 'in_progress');
  assert.equal(n.exams[0].title, 'Open now');
  assert.ok(Date.parse(n.exams[0].deadlineAt) > Date.parse(n.serverNow));

  // While the exam runs, the regular editor is off for that student: only the exam's own files compile.
  assert.equal(n.sitting.id, open);
  const block = (u, run) => app.locals.exams.runBlock(u.id, run);
  assert.match(await block(ann, { entry: 'main.c' }), /exam in progress/);
  const code = (await db.query('SELECT code FROM exams WHERE id = $1', [open])).rows[0].code;
  assert.match(code, /^exam-\d{6}$/);
  assert.match(await block(ann, { exam: open + 1, entry: `${code}-ann/Q1.c` }), /exam in progress/); // some other exam's id
  assert.match(await block(ann, { exam: open, entry: 'main.c' }), /exam in progress/); // not an exam file
  assert.match(await block(ann, { exam: open, entry: 'exam-999999-ann/Q1.c' }), /exam in progress/); // another exam's folder
  assert.equal(await block(ann, { exam: open, entry: `${code}-ann/Q1.c` }), null);
  assert.equal(await block(ann, { exam: String(open), entry: `${code}-2021001/Q2.cpp` }), null);
  assert.equal(await block(ann, { exam: open, entry: 'q1/main.c' }), null); // the older naming still works for pages open before the change
  assert.equal(await block(outsider, { entry: 'main.c' }), null); // nobody else is affected
  assert.equal(await block(teacher, { entry: 'main.c' }), null);
  assert.equal((await next(outsider)).sitting, null);

  // Submitted exams drop off the chip, but the editor stays off until the time is up (they may submit again).
  assert.equal((await call('POST', `/api/exams/${open}/attempt/submit`, { answers: {} }, ann.cookie)).status, 200);
  assert.deepEqual((await next(ann)).exams.map((e) => e.title), ['Opens soon']);
  assert.equal((await next(ann)).sitting.id, open);
  assert.match(await block(ann, { entry: 'main.c' }), /exam in progress/);
  await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 second' WHERE exam_id = $1", [open]);
  assert.equal((await next(ann)).sitting, null);
  assert.equal(await block(ann, { entry: 'main.c' }), null);
  await db.query("UPDATE exams SET opens_at = now() - interval '2 hours', closes_at = now() - interval '1 hour' WHERE id = $1", [soon]);
  assert.deepEqual((await next(ann)).exams, []);
});
