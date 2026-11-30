'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');

const DB_URL = process.env.DATABASE_URL;
test('devices: a student is signed in on a limited number of devices; an exam is open on one at a time', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  delete process.env.MAX_DEVICES; // the default: two devices
  const name = `ccstudio_test_dev_${process.pid}`;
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
  const call = async (method, path, body, cookie, headers) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const me = async (cookie) => Boolean((await call('GET', '/api/me', undefined, cookie)).json.user); // /api/me answers 200 with no user when signed out
  const login = async (email, cookie, ua) => (await call('POST', '/api/login', { email, password: 'password-123' }, cookie, ua && { 'user-agent': ua })).cookie;
  const signup = async (email, role) => {
    const r = await call('POST', '/api/signup', { email, password: 'password-123', fullName: `Name of ${email}` });
    if (role) await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, r.json.user.id]);
    return { cookie: r.cookie, id: r.json.user.id };
  };

  await t.test('a student may be signed in on two devices; a third signs the oldest out', async () => {
    const ann = await signup('ann@example.com');
    const phone = await login('ann@example.com');
    assert.ok(await me(ann.cookie) && await me(phone)); // two devices
    const lab = await login('ann@example.com');
    assert.ok(!(await me(ann.cookie)), 'the oldest sign-in is ended');
    assert.ok(await me(phone) && await me(lab));
  });

  await t.test('signing in again in the same browser replaces its own sign-in instead of counting twice', async () => {
    const bob = await signup('bob@example.com');
    const again = await login('bob@example.com', bob.cookie); // same browser: sends its cookie
    assert.ok(!(await me(bob.cookie)));
    const phone = await login('bob@example.com');
    assert.ok(await me(again) && await me(phone)); // still two devices: the browser counted once
  });

  await t.test('teachers are not limited, and MAX_DEVICES can change or switch it off', async () => {
    const tea = await signup('tea@example.com', 'teacher');
    const cookies = [tea.cookie];
    for (let i = 0; i < 4; i++) cookies.push(await login('tea@example.com'));
    for (const c of cookies) assert.ok(await me(c));
    process.env.MAX_DEVICES = '1';
    const cy = await signup('cy@example.com');
    const second = await login('cy@example.com');
    assert.ok(!(await me(cy.cookie)) && await me(second));
    process.env.MAX_DEVICES = '0';
    const dee = await signup('dee@example.com');
    const logins = [dee.cookie];
    for (let i = 0; i < 4; i++) logins.push(await login('dee@example.com'));
    for (const c of logins) assert.ok(await me(c));
    delete process.env.MAX_DEVICES;
  });

  await t.test('an exam is open on one device: the newest takes it over, the earlier one is refused', async () => {
    const teacher = await signup('teacher@example.com', 'teacher');
    const eve = await signup('eve@example.com');
    const klass = (await call('POST', '/api/classes', { name: 'C' }, teacher.cookie)).json.class;
    await call('POST', '/api/classes/join', { code: klass.code }, eve.cookie);
    const exam = (await call('POST', '/api/exams', {
      classId: klass.id, title: 'E', instructions: '', durationMin: 30, questions: [{ title: 'Q', prompt: 'p', language: 'c', points: 5, tests: [{ input: '', expected: '1', hidden: false }] }],
    }, teacher.cookie)).json.exam;
    assert.equal((await call('POST', `/api/exams/${exam.id}/publish`, { published: true }, teacher.cookie)).status, 200);

    const laptop = eve.cookie;
    const start = (cookie, ua) => call('POST', `/api/exams/${exam.id}/start`, {}, cookie, ua && { 'user-agent': ua });
    const save = (cookie) => call('PUT', `/api/exams/${exam.id}/attempt`, { answers: {} }, cookie);
    const PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';
    assert.equal((await start(laptop)).status, 200);
    assert.equal((await save(laptop)).status, 200);

    // The same browser reloading is the same device.
    assert.equal((await start(laptop)).status, 200);
    assert.equal((await save(laptop)).status, 200);

    // Another device signs in and opens the exam: it takes the sitting over and the log says so.
    const phone = await login('eve@example.com', undefined, PHONE);
    assert.equal((await start(phone, PHONE)).status, 200);
    const refused = await save(laptop);
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, 'moved');
    for (const [method, path, body] of [['GET', '/attempt'], ['POST', '/attempt/events', { events: [{ type: 'away', ms: 4000 }] }], ['POST', '/attempt/submit', { answers: {} }], ['POST', '/attempt/check', { questionId: 1, code: 'x' }]]) {
      assert.equal((await call(method, `/api/exams/${exam.id}${path}`, body, laptop)).status, 409, path);
    }
    assert.equal((await save(phone)).status, 200);
    const events = (await db.query('SELECT events FROM exam_attempts WHERE user_id = $1', [eve.id])).rows[0].events;
    const moved = events.filter((e) => e.type === 'moved');
    assert.equal(moved.length, 1);
    assert.match(moved[0].device, /^Phone/);

    // The teacher sees it as a flag and in the review.
    const review = (await call('GET', `/api/exams/${exam.id}/attempts/${eve.id}`, undefined, teacher.cookie)).json;
    assert.ok(review.flags.some((f) => f.code === 'moved'));

    // Going back to the laptop takes it over again (and is logged again).
    assert.equal((await start(laptop)).status, 200);
    assert.equal((await save(phone)).status, 409);
    assert.equal((await save(laptop)).status, 200);
    assert.equal((await db.query('SELECT events FROM exam_attempts WHERE user_id = $1', [eve.id])).rows[0].events.filter((e) => e.type === 'moved').length, 2);
  });

  await t.test('signing in again in the same place is not a move, but still takes the sitting over', async () => {
    const teacher = await signup('t3@example.com', 'teacher');
    const fay = await signup('fay@example.com');
    const klass = (await call('POST', '/api/classes', { name: 'D' }, teacher.cookie)).json.class;
    await call('POST', '/api/classes/join', { code: klass.code }, fay.cookie);
    const exam = (await call('POST', '/api/exams', {
      classId: klass.id, title: 'F', instructions: '', durationMin: 30, questions: [{ title: 'Q', prompt: 'p', language: 'c', points: 5, tests: [{ input: '', expected: '1', hidden: false }] }],
    }, teacher.cookie)).json.exam;
    await call('POST', `/api/exams/${exam.id}/publish`, { published: true }, teacher.cookie);
    assert.equal((await call('POST', `/api/exams/${exam.id}/start`, {}, fay.cookie)).status, 200);
    const second = await login('fay@example.com'); // another browser, but the same kind of device and the same address
    assert.equal((await call('POST', `/api/exams/${exam.id}/start`, {}, second)).status, 200);
    assert.equal((await call('PUT', `/api/exams/${exam.id}/attempt`, { answers: {} }, fay.cookie)).status, 409);
    assert.equal((await db.query('SELECT events FROM exam_attempts WHERE user_id = $1', [fay.id])).rows[0].events.filter((e) => e.type === 'moved').length, 0);
  });
});
