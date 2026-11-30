'use strict';

// Unusual activity in an exam sitting. Each flag is a reason for the teacher to look closer (replay the answer, ask the
// student to explain it), never proof. Levels: 'high' (hard to explain by normal work), 'medium', 'low'.
//
// The signals come from what the sitting recorded: snapshots of each answer while it was written (exam_snapshots),
// the page's reports (time away, paste and copy attempts), compiles during the exam, IPs and devices, and the
// comparison with the rest of the class.

const JUMP_CHARS = 250; // this much new code ...
const JUMP_SECONDS = 20; // ... within this long: it was not typed (pasting is blocked)
const FAST_CPM = 600; // characters a minute; most people type code at 150 to 300
const FAST_MIN_CHARS = 150;
const FAST_MIN_SECONDS = 8;
const AWAY_MIN_MS = 30 * 1000; // time away long enough to look something up ...
const AFTER_AWAY_MS = 90 * 1000; // ... followed this soon by ...
const AFTER_AWAY_CHARS = 150; // ... this much new code
const LONG_AWAY_MS = 3 * 60 * 1000;
const AWAY_SHARE = 0.25; // of the time used
const NEVER_COMPILED_LINES = 8; // a written answer of at least this many lines that was never compiled
const LEVELS = { high: 3, medium: 2, low: 1 };

