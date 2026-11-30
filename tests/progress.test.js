'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assignmentStatus, githubActivity, mapLimit } = require('../lib/progress');

test('assignmentStatus compares a student\'s folder with the starter files', () => {
  const starter = { 'main.c': 'int main(void){}', 'util.h': '#pragma once' };
  assert.deepEqual(assignmentStatus(starter, { 'other.c': 'x' }, 'lab-1'), { status: 'none', files: 0 });
  assert.deepEqual(assignmentStatus(starter, undefined, 'lab-1'), { status: 'none', files: 0 });
  const fresh = { 'lab-1/main.c': starter['main.c'], 'lab-1/util.h': starter['util.h'], 'mine.c': 'x' };
  assert.deepEqual(assignmentStatus(starter, fresh, 'lab-1'), { status: 'started', files: 2 });
  assert.equal(assignmentStatus(starter, { ...fresh, 'lab-1/main.c': 'changed' }, 'lab-1').status, 'edited');
  assert.equal(assignmentStatus(starter, { ...fresh, 'lab-1/extra.c': 'new' }, 'lab-1').status, 'edited'); // an added file is work too
  assert.equal(assignmentStatus(starter, { 'lab-1/main.c': starter['main.c'] }, 'lab-1').status, 'edited'); // a deleted file as well
  assert.equal(assignmentStatus(starter, { 'lab-10/main.c': 'x' }, 'lab-1').status, 'none'); // folder names are matched whole
});

const reply = (status, body) => ({ status, ok: status < 400, json: async () => body });

test('githubActivity counts commits and finds the assignment folders', async () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push([url, opts.headers.Authorization]);
    if (url.includes('/commits')) return reply(200, [{ commit: { author: { date: '2026-11-29T00:00:00Z' } } }, { commit: { author: { date: '2026-11-01T00:00:00Z' } } }]);
    return reply(200, { tree: [{ type: 'blob', path: 'lab-1/main.c' }, { type: 'blob', path: 'lab-10/x.c' }, { type: 'tree', path: 'lab-2' }] });
  };
  const out = await githubActivity({ token: 't0k', login: 'octo cat', repo: 'week 4', folders: ['lab-1', 'lab-2'], fetchImpl, now });
  assert.deepEqual(out, { state: 'ok', commits: 2, more: false, last7: 1, lastCommitAt: '2026-11-29T00:00:00Z', folders: ['lab-1'] });
  assert.match(calls[0][0], /\/repos\/octo%20cat\/week%204\/commits\?per_page=100$/);
  assert.equal(calls[0][1], 'Bearer t0k');
});

test('githubActivity maps GitHub failures to a state instead of throwing', async () => {
  const ask = (status, body) => githubActivity({ token: 't', login: 'a', repo: 'b', fetchImpl: async () => reply(status, body) });
  assert.deepEqual(await ask(401, {}), { state: 'reconnect' });
  assert.deepEqual(await ask(404, {}), { state: 'missing' });
  assert.deepEqual(await ask(409, {}), { state: 'empty' });
  assert.deepEqual(await ask(500, {}), { state: 'error' });
  assert.deepEqual(await ask(200, { not: 'a list' }), { state: 'error' });
  // a failing tree listing only leaves the folder list empty
  const out = await githubActivity({ token: 't', login: 'a', repo: 'b', folders: ['x'], fetchImpl: async (u) => (u.includes('/commits') ? reply(200, []) : reply(500, {})) });
  assert.deepEqual([out.state, out.commits, out.folders], ['ok', 0, []]);
});

test('mapLimit keeps order and never runs more than the limit at once', async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapLimit([], 4, async () => 1), []);
});
