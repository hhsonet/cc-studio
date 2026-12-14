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

/** Whether `line` is the answer `want` with only text in front of it, such as a prompt or a label. */
function endsWithAnswer(line, want) {
  if (line === want) return true;
  if (!line.endsWith(want)) return false;
  const before = line.slice(0, -want.length);
  const text = before.trimEnd();
  if (!text) return false; // only spaces in front: the indentation is wrong
  // A number must not be the tail of a longer one, or the last of a list of numbers ("10 20 30" is not "30").
  if (/^\s*[-+]?\.?\d/.test(want)) return !/[\p{L}\p{N}_+-]$|\d\.$/u.test(before) && !/\d\s*[,;|]?$/.test(text);
  return /[:=?>]$/.test(text); // words must follow a prompt or a label: "Not Prime" is not "Prime"
}

/**
 * The comparison for a question that allows extra text before the answer: the last lines printed (blank ones aside)
 * are the expected lines, each with nothing but a prompt or a label in front. Text after the answer still fails.
 */
function answerAtEnd(got, expected) {
  const lines = (t) => normalizeOutput(t).split('\n').filter((l) => l !== '');
  const want = lines(expected);
  const have = lines(got);
  if (want.length === 0 || have.length < want.length) return false;
  return want.every((w, i) => endsWithAnswer(have[have.length - want.length + i], w));
}

/**
 * JSON for a jsonb column. A program can print what Postgres refuses to store (a null byte, or half of a character
 * where its output was cut), which would leave the whole sitting unmarked: those are shown as symbols instead.
 */
const storableJson = (value) => JSON.stringify(value, (key, v) => (typeof v === 'string' ? v.toWellFormed().replaceAll('\0', '\u2400') : v));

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
      resolve({ stdout, truncated, ...r });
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

const weightOf = (t) => t.weight || 1;

const trim = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Run every test of a question against `code`. Resolves to { passed, total, compile, results }, where results has one
 * entry per test: { ok, status, hidden, input, expected, got } (`got` is the program's stdout, shortened), and `weight`
 * when the test counts more than once. `earned` and `weight` are the weights of the tests passed and of all of them.
 * With question.ignoreExtra, text printed before the answer is allowed (see answerAtEnd).
 * A program that does not compile fails every test and is only compiled once.
 */
async function gradeQuestion(runner, question, code, { tests = question.tests } = {}) {
  const total = tests.length;
  if (total === 0) return { passed: 0, total: 0, earned: 0, weight: 0, compile: null, results: [] };
  const result = (t, ok, status, got) => ({ ok, status, hidden: Boolean(t.hidden), input: t.input, expected: t.expected, got, ...(weightOf(t) === 1 ? {} : { weight: weightOf(t) }) });
  const summary = (results, compile) => ({
    passed: results.filter((r) => r.ok).length, total,
    earned: results.reduce((n, r) => n + (r.ok ? weightOf(r) : 0), 0), weight: results.reduce((n, r) => n + weightOf(r), 0),
    compile, results,
  });
  if (typeof code !== 'string' || code.trim() === '') return summary(tests.map((t) => result(t, false, 'empty', '')), null);
  let compile = null;
  const one = async (t) => {
    const r = await runOnce(runner, { language: question.language, code, input: t.input });
    if (r.status === 'compile_error') compile = trim(r.text || '', 2000);
    const ok = r.status === 'ok' && (sameOutput(r.stdout, t.expected) || (question.ignoreExtra === true && !r.truncated && answerAtEnd(r.stdout, t.expected)));
    return result(t, ok, ok ? 'ok' : (r.status === 'ok' ? 'wrong_answer' : r.status), trim(r.stdout || '', 2000));
  };
  // The first test goes alone, so a program that does not compile is not compiled once per test.
  const first = await one(tests[0]);
  const rest = compile
    ? tests.slice(1).map((t) => result(t, false, 'compile_error', ''))
    : await mapLimit(tests.slice(1), PARALLEL_TESTS, one);
  return summary([first, ...rest], compile);
}

/** Points a question earns from its tests: the share of their weight that passed, to one decimal. */
const autoPoints = (question, earned, weight) => (weight ? Math.round(((question.points * earned) / weight) * 10) / 10 : 0);

module.exports = { normalizeOutput, sameOutput, answerAtEnd, runOnce, gradeQuestion, autoPoints, storableJson, TEST_WALL_MS };
