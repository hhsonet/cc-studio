'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');

const DB_URL = process.env.DATABASE_URL;
test('marks: columns, typed marks, exam import, what students see', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_marks_${process.pid}`;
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
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const signup = async (email, role = 'student') => {
    const res = await fetch(`${base}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'password-123', fullName: `Name ${email.split('@')[0]}` }) });
    const json = await res.json();
    if (role !== 'student') await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, json.user.id]);
    return { cookie: (res.headers.get('set-cookie') || '').split(';')[0], id: String(json.user.id) };
  };
  const teacher = await signup('t@example.com', 'teacher');
  const teacher2 = await signup('t2@example.com', 'teacher');
  const ann = await signup('ann@example.com');
  const bob = await signup('bob@example.com');
  const out = await signup('out@example.com');
  const klass = (await call('POST', '/api/classes', { name: 'CS101' }, teacher.cookie)).json.class;
  for (const s of [ann, bob]) await call('POST', '/api/classes/join', { code: klass.code }, s.cookie);

  // Columns: only the class's teacher adds them; a name and a maximum are needed.
  const add = (body, who = teacher) => call('POST', '/api/marks/columns', { classId: klass.id, ...body }, who.cookie);
  assert.equal((await add({ title: 'Lab 1', maxPoints: 10 }, ann)).status, 403);
  assert.equal((await add({ title: 'Lab 1', maxPoints: 10 }, teacher2)).status, 404);
  assert.equal((await add({ title: ' ', maxPoints: 10 })).status, 400);
  assert.equal((await add({ title: 'Lab 1', maxPoints: 0 })).status, 400);
  const lab = (await add({ title: 'Lab 1', maxPoints: 10 })).json.column;
  const quiz = (await add({ title: 'Quiz 1', maxPoints: 5 })).json.column;
  assert.equal(lab.maxPoints, 10);
  assert.equal(lab.published, false);

  // Typing marks: 0 to the maximum, students of this class only; null clears.
  const put = (col, marks, who = teacher) => call('PUT', `/api/marks/columns/${col.id}/marks`, { marks }, who.cookie);
  assert.equal((await put(lab, { [ann.id]: 11 })).status, 400);
  assert.equal((await put(lab, { [ann.id]: -1 })).status, 400);
  assert.equal((await put(lab, { [out.id]: 5 })).status, 400);
  assert.equal((await put(lab, { [ann.id]: 8 }, teacher2)).status, 404);
  assert.equal((await put(lab, { [ann.id]: 8.5, [bob.id]: 7 })).status, 200);
  assert.equal((await put(quiz, { [ann.id]: 4 })).status, 200);
  assert.equal((await put(quiz, { [ann.id]: null })).status, 200);
  let book = (await call('GET', `/api/marks?class=${klass.id}`, undefined, teacher.cookie)).json;
  assert.equal(book.role, 'teacher');
  assert.deepEqual(book.columns.map((c) => c.title), ['Lab 1', 'Quiz 1']);
  assert.equal(book.students.length, 2);
  assert.deepEqual(book.marks[lab.id], { [ann.id]: 8.5, [bob.id]: 7 });
  assert.equal(book.marks[quiz.id], undefined);

  // Students see nothing until a column is published, then only their own marks.
  assert.deepEqual((await call('GET', `/api/marks?class=${klass.id}`, undefined, ann.cookie)).json.columns, []);
  assert.equal((await call('PUT', `/api/marks/columns/${lab.id}`, { published: true }, teacher.cookie)).status, 200);
  const mine = (await call('GET', `/api/marks?class=${klass.id}`, undefined, ann.cookie)).json;
  assert.equal(mine.role, 'student');
  assert.deepEqual(mine.columns.map((c) => [c.title, c.points, c.maxPoints]), [['Lab 1', 8.5, 10]]);
  assert.ok(!('marks' in mine) && !('students' in mine));
  assert.equal((await call('GET', `/api/marks?class=${klass.id}`, undefined, out.cookie)).status, 404);

  // Editing a column: a lower maximum than an existing mark is refused; moving swaps places.
  assert.equal((await call('PUT', `/api/marks/columns/${lab.id}`, { maxPoints: 8 }, teacher.cookie)).status, 409);
  assert.equal((await call('PUT', `/api/marks/columns/${lab.id}`, { title: 'Lab one', maxPoints: 9 }, teacher.cookie)).status, 200);
  assert.equal((await call('PUT', `/api/marks/columns/${quiz.id}`, { move: 'left' }, teacher.cookie)).status, 200);
  book = (await call('GET', `/api/marks?class=${klass.id}`, undefined, teacher.cookie)).json;
  assert.deepEqual(book.columns.map((c) => [c.title, c.maxPoints]), [['Quiz 1', 5], ['Lab one', 9]]);

  // Importing an exam: a new column with the exam's maximum and each marked student's total. Nothing updates by itself.
  const ex = await db.query(
    "INSERT INTO exams (class_id, title, duration_min, published) VALUES ($1, 'Midterm', 30, true) RETURNING id", [klass.id]);
  const examId = ex.rows[0].id;
  await db.query('INSERT INTO exam_classes (exam_id, class_id) VALUES ($1, $2)', [examId, klass.id]);
  const qs = await db.query("INSERT INTO exam_questions (exam_id, position, title, points) VALUES ($1, 1, 'A', 10), ($1, 2, 'B', 15) RETURNING id", [examId]);
  const [qa, qb] = qs.rows.map((r) => String(r.id));
  await db.query(
    `INSERT INTO exam_attempts (exam_id, user_id, deadline_at, submitted_at, grading, grades, adjust)
     VALUES ($1, $2, now(), now(), 'done', $3, $4), ($1, $5, now() + interval '1 hour', NULL, 'none', '{}', '{}')`,
    [examId, ann.id, JSON.stringify({ [qa]: { points: 10 }, [qb]: { points: 6 } }), JSON.stringify({ [qb]: { points: 12 } }), bob.id]);
  assert.equal((await call('POST', '/api/marks/import', { classId: klass.id, examId }, teacher2.cookie)).status, 404);
  const imp = await call('POST', '/api/marks/import', { classId: klass.id, examId }, teacher.cookie);
  assert.equal(imp.status, 201);
  assert.equal(imp.json.column.title, 'Midterm');
  assert.equal(imp.json.column.maxPoints, 25);
  assert.equal(imp.json.imported, 1); // Bob has not submitted
  book = (await call('GET', `/api/marks?class=${klass.id}`, undefined, teacher.cookie)).json;
  const exCol = book.columns.find((c) => c.title === 'Midterm');
  assert.equal(exCol.source.examId, String(examId));
  assert.deepEqual(book.marks[exCol.id], { [ann.id]: 22 }); // 10 + the teacher's 12

  // A later change in the exam does not reach the column until the teacher imports again.
  await db.query("UPDATE exam_attempts SET adjust = '{}' WHERE user_id = $1", [ann.id]);
  book = (await call('GET', `/api/marks?class=${klass.id}`, undefined, teacher.cookie)).json;
  assert.equal(book.marks[exCol.id][ann.id], 22);
  const again = await call('POST', `/api/marks/columns/${exCol.id}/reimport`, {}, teacher.cookie);
  assert.equal(again.status, 200);
  book = (await call('GET', `/api/marks?class=${klass.id}`, undefined, teacher.cookie)).json;
  assert.equal(book.marks[exCol.id][ann.id], 16);
  assert.equal((await call('POST', `/api/marks/columns/${lab.id}/reimport`, {}, teacher.cookie)).status, 400);

  // Deleting a column deletes its marks.
  assert.equal((await call('DELETE', `/api/marks/columns/${lab.id}`, undefined, ann.cookie)).status, 403);
  assert.equal((await call('DELETE', `/api/marks/columns/${lab.id}`, undefined, teacher.cookie)).status, 200);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM marks WHERE column_id = $1', [lab.id])).rows[0].n, 0);
});
