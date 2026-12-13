'use strict';

// How long each student worked (timeTakenSec in the results), which breaks ties in the rank list.

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');

const DB_URL = process.env.DATABASE_URL;

test('time taken runs to the last change in the code, not to the Submit button or the end', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_time_${process.pid}`;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DB_URL);
  url.pathname = `/${name}`;
  const db = await createDb(url.toString());
  const app = createApp({ runner: { available: async () => false }, db, logger: { error() {} } });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await app.locals.exams.idle(); app.locals.exams.stopSweeper(); server.close(); await db.close(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });
  const call = async (method, path, body, cookie) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* empty */ }
    return { status: res.status, json, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const signup = async (email, role) => {
    const r = await call('POST', '/api/signup', { email, password: 'password-123', fullName: email.split('@')[0] });
    if (role) await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, r.json.user.id]);
    return { cookie: r.cookie, id: r.json.user.id };
  };

  const teacher = await signup('teacher@example.com', 'teacher');
  const klass = (await call('POST', '/api/classes', { name: 'CS101' }, teacher.cookie)).json.class;
  const question = { title: 'Q', prompt: 'p', language: 'c', points: 5, starter: 'start\n', tests: [{ input: '1', expected: '1' }] };
  const examId = (await call('POST', '/api/exams', { title: 'E', durationMin: 60, classIds: [klass.id], questions: [question, { ...question, title: 'Q2' }] }, teacher.cookie)).json.exam.id;
  await call('POST', `/api/exams/${examId}/publish`, { published: true }, teacher.cookie);
  const [q1, q2] = (await db.query('SELECT id FROM exam_questions WHERE exam_id = $1 ORDER BY position, id', [examId])).rows.map((r) => r.id);

  /** A finished sitting with the given copies of answers; times are minutes after the start. */
  const sat = async (who, submits, copies) => {
    const s = await signup(`${who}@example.com`);
    await call('POST', '/api/classes/join', { code: klass.code }, s.cookie);
    const start = new Date(Date.now() - 2 * 3600 * 1000);
    const at = (min) => new Date(start.getTime() + min * 60000).toISOString();
    const { rows } = await db.query(
      `INSERT INTO exam_attempts (exam_id, user_id, started_at, deadline_at, submitted_at, submissions, grading)
       VALUES ($1, $2, $3, $4, $5, $6, 'done') RETURNING id`,
      [examId, s.id, at(0), at(60), at(submits.at(-1)), JSON.stringify(submits.map((m) => ({ at: at(m) })))]);
    for (const [min, qid, code] of copies) await db.query('INSERT INTO exam_snapshots (attempt_id, question_id, at, code) VALUES ($1, $2, $3, $4)', [rows[0].id, qid, at(min), code]);
  };
  // Typed, then pressed Submit at once: the time of the last copy.
  await sat('plain', [21], [[10, q1, 'a'], [20, q1, 'ab']]);
  // Stopped at minute 20 and the time ran out: the copy made then holds what was typed just after the one before.
  await sat('waited', [60], [[20, q1, 'a'], [60, q1, 'ab']]);
  // Never opened the second question: its starter code, copied on Submit, is not work. Line endings do not count.
  await sat('untouched', [50], [[15, q1, 'a'], [50, q1, 'a'], [50, q2, 'start\r\n']]);
  // Changes after the last submission are not marked, so they are not timed.
  await sat('later', [30], [[25, q1, 'a'], [45, q1, 'abc']]);
  await sat('blank', [60], [[60, q1, 'start\n']]);

  const { students } = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json;
  const minutes = Object.fromEntries(students.map((s) => [s.fullName, s.timeTakenSec === null ? null : Math.round(s.timeTakenSec / 60)]));
  assert.deepEqual(minutes, { blank: null, later: 25, plain: 20, untouched: 15, waited: 20 });
});
