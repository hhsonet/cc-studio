'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');
const { normalizeOutput, sameOutput, answerAtEnd, gradeQuestion, autoPoints, storableJson } = require('../lib/examgrade');
const { cleanExam, summariseEvents, requestIp, ipSummary, deviceOf, deviceSummary } = require('../lib/exams');

// A stand-in for the Docker runner. What a "program" prints depends on its text: UPPER prints its input in capitals,
// CONST42 prints 42, NULBYTE prints a null byte, BROKEN does not compile, anything else prints nothing.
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
    const out = () => (code.includes('UPPER') ? input.toUpperCase() : code.includes('CONST42') ? '42\n' : code.includes('NULBYTE') ? 'a\0b\n' : '');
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

test('extra text is allowed only in front of the answer', () => {
  const yes = [
    ['30', '30'], ['Enter two numbers: 30', '30'], ['Enter a: Enter b: Sum = 30\n', '30'], ['Sum is 30', '30'],
    ['Enter n:\n30\n\n', '30'], ['Enter the 5 entegers:30', '30'], ['Rs.30', '30'],
    ['Enter n: Min = 3\nMax = 7', '3\n7'], ['Array: 5 2 8', '5 2 8'], ['Enter x: Prime', 'Prime'], ['Enter n: *\n**', '*\n**'],
  ];
  const no = [
    ['130', '30'], ['-30', '30'], ['3.30', '30'], ['x30', '30'], ['30.', '30'], ['30\nBye', '30'], ['31', '30'], ['', '30'],
    ['10 20 30', '30'], ['10, 20, 30', '30'], ['9 5 2 8', '5 2 8'], ['Not Prime', 'Prime'], ['not prime', 'Prime'],
    ['3\nand\n7', '3\n7'], ['3', '3\n7'], ['  *\n**', '*\n**'], ['30', ''],
  ];
  for (const [got, expected] of yes) assert.ok(answerAtEnd(got, expected), `${JSON.stringify(got)} should pass for ${JSON.stringify(expected)}`);
  for (const [got, expected] of no) assert.ok(!answerAtEnd(got, expected), `${JSON.stringify(got)} should fail for ${JSON.stringify(expected)}`);
});

test('test weights and the extra-text option change the marks', async () => {
  const tests = [{ input: 'a', expected: 'A', weight: 3 }, { input: 'b', expected: 'no' }];
  const g = await gradeQuestion(fakeRunner, { language: 'c', points: 10, tests }, 'UPPER');
  assert.deepEqual([g.passed, g.total, g.earned, g.weight], [1, 2, 3, 4]);
  assert.equal(autoPoints({ points: 10 }, g.earned, g.weight), 7.5);
  assert.deepEqual(g.results.map((r) => r.weight), [3, undefined]);
  const broken = await gradeQuestion(fakeRunner, { language: 'c', points: 10, tests }, 'BROKEN');
  assert.deepEqual([broken.earned, broken.weight], [0, 4]);

  // UPPER prints its input in capitals, so this "prints" a prompt before the answer.
  const prompted = [{ input: 'n: 30', expected: '30' }];
  assert.equal((await gradeQuestion(fakeRunner, { language: 'c', points: 10, tests: prompted }, 'UPPER')).passed, 0);
  assert.equal((await gradeQuestion(fakeRunner, { language: 'c', points: 10, tests: prompted, ignoreExtra: true }, 'UPPER')).passed, 1);
});

test('a weight must be a sensible whole number, and is kept only when it is not 1', () => {
  const exam = (weight) => cleanExam({ title: 'T', durationMin: 5, questions: [{ title: 'q', tests: [{ input: '', expected: '1', weight }] }] });
  for (const bad of [0, 101, 1.5, 'x']) assert.match(exam(bad).error, /weight/);
  assert.equal(exam(1).value.questions[0].tests[0].weight, undefined);
  assert.equal(exam(4).value.questions[0].tests[0].weight, 4);
  assert.equal(exam(4).value.questions[0].ignoreExtra, false);
});

