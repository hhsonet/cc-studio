'use strict';

require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Client } = require('pg');
const { createDb } = require('../lib/db');
const { createApp } = require('../server');

const DB_URL = process.env.DATABASE_URL;
test('exam sets, 4-digit entry codes, guests and the paper PDF', { skip: !DB_URL && 'DATABASE_URL not set' }, async (t) => {
  const name = `ccstudio_test_sets_${process.pid}`;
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
  const putPdf = (path, bytes, cookie, type = 'application/pdf') => fetch(base + path, { method: 'PUT', headers: { 'content-type': type, 'x-file-name': encodeURIComponent('Set A paper.pdf'), cookie }, body: bytes });

  const teacher = await signup('t@example.com', 'teacher');
  const ann = await signup('ann@example.com'); // a student in the class
  const klass = (await call('POST', '/api/classes', { name: 'CS101' }, teacher.cookie)).json.class;
  await call('POST', '/api/classes/join', { code: klass.code }, ann.cookie);

  // ---- Setting it up: two sets, one shared question ----
  const q = (title, set, points = 10) => ({ title, set, points, prompt: title, language: 'c', tests: [{ input: '1\n', expected: '1\n' }] });
  const body = {
    title: 'Midterm', durationMin: 30, classIds: [klass.id], requireCode: true,
    sets: [{ label: 'A' }, { label: 'B' }],
    questions: [q('Shared', ''), q('Only A', 'A', 20), q('Only B', 'B', 5)],
  };
  assert.equal((await call('POST', '/api/exams', { ...body, sets: [{ label: 'A' }, { label: 'a' }] }, teacher.cookie)).status, 400); // same name twice
  assert.equal((await call('POST', '/api/exams', { ...body, requireCode: false }, teacher.cookie)).status, 400); // several sets need codes
  assert.equal((await call('POST', '/api/exams', { ...body, questions: [q('X', 'C')] }, teacher.cookie)).status, 400); // no such set
  const made = await call('POST', '/api/exams', body, teacher.cookie);
  assert.equal(made.status, 201);
  const examId = made.json.exam.id;
  const got = (await call('GET', `/api/exams/${examId}`, undefined, teacher.cookie)).json;
  assert.equal(got.exam.requireCode, true);
  assert.deepEqual(got.sets.map((s) => s.label), ['A', 'B']);
  assert.ok(got.sets.every((s) => /^\d{4}$/.test(s.code)));
  assert.notEqual(got.sets[0].code, got.sets[1].code);
  assert.deepEqual(got.questions.map((x) => [x.title, x.set]), [['Shared', null], ['Only A', 'A'], ['Only B', 'B']]);
  const [setA, setB] = got.sets;
  const list = (await call('GET', `/api/exams?class=${klass.id}`, undefined, teacher.cookie)).json.exams;
  assert.deepEqual([list[0].questionCount, list[0].totalPoints], [2, 30]); // the biggest paper: shared + Only A

  // ---- Not open yet: nothing works, and nothing is revealed ----
  assert.equal((await call('POST', `/api/exams/${examId}/entry`, { open: true }, teacher.cookie)).status, 400); // publish first
  assert.equal((await call('POST', `/api/exams/${examId}/publish`, { published: true }, teacher.cookie)).status, 200);
  assert.deepEqual((await call('GET', '/api/exams/open')).json.exams.map((x) => [x.id, x.requireCode, x.entryOpen]), [[examId, true, false]]); // published, not open for entry yet
  assert.ok(!JSON.stringify((await call('GET', '/api/exams/open')).json).includes(setA.code), 'the banner list never carries a code');
  assert.equal((await call('POST', '/api/exams/enter', { code: setA.code, fullName: 'Guest One', studentId: '2026001', section: 'B1' })).status, 404);
  assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie)).json.code, 'code'); // class members need the code too
  assert.equal((await call('GET', `/api/exams/mine`, undefined, ann.cookie)).json.exams[0].state, 'waiting');

  // ---- The PDF of a set (optional) ----
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  assert.equal((await putPdf(`/api/exams/${examId}/sets/${setA.id}/pdf`, Buffer.from('not a pdf'), teacher.cookie)).status, 400);
  assert.equal((await putPdf(`/api/exams/${examId}/sets/${setA.id}/pdf`, pdf, teacher.cookie, 'text/plain')).status, 415);
  assert.equal((await putPdf(`/api/exams/${examId}/sets/${setA.id}/pdf`, pdf, ann.cookie)).status, 403); // students cannot upload
  const up = await putPdf(`/api/exams/${examId}/sets/${setA.id}/pdf`, pdf, teacher.cookie);
  assert.equal(up.status, 200);
  assert.equal((await up.json()).pdfName, 'Set A paper.pdf');
  const dl = await fetch(`${base}/api/exams/${examId}/sets/${setA.id}/pdf`, { headers: { cookie: teacher.cookie } });
  assert.equal(dl.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), pdf);
  assert.equal((await fetch(`${base}/api/exams/${examId}/sets/${setA.id}/pdf`, { headers: { cookie: ann.cookie } })).status, 403);
  assert.equal((await call('GET', `/api/exams/${examId}`, undefined, teacher.cookie)).json.sets[0].pdfName, 'Set A paper.pdf');

  // ---- Open entry ----
  const opened = await call('POST', `/api/exams/${examId}/entry`, { open: true, minutes: 10 }, teacher.cookie);
  assert.equal(opened.status, 200);
  assert.equal(opened.json.sets.length, 2);
  const codes = Object.fromEntries(opened.json.sets.map((s) => [s.label, s.code]));
  assert.deepEqual((await call('GET', '/api/exams/open')).json.exams.map((e) => e.title), ['Midterm']); // anyone can see it, with no code in it
  assert.ok(!JSON.stringify((await call('GET', '/api/exams/open')).json).includes(codes.A));
  assert.equal((await call('POST', '/api/exams/enter', { code: '12' })).status, 400);
  assert.equal((await call('POST', '/api/exams/enter', { code: codes.A === '0000' ? '0001' : '0000', fullName: 'X Y', studentId: '1', section: 'S' })).status, 404);

  // ---- A guest: needs a name, an ID and a section ----
  const guestBody = { code: codes.A, fullName: 'Guest One', studentId: '2026001', section: 'B1' };
  assert.equal((await call('POST', '/api/exams/enter', { ...guestBody, fullName: '' })).status, 400);
  assert.equal((await call('POST', '/api/exams/enter', { ...guestBody, studentId: '' })).status, 400);
  assert.equal((await call('POST', '/api/exams/enter', { ...guestBody, section: '' })).status, 400);
  const g = await call('POST', '/api/exams/enter', guestBody);
  assert.equal(g.status, 200);
  assert.equal(g.json.examId, examId);
  assert.match(g.cookie, /^cc_session=/);
  const me = (await call('GET', '/api/me', undefined, g.cookie)).json.user;
  assert.equal(me.guest, true);
  assert.equal(me.role, 'student');
  assert.equal((await call('GET', '/api/workspace', undefined, g.cookie)).status, 403); // a guest gets the exam and nothing else
  assert.equal((await call('GET', '/api/classes', undefined, g.cookie)).status, 403);

  const paper = (await call('POST', `/api/exams/${examId}/start`, {}, g.cookie)).json;
  assert.equal(paper.set, 'A');
  assert.equal(paper.hasPdf, true);
  assert.deepEqual(paper.questions.map((x) => x.title), ['Shared', 'Only A']);
  assert.equal(paper.folder.endsWith('-2026001'), true);
  const pdfGuest = await fetch(`${base}/api/exams/${examId}/paper.pdf`, { headers: { cookie: g.cookie } });
  assert.equal(pdfGuest.status, 200);
  assert.deepEqual(Buffer.from(await pdfGuest.arrayBuffer()), pdf);
  // saving an answer to the other set's question is refused
  const onlyB = (await call('GET', `/api/exams/${examId}`, undefined, teacher.cookie)).json.questions.find((x) => x.title === 'Only B');
  assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: { [onlyB.id]: 'x' } }, g.cookie)).status, 400);
  assert.equal((await call('PUT', `/api/exams/${examId}/attempt`, { answers: { [paper.questions[0].id]: 'int main(){}' } }, g.cookie)).status, 200);

  // Typing the same ID again (a second browser, or someone else) does not take the sitting over ...
  assert.equal((await call('POST', '/api/exams/enter', guestBody)).status, 409);
  assert.equal((await call('POST', '/api/exams/enter', { ...guestBody, code: codes.B, fullName: 'Someone Else' })).json.code, 'taken');
  // ... until the teacher lets that guest back in; then it needs their name as well.
  assert.equal((await call('POST', `/api/exams/${examId}/attempts/${me.id}/reentry`, {}, teacher.cookie)).status, 200);
  assert.equal((await call('POST', '/api/exams/enter', { ...guestBody, fullName: 'Someone Else' })).status, 409);
  const back = await call('POST', '/api/exams/enter', guestBody);
  assert.equal(back.status, 200);
  const again = (await call('POST', `/api/exams/${examId}/start`, {}, back.cookie)).json;
  assert.equal(again.set, 'A'); // the same sitting
  assert.equal(again.answers[paper.questions[0].id], 'int main(){}');
  assert.equal((await call('GET', `/api/exams/${examId}/attempt`, undefined, g.cookie)).json.code, 'moved'); // the old browser is out
  assert.equal((await call('POST', `/api/exams/${examId}/attempts/${ann.id}/reentry`, {}, teacher.cookie)).status, 404); // only guests

  // ---- A student with an account: the other set ----
  assert.equal((await call('POST', '/api/exams/enter', { code: codes.B }, teacher.cookie)).status, 403); // teachers do not sit exams
  assert.equal((await call('POST', '/api/exams/enter', { code: codes.B }, ann.cookie)).status, 200);
  const annPaper = (await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie)).json;
  assert.equal(annPaper.set, 'B');
  assert.equal(annPaper.hasPdf, false);
  assert.deepEqual(annPaper.questions.map((x) => x.title), ['Shared', 'Only B']);
  assert.equal((await fetch(`${base}/api/exams/${examId}/paper.pdf`, { headers: { cookie: ann.cookie } })).status, 404);
  // typing the other set's code later does not change her set
  assert.equal((await call('POST', '/api/exams/enter', { code: codes.A }, ann.cookie)).status, 200);
  assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie)).json.set, 'B');
  // a student of no class at all may enter by code too
  const walkIn = await signup('walk@example.com');
  assert.equal((await call('POST', '/api/exams/enter', { code: codes.A }, walkIn.cookie)).status, 200);
  assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, walkIn.cookie)).status, 200);

  // ---- The teacher sees everyone, each marked out of their own paper ----
  const res = (await call('GET', `/api/exams/${examId}/results`, undefined, teacher.cookie)).json;
  const byName = Object.fromEntries(res.students.map((s) => [s.fullName, s]));
  assert.equal(byName['Guest One'].guest, true);
  assert.equal(byName['Guest One'].section, 'B1');
  assert.equal(byName['Guest One'].set, 'A');
  assert.equal(byName['Guest One'].outOf, 30);
  assert.equal(byName['Name of ann@example.com'].set, 'B');
  assert.equal(byName['Name of ann@example.com'].outOf, 15);
  assert.equal(byName['Name of walk@example.com'].set, 'A'); // not in the class, still listed
  assert.equal(res.exam.totalPoints, 30);
  const sit = (await call('GET', `/api/exams/${examId}/attempts/${ann.id}`, undefined, teacher.cookie)).json;
  assert.deepEqual(sit.questions.map((x) => x.title), ['Shared', 'Only B']);
  assert.equal(sit.totalPoints, 15);

  // ---- Closing entry: no new sittings, the ones begun carry on ---
  assert.equal((await call('POST', `/api/exams/${examId}/entry`, { open: false }, teacher.cookie)).status, 200);
  assert.deepEqual((await call('GET', '/api/exams/open')).json.exams.map((x) => [x.id, x.requireCode, x.entryOpen]), [[examId, true, false]]); // published, not open for entry yet
  assert.ok(!JSON.stringify((await call('GET', '/api/exams/open')).json).includes(setA.code), 'the banner list never carries a code');
  assert.equal((await call('POST', '/api/exams/enter', { code: codes.A, fullName: 'Late Comer', studentId: '9', section: 'S' })).status, 404);
  assert.equal((await call('POST', `/api/exams/${examId}/start`, {}, ann.cookie)).status, 200);
  // ... and it closes by itself when the time is up
  await call('POST', `/api/exams/${examId}/entry`, { open: true, minutes: 5 }, teacher.cookie);
  await db.query("UPDATE exams SET entry_until = now() - interval '1 second' WHERE id = $1", [examId]);
  assert.deepEqual((await call('GET', '/api/exams/open')).json.exams.map((x) => [x.id, x.requireCode, x.entryOpen]), [[examId, true, false]]); // published, not open for entry yet
  assert.ok(!JSON.stringify((await call('GET', '/api/exams/open')).json).includes(setA.code), 'the banner list never carries a code');
  assert.equal((await call('POST', '/api/exams/enter', { code: codes.A, fullName: 'Late Comer', studentId: '9', section: 'S' })).status, 404);

  // ---- Codes: new ones on request, never the same as another open exam's ----
  const fresh = await call('POST', `/api/exams/${examId}/sets/${setA.id}/code`, {}, teacher.cookie);
  assert.equal(fresh.status, 200);
  assert.match(fresh.json.code, /^\d{4}$/);
  assert.notEqual(fresh.json.code, codes.B);

  // ---- An older exam (no codes) still starts from the class page; sets can't change once someone sat ----
  assert.equal((await call('PUT', `/api/exams/${examId}`, { title: 'Midterm', durationMin: 30, sets: [{ label: 'A' }] }, teacher.cookie)).status, 409);
  const plain = await call('POST', '/api/exams', { title: 'Quiz', durationMin: 10, classIds: [klass.id], questions: [q('One', '')] }, teacher.cookie);
  assert.equal(plain.status, 201);
  await call('POST', `/api/exams/${plain.json.exam.id}/publish`, { published: true }, teacher.cookie);
  await db.query("UPDATE exam_attempts SET deadline_at = now() - interval '1 second' WHERE user_id = $1 AND deadline_at > now()", [ann.id]); // the Midterm is over for her
  const quiz = await call('POST', `/api/exams/${plain.json.exam.id}/start`, {}, ann.cookie);
  assert.equal(quiz.status, 200);
  assert.equal(quiz.json.set, null); // one set: no label shown
  assert.equal((await call('POST', `/api/exams/${plain.json.exam.id}/entry`, { open: true }, teacher.cookie)).status, 400); // it does not use codes
  // ---- An exam that belongs to no class or section: anyone with the code sits it ----
  assert.equal((await call('POST', '/api/exams', { title: 'Open paper', durationMin: 20, classIds: [], questions: [q('One', '')] }, teacher.cookie)).status, 400); // nobody could get in without a code
  const free = await call('POST', '/api/exams', { title: 'Open paper', durationMin: 20, classIds: [], requireCode: true, questions: [q('One', '')] }, teacher.cookie);
  assert.equal(free.status, 201);
  const freeId = free.json.exam.id;
  const freeGot = (await call('GET', `/api/exams/${freeId}`, undefined, teacher.cookie)).json;
  assert.deepEqual(freeGot.exam.classIds, []);
  assert.equal(freeGot.exam.className, '');
  assert.ok((await call('GET', `/api/exams?class=${klass.id}`, undefined, teacher.cookie)).json.exams.some((e) => String(e.id) === String(freeId))); // listed in the class tab, marked as having no class
  assert.equal((await call('GET', `/api/exams/${freeId}`, undefined, ann.cookie)).status, 403);
  await call('POST', `/api/exams/${freeId}/publish`, { published: true }, teacher.cookie);
  const freeOpen = await call('POST', `/api/exams/${freeId}/entry`, { open: true, minutes: 30 }, teacher.cookie);
  assert.equal(freeOpen.status, 200);
  const stranger = await call('POST', '/api/exams/enter', { code: freeOpen.json.sets[0].code, fullName: 'Pat Outsider', studentId: 'X-77', section: 'Evening' });
  assert.equal(stranger.status, 200);
  assert.equal((await call('POST', `/api/exams/${freeId}/start`, {}, stranger.cookie)).status, 200);
  const freeRes = (await call('GET', `/api/exams/${freeId}/results`, undefined, teacher.cookie)).json;
  assert.deepEqual(freeRes.students.map((x) => [x.fullName, x.guest, x.section]), [['Pat Outsider', true, 'Evening']]);
  // and she sees it in her own list while sitting, so the top bar can show the clock
  assert.equal((await call('GET', '/api/exams/next', undefined, stranger.cookie)).json.exams[0].state, 'in_progress');
  // classes can be added later; taking them off again needs the code switch to stay on
  assert.equal((await call('PUT', `/api/exams/${freeId}`, { title: 'Open paper', durationMin: 20, classIds: [klass.id], requireCode: false }, teacher.cookie)).status, 200);
  assert.equal((await call('PUT', `/api/exams/${freeId}`, { title: 'Open paper', durationMin: 20, classIds: [], requireCode: false }, teacher.cookie)).status, 400);

  // ---- The codes on the Exams page: always shown to the teacher, kept when entry opens, teachers only ----
  const codesOf = async () => (await call('GET', '/api/exams/codes', undefined, teacher.cookie)).json.exams.find((x) => x.id === examId);
  await call('POST', `/api/exams/${examId}/entry`, { open: false }, teacher.cookie);
  const closed = await codesOf();
  assert.equal(closed.entryOpen, false);
  assert.ok(closed.sets.every((x) => /^\d{4}$/.test(x.code)), 'the teacher sees the codes even while entry is closed');
  assert.equal((await call('POST', '/api/exams/enter', { code: closed.sets[0].code, fullName: 'Late Guest', studentId: '2026999', section: 'B1' })).status, 404); // but they let nobody in
  const reopened = await call('POST', `/api/exams/${examId}/entry`, { open: true, minutes: 10 }, teacher.cookie);
  const shown = await codesOf();
  assert.equal(shown.entryOpen, true);
  assert.deepEqual(shown.sets.map((x) => x.code), reopened.json.sets.map((x) => x.code));
  assert.deepEqual(shown.sets.map((x) => x.code), closed.sets.map((x) => x.code), 'the printed code stays the same when entry opens');
  assert.ok(shown.sets.every((x) => /^\d{4}$/.test(x.code)));
  assert.equal((await call('GET', '/api/exams/codes', undefined, ann.cookie)).status, 403);
  assert.equal((await call('GET', '/api/exams/codes')).status, 401);

  // ---- A right code before the start time says when the exam opens, with entry open or not ----
  await db.query("UPDATE exams SET opens_at = now() + interval '2 hours', closes_at = NULL WHERE id = $1", [examId]);
  const startsAt = (await db.query('SELECT opens_at FROM exams WHERE id = $1', [examId])).rows[0].opens_at.toISOString();
  const waiter = { code: shown.sets[0].code, fullName: 'Early Bird', studentId: '2026777', section: 'B1' };
  const tooEarly = () => call('POST', '/api/exams/enter', waiter);
  assert.equal((await call('POST', '/api/exams/enter', { code: waiter.code })).status, 400); // a guest's details are asked before the wait, not after
  for (const open of [true, false]) {
    await call('POST', `/api/exams/${examId}/entry`, { open }, teacher.cookie);
    const r = await tooEarly();
    assert.deepEqual([r.status, r.json.code, r.json.opensAt], [403, 'early', startsAt], `entry ${open ? 'open' : 'closed'}`);
    assert.deepEqual([r.json.examId, r.json.title, Boolean(r.json.pass), r.cookie], [examId, 'Midterm', true, '']); // nothing is started or created
    const gate = (await call('GET', `/api/exams/${examId}/gate`)).json; // what the waiting screen watches
    assert.deepEqual([gate.entryOpen, gate.opensAt], [open, startsAt]);
    assert.ok(!JSON.stringify(gate).includes(waiter.code));
  }
  // When the time comes, the pass from the wait enters with the same code.
  await call('POST', `/api/exams/${examId}/entry`, { open: true }, teacher.cookie);
  const pass = (await tooEarly()).json.pass;
  await db.query("UPDATE exams SET opens_at = now() - interval '1 second' WHERE id = $1", [examId]);
  assert.equal((await call('POST', '/api/exams/enter', { ...waiter, pass })).status, 200);
  assert.equal((await call('GET', `/api/exams/${plain.json.exam.id}/gate`)).status, 404); // no codes, no gate
  const used = [...shown.sets.map((x) => x.code), freeOpen.json.sets[0].code];
  const unused = ['1111', '2222', '3333', '4444'].find((c) => !used.includes(c));
  assert.equal((await call('POST', '/api/exams/enter', { code: unused })).status, 404); // a wrong code learns nothing
});
