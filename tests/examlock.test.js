'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');

const DB_URL = process.env.DATABASE_URL;

test('while a student sits an exam, everything else is closed to them', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_lock_${process.pid}`;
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
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { 'content-type': 'application/json', ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: res.status, json, to: res.headers.get('location'), cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const signup = async (email, role) => {
    const r = await call('POST', '/api/signup', { email, password: 'password-123', fullName: 'Test Person' });
    if (role) await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, r.json.user.id]);
    return r.cookie;
  };
  const teacher = await signup('t@example.com', 'teacher');
  const ann = await signup('ann@example.com');
  const klass = (await call('POST', '/api/classes', { name: 'CS101' }, teacher)).json.class;
  await call('POST', '/api/classes/join', { code: klass.code }, ann);
  const make = async (title) => {
    const r = await call('POST', '/api/exams', { title, durationMin: 30, classIds: [klass.id], questions: [{ title: 'Q', prompt: 'p', language: 'c', points: 5, tests: [{ input: '1', expected: '1' }] }] }, teacher);
    await call('POST', `/api/exams/${r.json.exam.id}/publish`, { published: true }, teacher);
    return r.json.exam.id;
  };
  const first = await make('First');
  const other = await make('Other');

  const closedOff = [
    ['GET', '/api/workspace'], ['PUT', '/api/workspace', { workspace: { files: { 'a.c': '' } } }], ['GET', '/api/activity'],
    ['GET', '/api/classes'], ['GET', '/api/classes/recent'], ['GET', `/api/classes/${klass.id}`], ['GET', '/api/exams/mine'],
    ['GET', `/api/exams?class=${klass.id}`], ['GET', `/api/marks?class=${klass.id}`], ['GET', '/api/github/status'],
    ['PUT', '/api/profile', { fullName: 'New Name' }], ['POST', `/api/exams/${other}/start`, {}],
  ];
  const pages = ['/', '/profile', '/home', '/classes', '/exams', `/?exam=${other}`];
  assert.equal((await call('GET', '/profile', undefined, ann)).status, 200);

  assert.equal((await call('POST', `/api/exams/${first}/start`, {}, ann)).status, 200);
  for (const [method, path, body] of closedOff) {
    const r = await call(method, path, body, ann);
    assert.deepEqual([r.status, r.json.code], [403, 'exam'], `${method} ${path}`);
  }
  for (const path of pages) {
    const r = await call('GET', path, undefined, ann);
    assert.deepEqual([r.status, r.to], [302, `/?exam=${first}`], path);
  }
  // the exam itself stays
  assert.equal((await call('GET', `/?exam=${first}`, undefined, ann)).status, 200);
  assert.equal((await call('GET', '/api/me', undefined, ann)).status, 200);
  assert.equal((await call('GET', '/api/exams/next', undefined, ann)).json.sitting.id, first);
  assert.equal((await call('GET', `/api/exams/${first}/attempt`, undefined, ann)).status, 200);
  assert.equal((await call('PUT', `/api/exams/${first}/attempt`, { answers: {} }, ann)).status, 200);
  assert.equal((await call('GET', '/profile', undefined, teacher)).status, 200); // the teacher is not affected
  assert.equal((await call('GET', '/api/classes', undefined, teacher)).status, 200);

  // once the time is up, everything is back
  await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 second'");
  assert.equal((await call('GET', '/profile', undefined, ann)).status, 200);
  assert.equal((await call('GET', '/api/workspace', undefined, ann)).status, 200);
});
