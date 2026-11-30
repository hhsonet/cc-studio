'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { flagsFor, steps, topLevel } = require('../lib/examflags');

const T0 = Date.parse('2026-11-30T04:00:00Z');
const sec = (s) => T0 + s * 1000;
const q1 = { id: '1', title: 'Sum', starter: '' };
const q2 = { id: '2', title: 'Sort', starter: '' };
const lines = (n) => Array.from({ length: n }, (_, i) => `int x${i} = ${i};`).join('\n');
const base = (extra) => ({ startedAt: T0, endedAt: sec(3600), questions: [q1, q2], ...extra });
const codes = (flags) => flags.map((f) => f.code);

test('steady typing with compiles raises nothing', () => {
  // 40 characters every 10 seconds (240 a minute), compiled along the way.
  const snaps = { 1: Array.from({ length: 30 }, (_, i) => ({ at: sec(10 * (i + 1)), len: 40 * (i + 1) })) };
  const events = [{ type: 'run', q: '1', ok: false, at: new Date(sec(120)).toISOString() }, { type: 'run', q: '1', ok: true, at: new Date(sec(300)).toISOString() }];
  const flags = flagsFor(base({ snaps, events, answers: { 1: lines(30) } }));
  assert.deepEqual(flags, []);
  assert.equal(topLevel(flags), null);
});

test('code that appears all at once, or faster than anyone types, is flagged high', () => {
  const jump = flagsFor(base({ snaps: { 1: [{ at: sec(60), len: 30 }, { at: sec(65), len: 520 }] } }));
  assert.deepEqual(codes(jump), ['jump']);
  assert.equal(jump[0].level, 'high');
  assert.equal(jump[0].at, sec(65));
  assert.match(jump[0].text, /^Q1: 490 characters appeared within 5 seconds/);

  const fast = flagsFor(base({ snaps: { 2: [{ at: sec(100), len: 0 }, { at: sec(130), len: 600 }] } })); // 1200 a minute for 30 s
  assert.deepEqual(codes(fast), ['fast']);
  assert.match(fast[0].text, /^Q2: typed about 1200 characters a minute/);
});

test('a burst of code right after time away is flagged medium', () => {
  const events = [{ type: 'away', ms: 120000, at: new Date(sec(600)).toISOString() }];
  const snaps = { 1: [{ at: sec(500), len: 100 }, { at: sec(650), len: 400 }] }; // +300 in 150 s, 50 s after coming back
  const flags = flagsFor(base({ snaps, events }));
  assert.deepEqual(codes(flags), ['after-away']);
  assert.equal(flags[0].level, 'medium');
  // A short trip away does not count.
  assert.deepEqual(flagsFor(base({ snaps, events: [{ type: 'away', ms: 5000, at: new Date(sec(600)).toISOString() }] })), []);
});

test('a long answer that was never compiled is flagged, but only when the sitting was tracked', () => {
  const snaps = { 1: [{ at: sec(60), len: 40 }, { at: sec(1200), len: 500 }] };
  const flags = flagsFor(base({ snaps, answers: { 1: lines(12) } }));
  assert.deepEqual(codes(flags), ['never-compiled']);
  assert.match(flags[0].text, /Q1 \(12 lines\) was never compiled/);
  assert.deepEqual(flagsFor(base({ answers: { 1: lines(12) } })), []); // no snapshots: an exam from before tracking
  const compiled = flagsFor(base({ snaps, answers: { 1: lines(12) }, events: [{ type: 'run', q: '1', ok: true, at: new Date(sec(900)).toISOString() }] }));
  assert.deepEqual(compiled, []);
});

test('similar answers, time away, pastes, devices and a very fast finish', () => {
  const flags = flagsFor(base({
    similar: [{ questionId: '1', score: 0.92, with: 'Rahim' }, { questionId: '2', score: 0.65, with: 'Karim' }],
    events: [
      { type: 'away', ms: 200000, at: new Date(sec(900)).toISOString() },
      { type: 'paste' }, { type: 'paste' }, { type: 'drop' }, { type: 'copy' },
    ],
    devices: [{ label: 'Computer · Windows · Chrome' }, { label: 'Phone · Android · Chrome' }],
    ips: [{ ip: '1.1.1.1' }, { ip: '2.2.2.2' }],
    fastFinish: { minutes: 6, median: 40 },
  }));
  const by = Object.fromEntries(flags.map((f) => [f.text.slice(0, 18), f.level]));
  assert.equal(flags[0].level, 'high');
  assert.match(flags[0].text, /Q1 is 92% alike to Rahim's answer/);
  assert.ok(flags.some((f) => f.level === 'medium' && /Q2 is 65% alike to Karim/.test(f.text)));
  assert.ok(flags.some((f) => f.code === 'long-away' && /3\.3 min at once/.test(f.text)));
  assert.ok(flags.some((f) => f.code === 'paste' && f.level === 'medium' && /3 times/.test(f.text)));
  assert.ok(!flags.some((f) => f.code === 'copy')); // one copy attempt is not worth a flag
  assert.ok(flags.some((f) => f.code === 'device' && /phone/.test(f.text)));
  assert.ok(flags.some((f) => f.code === 'devices'));
  assert.ok(flags.some((f) => f.code === 'ips' && f.level === 'low'));
  assert.ok(flags.some((f) => f.code === 'fast-finish' && /6 min/.test(f.text)));
  // Most serious first.
  const order = { high: 3, medium: 2, low: 1 };
  assert.ok(flags.every((f, i) => i === 0 || order[flags[i - 1].level] >= order[f.level]));
  assert.ok(by);
});

test('away time as a share of the exam', () => {
  const events = [1, 2, 3, 4, 5].map((i) => ({ type: 'away', ms: 100000, at: new Date(sec(300 * i)).toISOString() })); // 5 × 100 s of 30 min
  const flags = flagsFor({ startedAt: T0, endedAt: sec(1800), questions: [q1], events });
  assert.deepEqual(codes(flags), ['long-away']);
  assert.match(flags[0].text, /28% of the time/);
});

test('steps start from the starter code', () => {
  assert.deepEqual(steps([{ at: sec(10), len: 120 }, { at: sec(20), len: 100 }], 100, T0), [{ at: sec(10), dt: 10, grow: 20 }, { at: sec(20), dt: 10, grow: -20 }]);
});