const codeLines = (s) => String(s || '').split('\n').filter((l) => l.trim() !== '').length;
const minutes = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 6000) / 10} min`);

/**
 * The steps between consecutive snapshots of one answer: { at (ms, end of the step), dt (seconds), grow (characters
 * added, net) }. The first step starts from the starter code at the start of the sitting.
 */
function steps(snaps, starterLen, startedAt) {
  const out = [];
  let prev = { at: startedAt, len: starterLen };
  for (const s of snaps) {
    out.push({ at: s.at, dt: Math.max(0, (s.at - prev.at) / 1000), grow: s.len - prev.len });
    prev = s;
  }
  return out;
}

/**
 * Flags for one sitting. input:
 *   startedAt, endedAt (ms; endedAt = submitted or now), questions [{ id, title, starter }],
 *   snaps { questionId: [{ at (ms), len }] } in time order, events [{ type, at (ISO), ms?, q?, ok? }],
 *   answers { questionId: code } (the ones that count), devices [{ label }], ips [{ ip }],
 *   similar [{ questionId, score, with }] (best match per question), fastFinish { minutes, median } or null.
 * Returns [{ level, code, text, at? (ms), questionId? }], most serious first.
 */
function flagsFor(input) {
  const { startedAt, endedAt, questions, snaps = {}, events = [], answers = {}, devices = [], ips = [], similar = [], fastFinish = null } = input;
  const flags = [];
  const add = (level, code, text, extra) => flags.push({ level, code, text, ...extra });
  const qName = (q, i) => `Q${i + 1}`;
  const tracked = Object.values(snaps).some((l) => l.length > 0); // sittings from before snapshots existed have none

  const aways = events.filter((e) => e.type === 'away' && Number(e.ms) > 0).map((e) => ({ back: Date.parse(e.at), ms: Number(e.ms) }));
  const runs = events.filter((e) => e.type === 'run');

  questions.forEach((q, i) => {
    const list = snaps[q.id] || [];
    let jumped = false;
    for (const s of steps(list, (q.starter || '').length, startedAt)) {
      if (s.grow >= JUMP_CHARS && s.dt <= JUMP_SECONDS) {
        add('high', 'jump', `${qName(q, i)}: ${s.grow} characters appeared within ${Math.max(1, Math.round(s.dt))} seconds. Pasting is blocked, so this was not typed in the editor.`, { at: s.at, questionId: q.id });
        jumped = true;
        continue;
      }
      if (s.dt >= FAST_MIN_SECONDS && s.grow >= FAST_MIN_CHARS && (s.grow / s.dt) * 60 >= FAST_CPM) {
        add('high', 'fast', `${qName(q, i)}: typed about ${Math.round((s.grow / s.dt) * 60)} characters a minute for ${Math.round(s.dt)} seconds (most people type code at 150 to 300).`, { at: s.at, questionId: q.id });
        continue;
      }
      const away = aways.find((a) => a.ms >= AWAY_MIN_MS && s.at > a.back && s.at - a.back <= AFTER_AWAY_MS);
      if (away && s.grow >= AFTER_AWAY_CHARS && !jumped) {
        add('medium', 'after-away', `${qName(q, i)}: ${s.grow} characters added within ${minutes(s.at - away.back)} of coming back from ${minutes(away.ms)} away from the page.`, { at: s.at, questionId: q.id });
      }
    }
    const code = answers[q.id] || '';
    const written = codeLines(code) - codeLines(q.starter);
    if (tracked && written >= NEVER_COMPILED_LINES && !runs.some((r) => String(r.q) === String(q.id))) {
      add('medium', 'never-compiled', `${qName(q, i)} (${written} lines) was never compiled during the exam.`, { questionId: q.id });
    }
  });

  for (const s of similar) {
    const i = questions.findIndex((q) => String(q.id) === String(s.questionId));
    if (i < 0) continue;
    if (s.score >= 0.8) add('high', 'similar', `${qName(questions[i], i)} is ${Math.round(s.score * 100)}% alike to ${s.with}'s answer.`, { questionId: questions[i].id });
    else if (s.score >= 0.6) add('medium', 'similar', `${qName(questions[i], i)} is ${Math.round(s.score * 100)}% alike to ${s.with}'s answer.`, { questionId: questions[i].id });
  }

  const longest = aways.reduce((m, a) => Math.max(m, a.ms), 0);
  const awayTotal = aways.reduce((n, a) => n + a.ms, 0);
  const used = Math.max(1, endedAt - startedAt);
  if (longest >= LONG_AWAY_MS) add('medium', 'long-away', `Left the page for ${minutes(longest)} at once.`);
  else if (awayTotal >= AWAY_SHARE * used && awayTotal >= AWAY_MIN_MS) add('medium', 'long-away', `Away from the page ${Math.round((awayTotal / used) * 100)}% of the time (${minutes(awayTotal)}).`);

  const pastes = events.filter((e) => e.type === 'paste' || e.type === 'drop').length;
  if (pastes >= 3) add('medium', 'paste', `Tried to paste ${pastes} times.`);
  else if (pastes > 0) add('low', 'paste', `Tried to paste ${pastes === 1 ? 'once' : `${pastes} times`}.`);
  const copies = events.filter((e) => e.type === 'copy').length;
  if (copies >= 3) add('low', 'copy', `Tried to copy from the editor ${copies} times.`);

  const moves = events.filter((e) => e.type === 'moved');
  if (moves.length) {
    const last = moves[moves.length - 1];
    add(moves.length >= 3 ? 'high' : 'medium', 'moved', `Moved the exam to another device ${moves.length === 1 ? 'once' : `${moves.length} times`} (the earlier one was closed)${last.device ? `; latest: ${last.device}` : ''}.`);
  }

  const phone = devices.find((d) => /^(Phone|Tablet)/.test(d.label || ''));
  if (phone) add('medium', 'device', `Opened the exam on a ${phone.label.split(' · ')[0].toLowerCase()} (${phone.label}).`);
  if (devices.length > 1) add('medium', 'devices', `Used ${devices.length} different devices.`);
  if (ips.length > 1) add('low', 'ips', `Used ${ips.length} different networks (IP addresses).`);

  if (fastFinish) add('medium', 'fast-finish', `Finished with full marks in ${fastFinish.minutes} min, much faster than the class (typical: ${fastFinish.median} min).`);

  return flags.sort((a, b) => LEVELS[b.level] - LEVELS[a.level]);
}

/** The most serious level among the flags, or null. */
const topLevel = (flags) => (flags.length ? flags[0].level : null);

module.exports = { flagsFor, steps, topLevel, JUMP_CHARS, FAST_CPM };
