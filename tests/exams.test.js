'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');
const { normalizeOutput, sameOutput, gradeQuestion, autoPoints } = require('../lib/examgrade');
const { cleanExam, summariseEvents } = require('../lib/exams');

// A stand-in for the Docker runner. What a "program" prints depends on its text: UPPER prints its input in capitals,
// CONST42 prints 42, BROKEN does not compile, anything else prints nothing.
const fakeRunner = {
  async available() { return true; },
  start(spec, h) {
    const code = spec.files[0].content;
    let input = '';
    setImmediate(() => {
      if (code.includes('BROKEN')) {
        h.onCompile('main.c:1: error: broken', false);
        h.onExit({ code: 1, signal: null, reason: 'compile_error', ms: 0 });
        return;
      }
      h.onStarted();
    });
    const out = () => (code.includes('UPPER') ? input.toUpperCase() : code.includes('CONST42') ? '42\n' : '');
    return {
      write(d) { input += d; },
      endInput() { h.onOutput(out(), 'stdout'); h.onExit({ code: 0, signal: null, reason: null, ms: 1 }); },
      kill() {},
    };
  },
};

test('output comparison ignores only line endings and trailing blanks', () => {
  assert.equal(normalizeOutput('a  \r\nb\t\n\n\n'), 'a\nb');
  assert.ok(sameOutput('42\n', '42'));
  assert.ok(sameOutput('x \ny', 'x\ny\n\n'));
  assert.ok(!sameOutput('Yes', 'yes'));
  assert.ok(!sameOutput('1 2', '1  2'));
  assert.ok(!sameOutput('a\nb', 'b\na'));
});

test('points follow the share of tests passed', () => {
  assert.equal(autoPoints({ points: 10 }, 1, 3), 3.3);
  assert.equal(autoPoints({ points: 10 }, 3, 3), 10);
  assert.equal(autoPoints({ points: 10 }, 0, 0), 0);
});

test('a program that does not compile is compiled once', async () => {
  let starts = 0;
  const runner = { start(spec, h) { starts += 1; return fakeRunner.start(spec, h); } };
  const q = { language: 'c', points: 10, tests: [{ input: '', expected: '1' }, { input: '', expected: '2' }, { input: '', expected: '3' }] };
  const g = await gradeQuestion(runner, q, 'BROKEN');
  assert.equal(starts, 1);
  assert.equal(g.passed, 0);
  assert.equal(g.total, 3);
  assert.match(g.compile, /error: broken/);
  assert.ok(g.results.every((r) => r.status === 'compile_error'));
  const empty = await gradeQuestion(runner, q, '   ');
  assert.equal(empty.passed, 0);
  assert.equal(starts, 1);
});

test('an exam is validated before it is stored', () => {
  const base = { title: 'T', durationMin: 30, questions: [{ title: 'Q', points: 5, tests: [{ input: '', expected: 'x' }] }] };
  assert.ok(cleanExam(base).value);
  assert.match(cleanExam({ ...base, title: ' ' }).error, /title/);
  assert.match(cleanExam({ ...base, durationMin: 0 }).error, /time limit/);
  assert.match(cleanExam({ ...base, durationMin: 601 }).error, /time limit/);
  assert.match(cleanExam({ ...base, opensAt: 'nope' }).error, /not valid/);
  assert.match(cleanExam({ ...base, opensAt: '2030-01-02T00:00:00Z', closesAt: '2030-01-01T00:00:00Z' }).error, /close after/);
  assert.match(cleanExam({ ...base, questions: [] }).error, /at least one/);
  assert.match(cleanExam({ ...base, questions: [{ points: 0 }] }).error, /points/);
  assert.match(cleanExam({ ...base, questions: [{ language: 'java' }] }).error, /C or C\+\+/);
  assert.match(cleanExam({ ...base, questions: [{ tests: [{ input: 1, expected: '' }] }] }).error, /input and an expected/);
  assert.match(cleanExam({ ...base, questions: Array.from({ length: 21 }, () => ({})) }).error, /at most 20/);
  const kept = cleanExam({ ...base, questions: [{ tests: [{ input: 'a\r\nb', expected: 'x', hidden: 'yes' }] }] }).value;
  assert.equal(kept.questions[0].tests[0].input, 'a\nb');
  assert.equal(kept.questions[0].tests[0].hidden, false); // only a real true hides a test
  assert.equal(cleanExam({ title: 'T', durationMin: 5 }).value.questions, undefined); // questions are optional when only the settings change
});

