'use strict';

// Marking for exams: run a student's program against a question's test cases in the same Docker sandbox the
// editor uses (lib/runner.js) and compare what it prints with what the teacher expected.

const { mapLimit } = require('./progress');

const TEST_WALL_MS = 8000; // from the moment the program starts: a test that has not finished by then fails
const MAX_CAPTURE = 64 * 1024; // bytes of stdout kept per test
const PARALLEL_TESTS = 2;

/**
 * Output as compared: line endings unified, spaces and tabs at the end of a line ignored, blank lines at the end ignored.
 * Everything else (case, inner spacing, order) has to match exactly.
 */
function normalizeOutput(text) {
  return String(text).replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n').replace(/\n+$/, '');
}
const sameOutput = (a, b) => normalizeOutput(a) === normalizeOutput(b);

/**
 * Compile and run `code` once with `input` on stdin. Resolves to { status, stdout, text }:
 * status 'ok' (exit code 0), 'wrong_exit', 'compile_error', 'timeout', 'memory', 'cpu', 'output_limit', 'error'.
 * `text` is the compiler output for a compile error. Never rejects.
 */
function runOnce(runner, { language, code, input }) {
  return new Promise((resolve) => {
    const path = language === 'cpp' ? 'main.cpp' : 'main.c';
    let stdout = '';
    let truncated = false;
    let compileText = '';
    let wall = null;
    let handle = null;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(wall);
      resolve({ stdout, ...r });
    };
    try {
      handle = runner.start({ language, files: [{ path, content: code }] }, {
        onCompile: (text, ok) => { if (!ok) compileText = text; },
        onStarted: () => {
          wall = setTimeout(() => { if (handle) handle.kill('timeout'); }, TEST_WALL_MS);
          if (input) handle.write(input);
          handle.endInput();
        },
        onOutput: (data, stream) => {
          if (stream !== 'stdout' || truncated) return;
          stdout += data;
          if (stdout.length > MAX_CAPTURE) { stdout = stdout.slice(0, MAX_CAPTURE); truncated = true; }
        },
        onExit: (info) => {
          if (info.reason === 'compile_error') return finish({ status: 'compile_error', text: compileText });
          if (info.reason === 'timeout' || info.reason === 'idle') return finish({ status: 'timeout' });
          if (info.reason === 'cpu_limit') return finish({ status: 'cpu' });
          if (info.reason === 'memory_limit') return finish({ status: 'memory' });
          if (info.reason === 'output_limit') return finish({ status: 'output_limit' });
          if (info.reason) return finish({ status: 'error' });
          return finish({ status: info.code === 0 ? 'ok' : 'wrong_exit' });
        },
        onError: () => finish({ status: 'error' }),
      });
    } catch {
      finish({ status: 'error' });
    }
  });
}

const trim = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Run every test of a question against `code`. Resolves to { passed, total, compile, results }, where results has one
 * entry per test: { ok, status, hidden, input, expected, got } (`got` is the program's stdout, shortened).
 * A program that does not compile fails every test and is only compiled once.
 */
async function gradeQuestion(runner, question, code, { tests = question.tests } = {}) {
  const total = tests.length;
  if (total === 0) return { passed: 0, total: 0, compile: null, results: [] };
  if (typeof code !== 'string' || code.trim() === '') {
    return { passed: 0, total, compile: null, results: tests.map((t) => ({ ok: false, status: 'empty', hidden: Boolean(t.hidden), input: t.input, expected: t.expected, got: '' })) };
  }
  let compile = null;
  const one = async (t) => {
    const r = await runOnce(runner, { language: question.language, code, input: t.input });
    if (r.status === 'compile_error') compile = trim(r.text || '', 2000);
    const ok = r.status === 'ok' && sameOutput(r.stdout, t.expected);
    return { ok, status: ok ? 'ok' : (r.status === 'ok' ? 'wrong_answer' : r.status), hidden: Boolean(t.hidden), input: t.input, expected: t.expected, got: trim(r.stdout || '', 2000) };
  };
  // The first test goes alone, so a program that does not compile is not compiled once per test.
  const first = await one(tests[0]);
  const rest = compile
    ? tests.slice(1).map((t) => ({ ok: false, status: 'compile_error', hidden: Boolean(t.hidden), input: t.input, expected: t.expected, got: '' }))
    : await mapLimit(tests.slice(1), PARALLEL_TESTS, one);
  const results = [first, ...rest];
  return { passed: results.filter((r) => r.ok).length, total, compile, results };
}

/** Points a question earns from its tests: proportional, to one decimal. */
const autoPoints = (question, passed, total) => (total ? Math.round(((question.points * passed) / total) * 10) / 10 : 0);

module.exports = { normalizeOutput, sameOutput, runOnce, gradeQuestion, autoPoints, TEST_WALL_MS };
