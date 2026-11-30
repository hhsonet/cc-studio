'use strict';

// Exams on the class page (the Exams tab in classes.html). Three screens in the same tab:
//   the list    teachers: all exams, with Edit / Publish / Delete; students: the published ones, with Start / Continue
//   the editor  teachers: title, time limit, window, questions with test cases
//   the results teachers: one row per student, then one student's code, test results and marks
// classes.js calls CCExams.open(classId, isTeacher, examId) when the tab is shown and CCExams.close() when it is left.
(function () {
  const $ = (id) => document.getElementById(id);

  async function call(method, path, body) {
    const res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { ok: res.ok, status: res.status, json };
  }
  const errText = (r, fallback) => (r.json && r.json.error) || fallback;
  const fmtDateTime = (v) => (v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  function msg(id, text, kind) {
    const n = $(id);
    n.textContent = text || '';
    n.className = `msg ${kind || ''}`.trim();
    n.hidden = !text;
  }
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    Object.assign(n, props || {});
    for (const k of kids) if (k != null) n.append(k);
    return n;
  }
  const button = (text, cls, onClick) => el('button', { type: 'button', className: `btn ${cls || ''}`.trim(), textContent: text, onclick: onClick });
  const who = (u) => u.fullName || u.username || u.email;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const pts = (n) => (n === null || n === undefined ? '—' : String(Math.round(n * 100) / 100));
  function duration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }
  const toLocalInput = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);

  const STARTERS = {
    c: '#include <stdio.h>\n\nint main(void) {\n    \n    return 0;\n}\n',
    cpp: '#include <iostream>\n\nint main() {\n    \n    return 0;\n}\n',
  };

  let ctx = null; // { classId, teacher }
  let poll = null;
  const stopPoll = () => { clearInterval(poll); poll = null; };
  const link = (examId) => `#class=${ctx.classId}&tab=exams${examId ? `&exam=${examId}` : ''}`;

  function screen(name) {
    $('x-list-card').hidden = name !== 'list';
    $('x-edit-card').hidden = name !== 'edit';
    $('x-results-card').hidden = name !== 'results';
    if (name !== 'results') stopPoll();
  }

  // ---- The list ----

  function windowText(e) {
    if (e.opensAt && e.closesAt) return `${fmtDateTime(e.opensAt)} to ${fmtDateTime(e.closesAt)}`;
    if (e.opensAt) return `opens ${fmtDateTime(e.opensAt)}`;
    if (e.closesAt) return `closes ${fmtDateTime(e.closesAt)}`;
    return '';
  }
  const examMeta = (e) => [
    plural(e.questionCount, 'question'), `${e.totalPoints} points`, `${e.durationMin} min`, windowText(e),
  ].filter(Boolean).join(' · ');

  async function showList(note) {
    screen('list');
    msg('x-msg', note || '', note ? 'ok' : '');
    $('x-new').hidden = !ctx.teacher;
    $('x-sub').textContent = ctx.teacher
      ? 'Coding exams for this class: students write C or C++ and the server marks it with your test cases.'
      : 'Exams your teacher has set for this class.';
    const r = await call('GET', `/exams?class=${ctx.classId}`);
    if (!r.ok) return msg('x-msg', errText(r, 'Could not load the exams.'), 'err');
    const { exams } = r.json;
    $('x-empty').hidden = exams.length > 0;
    $('x-empty').textContent = ctx.teacher ? 'No exams yet. Click “New exam”.' : 'Your teacher has not published an exam yet.';
    const ul = $('x-list');
    ul.replaceChildren();
    for (const e of exams) ul.append(ctx.teacher ? teacherRow(e) : studentRow(e));
  }

  function teacherRow(e) {
    const status = el('span', { className: `pill ${e.published ? 'p-edited' : 'p-none'}`, textContent: e.published ? 'Published' : 'Draft' });
    const sat = e.attempts ? ` · ${e.submitted}/${e.attempts} submitted` : '';
    return el('li', null,
      el('a', { className: 'title', href: link(e.id), textContent: e.title }),
      status,
      el('span', { className: 'meta', textContent: examMeta(e) + sat }),
      el('a', { className: 'btn small', href: link(e.id), textContent: 'Results' }),
      button('Edit', 'small', () => openEditor(e.id)),
      button(e.published ? 'Unpublish' : 'Publish', 'small', async () => {
        const r = await call('POST', `/exams/${e.id}/publish`, { published: !e.published });
        if (r.ok) showList(e.published ? 'Hidden from students.' : 'Published: students can start it now.'); else msg('x-msg', errText(r, 'Could not change that.'), 'err');
      }),
      button('Delete', 'danger small', async () => {
        const sure = e.attempts ? `Delete "${e.title}" and the ${plural(e.attempts, 'sitting')} students already did? This cannot be undone.` : `Delete "${e.title}"?`;
        if (!window.confirm(sure)) return;
        const r = await call('DELETE', `/exams/${e.id}`);
        if (r.ok) showList(); else msg('x-msg', errText(r, 'Could not delete.'), 'err');
      }));
  }

  function studentRow(e) {
    const li = el('li', null, el('span', { className: 'title', textContent: e.title }), el('span', { className: 'meta', textContent: examMeta(e) }));
    if (e.state === 'open' || e.state === 'in_progress') {
      const resume = e.state === 'in_progress';
      li.append(button(resume ? 'Continue exam' : 'Start exam', 'primary small', () => {
        if (!resume && !window.confirm(`Start "${e.title}"?\n\nYou have ${e.durationMin} minutes from now and the clock does not stop if you leave. `
          + 'The editor will show only the exam, with GitHub switched off. Leaving the page and pasting are recorded for your teacher.')) return;
        window.location.href = `/?exam=${e.id}`;
      }));
    } else if (e.state === 'upcoming') {
      li.append(el('span', { className: 'pill', textContent: `Opens ${fmtDateTime(e.opensAt)}` }));
    } else if (e.state === 'closed') {
      li.append(el('span', { className: 'pill p-none', textContent: 'Closed' }));
    } else {
      li.append(el('span', { className: 'pill p-edited', textContent: e.submissionCount > 1 ? `Submitted ${e.submissionCount}×` : 'Submitted' }));
      if (e.score !== null) li.append(el('span', { className: 'x-score', textContent: `${pts(e.score)} / ${e.totalPoints}` }));
      // Until the time is up a submitted exam can still be changed and submitted again; the last submission counts.
      if (e.open) li.append(button('Continue exam', 'small', () => { window.location.href = `/?exam=${e.id}`; }));
    }
    return li;
  }

  $('x-new').addEventListener('click', () => openEditor(null));

  // ---- The editor ----

  let editing = null; // { id, locked, questions }

  const newQuestion = () => ({ title: '', prompt: '', language: 'c', points: 10, starter: STARTERS.c, tests: [{ input: '', expected: '', hidden: false }] });

  async function openEditor(examId) {
    msg('x-form-msg', '');
    let exam = { title: '', instructions: '', durationMin: 60, opensAt: null, closesAt: null, showScores: false, attempts: 0 };
    let questions = [newQuestion()];
    if (examId) {
      const r = await call('GET', `/exams/${examId}`);
      if (!r.ok) return msg('x-msg', errText(r, 'Could not open the exam.'), 'err');
      exam = r.json.exam;
      questions = r.json.questions.map((q) => ({ title: q.title, prompt: q.prompt, language: q.language, points: q.points, starter: q.starter, tests: q.tests.map((t) => ({ ...t })) }));
    }
    editing = { id: examId, locked: exam.attempts > 0, questions };
    $('x-form-title').textContent = examId ? 'Edit exam' : 'New exam';
    $('x-title').value = exam.title;
    $('x-instructions').value = exam.instructions;
    $('x-duration').value = exam.durationMin;
    $('x-opens').value = toLocalInput(exam.opensAt);
    $('x-closes').value = toLocalInput(exam.closesAt);
    $('x-show').checked = exam.showScores;
    $('x-locked').hidden = !editing.locked;
    $('x-add-q').hidden = editing.locked;
    renderQuestions();
    screen('edit');
    window.scrollTo({ top: 0 });
  }

  /** A labelled text control that writes into the model as you type. */
  function field(label, node, cls) {
    return el('label', { className: cls || '' }, label, node);
  }
  function bound(tag, obj, key, props) {
    const n = el(tag, { value: obj[key], ...(props || {}) });
    n.addEventListener('input', () => { obj[key] = props && props.type === 'number' ? Number(n.value) : n.value; });
    return n;
  }

  function renderQuestions() {
    const holder = $('x-questions');
    holder.replaceChildren();
    const { questions, locked } = editing;
    for (const [i, q] of questions.entries()) {
      const tests = el('div', { className: 'x-tests' });
      for (const [j, t] of q.tests.entries()) {
        const hidden = el('input', { type: 'checkbox', checked: t.hidden });
        hidden.addEventListener('change', () => { t.hidden = hidden.checked; });
        tests.append(el('div', { className: 'x-test' },
          el('span', { className: 'x-test-n', textContent: `Test ${j + 1}` }),
          field('Input (stdin)', bound('textarea', t, 'input', { rows: 2, spellcheck: false })),
          field('Expected output', bound('textarea', t, 'expected', { rows: 2, spellcheck: false })),
          el('label', { className: 'x-check' }, hidden, ' Hidden from students'),
          locked ? null : button('Remove', 'small', () => { q.tests.splice(j, 1); renderQuestions(); })));
      }
      const lang = el('select', null, el('option', { value: 'c', textContent: 'C' }), el('option', { value: 'cpp', textContent: 'C++' }));
      lang.value = q.language;
      lang.addEventListener('change', () => {
        if (q.starter === STARTERS[q.language] || !q.starter.trim()) q.starter = STARTERS[lang.value]; // only an untouched template follows the language
        q.language = lang.value;
        renderQuestions();
      });
      const head = el('div', { className: 'row' },
        el('h4', { className: 'grow', textContent: `Question ${i + 1}` }),
        locked ? null : button('↑', 'small', () => { if (i > 0) { [questions[i - 1], questions[i]] = [questions[i], questions[i - 1]]; renderQuestions(); } }),
        locked ? null : button('↓', 'small', () => { if (i < questions.length - 1) { [questions[i + 1], questions[i]] = [questions[i], questions[i + 1]]; renderQuestions(); } }),
        locked || questions.length === 1 ? null : button('Remove', 'danger small', () => { if (window.confirm(`Remove question ${i + 1}?`)) { questions.splice(i, 1); renderQuestions(); } }));
      const box = el('fieldset', { className: 'x-q', disabled: locked }, head,
        el('div', { className: 'x-grid' },
          field('Title', bound('input', q, 'title', { type: 'text', maxLength: 100, placeholder: 'Sum of two numbers' }), 'x-wide'),
          field('Points', bound('input', q, 'points', { type: 'number', min: 1, max: 1000, step: 1 })),
          field('Language', lang),
          field('Question text', bound('textarea', q, 'prompt', { rows: 4, maxLength: 8000, placeholder: 'Read two integers and print their sum.' }), 'x-wide'),
          field('Starter code (what the student sees first)', bound('textarea', q, 'starter', { rows: 6, spellcheck: false, className: 'x-mono' }), 'x-wide')),
        el('h5', { textContent: 'Test cases' }),
        el('p', { className: 'muted small', textContent: 'The student’s program is run once per test with the input on stdin. Output must match exactly, ignoring spaces at the end of a line and blank lines at the end. Visible tests are shown to students as examples; hidden ones only count for marks. Points are shared by the share of tests passed.' }),
        tests,
        locked ? null : button('Add a test case', 'small', () => { q.tests.push({ input: '', expected: '', hidden: false }); renderQuestions(); }));
      holder.append(box);
    }
  }

  $('x-add-q').addEventListener('click', () => { editing.questions.push(newQuestion()); renderQuestions(); });
  $('x-cancel').addEventListener('click', () => showList());

  $('x-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    msg('x-form-msg', '');
    const payload = {
      title: $('x-title').value,
      instructions: $('x-instructions').value,
      durationMin: Number($('x-duration').value),
      opensAt: fromLocalInput($('x-opens').value),
      closesAt: fromLocalInput($('x-closes').value),
      showScores: $('x-show').checked,
    };
    if (!editing.locked) payload.questions = editing.questions;
    $('x-save').disabled = true;
    const r = editing.id
      ? await call('PUT', `/exams/${editing.id}`, payload)
      : await call('POST', '/exams', { ...payload, classId: ctx.classId });
    $('x-save').disabled = false;
    if (!r.ok) { msg('x-form-msg', errText(r, 'Could not save the exam.'), 'err'); window.scrollTo({ top: 0 }); return; }
    showList(editing.id ? 'Exam saved.' : 'Exam saved as a draft. Publish it when you are ready for students to start.');
  });

  // ---- Results ----

  let resultsFor = null;
  const STATE = {
    not_started: ['Not started', 'p-none'], in_progress: ['In progress', 'p-started'], submitted: ['Submitted', 'p-edited'],
  };
  const gradingNote = { pending: 'Marking…', running: 'Marking…', error: 'Marking failed' };

  async function showResults(examId, quiet) {
    resultsFor = examId;
    screen('results');
    if (!quiet) { $('x-review').hidden = true; $('x-review').replaceChildren(); }
    const r = await call('GET', `/exams/${examId}/results`);
    if (examId !== resultsFor) return;
    if (!r.ok) return msg('x-r-msg', errText(r, 'Could not load the results.'), 'err');
    msg('x-r-msg', '');
    if (!$('x-review').hidden) return; // a student's sitting is open: do not redraw underneath it
    renderResults(r.json);
    if (!poll) poll = setInterval(() => { if (!$('x-results-card').hidden && $('x-review').hidden) showResults(examId, true); }, 15000);
  }

  function renderResults({ exam, questions, students }) {
    $('x-r-title').textContent = exam.title;
    const submitted = students.filter((s) => s.state === 'submitted').length;
    const running = students.filter((s) => s.state === 'in_progress').length;
    $('x-r-sub').textContent = `${exam.className} · ${exam.durationMin} min · ${exam.totalPoints} points · ${submitted} submitted, ${running} in progress, ${students.length - submitted - running} not started. This page refreshes itself.`;
    $('x-r-empty').hidden = students.length > 0;
    $('x-r-table').hidden = students.length === 0;
    $('x-r-head').replaceChildren(el('tr', null,
      el('th', { textContent: 'Student' }), el('th', { textContent: 'Status' }),
      ...questions.map((q) => el('th', { className: 'a-col', title: q.title, textContent: `${q.title} (${q.points})` })),
      el('th', { textContent: `Total / ${exam.totalPoints}` }), el('th', { textContent: 'Left the page' }), el('th', { textContent: 'Paste attempts' }), el('th', { textContent: 'IP' }), el('th')));
    const body = $('x-r-body');
    body.replaceChildren();
    for (const s of students) {
      const [label, cls] = STATE[s.state];
      const status = el('td', null, el('span', { className: `pill ${cls}`, textContent: label }));
      if (s.state === 'submitted' && s.submissionCount > 1) status.append(el('span', { className: 'pill', title: 'Submitted more than once: the last submission counts', textContent: `${s.submissionCount}×` }));
      if (s.state === 'submitted' && s.autoSubmitted) status.append(el('span', { className: 'pill', title: 'The time ran out and the server submitted it', textContent: 'time up' }));
      if (s.state === 'submitted' && s.open) status.append(el('span', { className: 'meta', title: 'They can still change it and submit again', textContent: ` may resubmit until ${fmtDateTime(s.deadlineAt)}` }));
      if (s.state === 'submitted' && gradingNote[s.grading]) status.append(el('span', { className: 'meta', textContent: ` ${gradingNote[s.grading]}` }));
      if (s.state === 'in_progress') status.append(el('span', { className: 'meta', textContent: ` ends ${fmtDateTime(s.deadlineAt)}` }));
      const started = s.state !== 'not_started';
      const contact = s.fullName ? (s.username || s.email) : (s.username ? s.email : null);
      body.append(el('tr', null,
        el('td', { className: 'user' }, el('span', { className: 'uname' }, who(s), s.studentId ? el('span', { className: 'sid', textContent: s.studentId }) : null),
          contact ? el('span', { className: 'ucontact', textContent: contact }) : null),
        status,
        ...questions.map((q) => el('td', { textContent: pts(s.points[q.id]) })),
        el('td', { className: 'x-score', textContent: pts(s.total) }),
        el('td', { className: s.awayCount ? 'x-warn' : '', textContent: started ? (s.awayCount ? `${s.awayCount}× · ${duration(s.awayMs)}` : 'never') : '—' }),
        el('td', { className: s.pastes ? 'x-warn' : '', textContent: started ? String(s.pastes) : '—' }),
        ipCell(s),
        el('td', null, started ? el('div', { className: 'actions-cell' },
          button('Review', 'small', () => showReview(exam.id, s.id)),
          button('+ Time', 'small', () => giveTime(exam.id, s, () => showResults(exam.id)))) : null)));
    }
  }

  /** The submitting IP (else the last one seen), flagged when the sitting was used from more than one address. */
  function ipCell(s) {
    if (!s.ip) return el('td', { textContent: '—' });
    const td = el('td', { className: 'x-ip', title: s.state === 'submitted' && s.ipCount ? 'IP the exam was submitted from (or last seen from)' : 'Last IP seen' }, s.ip);
    if (s.ipCount > 1) td.append(el('span', { className: 'pill x-warn-pill', title: 'The sitting was used from more than one IP address', textContent: `${s.ipCount} IPs` }));
    return td;
  }

  /** Extra minutes for one student: added to what is left while they sit, or a reopened sitting once they have submitted. */
  async function giveTime(examId, s, then) {
    const sitting = s.state ? s.state === 'in_progress' : !s.submittedAt;
    const ask = sitting
      ? `How many minutes to add to ${who(s)}'s time (1 to 240)? Their clock updates within a few seconds.`
      : `${who(s)} has submitted. Open the exam again for how many minutes (1 to 240)? Their answers are kept; they continue with Continue exam on the class page.`;
    const v = window.prompt(ask, '10');
    if (v === null) return;
    const g = await call('POST', `/exams/${examId}/attempts/${s.id}/reopen`, { minutes: Number(v) });
    if (!g.ok) return msg('x-r-msg', errText(g, 'Could not give more time.'), 'err');
    await then(); // redraws (and clears the message line) first
    msg('x-r-msg', `${who(s)} now has until ${new Date(g.json.deadlineAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}.`, 'ok');
  }

  $('x-r-refresh').addEventListener('click', () => showResults(resultsFor, true));

  // ---- One student's sitting ----

  const STATUS_TEXT = {
    ok: 'passed', wrong_answer: 'wrong output', compile_error: 'did not compile', timeout: 'too slow', cpu: 'too slow', memory: 'out of memory',
    output_limit: 'too much output', wrong_exit: 'crashed or returned an error', empty: 'no code', error: 'could not run',
  };

  async function showReview(examId, uid) {
    const r = await call('GET', `/exams/${examId}/attempts/${uid}`);
    if (!r.ok) return msg('x-r-msg', errText(r, 'Could not open that sitting.'), 'err');
    msg('x-r-msg', '');
    stopPoll();
    $('x-r-table').hidden = true;
    const d = r.json;
    const box = $('x-review');
    box.hidden = false;
    box.replaceChildren();
    const s = d.student;
    const done = Boolean(s.submittedAt);

    const marks = {}; // questionId -> { points input, note input, auto }
    const head = el('div', { className: 'row x-review-head' },
      el('div', { className: 'grow' },
        el('h3', { textContent: who(s) }),
        el('p', { className: 'muted small', textContent: `Started ${fmtDateTime(s.startedAt)} · ${done ? `submitted ${fmtDateTime(s.submittedAt)}${s.autoSubmitted ? ' (time ran out)' : ''}` : `still sitting, ends ${fmtDateTime(s.deadlineAt)}`} · total ${pts(d.total)} / ${d.totalPoints}` })),
      button('← All students', '', () => showResults(examId)),
      done ? button('Mark again', '', async () => {
        const g = await call('POST', `/exams/${examId}/attempts/${uid}/regrade`, {});
        msg('x-r-msg', g.ok ? 'Marking again. Refresh in a moment.' : errText(g, 'Could not start marking.'), g.ok ? 'ok' : 'err');
      }) : null,
      button('Give more time', '', () => giveTime(examId, s, () => showReview(examId, uid))));
    box.append(head);

    const sm = d.summary;
    box.append(el('p', { className: 'x-flags' },
      el('span', { className: `pill ${sm.awayCount ? 'x-warn-pill' : ''}`, textContent: sm.awayCount ? `Left the page ${sm.awayCount}× (${duration(sm.awayMs)} in all)` : 'Never left the page' }),
      el('span', { className: `pill ${sm.pastes ? 'x-warn-pill' : ''}`, textContent: `${plural(sm.pastes, 'paste attempt')}` }),
      el('span', { className: 'pill', textContent: `${plural(sm.copies, 'copy attempt')}` }),
      el('span', { className: `pill ${(s.ips || []).length > 1 ? 'x-warn-pill' : ''}`, textContent: (s.ips || []).length > 1 ? `${s.ips.length} different IPs` : 'One IP' })));
    const ipLines = [
      `Started from     ${s.startIp || '—'}`,
      `Submitted from   ${s.submitIp || (done ? '— (the server submitted it when the time ran out)' : '— (not submitted yet)')}`,
      ...(s.ips || []).map((x, i) => `${i === 0 ? 'Seen from        ' : '                 '}${x.ip.padEnd(40)} first ${fmtDateTime(x.at)}`),
    ];
    box.append(el('pre', { className: 'x-log x-ips', textContent: ipLines.join('\n') }));

    for (const [i, q] of d.questions.entries()) {
      const g = d.grades[q.id];
      const adj = d.adjust[q.id];
      const code = d.answers[q.id];
      const tests = el('table', { className: 'x-tests-table' });
      if (g && g.results.length) {
        tests.append(el('thead', null, el('tr', null, ...['Test', 'Result', 'Input', 'Expected', 'Printed'].map((h) => el('th', { textContent: h })))));
        const tb = el('tbody');
        for (const [j, t] of g.results.entries()) {
          tb.append(el('tr', null,
            el('td', { textContent: `${j + 1}${t.hidden ? ' (hidden)' : ''}` }),
            el('td', null, el('span', { className: `pill ${t.ok ? 'p-edited' : 'x-warn-pill'}`, textContent: STATUS_TEXT[t.status] || t.status })),
            el('td', null, el('pre', { textContent: t.input })), el('td', null, el('pre', { textContent: t.expected })), el('td', null, el('pre', { textContent: t.ok ? '' : t.got }))));
        }
        tests.append(tb);
      }
      const points = el('input', { type: 'number', min: 0, max: q.points, step: 0.5, value: adj && typeof adj.points === 'number' ? adj.points : (g ? g.points : ''), disabled: !done });
      const note = el('textarea', { rows: 2, maxLength: 1000, placeholder: 'Comment for your own records', value: adj && adj.note ? adj.note : '', disabled: !done });
      marks[q.id] = { points, note, auto: g ? g.points : null };
      box.append(el('section', { className: 'x-q-review' },
        el('h4', { textContent: `Question ${i + 1}: ${q.title}` }),
        el('p', { className: 'muted small', textContent: `${q.points} points · ${g ? `${g.passed} of ${g.total} tests passed (${pts(g.points)} points from the tests)` : (done ? 'not marked yet' : 'not marked: the sitting is not submitted')}${adj && typeof adj.points === 'number' ? ' · you changed the mark' : ''}` }),
        code && code.trim() ? el('pre', { className: 'x-code', textContent: code }) : el('p', { className: 'muted', textContent: 'No code was saved for this question.' }),
        g && g.compile ? el('pre', { className: 'x-compile', textContent: g.compile }) : null,
        g && g.results.length ? el('div', { className: 'table-wrap' }, tests) : null,
        el('div', { className: 'x-mark' }, field(`Points (0 to ${q.points})`, points), field('Note', note, 'x-grow'))));
    }
    if (done) {
      box.append(el('div', { className: 'row' }, button('Save marks', 'primary', async () => {
        const out = {};
        for (const [qid, m] of Object.entries(marks)) {
          const value = m.points.value === '' ? null : Number(m.points.value);
          // Untouched points follow the tests; a mark is stored only when it differs from them or comes with a note.
          out[qid] = { points: value === m.auto ? null : value, note: m.note.value };
        }
        const g = await call('PUT', `/exams/${examId}/attempts/${uid}/marks`, { marks: out });
        if (g.ok) { msg('x-r-msg', 'Marks saved.', 'ok'); showReview(examId, uid); } else msg('x-r-msg', errText(g, 'Could not save the marks.'), 'err');
      })));
    }

    // Every submission, newest first; the newest is the one shown above and marked.
    const subs = (d.submissions || []).slice().reverse();
    if (subs.length) {
      const hist = el('details', null, el('summary', { textContent: `Submissions (${subs.length}): the last one counts` }));
      subs.forEach((x, i) => {
        const n = subs.length - i;
        const item = el('details', { className: 'x-sub' }, el('summary', { textContent: `#${n}  ${fmtDateTime(x.at)}  ${x.auto ? 'submitted by the server (time up)' : `from ${x.ip || 'unknown IP'}`}${i === 0 ? '  · counts' : ''}` }));
        for (const [j, q] of d.questions.entries()) {
          const code = x.answers && x.answers[q.id];
          item.append(el('h5', { textContent: `Question ${j + 1}: ${q.title}` }), code && code.trim() ? el('pre', { className: 'x-code', textContent: code }) : el('p', { className: 'muted small', textContent: 'No code.' }));
        }
        hist.append(item);
      });
      box.append(hist);
    }

    const log = d.events.map((e) => `${fmtDateTime(e.at)}  ${{ away: 'left the page', paste: 'tried to paste', drop: 'tried to drop text in', copy: 'tried to copy' }[e.type] || e.type}${e.ms ? ` for ${duration(e.ms)}` : ''}`);
    box.append(el('details', null, el('summary', { textContent: `Everything the page reported (${log.length})` }), el('pre', { className: 'x-log', textContent: log.join('\n') || 'Nothing.' })));
    box.scrollIntoView({ block: 'start' });
  }

  // ---- Answers that look alike ----

  /** Open the shared panel under the results (also used for one student's sitting). */
  function panel() {
    stopPoll();
    $('x-r-table').hidden = true;
    const box = $('x-review');
    box.hidden = false;
    box.replaceChildren();
    return box;
  }

  async function showSimilarity(examId) {
    const r = await call('GET', `/exams/${examId}/similarity`);
    if (!r.ok) return msg('x-r-msg', errText(r, 'Could not compare the answers.'), 'err');
    msg('x-r-msg', '');
    const { students, questions } = r.json;
    const box = panel();
    box.append(
      el('div', { className: 'row x-review-head' },
        el('div', { className: 'grow' },
          el('h3', { textContent: 'Answers that look alike' }),
          el('p', { className: 'muted small', textContent: 'Each answer is compared with every other answer to the same question, with comments, spacing and variable names ignored, and the starter code and lines most of the class wrote left out. A high score is a reason to read both answers, not proof of copying: short or very simple tasks can look alike by chance.' })),
        button('← All students', '', () => showResults(examId))));
    for (const q of questions) {
      const sec = el('section', { className: 'x-q-review' },
        el('h4', { textContent: q.title }),
        el('p', { className: 'muted small', textContent: `${plural(q.answers, 'answer')} compared` }));
      if (!q.pairs.length) sec.append(el('p', { className: 'muted', textContent: q.answers < 2 ? 'Not enough answers to compare.' : 'No pair is above 40%.' }));
      const ul = el('ul', { className: 'list x-sim' });
      for (const p of q.pairs) {
        const pct = Math.round(p.score * 100);
        ul.append(el('li', null,
          el('span', { className: `pill ${pct >= 70 ? 'x-warn-pill' : ''}`, textContent: `${pct}%` }),
          el('span', { className: 'title', textContent: `${who(students[p.a])}  ↔  ${who(students[p.b])}` }),
          button('Compare', 'small', () => showCompare(examId, q.id, p.a, p.b, pct))));
      }
      sec.append(ul);
      box.append(sec);
    }
  }

  async function showCompare(examId, qid, a, b, pct) {
    const r = await call('GET', `/exams/${examId}/similarity/${qid}/${a}/${b}`);
    if (!r.ok) return msg('x-r-msg', errText(r, 'Could not open the answers.'), 'err');
    const d = r.json;
    const box = panel();
    const side = (x) => {
      const marked = new Set(x.lines);
      const pre = el('pre', { className: 'x-code x-cmp' });
      x.code.replace(/\r\n?/g, '\n').split('\n').forEach((line, i) => {
        pre.append(el('span', { className: marked.has(i + 1) ? 'x-hl' : '', textContent: `${String(i + 1).padStart(3)}  ${line}\n` }));
      });
      return el('div', null, el('h4', { textContent: who(x.student) }), pre);
    };
    box.append(
      el('div', { className: 'row x-review-head' },
        el('div', { className: 'grow' },
          el('h3', { textContent: `${d.question.title}: ${pct}% alike` }),
          el('p', { className: 'muted small', textContent: 'Highlighted lines are the parts the two answers share once names, spacing and comments are ignored.' })),
        button('← All pairs', '', () => showSimilarity(examId)),
        button('All students', '', () => showResults(examId))),
      el('div', { className: 'x-compare' }, side(d.a), side(d.b)));
  }

  $('x-r-sim').addEventListener('click', () => showSimilarity(resultsFor));

  // ---- Entry points for classes.js ----

  window.CCExams = {
    open(classId, teacher, examId) {
      ctx = { classId, teacher };
      if (teacher && examId) return showResults(examId);
      return showList();
    },
    close() { stopPoll(); },
  };
})();