test('output the database cannot hold is shown as symbols', () => {
  const stored = JSON.parse(storableJson({ got: 'a\0b', cut: 'x\ud83d', whole: '\ud83d\ude00', n: 2 }));
  assert.deepEqual(stored, { got: 'a\u2400b', cut: 'x\ufffd', whole: '\ud83d\ude00', n: 2 });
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

test('the student IP comes from the tunnel only when the request is from loopback', () => {
  const req = (peer, headers = {}, ip = peer) => ({ socket: { remoteAddress: peer }, headers, ip });
  assert.equal(requestIp(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }), true), '203.0.113.7');
  assert.equal(requestIp(req('::ffff:127.0.0.1', { 'cf-connecting-ip': '2001:db8::1' }), true), '2001:db8::1');
  assert.equal(requestIp(req('198.51.100.1', { 'cf-connecting-ip': '203.0.113.7' }), true), '198.51.100.1'); // straight to the port: not believed
  assert.equal(requestIp(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }), false), '127.0.0.1'); // TRUST_PROXY=false
  assert.equal(requestIp(req('127.0.0.1', { 'cf-connecting-ip': 'x; DROP' }, '192.0.2.5'), true), '192.0.2.5'); // falls back to X-Forwarded-For
  assert.equal(requestIp(req('::ffff:10.0.0.4'), true), '10.0.0.4');
  assert.deepEqual(ipSummary({ submitIp: '1.1.1.1', ips: [{ ip: '2.2.2.2' }, { ip: '1.1.1.1' }] }), { ip: '1.1.1.1', ipCount: 2 });
  assert.deepEqual(ipSummary({ submitIp: null, ips: [{ ip: '2.2.2.2' }, { ip: '3.3.3.3' }] }), { ip: '3.3.3.3', ipCount: 2 });
  assert.deepEqual(ipSummary({}), { ip: null, ipCount: 0 });
});

