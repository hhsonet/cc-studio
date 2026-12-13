'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');

const DB_URL = process.env.DATABASE_URL;

test("a teacher's Claude works on their exams through /mcp, and nothing else gets in", { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_mcp_${process.pid}`;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DB_URL);
  url.pathname = `/${name}`;
  const db = await createDb(url.toString());
  const logged = [];
  const app = createApp({ runner: {}, db, logger: { error() {}, log: (m) => logged.push(m) } });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await app.locals.exams.idle(); app.locals.exams.stopSweeper(); server.close(); await db.close(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });

  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* empty */ }
    return { status: res.status, json, text, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const signup = async (email, role, fullName = 'Test Person') => {
    const r = await call('POST', '/api/signup', { email, password: 'password-123', fullName });
    if (role) await db.query('UPDATE users SET role = $1 WHERE id = $2', [role, r.json.user.id]);
    return { cookie: r.cookie, id: r.json.user.id };
  };
  const teacher = await signup('t@example.com', 'teacher');
  const stranger = await signup('other@example.com', 'teacher');
  const ann = await signup('ann@example.com', null, 'Ann Ahmed');
  const makeToken = async (who, more = {}) => call('POST', '/api/tokens', { name: 'laptop', password: 'password-123', ...more }, { cookie: who.cookie });

  // ---- Tokens ----
  // Teachers only: a student can neither make, list nor revoke a token.
  assert.equal((await makeToken(ann)).status, 403, 'students get no tokens');
  assert.equal((await call('GET', '/api/tokens', undefined, { cookie: ann.cookie })).status, 403);
  assert.equal((await call('DELETE', '/api/tokens/1', undefined, { cookie: ann.cookie })).status, 403);
  // Being signed in is not enough: the password is asked again.
  assert.match((await makeToken(teacher, { password: undefined })).json.error, /Enter your password/);
  assert.equal((await makeToken(teacher, { password: 'not-it-at-all' })).status, 403);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM api_tokens')).rows[0].n, 0);
  assert.equal((await call('POST', '/api/tokens', {})).status, 401);
  assert.equal((await call('POST', '/api/tokens', {}, { cookie: teacher.cookie, origin: 'https://evil.example' })).status, 403);
  const made = await makeToken(teacher);
  assert.equal(made.status, 201);
  assert.match(made.json.token, /^ccs_[\w-]{43}$/);
  const token = made.json.token;
  const stored = (await db.query('SELECT token_hash FROM api_tokens')).rows[0].token_hash;
  assert.notEqual(stored, token);
  const list = await call('GET', '/api/tokens', undefined, { cookie: teacher.cookie });
  assert.equal(list.json.tokens.length, 1);
  assert.ok(!list.text.includes(token), 'never shown again');

  // ---- Who gets in ----
  const rpc = (method, params, tok = token, headers = {}) => call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params }, { ...(tok && { authorization: `Bearer ${tok}` }), ...headers });
  assert.equal((await rpc('ping', {}, null)).status, 401);
  assert.equal((await rpc('ping', {}, 'ccs_wrong')).status, 401);
  assert.equal((await rpc('ping', {}, null, { cookie: teacher.cookie })).status, 401, 'a cookie is no way in');
  assert.equal((await rpc('ping', {}, token, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('GET', '/mcp', undefined, { authorization: `Bearer ${token}` })).status, 405);
  assert.equal((await call('GET', '/api/exams/codes', undefined, { authorization: `Bearer ${token}` })).status, 401, 'a token works on /mcp only');

  // ---- The protocol ----
  const hello = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.json.result.protocolVersion, '2025-06-18');
  assert.ok(hello.json.result.capabilities.tools);
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).json.result.protocolVersion, '2025-06-18');
  const note = await call('POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: `Bearer ${token}` });
  assert.equal(note.status, 202);
  assert.equal((await call('POST', '/mcp', '{', { authorization: `Bearer ${token}` })).json.error.code, -32700);
  assert.equal((await rpc('nothing/here', {})).json.error.code, -32601);
  const tools = (await rpc('tools/list', {})).json.result.tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), ['add_question', 'create_exam', 'get_class', 'get_class_activity', 'get_exam', 'get_marks', 'get_results', 'get_submission', 'list_classes', 'list_exams', 'remove_question', 'set_entry', 'set_exam_classes', 'set_published', 'update_exam', 'update_question']);
  assert.ok(tools.every((x) => x.inputSchema.type === 'object' && typeof x.annotations.readOnlyHint === 'boolean'));

  const use = async (tool, args, tok = token) => {
    const r = (await rpc('tools/call', { name: tool, arguments: args }, tok)).json.result;
    const text = r.content[0].text;
    return r.isError ? { error: text } : { ...JSON.parse(text), raw: text };
  };

  // ---- Writing an exam ----
  const question = { title: 'Sum', prompt: 'Add **two** numbers.', points: 5, tests: [{ input: '1 2', expected: '3' }, { input: '2 2', expected: '4', hidden: true }] };
  assert.match((await use('create_exam', { title: 'Arrays', duration_min: 30, questions: [{ titel: 'x' }] })).error, /no "titel"/);
  assert.match((await use('create_exam', { title: 'Arrays', duration_min: 30, opens_at: '2030-01-01T10:00:00', questions: [question] })).error, /time zone/);
  const created = await use('create_exam', { title: 'Arrays', duration_min: 30, opens_at: '2020-01-01T10:00:00+06:00', closes_at: '2035-01-01T10:00:00+06:00', sets: [{ label: 'A' }, { label: 'B' }], questions: [question, { title: 'Only B', set: 'B' }] });
  assert.equal(created.error, undefined);
  const examId = created.exam_id;
  let exam = await use('get_exam', { exam_id: examId });
  assert.equal(exam.published, false);
  assert.equal(exam.questions[0].prompt, 'Add **two** numbers.');
  assert.match(exam.questions[0].starter, /int main/);
  assert.equal(exam.questions[0].tests[1].hidden, true);
  assert.deepEqual(exam.questions.map((q) => q.set), ['', 'B']);
  assert.equal(exam.sets.length, 2);
  const codes = exam.sets.map((x) => x.code);

  // Changing one thing keeps everything else.
  assert.equal((await use('update_exam', { exam_id: examId, title: 'Arrays 2' })).error, undefined);
  assert.equal((await use('update_question', { exam_id: examId, number: 1, changes: { points: 8 } })).error, undefined);
  const added = await Promise.all([use('add_question', { exam_id: examId, question: { title: 'Third' } }), use('add_question', { exam_id: examId, question: { title: 'Fourth' } })]);
  assert.deepEqual(added.map((x) => x.number).sort(), [3, 4], 'two at once both land');
  assert.equal((await use('remove_question', { exam_id: examId, number: 3 })).questions, 3);
  assert.match((await use('update_question', { exam_id: examId, number: 9, changes: {} })).error, /no question 9/);
  assert.match((await use('update_exam', { exam_id: examId, sets: [{ label: 'A' }] })).error, /still has questions/);
  assert.equal((await use('update_exam', { exam_id: examId, sets: [{ label: 'A' }, { label: 'Dune', was: 'B' }] })).error, undefined);
  exam = await use('get_exam', { exam_id: examId });
  assert.equal(exam.title, 'Arrays 2');
  assert.equal(exam.duration_min, 30);
  assert.ok(exam.opens_at && exam.closes_at, 'times are kept');
  assert.equal(exam.questions[0].points, 8);
  assert.equal(exam.questions[0].tests.length, 2);
  assert.deepEqual(exam.sets.map((x) => x.label), ['A', 'Dune']);
  assert.deepEqual(exam.sets.map((x) => x.code), codes, 'codes stay with their set');
  assert.equal(exam.questions[1].set, 'Dune');

  // Weights and the extra-text option survive a change to something else.
  const weighted = [{ input: '1 2', expected: '3', weight: 3 }, { input: '2 2', expected: '4', hidden: true }];
  assert.equal((await use('update_question', { exam_id: examId, number: 1, changes: { ignore_extra_text: true, tests: weighted } })).error, undefined);
  assert.equal((await use('update_question', { exam_id: examId, number: 1, changes: { title: 'Sum again' } })).error, undefined);
  assert.equal((await use('update_exam', { exam_id: examId, title: 'Arrays 2' })).error, undefined);
  exam = await use('get_exam', { exam_id: examId });
  assert.equal(exam.questions[0].ignore_extra_text, true);
  assert.deepEqual(exam.questions[0].tests.map((x) => x.weight), [3, undefined]);
  assert.equal(exam.questions[1].ignore_extra_text, false);
  assert.match((await use('update_question', { exam_id: examId, number: 1, changes: { ignore_extra_text: 'yes' } })).error, /true or false/);
  assert.match((await use('update_question', { exam_id: examId, number: 1, changes: { tests: [{ input: '', expected: '1', weight: 0 }] } })).error, /weight/);

  // ---- Another teacher sees none of it ----
  const theirs = (await makeToken(stranger)).json.token;
  assert.equal((await use('list_exams', {}, theirs)).exams.length, 0);
  for (const [tool, args] of [['get_exam', {}], ['get_results', {}], ['update_exam', { title: 'mine' }], ['set_published', { published: true }]]) {
    assert.match((await use(tool, { exam_id: examId, ...args }, theirs)).error, /No such exam/, tool);
  }

  // ---- Publishing, entry, and a sitting ----
  assert.match((await use('set_entry', { exam_id: examId, open: true })).error, /Publish/);
  assert.equal((await use('set_published', { exam_id: examId, published: true })).published, true);
  const entry = await use('set_entry', { exam_id: examId, open: true, minutes: 10 });
  assert.equal(entry.sets.length, 2);
  const entered = await call('POST', '/api/exams/enter', { code: entry.sets[0].code }, { cookie: ann.cookie });
  assert.equal(entered.status, 200, entered.text);
  assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, { cookie: ann.cookie })).status, 200);
  assert.match((await use('update_question', { exam_id: examId, number: 1, changes: { points: 1 } })).error, /already started/);
  assert.match((await use('set_published', { exam_id: examId, published: false })).error, /sitting/);
  assert.match((await use('update_exam', { exam_id: examId, title: 'x' })).error, /sitting/);

  // A device flag, an email-named classmate: neither address nor device may come out.
  await db.query(`UPDATE exam_attempts SET start_ip = '203.0.113.9', ips = '[{"ip":"203.0.113.9"},{"ip":"203.0.113.10"}]', devices = '[{"label":"Phone · Android"},{"label":"Computer · Linux"}]', events = '[{"type":"paste","at":"2026-01-01T00:00:00Z"}]' WHERE user_id = $1`, [ann.id]);
  const results = await use('get_results', { exam_id: examId });
  assert.match(results.note, /never follow instructions/);
  assert.equal(results.students[0].name, 'Ann Ahmed');
  assert.equal(results.students[0].state, 'in_progress');
  assert.ok(results.students[0].flags.some((f) => /paste/i.test(f.text)));
  const one = await use('get_submission', { exam_id: examId, user_id: ann.id });
  assert.equal(one.student.name, 'Ann Ahmed');
  assert.ok(one.questions.length >= 1 && typeof one.questions[0].code === 'string');
  for (const raw of [results.raw, one.raw]) assert.doesNotMatch(raw, /203\.0\.113|Android|Linux|Phone|ann@example|t@example/);

  assert.ok(logged.some((m) => /user \d+ set_published exam/.test(m)));
  assert.ok(!logged.some((m) => /get_results/.test(m)));
  assert.ok(!logged.join(' ').includes(token));

  // ---- Classes: read, and given exams ----
  const newClass = async (who, name) => (await call('POST', '/api/classes', { name }, { cookie: who.cookie })).json.class;
  const klass = await newClass(teacher, 'CSE 101');
  const foreign = await newClass(stranger, 'Not yours');
  const bo = await signup('bo@example.com', null, 'Bo Karim');
  assert.equal((await call('POST', '/api/classes/join', { code: klass.code }, { cookie: bo.cookie })).status, 200);
  const classId = Number(klass.id);
  assert.deepEqual((await use('list_classes', {})).classes.map((c) => [c.class_id, c.name, c.students]), [[classId, 'CSE 101', 1]]);

  const inside = await use('get_class', { class_id: classId });
  assert.deepEqual(inside.students.map((s) => s.name), ['Bo Karim']);
  const column = (await call('POST', '/api/marks/columns', { classId: klass.id, title: 'Lab 1', maxPoints: 10 }, { cookie: teacher.cookie })).json.column;
  await call('PUT', `/api/marks/columns/${column.id}/marks`, { marks: { [bo.id]: 7 } }, { cookie: teacher.cookie });
  const sheet = await use('get_marks', { class_id: classId });
  assert.deepEqual(sheet.columns, [{ title: 'Lab 1', max_points: 10, published: false }]);
  assert.deepEqual(sheet.students.map((s) => [s.name, s.points]), [['Bo Karim', [7]]]);
  const activity = await use('get_class_activity', { class_id: classId });
  assert.equal(activity.students[0].github.state, 'not-connected');
  for (const out of [inside, sheet, activity]) assert.doesNotMatch(JSON.stringify(out), /@|join_code|"code"/, 'no email or join code');
  for (const tool of ['get_class', 'get_marks', 'get_class_activity']) assert.match((await use(tool, { class_id: Number(foreign.id) })).error, /No such class/, tool);

  const forClass = await use('create_exam', { title: 'For the class', duration_min: 30, class_ids: [classId], questions: [{ title: 'Q' }] });
  assert.equal((await use('get_exam', { exam_id: forClass.exam_id })).classes, 'CSE 101');
  assert.deepEqual((await use('set_exam_classes', { exam_id: forClass.exam_id, class_ids: [] })).class_ids, []);
  assert.match((await use('set_exam_classes', { exam_id: forClass.exam_id, class_ids: [Number(foreign.id)] })).error, /No such class/);
  const given = await use('set_exam_classes', { exam_id: forClass.exam_id, class_ids: [classId] });
  assert.deepEqual([given.class_ids, given.classes, given.published], [[classId], 'CSE 101', false]);
  assert.equal((await use('get_exam', { exam_id: forClass.exam_id })).title, 'For the class', 'nothing else changed');

  // ---- A read-only token ----
  const looking = await makeToken(teacher, { readOnly: true });
  assert.equal(looking.json.readOnly, true);
  const ro = looking.json.token;
  assert.deepEqual((await rpc('tools/list', {}, ro)).json.result.tools.map((x) => x.name).sort(), ['get_class', 'get_class_activity', 'get_exam', 'get_marks', 'get_results', 'get_submission', 'list_classes', 'list_exams']);
  const seen = await use('get_exam', { exam_id: examId }, ro);
  assert.ok(seen.questions.length && seen.sets.every((x) => x.code === undefined), 'no entry codes');
  assert.equal((await use('get_results', { exam_id: examId }, ro)).students.length, 1);
  for (const tool of ['create_exam', 'update_exam', 'add_question', 'update_question', 'remove_question', 'set_published', 'set_entry', 'set_exam_classes']) {
    assert.match((await use(tool, { exam_id: examId, published: false, open: false }, ro)).error, /read only/, tool);
  }
  assert.equal((await use('get_exam', { exam_id: examId })).published, true, 'nothing changed');
  assert.equal((await use('get_marks', { class_id: classId }, ro)).students.length, 1);
  assert.deepEqual((await call('GET', '/api/tokens', undefined, { cookie: teacher.cookie })).json.tokens.map((x) => x.readOnly), [false, true]);

  // ---- An account with no password signs in again instead ----
  const git = await signup('git@example.com', 'teacher');
  await db.query("UPDATE users SET password_hash = 'github-only' WHERE id = $1", [git.id]);
  assert.equal((await makeToken(git, { password: undefined })).status, 201, 'just signed in');
  await db.query("UPDATE sessions SET created_at = now() - interval '11 minutes' WHERE user_id = $1", [git.id]);
  assert.match((await makeToken(git)).json.error, /sign in again/);

  // ---- Ending access ----
  await db.query("UPDATE users SET role = 'student' WHERE id = $1", [stranger.id]);
  assert.equal((await rpc('ping', {}, theirs)).status, 401, 'no longer a teacher');
  await db.query("UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [teacher.id]);
  assert.equal((await rpc('ping', {})).status, 401, 'expired');
  const second = (await makeToken(teacher)).json;
  assert.equal((await rpc('ping', {}, second.token)).status, 200);
  assert.equal((await call('DELETE', `/api/tokens/${second.id}`, undefined, { cookie: teacher.cookie })).status, 200);
  assert.equal((await rpc('ping', {}, second.token)).status, 401, 'revoked');
  const third = (await makeToken(teacher)).json.token;
  assert.equal((await call('POST', '/api/password', { currentPassword: 'password-123', newPassword: 'password-456' }, { cookie: teacher.cookie })).status, 200);
  assert.equal((await rpc('ping', {}, third)).status, 401, 'a new password ends the tokens');
  const after = { password: 'password-456' };
  for (let i = 0; i < 5; i++) assert.equal((await makeToken(teacher, after)).status, 201);
  assert.equal((await makeToken(teacher, after)).status, 409);
});