test('page reports are boiled down for the teacher', () => {
  const s = summariseEvents([{ type: 'away', ms: 1000 }, { type: 'away', ms: 2500 }, { type: 'paste' }, { type: 'drop' }, { type: 'copy' }]);
  assert.deepEqual(s, { awayCount: 2, awayMs: 3500, pastes: 2, copies: 1 });
  assert.deepEqual(summariseEvents(null), { awayCount: 0, awayMs: 0, pastes: 0, copies: 0 });
});

const DB_URL = process.env.DATABASE_URL;
test('exams: write, sit, mark, review', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_exam_${process.pid}`;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DB_URL);
  url.pathname = `/${name}`;
  const db = await createDb(url.toString());
  const app = createApp({ runner: fakeRunner, db, logger: { error() {} } });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const exams = app.locals.exams;
  t.after(async () => { exams.stopSweeper(); server.close(); await db.close(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });

  const call = async (method, path, body, cookie) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const signup = async (email, role) => {
    const r = await call('POST', '/api/signup', { email, password: 'password-123', fullName: `Name of ${email}` });
    assert.equal(r.status, 201);
    if (role !== 'student') await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, r.json.user.id]);
    return { cookie: r.cookie, id: r.json.user.id };
  };
  const teacher = await signup('t@example.com', 'teacher');
  const teacher2 = await signup('t2@example.com', 'teacher');
  const ann = await signup('ann@example.com', 'student');
  const bob = await signup('bob@example.com', 'student');
  const outsider = await signup('out@example.com', 'student');

  const klass = (await call('POST', '/api/classes', { name: 'CS101' }, teacher.cookie)).json.class;
  const code = klass.code;
  for (const s of [ann, bob]) assert.equal((await call('POST', '/api/classes/join', { code }, s.cookie)).status, 200);

  const draft = {
    classId: klass.id, title: 'Midterm', instructions: 'Read carefully.', durationMin: 30, showScores: false,
    questions: [
      { title: 'Shout', prompt: 'Print the input in capitals.', language: 'c', points: 10, starter: '// start here\n',
        tests: [{ input: 'a\n', expected: 'A', hidden: false }, { input: 'b\n', expected: 'B', hidden: true }] },
      { title: 'Answer', prompt: 'Print 42.', language: 'cpp', points: 5, tests: [{ input: '', expected: '42', hidden: false }] },
    ],
  };
  let examId;
  let qShout;
  let qAnswer;

  await t.test('only the teacher of a class writes exams for it', async () => {
    assert.equal((await call('POST', '/api/exams', draft)).status, 401);
    assert.equal((await call('POST', '/api/exams', draft, ann.cookie)).status, 403);
    assert.equal((await call('POST', '/api/exams', draft, teacher2.cookie)).status, 404);
    assert.equal((await call('POST', '/api/exams', { ...draft, title: ' ' }, teacher.cookie)).status, 400);
    assert.equal((await call('POST', '/api/exams', { ...draft, questions: undefined }, teacher.cookie)).status, 400);
    const r = await call('POST', '/api/exams', draft, teacher.cookie);
    assert.equal(r.status, 201);
    examId = r.json.exam.id;
    const read = await call('GET', `/api/exams/${examId}`, undefined, teacher.cookie);
    assert.equal(read.json.questions.length, 2);
    assert.equal(read.json.questions[0].tests.length, 2);
    [qShout, qAnswer] = read.json.questions.map((q) => q.id);
    assert.equal((await call('GET', `/api/exams/${examId}`, undefined, teacher2.cookie)).status, 404);
    assert.equal((await call('GET', `/api/exams/${examId}`, undefined, ann.cookie)).status, 403);
  });

  await t.test('students see nothing until it is published', async () => {
    const list = await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie);
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.exams, []);
    assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie)).status, 404);
    const mine = await call('GET', `/api/exams?class=${klass.id}`, undefined, teacher.cookie);
    assert.equal(mine.json.exams[0].published, false);
    assert.equal(mine.json.exams[0].questionCount, 2);
    assert.equal(mine.json.exams[0].totalPoints, 15);
    assert.equal((await call('GET', `/api/exams?class=${klass.id}`, undefined, outsider.cookie)).status, 404);
    assert.equal((await call('POST', `/api/exams/${examId}/publish`, { published: true }, ann.cookie)).status, 403);
    assert.equal((await call('POST', `/api/exams/${examId}/publish`, { published: true }, teacher.cookie)).status, 200);
  });

  await t.test('a student starts once; the clock does not restart; hidden tests stay hidden', async () => {
    const list = await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie);
    assert.equal(list.json.exams.length, 1);
    assert.equal(list.json.exams[0].state, 'open');
    assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, outsider.cookie)).status, 404);
    const a = await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie);
    assert.equal(a.status, 200);
    assert.equal(a.json.exam.title, 'Midterm');
    assert.equal(a.json.questions.length, 2);
    assert.deepEqual(a.json.questions[0].examples, [{ input: 'a\n', expected: 'A' }]);
    assert.equal(a.json.questions[0].hiddenTests, 1);
    assert.equal(a.json.questions[0].starter, '// start here\n');
    assert.ok(!JSON.stringify(a.json).includes('"B"'), 'a hidden test must not reach the student');
    const left = Date.parse(a.json.deadlineAt) - Date.parse(a.json.serverNow);
    assert.ok(left > 29 * 60 * 1000 && left <= 30 * 60 * 1000);
    const again = await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie);
    assert.equal(again.json.deadlineAt, a.json.deadlineAt);
    assert.equal((await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie)).json.exams[0].state, 'in_progress');
  });

  await t.test('questions are locked once a student has started', async () => {
    const r = await call('PUT', `/api/exams/${examId}`, { ...draft, title: 'Midterm exam' }, teacher.cookie);
    assert.equal(r.status, 409);
    const { questions, ...settings } = draft;
    assert.equal((await call('PUT', `/api/exams/${examId}`, { ...settings, title: 'Midterm exam' }, teacher.cookie)).status, 200);
    assert.equal((await call('GET', `/api/exams/${examId}`, undefined, teacher.cookie)).json.exam.title, 'Midterm exam');
  });

  await t.test('answers are saved, checked and the page reports are kept', async () => {
    const put = (body, who = ann) => call('PUT', `/api/exams/${examId}/attempt`, body, who.cookie);
    assert.equal((await put({ answers: { [qShout]: 'UPPER' } })).status, 200);
    assert.equal((await put({ answers: { 999999: 'x' } })).status, 400);
    assert.equal((await put({ answers: { [qShout]: 5 } })).status, 400);
    assert.equal((await put({ answers: { [qShout]: 'x'.repeat(70 * 1024) } })).status, 400);
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: {} }, bob.cookie)).status, 404); // bob has not started
    assert.equal((await put({ answers: { [qAnswer]: 'CONST42' } })).status, 200);
    const back = await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie);
    assert.deepEqual(back.json.answers, { [qShout]: 'UPPER', [qAnswer]: 'CONST42' }); // earlier saves are merged, not replaced

    const check = await call('POST', `/api/exams/${examId}/attempt/check`, { questionId: qShout, code: 'UPPER' }, ann.cookie);
    assert.equal(check.status, 200);
    assert.equal(check.json.total, 1); // the hidden test is not run
    assert.equal(check.json.passed, 1);
    const bad = await call('POST', `/api/exams/${examId}/attempt/check`, { questionId: qShout, code: 'BROKEN' }, ann.cookie);
    assert.equal(bad.json.passed, 0);
    assert.match(bad.json.compile, /broken/);

    const ev = await call('POST', `/api/exams/${examId}/attempt/events`, { events: [{ type: 'away', ms: 4000 }, { type: 'paste', n: 12 }, { type: 'nonsense' }, { type: 'copy' }] }, ann.cookie);
    assert.equal(ev.status, 200);
    const stored = await db.query('SELECT events FROM exam_attempts WHERE user_id = $1', [ann.id]);
    assert.deepEqual(stored.rows[0].events.map((e) => e.type), ['away', 'paste', 'copy']);
    assert.equal(stored.rows[0].events[0].ms, 4000);
  });

  await t.test('submitting marks the answers; a second submit is refused', async () => {
    const sub = await call('POST', `/api/exams/${examId}/attempt/submit`, { answers: { [qShout]: 'UPPER' } }, ann.cookie);
    assert.equal(sub.status, 200);
    await exams.idle();
    assert.equal((await call('POST', `/api/exams/${examId}/attempt/submit`, {}, ann.cookie)).status, 409);
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: { [qShout]: 'cheat' } }, ann.cookie)).status, 409);
    const start = await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie);
    assert.equal(start.status, 409);
    assert.equal(start.json.submitted, true);

    const results = await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie);
    assert.equal(results.status, 200);
    const row = results.json.students.find((s) => String(s.id) === String(ann.id));
    assert.equal(row.state, 'submitted');
    assert.equal(row.grading, 'done');
    assert.equal(row.points[qShout], 10); // both tests, one of them hidden
    assert.equal(row.points[qAnswer], 5);
    assert.equal(row.total, 15);
    assert.equal(row.awayCount, 1);
    assert.equal(row.awayMs, 4000);
    assert.equal(row.pastes, 1);
    const notStarted = results.json.students.find((s) => String(s.id) === String(bob.id));
    assert.equal(notStarted.state, 'not_started');
    assert.equal(notStarted.total, null);
    assert.equal(results.json.exam.totalPoints, 15);
    assert.equal((await call('GET', `/api/exams/${examId}/results`, undefined, teacher2.cookie)).status, 404);
  });

  await t.test('the teacher reads the code and test results; the student sees a score only when allowed', async () => {
    const d = await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie);
    assert.equal(d.status, 200);
    assert.equal(d.json.answers[qShout], 'UPPER');
    assert.equal(d.json.grades[qShout].results.length, 2);
    assert.equal(d.json.grades[qShout].results[1].hidden, true);
    assert.equal(d.json.total, 15);
    assert.equal((await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, ann.cookie)).status, 403);
    assert.equal((await call('GET', `/api/exams/${examId}/attempts/${bob.id}`, undefined, teacher.cookie)).status, 404);

    let mine = (await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie)).json.exams[0];
    assert.equal(mine.state, 'submitted');
    assert.equal(mine.score, null);
    assert.ok(!('grades' in mine));
    const { questions, ...settings } = draft;
    await call('PUT', `/api/exams/${examId}`, { ...settings, showScores: true }, teacher.cookie);
    mine = (await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie)).json.exams[0];
    assert.equal(mine.score, 15);
  });

  await t.test('a teacher mark wins over the tests and survives marking again', async () => {
    const put = (marks) => call('PUT', `/api/exams/${examId}/attempts/${ann.id}/marks`, { marks }, teacher.cookie);
    assert.equal((await put({ [qShout]: { points: 11 } })).status, 400); // more than the question is worth
    assert.equal((await put({ [qShout]: { points: -1 } })).status, 400);
    assert.equal((await put({ 12345: { points: 1 } })).status, 400);
    assert.equal((await put({ [qShout]: { points: 7.5, note: 'No comments in the code.' } })).status, 200);
    let d = (await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie)).json;
    assert.equal(d.total, 12.5);
    assert.equal(d.adjust[qShout].note, 'No comments in the code.');
    assert.equal((await call('POST', `/api/exams/${examId}/attempts/${ann.id}/regrade`, {}, teacher.cookie)).status, 200);
    await exams.idle();
    d = (await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie)).json;
    assert.equal(d.total, 12.5);
    assert.equal(d.grades[qShout].points, 10); // the tests' own result is unchanged
    assert.equal((await put({ [qShout]: { points: null } })).status, 200); // back to the tests' points
    d = (await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie)).json;
    assert.equal(d.total, 15);
    assert.equal((await call('PUT', `/api/exams/${examId}/attempts/${bob.id}/marks`, { marks: {} }, teacher.cookie)).status, 404);
  });

  await t.test('when the time is up the server submits and marks what was saved', async () => {
    assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, bob.cookie)).status, 200);
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: { [qAnswer]: 'CONST42' } }, bob.cookie)).status, 200);
    await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 minute' WHERE user_id = $1", [bob.id]);
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: { [qAnswer]: 'late' } }, bob.cookie)).status, 409);
    await exams.idle();
    const row = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json.students.find((s) => String(s.id) === String(bob.id));
    assert.equal(row.state, 'submitted');
    assert.equal(row.autoSubmitted, true);
    assert.equal(row.points[qAnswer], 5);
    assert.equal(row.points[qShout], 0); // nothing saved for it
    assert.equal(row.total, 5);
  });

  await t.test('a teacher can give a student more time', async () => {
    const path = `/api/exams/${examId}/attempts/${bob.id}/reopen`;
    assert.equal((await call('POST', path, { minutes: 0 }, teacher.cookie)).status, 400);
    assert.equal((await call('POST', path, { minutes: 10 }, ann.cookie)).status, 403);
    assert.equal((await call('POST', path, { minutes: 10 }, teacher.cookie)).status, 200);
    const back = await call('POST', `/api/exams/${examId}/start`, {}, bob.cookie);
    assert.equal(back.status, 200);
    assert.ok(Date.parse(back.json.deadlineAt) - Date.parse(back.json.serverNow) <= 10 * 60 * 1000);
    assert.equal(back.json.answers[qAnswer], 'CONST42');
  });

  await t.test('an exam that has not opened, or has closed, cannot be started', async () => {
    const mk = async (extra) => (await call('POST', '/api/exams', { ...draft, ...extra }, teacher.cookie)).json.exam.id;
    const later = await mk({ title: 'Later', opensAt: new Date(Date.now() + 3600e3).toISOString() });
    const over = await mk({ title: 'Over', closesAt: new Date(Date.now() - 3600e3).toISOString() });
    const soon = await mk({ title: 'Closes soon', closesAt: new Date(Date.now() + 5 * 60e3).toISOString() });
    for (const id of [later, over, soon]) await call('POST', `/api/exams/${id}/publish`, { published: true }, teacher.cookie);
    const list = (await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie)).json.exams;
    assert.equal(list.find((e) => e.id === String(later)).state, 'upcoming');
    assert.equal(list.find((e) => e.id === String(over)).state, 'closed');
    assert.equal((await call('POST', `/api/exams/${later}/start`, {}, ann.cookie)).status, 403);
    assert.equal((await call('POST', `/api/exams/${over}/start`, {}, ann.cookie)).status, 403);
    const s = await call('POST', `/api/exams/${soon}/start`, {}, ann.cookie);
    assert.equal(s.status, 200);
    assert.ok(Date.parse(s.json.deadlineAt) - Date.parse(s.json.serverNow) <= 5 * 60e3, 'the closing time ends the sitting early');
    assert.equal((await call('POST', `/api/exams/${later}/publish`, { published: false }, teacher.cookie)).status, 200);
    assert.ok(!(await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie)).json.exams.some((e) => e.id === String(later)));
  });

  await t.test('an exam cannot be published without questions, and deleting it removes the sittings', async () => {
    assert.equal((await call('POST', `/api/exams/${examId}/publish`, { published: true }, teacher2.cookie)).status, 404);
    assert.equal((await call('DELETE', `/api/exams/${examId}`, undefined, teacher2.cookie)).status, 404);
    assert.equal((await call('DELETE', `/api/exams/${examId}`, undefined, teacher.cookie)).status, 200);
    assert.equal((await call('GET', `/api/exams/${examId}`, undefined, teacher.cookie)).status, 404);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM exam_attempts WHERE exam_id = $1', [examId])).rows[0].n, 0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM exam_questions WHERE exam_id = $1', [examId])).rows[0].n, 0);
  });
});