test('the device is read from the browser', () => {
  const label = (ua) => deviceOf(ua).label;
  assert.equal(label('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'), 'Computer · Windows · Chrome');
  assert.equal(label('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0'), 'Computer · Windows · Edge');
  assert.equal(label('Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'), 'Phone · Android · Chrome');
  assert.equal(label('Mozilla/5.0 (Linux; Android 13; SAMSUNG SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0 Safari/537.36'), 'Tablet · Android · Samsung Internet');
  assert.equal(label('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'), 'Phone · iOS · Safari');
  assert.equal(label('Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1'), 'Tablet · iOS · Chrome');
  assert.equal(label('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15'), 'Computer · macOS · Safari');
  assert.equal(label('Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0'), 'Computer · Linux · Firefox');
  assert.equal(label('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'), 'Computer · ChromeOS · Chrome');
  assert.equal(deviceOf(''), null);
  assert.deepEqual(deviceSummary({ submitDevice: 'Phone · iOS · Safari', devices: [{ label: 'a' }, { label: 'b' }] }), { device: 'Phone · iOS · Safari', deviceCount: 2 });
  assert.deepEqual(deviceSummary({ devices: [{ label: 'a' }, { label: 'b' }] }), { device: 'b', deviceCount: 2 });
  assert.deepEqual(deviceSummary({}), { device: null, deviceCount: 0 });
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

  const call = async (method, path, body, cookie, extra) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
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

  await t.test('weights and extra text are saved, and used when the student checks and submits', async () => {
    const made = await call('POST', '/api/exams', {
      classId: klass.id, title: 'Weighted', durationMin: 10,
      questions: [{ title: 'Prompted', points: 10, ignoreExtra: true, tests: [{ input: 'n: 30', expected: '30', weight: 3 }, { input: 'x', expected: 'no' }] }],
    }, teacher.cookie);
    assert.equal(made.status, 201);
    const id = made.json.exam.id;
    const [q] = (await call('GET', `/api/exams/${id}`, undefined, teacher.cookie)).json.questions;
    assert.equal(q.ignoreExtra, true);
    assert.deepEqual(q.tests.map((x) => x.weight), [3, undefined]);
    await call('POST', `/api/exams/${id}/publish`, { published: true }, teacher.cookie);
    assert.equal((await call('POST', `/api/exams/${id}/start`, {}, bob.cookie)).status, 200);
    assert.equal((await call('POST', `/api/exams/${id}/attempt/check`, { questionId: q.id, code: 'UPPER' }, bob.cookie)).json.passed, 1);
    assert.equal((await call('POST', `/api/exams/${id}/attempt/submit`, { answers: { [q.id]: 'UPPER' } }, bob.cookie)).status, 200);
    await exams.idle();
    const d = (await call('GET', `/api/exams/${id}/attempts/${bob.id}`, undefined, teacher.cookie)).json;
    assert.equal(d.grades[q.id].points, 7.5);
    assert.equal(d.total, 7.5);
    assert.equal((await call('DELETE', `/api/exams/${id}`, undefined, teacher.cookie)).status, 200);
  });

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

  await t.test('the Home page lists exams across all my classes', async () => {
    const mine = await call('GET', '/api/exams/mine', undefined, ann.cookie);
    assert.equal(mine.status, 200);
    assert.equal(mine.json.role, 'student');
    assert.ok(mine.json.serverNow);
    assert.equal(mine.json.exams.length, 1);
    assert.equal(mine.json.exams[0].className, 'CS101');
    assert.equal(mine.json.exams[0].state, 'open');
    assert.deepEqual((await call('GET', '/api/exams/mine', undefined, outsider.cookie)).json.exams, []); // not in the class
    const t1 = await call('GET', '/api/exams/mine', undefined, teacher.cookie);
    assert.equal(t1.json.role, 'teacher');
    assert.equal(t1.json.exams[0].sitting, 0);
    assert.deepEqual((await call('GET', '/api/exams/mine', undefined, teacher2.cookie)).json.exams, []);
    assert.equal((await call('GET', '/api/exams/mine')).status, 401);

    // ...and the newest assignments, with how far I got
    const { rows } = await db.query(
      "INSERT INTO assignments (class_id, title, folder, files) VALUES ($1, 'Lab 1', 'lab-1', $2) RETURNING id", [klass.id, JSON.stringify({ 'main.c': 'int main(){}' })]);
    let recent = await call('GET', '/api/classes/recent', undefined, ann.cookie);
    assert.equal(recent.status, 200);
    assert.deepEqual(recent.json.items.map((a) => [a.title, a.className, a.status, a.fileCount]), [['Lab 1', 'CS101', 'none', 1]]);
    assert.ok(!('files' in recent.json.items[0]));
    assert.equal((await call('POST', `/api/classes/${klass.id}/assignments/${rows[0].id}/start`, {}, ann.cookie)).status, 200);
    recent = await call('GET', '/api/classes/recent', undefined, ann.cookie);
    assert.equal(recent.json.items[0].status, 'started');
    assert.deepEqual((await call('GET', '/api/classes/recent', undefined, outsider.cookie)).json.items, []);
    assert.deepEqual((await call('GET', '/api/classes/recent', undefined, teacher.cookie)).json.items, []);
    await db.query('DELETE FROM assignments WHERE id = $1', [rows[0].id]);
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
    // The answers live in a folder named from the exam's random code and the student's ID (or username without one).
    const { code: examCode } = (await db.query('SELECT code FROM exams WHERE id = $1', [examId])).rows[0];
    assert.match(examCode, /^exam-\d{6}$/);
    assert.equal(a.json.folder, `${examCode}-u${ann.id}`); // no student ID and no username yet
    await db.query("UPDATE users SET student_id = '2021/001 x' WHERE id = $1", [ann.id]);
    assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie)).json.folder, `${examCode}-2021_001_x`);
    assert.equal((await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie)).json.folder, `${examCode}-2021_001_x`);
    const left = Date.parse(a.json.deadlineAt) - Date.parse(a.json.serverNow);
    assert.ok(left > 29 * 60 * 1000 && left <= 30 * 60 * 1000);
    const again = await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie);
    assert.equal(again.json.deadlineAt, a.json.deadlineAt);
    assert.equal(String((await call('GET', '/api/exams/next', undefined, ann.cookie)).json.sitting.id), String(examId));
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
    // From another network (the tunnel passes the real address in CF-Connecting-IP); a nonsense value is ignored.
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: {} }, ann.cookie, { 'cf-connecting-ip': '198.51.100.9' })).status, 200);
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: {} }, ann.cookie, { 'cf-connecting-ip': '<script>' })).status, 200);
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
    assert.deepEqual(stored.rows[0].events.map((e) => e.type), ['check', 'check', 'away', 'paste', 'copy']); // the two checks above are logged too
    assert.deepEqual(stored.rows[0].events.slice(0, 2).map((e) => [e.q, e.passed, e.total]), [[String(qShout), 1, 1], [String(qShout), 0, 1]]);
    assert.equal(stored.rows[0].events[2].ms, 4000);
  });

  await t.test('a student may submit again until the time is up; the last submission counts', async () => {
    const submit = (body, ip) => call('POST', `/api/exams/${examId}/attempt/submit`, body, ann.cookie, ip && { 'cf-connecting-ip': ip });
    const first = await submit({ answers: { [qShout]: 'wrong' } }, '198.51.100.9');
    assert.equal(first.status, 200);
    assert.equal(first.json.count, 1);
    await exams.idle();
    let row = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json.students.find((s) => String(s.id) === String(ann.id));
    assert.equal(row.state, 'submitted');
    assert.equal(row.open, true);
    assert.equal(row.points[qShout], 0);

    // Still open: she can keep working, come back, and the page knows what was submitted.
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: { [qShout]: 'still typing' } }, ann.cookie)).status, 200);
    const back = await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie);
    assert.equal(back.status, 200);
    assert.equal(back.json.submissionCount, 1);
    assert.equal(back.json.submitted[qShout], 'wrong');
    assert.equal(back.json.answers[qShout], 'still typing');
    // The page's own submit at 0:00 does not replace a submission she made.
    const auto = await submit({ answers: { [qShout]: 'still typing' }, auto: true });
    assert.equal(auto.json.kept, true);
    assert.equal(auto.json.count, 1);

    const PHONE = 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';
    const second = await call('POST', `/api/exams/${examId}/attempt/submit`, { answers: { [qShout]: 'UPPER' } }, ann.cookie, { 'cf-connecting-ip': '203.0.113.7', 'user-agent': PHONE });
    assert.equal(second.status, 200);
    assert.equal(second.json.count, 2);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await call('GET', `/api/activity/${ann.id}`, undefined, teacher.cookie)).json.totals.submits, 2); // her own submits; the page's time-up call does not count
    await exams.idle();
    const results = await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie);
    row = results.json.students.find((s) => String(s.id) === String(ann.id));
    assert.equal(row.submissionCount, 2);
    assert.equal(row.grading, 'done');
    assert.equal(row.points[qShout], 10); // both tests, one of them hidden: only the last submission is marked
    assert.equal(row.points[qAnswer], 5);
    assert.equal(row.total, 15);
    assert.equal(row.awayCount, 1);
    assert.equal(row.awayMs, 4000);
    assert.equal(row.pastes, 1);
    assert.equal(row.ip, '203.0.113.7'); // the IP of the submission that counts
    assert.equal(row.ipCount, 3); // 127.0.0.1 (started here), 198.51.100.9, 203.0.113.7
    assert.equal(row.device, 'Phone · Android · Chrome'); // the device of the submission that counts
    assert.equal(row.deviceCount, 2); // the test client (Node's fetch) and the phone
    const notStarted = results.json.students.find((s) => String(s.id) === String(bob.id));
    assert.equal(notStarted.state, 'not_started');
    assert.equal(notStarted.total, null);
    assert.equal(results.json.exam.totalPoints, 15);
    assert.equal((await call('GET', `/api/exams/${examId}/results`, undefined, teacher2.cookie)).status, 404);

    // Every submission is kept for the teacher.
    const d = (await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie)).json;
    assert.deepEqual(d.submissions.map((x) => [x.answers[qShout], x.ip, x.auto]), [['wrong', '198.51.100.9', false], ['UPPER', '203.0.113.7', false]]);
    assert.equal(d.submissions[1].device, 'Phone · Android · Chrome');
    assert.equal(d.student.submitDevice, 'Phone · Android · Chrome');
    assert.equal(d.student.devices.length, 2);
    assert.equal(d.student.devices[1].ip, '203.0.113.7');

    // Time up: nothing more is accepted.
    await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 minute' WHERE user_id = $1 AND exam_id = $2", [ann.id, examId]);
    assert.equal((await submit({ answers: { [qShout]: 'late' } })).status, 409);
    assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: { [qShout]: 'late' } }, ann.cookie)).status, 409);
    const closed = await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie);
    assert.equal(closed.status, 409);
    assert.equal(closed.json.submitted, true);
    row = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json.students.find((s) => String(s.id) === String(ann.id));
    assert.equal(row.open, false);
    assert.equal(row.total, 15);
  });

  await t.test('the teacher reads the code and test results; the student sees a score only when allowed', async () => {
    const d = await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie);
    assert.equal(d.status, 200);
    assert.equal(d.json.answers[qShout], 'UPPER');
    assert.equal(d.json.grades[qShout].results.length, 2);
    assert.equal(d.json.grades[qShout].results[1].hidden, true);
    assert.equal(d.json.total, 15);
    assert.equal(d.json.student.startIp, '127.0.0.1');
    assert.equal(d.json.student.submitIp, '203.0.113.7');
    assert.deepEqual(d.json.student.ips.map((x) => x.ip), ['127.0.0.1', '198.51.100.9', '203.0.113.7']);
    assert.ok(d.json.student.ips.every((x) => x.at));
    assert.equal((await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, ann.cookie)).status, 403);
    assert.equal((await call('GET', `/api/exams/${examId}/attempts/${bob.id}`, undefined, teacher.cookie)).status, 404);

    // Her lists open again only when her time is up (tests/examlock.test.js).
    await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 second' WHERE user_id = $1 AND deadline_at > now()", [ann.id]);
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
    assert.equal(row.ip, '127.0.0.1'); // nobody pressed Submit: the last IP seen
    const detail = (await call('GET', `/api/exams/${examId}/attempts/${bob.id}`, undefined, teacher.cookie)).json;
    assert.equal(detail.student.submitIp, null);
    assert.equal(detail.submissions.length, 1);
    assert.equal(detail.submissions[0].auto, true);
    assert.equal(detail.answers[qAnswer], 'CONST42');
    assert.equal(row.points[qAnswer], 5);
    assert.equal(row.points[qShout], 0); // nothing saved for it
    assert.equal(row.total, 5);
  });

  await t.test('a teacher can give a student more time, during the sitting or after it', async () => {
    const path = `/api/exams/${examId}/attempts/${bob.id}/reopen`;
    const left = (j) => Date.parse(j.deadlineAt) - Date.parse(j.serverNow);
    assert.equal((await call('POST', path, { minutes: 0 }, teacher.cookie)).status, 400);
    assert.equal((await call('POST', path, { minutes: 241 }, teacher.cookie)).status, 400);
    assert.equal((await call('POST', path, { minutes: 10 }, ann.cookie)).status, 403);
    assert.equal((await call('POST', `/api/exams/${examId}/attempts/999999/reopen`, { minutes: 10 }, teacher.cookie)).status, 404);
    // Bob was submitted when his time ran out: the sitting opens again for 10 minutes, answers kept.
    assert.equal((await call('POST', path, { minutes: 10 }, teacher.cookie)).status, 200);
    const back = await call('POST', `/api/exams/${examId}/start`, {}, bob.cookie);
    assert.equal(back.status, 200);
    assert.ok(left(back.json) > 9 * 60e3 && left(back.json) <= 10 * 60e3);
    assert.equal(back.json.answers[qAnswer], 'CONST42');
    const row = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json.students.find((s) => String(s.id) === String(bob.id));
    assert.equal(row.state, 'in_progress');
    // While he is sitting, 5 more minutes are added to what is left (not reset to 5).
    assert.equal((await call('POST', path, { minutes: 5 }, teacher.cookie)).status, 200);
    const status = await call('GET', `/api/exams/${examId}/attempt`, undefined, bob.cookie);
    assert.equal(status.status, 200);
    assert.ok(left(status.json) > 14 * 60e3 && left(status.json) <= 15 * 60e3);
    assert.equal((await call('GET', `/api/exams/${examId}/attempt`, undefined, ann.cookie)).status, 409); // ann has submitted
    // Ann submitted herself and her time is up: more time opens it again, and her submission keeps counting until she submits again.
    assert.equal((await call('POST', `/api/exams/${examId}/attempts/${ann.id}/reopen`, { minutes: 3 }, teacher.cookie)).status, 200);
    const annRow = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json.students.find((s) => String(s.id) === String(ann.id));
    assert.equal(annRow.state, 'submitted');
    assert.equal(annRow.open, true);
    assert.equal(annRow.total, 15);
    assert.equal((await call('GET', `/api/exams/${examId}/attempt`, undefined, ann.cookie)).status, 200);
    await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 minute' WHERE user_id = $1 AND exam_id = $2", [ann.id, examId]);
  });

  await t.test('answers are recorded as they grow, compiles are logged, and unusual activity is flagged', async () => {
    // Bob is sitting (he was given more time above). He types a little, then 400 characters arrive at once.
    const put = (code) => call('PUT', `/api/exams/${examId}/attempt`, { answers: { [qShout]: code } }, bob.cookie);
    assert.equal((await put('int main(void) {')).status, 200);
    assert.equal((await put('int main(void) { return 0; }')).status, 200); // a small change within 10 s: no new snapshot
    assert.equal((await put(`int main(void) {\n${'    puts("x");\n'.repeat(25)}}`)).status, 200);
    await exams.noteRun(bob.id, { entry: 'exam-123456-ann/Q1.c', ok: false });
    await exams.noteRun(bob.id, { entry: 'notes/other.c', ok: true }); // not an exam file: ignored
    await exams.noteRun(ann.id, { entry: 'exam-123456-ann/Q1.c', ok: true }); // her time is up: ignored

    const h = await call('GET', `/api/exams/${examId}/attempts/${bob.id}/history`, undefined, teacher.cookie);
    assert.equal(h.status, 200);
    const mine = h.json.snapshots.filter((x) => x.questionId === qShout);
    assert.equal(mine.length, 2);
    assert.equal(mine[0].code, 'int main(void) {');
    assert.match(mine[1].code, /puts/);
    assert.equal((await call('GET', `/api/exams/${examId}/attempts/${bob.id}/history`, undefined, ann.cookie)).status, 403);

    const d = (await call('GET', `/api/exams/${examId}/attempts/${bob.id}`, undefined, teacher.cookie)).json;
    const runs = d.events.filter((e) => e.type === 'run');
    assert.deepEqual(runs.map((e) => [e.q, e.ok]), [[qShout, false]]);
    assert.equal(d.flags[0].level, 'high');
    assert.equal(d.flags[0].code, 'jump');
    assert.equal(d.flags[0].questionId, qShout);
    const row = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json.students.find((s) => String(s.id) === String(bob.id));
    assert.equal(row.flagLevel, 'high');
    assert.ok(row.flagCount >= 1);
    assert.match(row.flags[0].text, /appeared within/);
  });

  await t.test('answers that look alike are listed for the teacher only', async () => {
    const copied = `int main(void) {\n int n, a[100]; scanf("%d", &n);\n for (int i = 0; i < n; i++) scanf("%d", &a[i]);\n for (int i = 0; i < n - 1; i++)\n  for (int j = 0; j < n - 1 - i; j++)\n   if (a[j] > a[j + 1]) { int t = a[j]; a[j] = a[j + 1]; a[j + 1] = t; }\n printf("%d\\n", a[0]);\n return 0;\n}\n`;
    const renamed = copied.replace(/\ba\[/g, 'xs[').replace(/a\[100\]/, 'xs[100]').replace(/\bn\b/g, 'count').replace(/\bt\b/g, 'tmp');
    await db.query("UPDATE exam_attempts SET answers = answers || $2::jsonb, final_answers = COALESCE(final_answers, '{}') || $2::jsonb WHERE user_id = $1 AND exam_id = $3", [ann.id, JSON.stringify({ [qShout]: copied }), examId]);
    await db.query('UPDATE exam_attempts SET answers = answers || $2::jsonb WHERE user_id = $1 AND exam_id = $3', [bob.id, JSON.stringify({ [qShout]: renamed }), examId]);
    const r = await call('GET', `/api/exams/${examId}/similarity`, undefined, teacher.cookie);
    assert.equal(r.status, 200);
    const q = r.json.questions.find((x) => x.id === qShout);
    assert.equal(q.answers, 2);
    assert.equal(q.pairs.length, 1);
    assert.ok(q.pairs[0].score >= 0.9);
    assert.deepEqual([q.pairs[0].a, q.pairs[0].b].sort(), [String(ann.id), String(bob.id)].sort());
    assert.equal(r.json.students[ann.id].fullName, 'Name of ann@example.com');
    assert.ok(!JSON.stringify(r.json.students).includes('answers'));
    assert.equal(r.json.questions.find((x) => x.id === qAnswer).pairs.length, 0); // 'CONST42' is far too short to judge

    const cmp = await call('GET', `/api/exams/${examId}/similarity/${qShout}/${ann.id}/${bob.id}`, undefined, teacher.cookie);
    assert.equal(cmp.status, 200);
    assert.equal(cmp.json.a.code, copied);
    assert.ok(cmp.json.a.lines.length > 3 && cmp.json.b.lines.length > 3);
    assert.equal((await call('GET', `/api/exams/${examId}/similarity/${qShout}/${ann.id}/999999`, undefined, teacher.cookie)).status, 404);
    assert.equal((await call('GET', `/api/exams/${examId}/similarity`, undefined, teacher2.cookie)).status, 404);
    assert.equal((await call('GET', `/api/exams/${examId}/similarity`, undefined, ann.cookie)).status, 403);
  });

  await t.test('one exam can be given to several classes', async () => {
    await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 second' WHERE user_id = $1 AND deadline_at > now()", [ann.id]); // ann is not mid-exam here
    const cs102 = (await call('POST', '/api/classes', { name: 'CS102' }, teacher.cookie)).json.class;
    const spare = (await call('POST', '/api/classes', { name: 'Spare' }, teacher.cookie)).json.class;
    const other = (await call('POST', '/api/classes', { name: 'Not mine' }, teacher2.cookie)).json.class;
    const cara = await signup('cara@example.com', 'student');
    assert.equal((await call('POST', '/api/classes/join', { code: cs102.code }, cara.cookie)).status, 200);

    assert.equal((await call('POST', '/api/exams', { ...draft, classId: undefined, classIds: [] }, teacher.cookie)).status, 400);
    assert.equal((await call('POST', '/api/exams', { ...draft, classId: undefined, classIds: [klass.id, other.id] }, teacher.cookie)).status, 404);
    const made = await call('POST', '/api/exams', { ...draft, title: 'Shared final', classId: undefined, classIds: [klass.id, cs102.id] }, teacher.cookie);
    assert.equal(made.status, 201);
    const id = made.json.exam.id;
    assert.deepEqual((await call('GET', `/api/exams/${id}`, undefined, teacher.cookie)).json.exam.classIds.map(String).sort(), [String(klass.id), String(cs102.id)].sort());
    await call('POST', `/api/exams/${id}/publish`, { published: true }, teacher.cookie);

    // It shows up in both classes, for the teacher and for each class's students.
    for (const c of [klass, cs102]) assert.ok((await call('GET', `/api/exams?class=${c.id}`, undefined, teacher.cookie)).json.exams.some((e) => e.id === String(id)));
    const caraList = (await call('GET', `/api/exams?class=${cs102.id}`, undefined, cara.cookie)).json.exams;
    assert.equal(caraList.length, 1);
    assert.equal(caraList[0].className, 'CS102');
    assert.ok(!(await call('GET', '/api/exams/mine', undefined, outsider.cookie)).json.exams.some((e) => e.id === String(id)));
    const paper = await call('POST', `/api/exams/${id}/start`, {}, cara.cookie);
    assert.equal(paper.status, 200);
    assert.equal(String(paper.json.exam.classId), String(cs102.id)); // the done page links back to her own class

    const results = (await call('GET', `/api/exams/${id}/results`, undefined, teacher.cookie)).json;
    assert.equal(results.exam.classCount, 2);
    const byName = Object.fromEntries(results.students.map((x) => [x.email, x]));
    assert.equal(byName['cara@example.com'].className, 'CS102');
    assert.equal(byName['cara@example.com'].state, 'in_progress');
    assert.equal(byName['ann@example.com'].className, 'CS101');
    assert.ok(!byName['out@example.com']);

    // CS102 cannot be taken off now that Cara has started; CS101 can (nobody there started), and the exam moves home.
    const { questions, ...settings } = draft;
    const put = (classIds) => call('PUT', `/api/exams/${id}`, { ...settings, title: 'Shared final', classId: undefined, classIds }, teacher.cookie);
    const blocked = await put([klass.id]);
    assert.equal(blocked.status, 409);
    assert.match(blocked.json.error, /CS102/);
    assert.equal((await put([cs102.id])).status, 200);
    assert.ok(!(await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie)).json.exams.some((e) => e.id === String(id)));
    assert.equal((await call('POST', `/api/exams/${id}/start`, {}, ann.cookie)).status, 404);
    assert.equal((await db.query('SELECT class_id FROM exams WHERE id = $1', [id])).rows[0].class_id, String(cs102.id));

    // Deleting the exam's home class keeps an exam that other classes still have.
    assert.equal((await put([spare.id, cs102.id])).status, 200);
    await db.query('UPDATE exams SET class_id = $2 WHERE id = $1', [id, spare.id]);
    assert.equal((await call('DELETE', `/api/classes/${spare.id}`, undefined, teacher.cookie)).status, 200);
    const kept = await call('GET', `/api/exams/${id}`, undefined, teacher.cookie);
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.json.exam.classIds.map(String), [String(cs102.id)]);
    assert.equal((await call('DELETE', `/api/exams/${id}`, undefined, teacher.cookie)).status, 200);
  });

  await t.test('an exam that has not opened, or has closed, cannot be started', async () => {
    await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 second' WHERE user_id = $1 AND deadline_at > now()", [ann.id]); // ann is not mid-exam here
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
    await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 second' WHERE user_id = $1 AND deadline_at > now()", [ann.id]);
    assert.equal((await call('POST', `/api/exams/${later}/publish`, { published: false }, teacher.cookie)).status, 200);
    assert.ok(!(await call('GET', `/api/exams?class=${klass.id}`, undefined, ann.cookie)).json.exams.some((e) => e.id === String(later)));
  });

  await t.test('a program that prints a null byte is still marked', async () => {
    await db.query('UPDATE exam_attempts SET final_answers = $3::jsonb WHERE exam_id = $1 AND user_id = $2', [examId, ann.id, JSON.stringify({ [qShout]: 'NULBYTE' })]);
    assert.equal((await call('POST', `/api/exams/${examId}/attempts/${ann.id}/regrade`, {}, teacher.cookie)).status, 200);
    await exams.idle();
    const d = (await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie)).json;
    assert.equal((await db.query('SELECT grading FROM exam_attempts WHERE exam_id = $1 AND user_id = $2', [examId, ann.id])).rows[0].grading, 'done');
    assert.equal(d.grades[qShout].results[0].got, 'a\u2400b\n');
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
