'use strict';

// Sitting an exam in the editor (/?exam=ID). app.js hands in a few callbacks through CCExam.init; account.js calls
// CCExam.start(id) once it knows who is signed in. While an exam is open:
//   - the editor holds only the exam's files (q1/main.c, q2/main.cpp, ...); nothing is saved to this browser or to the
//     student's own workspace, and GitHub and sharing are off (account.js)
//   - answers are saved to the exam every couple of seconds, and sent again when the exam is submitted
//   - the clock is the server's: the page counts down to a deadline the server fixed, and submits when it reaches zero
//   - leaving the page, and attempts to paste, drop or copy text in the editor, are blocked or reported to the teacher
(function () {
  const $ = (id) => document.getElementById(id);
  const SAVE_DELAY = 1500;
  const RETRY_MS = 10000;
  const STARTERS = {
    c: '#include <stdio.h>\n\nint main(void) {\n    \n    return 0;\n}\n',
    cpp: '#include <iostream>\n\nint main() {\n    \n    return 0;\n}\n',
  };

  let host = null;
  let S = null; // the sitting, once started

  async function call(method, path, body, keepalive) {
    const res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      keepalive: Boolean(keepalive),
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { ok: res.ok, status: res.status, json };
  }
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    Object.assign(n, props || {});
    for (const k of kids) if (k != null) n.append(k);
    return n;
  }
  const fileFor = (q, i) => `q${i + 1}/main.${q.language === 'cpp' ? 'cpp' : 'c'}`;
  const clock = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const p = (n) => String(n).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
  };

  function init(h) { host = h; }

  // ---- Start ----

  async function start(examId) {
    const r = await call('POST', `/exams/${examId}/start`, {});
    if (!r.ok) {
      const submitted = Boolean(r.json && r.json.submitted);
      return over(submitted ? 'You already submitted this exam' : 'This exam cannot be started',
        (r.json && r.json.error) || 'Something went wrong.', submitted ? 'ok' : 'err', null);
    }
    const paper = r.json;
    const files = {};
    const pathOf = {};
    const qidOf = {};
    paper.questions.forEach((q, i) => {
      const path = fileFor(q, i);
      pathOf[q.id] = path;
      qidOf[path] = q.id;
      files[path] = typeof paper.answers[q.id] === 'string' ? paper.answers[q.id] : (q.starter || STARTERS[q.language] || '');
    });
    S = {
      id: examId, paper, pathOf, qidOf,
      current: paper.questions[0].id,
      saved: { ...paper.answers }, dirty: new Set(), saving: false,
      offset: Date.parse(paper.serverNow) - Date.now(), deadline: Date.parse(paper.deadlineAt),
      queue: [], awayAt: 0, quiet: false, over: false, checks: {},
    };
    host.enter(files, pathOf[S.current], { changed, opened });
    showChrome();
    renderPane();
    host.showPanel('exam');
    installGuards();
    S.clockTimer = setInterval(tick, 500);
    S.retryTimer = setInterval(() => { if (S.dirty.size) save(); flushEvents(); }, RETRY_MS);
    tick();
    markDirty(); // the starter code counts as an answer, so a submit never finds a question without one
    save();
  }

  function showChrome() {
    const { exam } = S.paper;
    $('exam-name').textContent = exam.title;
    $('exam-bar').hidden = false;
    $('tab-exam').hidden = false;
    $('pane-exam').hidden = false;
    $('exam-submit').addEventListener('click', () => confirmSubmit());
  }

  // ---- The clock ----

  const remaining = () => S.deadline - (Date.now() + S.offset);
  function tick() {
    if (S.over) return;
    const left = remaining();
    const c = $('exam-clock');
    c.textContent = clock(left);
    c.classList.toggle('warn', left <= 5 * 60 * 1000 && left > 60 * 1000);
    c.classList.toggle('crit', left <= 60 * 1000);
    if (left <= 0) submitExam(true);
  }

  // ---- Saving ----

  function currentAnswers(onlyDirty) {
    const files = host.files();
    const out = {};
    for (const [path, qid] of Object.entries(S.qidOf)) {
      if (onlyDirty && !S.dirty.has(qid)) continue;
      if (typeof files[path] === 'string') out[qid] = files[path];
    }
    return out;
  }
  function markDirty() {
    const files = host.files();
    for (const [path, qid] of Object.entries(S.qidOf)) if (files[path] !== S.saved[qid]) S.dirty.add(qid);
  }
  function changed() {
    if (!S || S.over) return;
    markDirty();
    if (!S.dirty.size) return;
    $('exam-save').textContent = 'Unsaved changes';
    $('exam-save').className = 'exam-save';
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(save, SAVE_DELAY);
  }
  function opened(path) {
    if (!S || !S.qidOf[path] || S.qidOf[path] === S.current) return;
    S.current = S.qidOf[path];
    renderPane();
  }

  async function save() {
    if (!S || S.over || S.saving || !S.dirty.size) return;
    clearTimeout(S.saveTimer);
    S.saving = true;
    const sent = currentAnswers(true);
    $('exam-save').textContent = 'Saving…';
    let r;
    try { r = await call('PUT', `/exams/${S.id}/attempt`, { answers: sent }); } catch { r = null; }
    S.saving = false;
    if (S.over) return;
    if (r && r.ok) {
      for (const [qid, code] of Object.entries(sent)) {
        S.saved[qid] = code;
        if (host.files()[S.pathOf[qid]] === code) S.dirty.delete(qid);
      }
      S.offset = Date.parse(r.json.serverNow) - Date.now(); // stay in step with the server's clock
      S.deadline = Date.parse(r.json.deadlineAt);
      $('exam-save').textContent = S.dirty.size ? 'Unsaved changes' : `Saved ${new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
      $('exam-save').className = `exam-save ${S.dirty.size ? '' : 'ok'}`;
      if (S.dirty.size) S.saveTimer = setTimeout(save, SAVE_DELAY);
    } else if (r && (r.status === 409 || r.status === 404)) {
      finishSitting(r.json && r.json.submitted ? 'Your exam was submitted.' : (r.json && r.json.error) || 'The exam is over.');
    } else {
      $('exam-save').textContent = 'Not saved: no connection. Keep working, it will try again.';
      $('exam-save').className = 'exam-save err';
    }
  }

  // ---- Submit ----

  /** Browser dialogs take focus from the page: do not count that time as time away. */
  function quietly(fn) {
    S.quiet = true;
    try { return fn(); } finally { S.quiet = false; S.awayAt = 0; }
  }
  function confirmSubmit() {
    if (S.over) return;
    const ok = quietly(() => window.confirm('Submit your exam now?\n\nYou cannot change your answers afterwards.'));
    if (ok) submitExam(false);
  }

  async function submitExam(auto) {
    if (!S || S.over || S.submitting) return;
    S.submitting = true;
    $('exam-submit').disabled = true;
    $('exam-save').textContent = auto ? 'Time is up. Submitting…' : 'Submitting…';
    await flushEvents();
    let r;
    try { r = await call('POST', `/exams/${S.id}/attempt/submit`, { answers: currentAnswers(false) }); } catch { r = null; }
    if (r && (r.ok || r.status === 409 || r.status === 404)) {
      return finishSitting(auto ? 'The time is up, so your exam was submitted.' : 'Your answers were submitted.');
    }
    S.submitting = false;
    $('exam-submit').disabled = false;
    $('exam-save').textContent = 'Could not submit: no connection. Trying again…';
    $('exam-save').className = 'exam-save err';
    if (auto) setTimeout(() => submitExam(true), 3000);
  }

  function finishSitting(text) {
    S.over = true;
    clearInterval(S.clockTimer);
    clearInterval(S.retryTimer);
    clearTimeout(S.saveTimer);
    over('Exam submitted', `${text} Your teacher will mark it.`, 'ok', S.paper.exam.classId);
  }

  /** A full-page message. The editor behind it is switched off. */
  function over(title, text, kind, classId) {
    document.querySelector('.app').inert = true;
    $('exam-done-title').textContent = title;
    $('exam-done-text').textContent = text;
    $('exam-done-title').className = kind || '';
    $('exam-done-link').href = classId ? `/classes#class=${classId}&tab=exams` : '/classes';
    $('exam-done').hidden = false;
    $('exam-done-link').focus();
  }

  // ---- The question panel ----

  function renderPane() {
    const pane = $('pane-exam');
    pane.replaceChildren();
    const { exam, questions } = S.paper;
    const q = questions.find((x) => x.id === S.current);
    const nav = el('div', { className: 'exam-nav' });
    questions.forEach((x, i) => {
      const b = el('button', { type: 'button', className: x.id === S.current ? 'on' : '', textContent: String(i + 1), title: x.title });
      b.addEventListener('click', () => { S.current = x.id; host.open(S.pathOf[x.id]); renderPane(); });
      nav.append(b);
    });
    pane.append(nav);
    if (exam.instructions) {
      const d = el('details', { className: 'exam-instr' }, el('summary', { textContent: 'Instructions' }), el('p', { textContent: exam.instructions }));
      pane.append(d);
    }
    pane.append(
      el('h3', { textContent: q.title }),
      el('p', { className: 'exam-meta', textContent: `${q.points} point${q.points === 1 ? '' : 's'} · ${q.language === 'cpp' ? 'C++' : 'C'} · file ${S.pathOf[q.id]}` }),
      el('p', { className: 'exam-prompt', textContent: q.prompt || 'No description.' }));
    if (q.examples.length) {
      pane.append(el('h4', { textContent: q.examples.length === 1 ? 'Example' : 'Examples' }));
      q.examples.forEach((ex, i) => pane.append(
        el('div', { className: 'exam-ex' },
          el('span', { textContent: `Input${q.examples.length > 1 ? ` ${i + 1}` : ''}` }), el('pre', { textContent: ex.input || '(nothing)' }),
          el('span', { textContent: 'Output' }), el('pre', { textContent: ex.expected }))));
    }
    if (q.hiddenTests) pane.append(el('p', { className: 'exam-meta', textContent: `Your program is also tried on ${q.hiddenTests} more input${q.hiddenTests === 1 ? '' : 's'} you cannot see.` }));
    pane.append(el('p', { className: 'exam-meta', textContent: 'Read input with scanf or cin. Print only what the task asks for, and the exact format shown above.' }));
    if (q.examples.length) {
      const btn = el('button', { type: 'button', className: 'primary exam-check', textContent: 'Check the examples' });
      btn.addEventListener('click', () => checkExamples(btn));
      pane.append(btn, el('div', { id: 'exam-check-out', className: 'exam-check-out' }));
      showCheck(q.id);
    }
  }

  async function checkExamples(btn) {
    const q = S.paper.questions.find((x) => x.id === S.current);
    const code = host.files()[S.pathOf[q.id]];
    btn.disabled = true;
    const out = $('exam-check-out');
    out.textContent = 'Running the examples…';
    let r;
    try { r = await call('POST', `/exams/${S.id}/attempt/check`, { questionId: q.id, code }); } catch { r = null; }
    btn.disabled = false;
    if (S.over) return;
    S.checks[q.id] = r && r.ok ? r.json : { error: (r && r.json && r.json.error) || 'Could not run the examples. Check your connection.' };
    showCheck(q.id);
  }

  const WHY = {
    wrong_answer: 'wrong output', compile_error: 'does not compile', timeout: 'too slow', cpu: 'too slow', memory: 'ran out of memory',
    output_limit: 'printed too much', wrong_exit: 'crashed or returned an error', error: 'could not run', empty: 'no code yet',
  };
  function showCheck(qid) {
    const out = $('exam-check-out');
    const c = S.checks[qid];
    if (!out || !c || qid !== S.current) return;
    out.replaceChildren();
    if (c.error) return out.append(el('p', { className: 'exam-err', textContent: c.error }));
    out.append(el('p', { className: c.passed === c.total ? 'exam-pass' : 'exam-fail', textContent: `${c.passed} of ${c.total} example${c.total === 1 ? '' : 's'} passed` }));
    if (c.compile) out.append(el('pre', { className: 'exam-err-pre', textContent: c.compile }));
    c.results.filter((x) => !x.ok && x.status !== 'compile_error').forEach((x) => out.append(
      el('div', { className: 'exam-ex' }, el('span', { textContent: `Failed: ${WHY[x.status] || x.status}` }),
        el('span', { textContent: 'Input' }), el('pre', { textContent: x.input || '(nothing)' }),
        el('span', { textContent: 'Expected' }), el('pre', { textContent: x.expected }),
        el('span', { textContent: 'Your program printed' }), el('pre', { textContent: x.got || '(nothing)' }))));
  }

  // ---- Guards: no pasting, no copying out of the editor; time away is recorded ----

  function report(e) {
    S.queue.push(e);
    clearTimeout(S.eventTimer);
    S.eventTimer = setTimeout(flushEvents, 1000);
  }
  async function flushEvents(keepalive) {
    if (!S || !S.queue.length) return;
    const batch = S.queue.splice(0, 20);
    try {
      const r = await call('POST', `/exams/${S.id}/attempt/events`, { events: batch }, keepalive);
      if (!r.ok && r.status >= 500) S.queue.unshift(...batch);
    } catch { S.queue.unshift(...batch); }
    if (S.queue.length) S.eventTimer = setTimeout(flushEvents, 1000);
  }
  function note(text) {
    const n = $('exam-note');
    n.textContent = text;
    clearTimeout(note.t);
    note.t = setTimeout(() => { n.textContent = ''; }, 3500);
  }

  function installGuards() {
    const ed = $('editor');
    const block = (kind, message) => (e) => {
      if (S.over) return;
      e.preventDefault();
      e.stopPropagation(); // capture phase: the editor never sees the event
      const text = e.clipboardData && e.clipboardData.getData ? e.clipboardData.getData('text') : '';
      report({ type: kind, ...(text && { n: text.length }) });
      note(message);
    };
    ed.addEventListener('paste', block('paste', 'Pasting is turned off during the exam.'), true);
    ed.addEventListener('drop', block('drop', 'Dropping text into the editor is turned off during the exam.'), true);
    ed.addEventListener('dragover', (e) => e.preventDefault(), true);
    ed.addEventListener('copy', block('copy', 'Copying is turned off during the exam.'), true);
    ed.addEventListener('cut', block('copy', 'Cutting is turned off during the exam.'), true);

    const goAway = () => { if (!S.over && !S.quiet && !S.awayAt) S.awayAt = Date.now(); };
    const back = () => {
      if (!S.awayAt) return;
      const ms = Date.now() - S.awayAt;
      S.awayAt = 0;
      if (ms >= 1000) report({ type: 'away', ms });
    };
    document.addEventListener('visibilitychange', () => (document.hidden ? goAway() : back()));
    window.addEventListener('blur', goAway);
    window.addEventListener('focus', back);
    window.addEventListener('pagehide', () => {
      if (S.over) return;
      if (S.dirty.size) call('PUT', `/exams/${S.id}/attempt`, { answers: currentAnswers(true) }, true).catch(() => {});
      flushEvents(true);
    });
    window.addEventListener('beforeunload', (e) => {
      if (!S.over && S.dirty.size) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  window.CCExam = { init, start };
})();
