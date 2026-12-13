'use strict';

// The Exams page (exams.html). Exams belong to their teacher, not to a class. Three screens on the page:
//   the list    teachers: all exams, with Edit / Publish / Delete; students: the published ones, with Start / Continue
//   the editor  teachers: title, time limit, window, questions with test cases
//   the results teachers: one row per student, then one student's code, test results and marks
// The address says which: /exams is the list, /exams#exam=ID is that exam's results.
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

  let ctx = { teacher: false };
  let poll = null;
  let codes = {}; // exam id → its sets with codes, for exams whose entry is open
  const stopPoll = () => { clearInterval(poll); poll = null; };
  const link = (examId) => (examId ? `#exam=${examId}` : '#');

  function screen(name) {
    $('x-list-card').hidden = name !== 'list';
    $('x-edit-card').hidden = name !== 'edit';
    $('x-results-card').hidden = name !== 'results';
    if (name !== 'results') stopPoll();
    if (name !== 'edit') document.querySelector('.x-q-dialog')?.close();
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
      ? 'Your coding exams: students write C or C++ and the server marks it with your test cases. An exam can go to some classes, or to nobody in particular (anyone with the exam code).'
      : 'Exams you can sit.';
    const r = await call('GET', '/exams/mine');
    if (!r.ok) return msg('x-msg', errText(r, 'Could not load the exams.'), 'err');
    const { exams } = r.json;
    codes = {};
    if (ctx.teacher && exams.some((e) => e.requireCode)) {
      const c = await call('GET', '/exams/codes');
      if (c.ok) for (const x of c.json.exams) codes[x.id] = x.sets;
    }
    $('x-empty').hidden = exams.length > 0;
    $('x-empty').textContent = ctx.teacher ? 'No exams yet. Click “New exam”.' : 'No exam for you yet. Exams from your classes appear here, and one you enter with a code appears once you start it.';
    const ul = $('x-list');
    ul.replaceChildren();
    for (const e of exams) ul.append(ctx.teacher ? teacherRow(e) : studentRow(e));
  }

  function teacherRow(e) {
    const status = el('span', { className: `pill ${e.published ? 'p-edited' : 'p-none'}`, textContent: e.published ? 'Published' : 'Draft' });
    const sat = (e.attempts ? ` · ${e.submitted}/${e.attempts} submitted` : '') + ` · ${(e.classIds || []).length ? e.className : 'no class'}`;
    return el('li', null,
      el('div', { className: 'x-name' }, el('a', { className: 'title', href: link(e.id), textContent: e.title }), codeChips(e, codes[e.id])),
      status,
      el('span', { className: 'meta', textContent: examMeta(e) + sat }),
      ...entryControls(e, codes[e.id]),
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

  /** Copy text to the clipboard; plain-HTTP pages (the LAN address) have no clipboard API, so fall back to a hidden field. */
  async function copyText(text, b) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      const t = el('textarea', { value: text }); t.style.position = 'fixed'; t.style.opacity = '0'; document.body.append(t); t.select();
      try { ok = document.execCommand('copy'); } catch { /* ignore */ }
      t.remove();
    }
    const old = b.textContent;
    b.textContent = ok ? 'Copied' : 'Press Ctrl+C';
    setTimeout(() => { b.textContent = old; }, 1500);
  }

  const clockTime = (v) => new Date(v).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

  /** The exam's code(s) under its name, with Copy. The code is the same whether or not entry is open; it lets people in only while entry is open. */
  function codeChips(e, sets) {
    if (!e.requireCode) return el('span', { className: 'muted small', title: 'Students of its class start it from their Exams page. Edit the exam and tick the code box to give it a code.', textContent: 'No code (class exam)' });
    if (!sets || !sets.length) return null;
    const many = sets.length > 1;
    return el('div', { className: 'x-chips' },
      el('span', { className: 'muted small', textContent: many ? 'Codes' : 'Code' }),
      ...sets.map((x) => el('span', { className: 'x-chip', title: e.entryOpen ? 'The code students type' : 'Works once you open entry' },
        many ? el('span', { className: 'x-chip-set', textContent: `Set ${x.label}` }) : null,
        el('b', { className: 'x-chip-code', textContent: x.code }),
        button('Copy', 'small', (ev) => copyText(x.code, ev.currentTarget)))),
      many ? button('Copy all', 'small', (ev) => copyText(sets.map((x) => `Set ${x.label}: ${x.code}`).join('\n'), ev.currentTarget)) : null);
  }

  /** For an exam with entry codes: open or close entry, and show the codes to read out. */
  function entryControls(e, sets) {
    if (!e.requireCode || !e.published) return [];
    if (!e.entryOpen) {
      return [button('Open entry', 'small primary', async () => {
        const v = window.prompt('Keep entry open for how many minutes? (it closes by itself; students already inside carry on)', '15');
        if (v === null) return;
        const r = await call('POST', `/exams/${e.id}/entry`, { open: true, minutes: Number(v) });
        if (!r.ok) return msg('x-msg', errText(r, 'Could not open entry.'), 'err');
        await showList('Entry is open: students can type the code shown under the exam name.');
      })];
    }
    return [
      el('span', { className: 'pill p-live', title: 'Students can type a code and start', textContent: `Entry open until ${clockTime(e.entryUntil)}` }),
      button('Big codes', 'small', () => showCodes(e.title, sets, e.entryUntil)),
      button('Close entry', 'small', async () => {
        const r = await call('POST', `/exams/${e.id}/entry`, { open: false });
        if (r.ok) showList('Entry closed. Students already inside carry on.'); else msg('x-msg', errText(r, 'Could not close entry.'), 'err');
      }),
    ];
  }

  /** The codes, big enough to read from the back of a room. */
  function showCodes(title, sets, until) {
    let d = $('x-codes-dialog');
    if (!d) { d = el('dialog', { id: 'x-codes-dialog', className: 'x-codes' }); document.body.append(d); d.addEventListener('mousedown', (e) => { if (e.target === d) d.close(); }); }
    d.replaceChildren(
      el('h3', { textContent: title }),
      el('p', { className: 'muted small', textContent: until ? `Entry is open until ${clockTime(until)}.` : 'Entry is open.' }),
      el('div', { className: 'x-codes-row' }, ...sets.map((x) => el('div', { className: 'x-code-card' },
        sets.length > 1 ? el('span', { className: 'x-code-set', textContent: `Set ${x.label}` }) : null,
        el('span', { className: 'x-code-digits', textContent: x.code }),
        button('Copy', 'small', (ev) => copyText(x.code, ev.currentTarget))))),
      el('p', { className: 'muted small', textContent: 'Students type this code on the cc-studio page (a banner at the top shows while entry is open).' }),
      button('Close', 'primary', () => d.close()));
    if (!d.open) d.showModal();
  }

  function studentRow(e) {
    const li = el('li', null, el('span', { className: 'title', textContent: e.title }), el('span', { className: 'meta', textContent: examMeta(e) }));
    if (e.state === 'waiting') {
      li.append(el('span', { className: 'pill', title: 'Your teacher opens entry when the exam begins', textContent: 'Waiting for your teacher to open entry' }));
    } else if (e.state === 'open' && e.requireCode) {
      li.append(button('Enter exam code', 'primary small', () => window.CCExamEntry && window.CCExamEntry.open({ title: e.title })));
    } else if (e.state === 'open' || e.state === 'in_progress') {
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

  let editing = null; // { id, locked, questions, sets }

  const newQuestion = () => ({ title: '', prompt: '', language: 'c', points: 10, starter: STARTERS.c, set: '', ignoreExtra: false, tests: [{ input: '', expected: '', hidden: false }] });
  const MAX_PDF_MB = 10;

  async function openEditor(examId) {
    msg('x-form-msg', '');
    let exam = { title: '', instructions: '', durationMin: 60, opensAt: null, closesAt: null, showScores: false, attempts: 0, requireCode: true };
    let questions = [];
    let sets = [{ id: null, label: 'A', code: null, pdfName: null }];
    if (examId) {
      const r = await call('GET', `/exams/${examId}`);
      if (!r.ok) return msg('x-msg', errText(r, 'Could not open the exam.'), 'err');
      exam = r.json.exam;
      questions = r.json.questions.map((q) => ({ title: q.title, prompt: q.prompt, language: q.language, points: q.points, starter: q.starter, set: q.set || '', ignoreExtra: Boolean(q.ignoreExtra), tests: q.tests.map((t) => ({ ...t })) }));
      sets = r.json.sets.map((x) => ({ id: String(x.id), label: x.label, code: x.code, pdfName: x.pdfName }));
    }
    editing = { id: examId, locked: exam.attempts > 0, questions, sets };
    editing.noClass = !(exam.classIds || []).length; // old exams may still belong to classes; new ones never do
    $('x-form-title').textContent = examId ? 'Edit exam' : 'New exam';
    $('x-title').value = exam.title;
    $('x-instructions').value = exam.instructions;
    $('x-duration').value = exam.durationMin;
    $('x-opens').value = toLocalInput(exam.opensAt);
    $('x-closes').value = toLocalInput(exam.closesAt);
    $('x-show').checked = exam.showScores;
    $('x-require').checked = Boolean(exam.requireCode);
    if (editing.noClass) $('x-require').checked = true;
    $('x-require').disabled = editing.locked || editing.noClass;
    $('x-locked').hidden = !editing.locked;
    $('x-add-q').hidden = editing.locked;
    renderSets();
    renderQuestions();
    screen('edit');
    window.scrollTo({ top: 0 });
  }

  /** A labelled text control that writes into the model as you type. */
  function field(label, node, cls) {
    return el('label', { className: cls || '' }, label, node);
  }
  /** Which set a question is in: every set, or one. */
  function setSelect(q) {
    const sel = el('select', null, el('option', { value: '', textContent: 'All sets' }), ...editing.sets.map((x) => el('option', { value: x.label, textContent: `Set ${x.label}` })));
    sel.value = q.set || '';
    sel.addEventListener('change', () => { q.set = sel.value; });
    return sel;
  }
  function bound(tag, obj, key, props) {
    const n = el(tag, { value: obj[key], ...(props || {}) });
    n.addEventListener('input', () => { obj[key] = props && props.type === 'number' ? Number(n.value) : n.value; });
    return n;
  }

  /** The question text box (Markdown), with what the student will see under it as it is typed. */
  function promptField(q) {
    const box = bound('textarea', q, 'prompt', { rows: 6, maxLength: 8000, placeholder: 'Read two integers and print their **sum**.' });
    const preview = el('div', { className: 'x-md-preview x-wide' });
    const show = () => {
      preview.hidden = !q.prompt.trim();
      preview.replaceChildren(el('span', { className: 'muted small', textContent: 'Preview (what students see)' }), window.Markdown.render(q.prompt));
    };
    box.addEventListener('input', show);
    show();
    return [field('Question text (Markdown: **bold**, `code`, lists, tables, ``` for code blocks)', box, 'x-wide'), preview];
  }

  /** One row per set: its name, its code (once saved), and the optional PDF of the printed paper. */
  function renderSets() {
    const { sets, locked } = editing;
    const holder = $('x-sets');
    holder.replaceChildren();
    const several = sets.length > 1;
    for (const [i, x] of sets.entries()) {
      const name = el('input', { type: 'text', value: x.label, maxLength: 20, disabled: locked, 'aria-label': 'Set name', placeholder: 'A' });
      name.addEventListener('input', () => {
        for (const q of editing.questions) if (q.set === x.label) q.set = name.value.trim();
        x.label = name.value.trim();
      });
      name.addEventListener('change', renderQuestions);
      const file = el('input', { type: 'file', accept: 'application/pdf,.pdf', hidden: true });
      file.addEventListener('change', () => {
        const f = file.files[0];
        if (!f) return;
        if (f.size > MAX_PDF_MB * 1024 * 1024) { msg('x-form-msg', `That PDF is larger than ${MAX_PDF_MB} MB.`, 'err'); file.value = ''; return; }
        if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') { msg('x-form-msg', 'Choose a PDF file.', 'err'); file.value = ''; return; }
        msg('x-form-msg', '');
        x.file = f; x.removePdf = false;
        renderSets();
      });
      const pdfText = x.file ? `${x.file.name} (will upload when you save)` : (x.pdfName && !x.removePdf ? x.pdfName : 'No PDF');
      const pdf = el('span', { className: 'x-pdf' },
        el('span', { className: 'x-pdf-name', textContent: pdfText }),
        button(x.file || (x.pdfName && !x.removePdf) ? 'Replace PDF' : 'Attach PDF (optional)', 'small', () => file.click()),
        x.id && x.pdfName && !x.removePdf && !x.file ? el('a', { className: 'btn small', href: `/api/exams/${editing.id}/sets/${x.id}/pdf`, target: '_blank', rel: 'noopener', textContent: 'View' }) : null,
        x.file || (x.pdfName && !x.removePdf) ? button('Remove PDF', 'small', () => { if (x.file) x.file = null; else x.removePdf = true; renderSets(); }) : null,
        file);
      holder.append(el('div', { className: 'x-set' },
        el('label', { className: 'x-set-name' }, several ? 'Set' : 'Set name', name),
        el('span', { className: 'x-set-code', title: 'Students type this code to enter', textContent: x.code ? `Code ${x.code}` : 'Code made when you save' }),
        pdf,
        locked || sets.length === 1 ? null : button('Remove set', 'danger small', () => {
          for (const q of editing.questions) if (q.set === x.label) q.set = '';
          sets.splice(i, 1); renderSets(); renderQuestions();
        })));
    }
    $('x-add-set').hidden = locked;
    $('x-add-set').disabled = sets.length >= 4;
  }

  $('x-add-set').addEventListener('click', () => {
    const used = new Set(editing.sets.map((x) => x.label.toLowerCase()));
    const label = ['A', 'B', 'C', 'D', 'E'].find((l) => !used.has(l.toLowerCase())) || `Set ${editing.sets.length + 1}`;
    editing.sets.push({ id: null, label, code: null, pdfName: null });
    $('x-require').checked = true; // several sets only make sense with codes
    renderSets(); renderQuestions();
  });
  $('x-require').addEventListener('change', () => {
    if (!$('x-require').checked && editing.sets.length > 1) { msg('x-form-msg', 'Several sets need entry codes, so that each student gets their own set. Remove the extra sets first.', 'err'); $('x-require').checked = true; }
  });

  /** The part of the question's points each test is worth, as a percentage. */
  const shares = (tests) => {
    const all = tests.reduce((n, t) => n + (t.weight || 1), 0);
    return tests.map((t) => `${Math.round((100 * (t.weight || 1)) / all)}%`);
  };

  /** A question's controls, for the popup. `redraw` repaints them. */
  function questionFields(q, redraw) {
    const tests = el('div', { className: 'x-tests' });
    const shareNotes = [];
    const showShares = () => shares(q.tests).forEach((s, j) => { shareNotes[j].textContent = `${s} of the points`; });
    const loose = el('input', { type: 'checkbox', checked: q.ignoreExtra });
    loose.addEventListener('change', () => { q.ignoreExtra = loose.checked; });
    for (const [j, t] of q.tests.entries()) {
      const hidden = el('input', { type: 'checkbox', checked: t.hidden });
      hidden.addEventListener('change', () => { t.hidden = hidden.checked; });
      const weight = el('input', { type: 'number', min: 1, max: 100, step: 1, value: t.weight || 1 });
      weight.addEventListener('input', () => { t.weight = Number(weight.value); showShares(); });
      const share = el('span', { className: 'muted small' });
      shareNotes.push(share);
      tests.append(el('div', { className: 'x-test' },
        el('span', { className: 'x-test-n', textContent: `Test ${j + 1}` }),
        field('Input (stdin)', bound('textarea', t, 'input', { rows: 2, spellcheck: false })),
        field('Expected output', bound('textarea', t, 'expected', { rows: 2, spellcheck: false })),
        el('div', { className: 'x-test-side' },
          el('label', { className: 'x-check' }, hidden, ' Hidden from students'),
          el('label', { className: 'x-weight' }, 'Weight ', weight),
          share),
        button('Remove', 'small', () => { q.tests.splice(j, 1); redraw(); })));
    }
    showShares();
    const lang = el('select', null, el('option', { value: 'c', textContent: 'C' }), el('option', { value: 'cpp', textContent: 'C++' }));
    lang.value = q.language;
    lang.addEventListener('change', () => {
      if (q.starter === STARTERS[q.language] || !q.starter.trim()) q.starter = STARTERS[lang.value]; // only an untouched template follows the language
      q.language = lang.value;
      redraw();
    });
    return [
      el('div', { className: 'x-grid' },
        field('Title', bound('input', q, 'title', { type: 'text', maxLength: 100, placeholder: 'Sum of two numbers' }), 'x-wide'),
        field('Points', bound('input', q, 'points', { type: 'number', min: 1, max: 1000, step: 1 })),
        field('Language', lang),
        editing.sets.length > 1 ? field('Belongs to', setSelect(q)) : null,
        ...promptField(q),
        field('Starter code (what the student sees first)', bound('textarea', q, 'starter', { rows: 6, spellcheck: false, className: 'x-mono' }), 'x-wide')),
      el('h5', { textContent: 'Test cases' }),
      el('p', { className: 'muted small', textContent: 'The student’s program is run once per test with the input on stdin. Output must match exactly, ignoring spaces at the end of a line and blank lines at the end. Visible tests are shown to students as examples; hidden ones only count for marks. A student gets the points of the tests they pass; a test with a higher weight is worth more.' }),
      el('label', { className: 'x-check' }, loose, ' Allow extra text before the answer, such as a prompt (“Enter n:”) or a label (“Sum =”). Text after the answer still fails.'),
      tests,
      button('Add a test case', 'small', () => { q.tests.push({ input: '', expected: '', hidden: false }); redraw(); }),
    ];
  }

  /** One question to read: its text as students see it, with the code and the tests folded away. */
  function questionView(q) {
    const hidden = q.tests.filter((t) => t.hidden).length;
    const meta = [
      plural(q.points, 'point'), q.language === 'cpp' ? 'C++' : 'C',
      editing.sets.length > 1 ? (q.set ? `Set ${q.set}` : 'All sets') : null,
      `${plural(q.tests.length, 'test case')}${hidden ? ` (${hidden} hidden)` : ''}`,
      q.ignoreExtra ? 'extra text before the answer allowed' : null,
    ];
    const out = [
      el('p', { className: 'muted small x-q-meta', textContent: meta.filter(Boolean).join(' · ') }),
      q.prompt.trim() ? window.Markdown.render(q.prompt) : el('p', { className: 'muted', textContent: 'No question text.' }),
    ];
    if (q.starter.trim()) out.push(el('details', null, el('summary', { textContent: 'Starter code' }), el('pre', { className: 'x-code', textContent: q.starter })));
    if (q.tests.length) {
      const weighted = q.tests.some((t) => (t.weight || 1) !== 1);
      const share = shares(q.tests);
      out.push(el('details', null, el('summary', { textContent: 'Test cases' }), el('div', { className: 'table-wrap' }, el('table', { className: 'x-tests-table' },
        el('thead', null, el('tr', null, ...['Test', 'Input', 'Expected output'].map((h) => el('th', { textContent: h })))),
        el('tbody', null, ...q.tests.map((t, j) => el('tr', null,
          el('td', { textContent: `${j + 1}${t.hidden ? ' (hidden)' : ''}${weighted ? ` · ${share[j]}` : ''}` }),
          el('td', null, el('pre', { textContent: t.input })),
          el('td', null, el('pre', { textContent: t.expected })))))))));
    }
    return out;
  }

  function renderQuestions() {
    const holder = $('x-questions');
    holder.replaceChildren();
    const { questions, locked } = editing;
    if (!questions.length) holder.append(el('p', { className: 'muted', textContent: 'No questions yet. Add at least one before you save.' }));
    for (const [i, q] of questions.entries()) {
      const head = el('div', { className: 'row' },
        el('h4', { className: 'grow', textContent: q.title.trim() ? `Question ${i + 1}: ${q.title}` : `Question ${i + 1}` }),
        locked ? null : button('↑', 'small', () => { if (i > 0) { [questions[i - 1], questions[i]] = [questions[i], questions[i - 1]]; renderQuestions(); } }),
        locked ? null : button('↓', 'small', () => { if (i < questions.length - 1) { [questions[i + 1], questions[i]] = [questions[i], questions[i + 1]]; renderQuestions(); } }),
        locked ? null : button('Edit', 'small x-edit', () => questionDialog(i)),
        locked ? null : button('Remove', 'danger small', () => { if (window.confirm(`Remove question ${i + 1}?`)) { questions.splice(i, 1); renderQuestions(); } }));
      holder.append(el('section', { className: 'x-q' }, head, ...questionView(q)));
    }
  }

  /** The popup that writes a question: a new one (index null), or a copy of one in the list, put back only on Update. */
  function questionDialog(index) {
    const isNew = index === null;
    const q = isNew ? newQuestion() : structuredClone(editing.questions[index]);
    const untouched = JSON.stringify(q);
    const dialog = el('dialog', { className: 'x-q-dialog' });
    const body = el('div', { className: 'x-q-dialog-body' });
    const note = el('p');
    const say = (problem) => {
      note.className = problem ? 'msg err grow' : 'muted grow';
      note.textContent = problem || 'Click Save exam afterwards to keep it.';
    };
    const redraw = () => {
      const top = body.scrollTop;
      body.replaceChildren(...questionFields(q, redraw));
      body.scrollTop = top;
    };
    // Typed work is not thrown away by a stray Escape; a click outside does nothing at all.
    const cancel = () => {
      if (JSON.stringify(q) === untouched || window.confirm(isNew ? 'Discard this question?' : 'Discard your changes to this question?')) dialog.close();
    };
    const done = () => {
      let why = '';
      if (!q.title.trim() && !q.prompt.trim()) why = 'Give the question a title or some question text.';
      else if (!Number.isInteger(q.points) || q.points < 1 || q.points > 1000) why = 'Points must be a whole number from 1 to 1000.';
      else if (q.tests.some((t) => t.weight !== undefined && (!Number.isInteger(t.weight) || t.weight < 1 || t.weight > 100))) why = 'A test’s weight must be a whole number from 1 to 100.';
      say(why);
      if (why) return;
      if (isNew) editing.questions.push(q); else editing.questions[index] = q;
      dialog.close();
      renderQuestions();
      if (isNew) $('x-questions').lastElementChild.scrollIntoView({ block: 'start' });
      else $('x-questions').querySelectorAll('.x-edit')[index].focus({ preventScroll: true });
    };
    dialog.append(
      el('header', null, el('h3', { textContent: isNew ? `New question (Question ${editing.questions.length + 1})` : `Edit question ${index + 1}` })),
      body,
      el('footer', null, note, button('Cancel', '', cancel), button(isNew ? 'Add question' : 'Update question', 'primary', done)));
    dialog.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } });
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('input', () => say(''));
    document.body.append(dialog);
    say('');
    redraw();
    dialog.showModal();
  }

  $('x-add-q').addEventListener('click', () => questionDialog(null));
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
      requireCode: $('x-require').checked,
    };
    if (!editing.id) payload.classIds = []; // exams are independent of classes; an old exam keeps the classes it already has
    if (editing.noClass && !payload.requireCode) { msg('x-form-msg', 'An exam that belongs to no class is entered by code: keep “Students enter a 4-digit exam code” on.', 'err'); window.scrollTo({ top: 0 }); return; }
    if (!editing.locked) {
      payload.sets = editing.sets.map((x) => ({ id: x.id, label: x.label }));
      payload.questions = editing.questions;
    }
    $('x-save').disabled = true;
    const r = editing.id
      ? await call('PUT', `/exams/${editing.id}`, payload)
      : await call('POST', '/exams', payload);
    if (!r.ok) { $('x-save').disabled = false; msg('x-form-msg', errText(r, 'Could not save the exam.'), 'err'); window.scrollTo({ top: 0 }); return; }
    const wasNew = !editing.id;
    const failed = await savePdfs(editing.id || r.json.exam.id);
    $('x-save').disabled = false;
    if (failed) { await showList(); msg('x-msg', `${wasNew ? 'Exam saved as a draft' : 'Exam saved'}, but ${failed} Open Edit to try the PDF again.`, 'err'); return; }
    showList(wasNew ? 'Exam saved as a draft. Publish it when you are ready for students to start.' : 'Exam saved.');
  });

  /** After saving: send each set's chosen PDF (or remove the one it had). Resolves to a sentence when one failed, else ''. */
  async function savePdfs(examId) {
    const todo = editing.sets.filter((x) => x.file || x.removePdf);
    if (!todo.length) return '';
    const saved = await call('GET', `/exams/${examId}`);
    if (!saved.ok) return 'the PDF could not be uploaded.';
    const idOf = new Map(saved.json.sets.map((x) => [x.label.toLowerCase(), String(x.id)]));
    for (const x of todo) {
      const sid = x.id || idOf.get(x.label.toLowerCase());
      if (!sid) return `the PDF for set ${x.label} could not be uploaded.`;
      if (x.file) {
        let res;
        try {
          res = await fetch(`/api/exams/${examId}/sets/${sid}/pdf`, {
            method: 'PUT', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent(x.file.name) }, body: x.file,
          });
        } catch { res = null; }
        if (!res || !res.ok) {
          let why = 'no connection';
          try { why = res ? (await res.json()).error || `error ${res.status}` : why; } catch { /* keep */ }
          return `the PDF for set ${x.label} did not upload (${why}).`;
        }
      } else {
        const d = await call('DELETE', `/exams/${examId}/sets/${sid}/pdf`);
        if (!d.ok) return `the PDF for set ${x.label} could not be removed.`;
      }
    }
    return '';
  }

  // ---- Results ----

  let resultsFor = null;
  let reviewOrder = []; // the students with a sitting, in the table's order: what Previous and Next step through
  let reviewAsked = 0; // only the newest request to open a sitting may draw it
  const STATE = {
    not_started: ['Not started', 'p-none'], in_progress: ['In progress', 'p-started'], submitted: ['Submitted', 'p-edited'],
  };
  const gradingNote = { pending: 'Marking…', running: 'Marking…', error: 'Marking failed' };

  /**
   * Submitted and marked students, best first. Sets can be out of different totals, so the share of the marks decides;
   * with equal marks, less time (whole minutes, from starting to the last change in their code) is higher, and equal
   * marks in equal time share a place: 1, 2, 2, 4. -> [{ rank, percent, minutes, s }]
   */
  function ranking(students) {
    const list = students.filter((s) => s.state === 'submitted' && s.total !== null).map((s) => ({
      s, share: s.outOf ? s.total / s.outOf : 0, minutes: typeof s.timeTakenSec === 'number' ? Math.max(1, Math.ceil(s.timeTakenSec / 60)) : null,
    }));
    const time = (x) => x.minutes ?? Number.MAX_SAFE_INTEGER; // never changed the code: after everyone with the same marks
    list.sort((a, b) => b.share - a.share || time(a) - time(b) || who(a.s).localeCompare(who(b.s)));
    let rank = 0;
    return list.map((x, i) => {
      if (!i || x.share !== list[i - 1].share || time(x) !== time(list[i - 1])) rank = i + 1;
      return { rank, percent: Math.round(x.share * 10000) / 100, minutes: x.minutes, s: x.s };
    });
  }

  async function showResults(examId, quiet) {
    resultsFor = examId;
    screen('results');
    if (!quiet) { leaveFullScreen(); stopPoll(); $('x-r-export').hidden = true; $('x-r-rank').hidden = true; reviewAsked++; $('x-review').hidden = true; $('x-review').replaceChildren(); }
    const r = await call('GET', `/exams/${examId}/results`);
    if (examId !== resultsFor) return;
    if (!r.ok) return msg('x-r-msg', errText(r, 'Could not load the results.'), 'err');
    msg('x-r-msg', '');
    if (!$('x-review').hidden) return; // a student's sitting is open: do not redraw underneath it
    renderResults(r.json);
    if (!poll) poll = setInterval(() => { if (!$('x-results-card').hidden && $('x-review').hidden) showResults(examId, true); }, 15000);
  }

  function renderResults({ exam, questions, students, sets = [] }) {
    const withSets = sets.length > 1;
    $('x-r-title').textContent = exam.title;
    const submitted = students.filter((s) => s.state === 'submitted').length;
    const running = students.filter((s) => s.state === 'in_progress').length;
    $('x-r-sub').textContent = `${exam.classCount > 1 ? `Classes: ${exam.className}` : exam.className} · ${exam.durationMin} min · ${exam.totalPoints} points · ${submitted} submitted, ${running} in progress, ${students.length - submitted - running} not started. This page refreshes itself.`;
    $('x-r-empty').hidden = students.length > 0;
    $('x-r-export').hidden = students.length === 0;
    $('x-r-rank').hidden = students.length === 0;
    $('x-r-table').hidden = students.length === 0;
    const several = exam.classCount > 1;
    reviewOrder = students.filter((s) => s.state !== 'not_started').map((s) => ({ id: String(s.id), name: who(s) }));
    $('x-r-head').replaceChildren(el('tr', null,
      el('th', { textContent: 'Student' }), several ? el('th', { textContent: 'Class' }) : null, withSets ? el('th', { textContent: 'Set' }) : null, el('th', { textContent: 'Status' }),
      ...questions.map((q) => el('th', { className: 'a-col', title: q.title, textContent: `${q.title} (${q.points})${q.set ? ` · ${q.set}` : ''}` })),
      el('th', { textContent: `Total / ${exam.totalPoints}` }), el('th', { textContent: 'Flags', title: 'Unusual activity worth a closer look' }), el('th', { textContent: 'Left the page' }), el('th', { textContent: 'Paste attempts' }), el('th', { textContent: 'IP' }), el('th', { textContent: 'Device' }), el('th')));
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
        el('td', { className: 'user' }, el('span', { className: 'uname' }, who(s), s.studentId ? el('span', { className: 'sid', textContent: s.studentId }) : null,
          s.guest ? el('span', { className: 'pill x-warn-pill', title: 'Sat as a guest with no account: the name, ID and section are what they typed, so they are not verified', textContent: 'guest' }) : null),
          s.guest ? el('span', { className: 'ucontact', textContent: `Section ${s.section || '—'}` }) : (contact ? el('span', { className: 'ucontact', textContent: contact }) : null)),
        several ? el('td', { textContent: s.className || (s.guest ? 'Guest' : '—') }) : null,
        withSets ? el('td', { textContent: s.set || '—' }) : null,
        status,
        ...questions.map((q) => el('td', { textContent: pts(s.points[q.id]) })),
        el('td', { className: 'x-score', title: `Out of ${s.outOf}`, textContent: pts(s.total) + (s.total !== null && s.outOf !== exam.totalPoints ? ` / ${s.outOf}` : '') }),
        flagCell(s),
        el('td', { className: s.awayCount ? 'x-warn' : '', textContent: started ? (s.awayCount ? `${s.awayCount}× · ${duration(s.awayMs)}` : 'never') : '—' }),
        el('td', { className: s.pastes ? 'x-warn' : '', textContent: started ? String(s.pastes) : '—' }),
        ipCell(s),
        deviceCell(s),
        el('td', null, started ? el('div', { className: 'actions-cell' },
          button('Review', 'small', () => showReview(exam.id, s.id)),
          el('a', { className: 'btn small', href: `/?viewexam=${exam.id}:${s.id}`, title: 'Open their answers in the editor to read and run them', textContent: 'View / run code' }),
          button('+ Time', 'small', () => giveTime(exam.id, s, () => showResults(exam.id))),
          s.guest ? button(s.reentry ? 'Let back in ✓' : 'Let back in', 'small', () => letBackIn(exam.id, s, () => showResults(exam.id))) : null) : null)));
    }
  }

  /** A guest lost their browser's sign-in: the next entry with their ID and name takes the sitting over (the old browser is out). */
  async function letBackIn(examId, s, then) {
    if (!window.confirm(`Let ${who(s)} back in? They can enter again with the code, their name and ID "${s.studentId}". Whoever is using the sitting now will be signed out of it.`)) return;
    const r = await call('POST', `/exams/${examId}/attempts/${s.id}/reentry`, {});
    await then();
    msg('x-r-msg', r.ok ? `${who(s)} can enter again with the code.` : errText(r, 'Could not do that.'), r.ok ? 'ok' : 'err');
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
      : `${who(s)} has submitted. Open the exam again for how many minutes (1 to 240)? Their answers are kept; they continue with Continue exam on this page.`;
    const v = window.prompt(ask, '10');
    if (v === null) return;
    const g = await call('POST', `/exams/${examId}/attempts/${s.id}/reopen`, { minutes: Number(v) });
    if (!g.ok) return msg('x-r-msg', errText(g, 'Could not give more time.'), 'err');
    await then(); // redraws (and clears the message line) first
    msg('x-r-msg', `${who(s)} now has until ${new Date(g.json.deadlineAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}.`, 'ok');
  }

  const FLAG_TEXT = { high: 'Look closer', medium: 'Check', low: 'Minor' };
  /** How unusual the sitting looked: the most serious flag's level and how many flags, with the reasons on hover. */
  function flagCell(s) {
    if (!s.flagCount) return el('td', { className: 'x-flag-none', textContent: s.state === 'not_started' ? '—' : 'none' });
    const td = el('td', { title: s.flags.map((f) => `• ${f.text}`).join('\n') + (s.flagCount > s.flags.length ? `\n… and ${s.flagCount - s.flags.length} more` : '') });
    td.append(el('span', { className: `pill x-flag x-flag-${s.flagLevel}`, textContent: `⚑ ${FLAG_TEXT[s.flagLevel]}${s.flagCount > 1 ? ` · ${s.flagCount}` : ''}` }));
    return td;
  }

  /** Phone, tablet or computer (from the browser), flagged when the sitting was used from more than one device. */
  function deviceCell(s) {
    if (!s.device) return el('td', { textContent: '—' });
    const [kind, ...rest] = s.device.split(' · ');
    const td = el('td', { className: 'x-dev', title: s.device }, el('span', { className: `pill ${kind === 'Computer' ? '' : 'x-warn-pill'}`, textContent: kind }), ` ${rest.join(' · ')}`);
    if (s.deviceCount > 1) td.append(el('span', { className: 'pill x-warn-pill', title: 'The sitting was opened on more than one device', textContent: `${s.deviceCount} devices` }));
    return td;
  }

  $('x-r-refresh').addEventListener('click', () => ($('x-review').querySelector('.x-rank') ? showRankList(resultsFor, true) : showResults(resultsFor, true)));

  /** The marks as an Excel file, read afresh so that it has the latest ones. */
  async function exportMarks(examId) {
    const r = await call('GET', `/exams/${examId}/results`);
    if (!r.ok) return msg('x-r-msg', errText(r, 'Could not export the marks.'), 'err');
    const { exam, questions, students, sets = [] } = r.json;
    const several = exam.classCount > 1 || students.some((s) => s.guest);
    const guests = students.some((s) => s.guest);
    const withSets = sets.length > 1;
    const number = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100);
    const local = (t) => (t ? new Date(t).toLocaleString('sv-SE').slice(0, 16) : null); // 2026-12-13 09:30
    const status = (s) => (s.state === 'submitted' && gradingNote[s.grading] ? `${STATE[s.state][0]} ${gradingNote[s.grading]}` : STATE[s.state][0]);
    const head = ['Student', 'Student ID', 'Email or username', several && 'Class', guests && 'Section', withSets && 'Set', 'Status', 'Submitted at',
      ...questions.map((q, i) => `${q.title || `Q${i + 1}`} (/${q.points})${q.set ? ` · ${q.set}` : ''}`), 'Total', 'Out of', 'Percent', 'Time taken (min)', 'Rank'];
    const place = new Map(ranking(students).map((x) => [x.s.id, x]));
    const rows = students.map((s) => [
      who(s), s.studentId, s.guest ? 'guest (not verified)' : (s.email || s.username), several && (s.className || (s.guest ? 'Guest' : '')), guests && s.section, withSets && s.set, status(s), local(s.submittedAt),
      ...questions.map((q) => number(s.points[q.id])),
      number(s.total), s.outOf, s.total === null || !s.outOf ? null : number((s.total / s.outOf) * 100), place.get(s.id)?.minutes, place.get(s.id)?.rank,
    ]);
    // A column that does not apply to this exam is dropped whole (false in the header).
    const table = [head, ...rows].map((row) => row.filter((_, i) => head[i] !== false));
    const blob = new Blob([window.Xlsx.build(exam.title, table)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const name = `marks-${exam.title.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60)}.xlsx`;
    const a = el('a', { href: URL.createObjectURL(blob), download: name });
    a.click();
    URL.revokeObjectURL(a.href);
    msg('x-r-msg', `Downloaded ${name}.`, 'ok');
  }
  $('x-r-export').addEventListener('click', () => exportMarks(resultsFor));

  // ---- One student's sitting ----

  const STATUS_TEXT = {
    ok: 'passed', wrong_answer: 'wrong output', compile_error: 'did not compile', timeout: 'too slow', cpu: 'too slow', memory: 'out of memory',
    output_limit: 'too much output', wrong_exit: 'crashed or returned an error', empty: 'no code', error: 'could not run',
  };

  async function showReview(examId, uid) {
    const asked = ++reviewAsked;
    const r = await call('GET', `/exams/${examId}/attempts/${uid}`);
    if (asked !== reviewAsked) return; // another student, or the list, was asked for meanwhile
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
        s.guest || s.setLabel ? el('p', { className: 'muted small', textContent: [s.guest ? `Guest · section ${s.section || '—'} · ID ${s.studentId || '—'} (typed by them, not verified)` : null, s.setLabel && d.hasSets ? `Set ${s.setLabel}` : null].filter(Boolean).join(' · ') }) : null,
        el('p', { className: 'muted small', textContent: `Started ${fmtDateTime(s.startedAt)} · ${done ? `submitted ${fmtDateTime(s.submittedAt)}${s.autoSubmitted ? ' (time ran out)' : ''}` : `still sitting, ends ${fmtDateTime(s.deadlineAt)}`} · total ${pts(d.total)} / ${d.totalPoints}` })),
      el('a', { className: 'btn', href: `/?viewexam=${examId}:${uid}`, title: 'Open the answers that count in the editor to read, run and try them. Nothing is saved.', textContent: 'View / run code' }),
      button('← All students', '', () => showResults(examId)),
      done ? button('Mark again', '', async () => {
        const g = await call('POST', `/exams/${examId}/attempts/${uid}/regrade`, {});
        msg('x-r-msg', g.ok ? 'Marking again. Refresh in a moment.' : errText(g, 'Could not start marking.'), g.ok ? 'ok' : 'err');
      }) : null,
      button('Give more time', '', () => giveTime(examId, s, () => showReview(examId, uid))));

    // Previous and Next, which stay in view while the answers scroll by.
    const here = reviewOrder.findIndex((x) => x.id === String(uid));
    const unsaved = () => Object.values(marks).some((m) => `${m.points.value}\n${m.note.value}` !== m.was);
    const step = (by, label) => {
      const other = reviewOrder[here + by];
      const b = button(label, 'small', async () => {
        if (unsaved() && !window.confirm('You changed marks or notes and did not save them. Leave this student anyway?')) return;
        await showReview(examId, other.id);
        $('x-review').scrollIntoView({ block: 'start' });
      });
      b.disabled = !other;
      b.title = other ? other.name : '';
      return b;
    };
    if (here !== -1 && reviewOrder.length > 1) {
      box.append(el('nav', { className: 'x-review-nav' },
        step(-1, '← Previous'),
        el('span', { className: 'muted', textContent: `Student ${here + 1} of ${reviewOrder.length}: ${who(s)}` }),
        step(1, 'Next →')));
    }
    box.append(head);

    const sm = d.summary;
    const qIndex = new Map(d.questions.map((q, i) => [String(q.id), i + 1]));
    const flagBox = el('section', { className: 'x-unusual' },
      el('h4', { textContent: d.flags.length ? `Unusual activity (${d.flags.length})` : 'Unusual activity' }));
    if (!d.flags.length) flagBox.append(el('p', { className: 'muted small', textContent: 'Nothing unusual was found. This does not prove the work is the student’s own; it only means none of the checks fired.' }));
    for (const f of d.flags) {
      flagBox.append(el('p', { className: 'x-unusual-row' },
        el('span', { className: `pill x-flag x-flag-${f.level}`, textContent: FLAG_TEXT[f.level] }),
        ` ${f.text}`,
        f.at ? el('span', { className: 'meta', textContent: ` · ${new Date(f.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` }) : null));
    }
    if (d.flags.length) flagBox.append(el('p', { className: 'muted small', textContent: 'Flags are reasons to look closer (replay the answer below, ask the student to explain their code), not proof.' }));
    box.append(flagBox);

    box.append(el('p', { className: 'x-flags' },
      el('span', { className: `pill ${sm.awayCount ? 'x-warn-pill' : ''}`, textContent: sm.awayCount ? `Left the page ${sm.awayCount}× (${duration(sm.awayMs)} in all)` : 'Never left the page' }),
      el('span', { className: `pill ${sm.pastes ? 'x-warn-pill' : ''}`, textContent: `${plural(sm.pastes, 'paste attempt')}` }),
      el('span', { className: 'pill', textContent: `${plural(sm.copies, 'copy attempt')}` }),
      el('span', { className: `pill ${(s.ips || []).length > 1 ? 'x-warn-pill' : ''}`, textContent: (s.ips || []).length > 1 ? `${s.ips.length} different IPs` : 'One IP' }),
      el('span', { className: `pill ${(s.devices || []).length > 1 ? 'x-warn-pill' : ''}`, textContent: (s.devices || []).length > 1 ? `${s.devices.length} different devices` : 'One device' })));
    const ipLines = [
      `Started from     ${s.startIp || '—'}`,
      `Submitted from   ${s.submitIp || (done ? '— (the server submitted it when the time ran out)' : '— (not submitted yet)')}`,
      ...(s.ips || []).map((x, i) => `${i === 0 ? 'Seen from        ' : '                 '}${x.ip.padEnd(40)} first ${fmtDateTime(x.at)}`),
      '',
      `Started on       ${s.startDevice || '—'}`,
      `Submitted on     ${s.submitDevice || '—'}`,
      ...(s.devices || []).map((x, i) => `${i === 0 ? 'Devices          ' : '                 '}${x.label.padEnd(40)} first ${fmtDateTime(x.at)}${x.ip ? ` from ${x.ip}` : ''}`),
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
            el('td', { textContent: `${j + 1}${t.hidden ? ' (hidden)' : ''}${t.weight ? ` · weight ${t.weight}` : ''}` }),
            el('td', null, el('span', { className: `pill ${t.ok ? 'p-edited' : 'x-warn-pill'}`, textContent: STATUS_TEXT[t.status] || t.status })),
            el('td', null, el('pre', { textContent: t.input })), el('td', null, el('pre', { textContent: t.expected })), el('td', null, el('pre', { textContent: t.ok ? '' : t.got }))));
        }
        tests.append(tb);
      }
      const points = el('input', { type: 'number', min: 0, max: q.points, step: 0.5, value: adj && typeof adj.points === 'number' ? adj.points : (g ? g.points : ''), disabled: !done });
      const note = el('textarea', { rows: 2, maxLength: 1000, placeholder: 'Comment for your own records', value: adj && adj.note ? adj.note : '', disabled: !done });
      marks[q.id] = { points, note, auto: g ? g.points : null, was: `${points.value}\n${note.value}` };
      box.append(el('section', { className: 'x-q-review' },
        el('h4', { textContent: `Question ${i + 1}: ${q.title}` }),
        el('p', { className: 'muted small', textContent: `${q.points} points · ${g ? `${g.passed} of ${g.total} tests passed (${pts(g.points)} points from the tests)` : (done ? 'not marked yet' : 'not marked: the sitting is not submitted')}${adj && typeof adj.points === 'number' ? ' · you changed the mark' : ''}` }),
        code && code.trim() ? el('pre', { className: 'x-code', textContent: code }) : el('p', { className: 'muted', textContent: 'No code was saved for this question.' }),
        replayBox(examId, uid, q, d),
        g && g.compile ? el('pre', { className: 'x-compile', textContent: g.compile }) : null,
        g && g.results.length ? el('div', { className: 'table-wrap' }, tests) : null,
        el('div', { className: 'x-mark' }, field(`Points (0 to ${q.points})`, points), field('Note', note, 'x-grow')),
        done ? el('div', { className: 'x-quick', role: 'group', 'aria-label': `Quick marks for question ${i + 1}` },
          el('span', { className: 'muted small', textContent: 'Quick mark' }),
          ...[0, 25, 50, 75, 100].map((p) => button(`${p}%`, 'small', () => { points.value = Math.round(q.points * p) / 100; }))) : null));
    }
    if (done) {
      // Save, then show this student again, or the one after them.
      const save = async (then) => {
        const out = {};
        for (const [qid, m] of Object.entries(marks)) {
          const value = m.points.value === '' ? null : Number(m.points.value);
          // Untouched points follow the tests; a mark is stored only when it differs from them or comes with a note.
          out[qid] = { points: value === m.auto ? null : value, note: m.note.value };
        }
        const g = await call('PUT', `/exams/${examId}/attempts/${uid}/marks`, { marks: out });
        if (!g.ok) return msg('x-r-msg', errText(g, 'Could not save the marks.'), 'err');
        await showReview(examId, then || uid);
        msg('x-r-msg', `Marks saved for ${who(s)}.`, 'ok');
        if (then) $('x-review').scrollIntoView({ block: 'start' });
      };
      const next = reviewOrder[here + 1];
      box.append(el('div', { className: 'row' }, button('Save marks', 'primary', () => save()),
        here !== -1 && next ? button('Save and next student →', '', () => save(next.id)) : null));
    }

    // Every submission, newest first; the newest is the one shown above and marked.
    const subs = (d.submissions || []).slice().reverse();
    if (subs.length) {
      const hist = el('details', null, el('summary', { textContent: `Submissions (${subs.length}): the last one counts` }));
      subs.forEach((x, i) => {
        const n = subs.length - i;
        const item = el('details', { className: 'x-sub' }, el('summary', { textContent: `#${n}  ${fmtDateTime(x.at)}  ${x.auto ? 'submitted by the server (time up)' : `from ${x.ip || 'unknown IP'}${x.device ? ` on ${x.device}` : ''}`}${i === 0 ? '  · counts' : ''}` }));
        for (const [j, q] of d.questions.entries()) {
          const code = x.answers && x.answers[q.id];
          item.append(el('h5', { textContent: `Question ${j + 1}: ${q.title}` }), code && code.trim() ? el('pre', { className: 'x-code', textContent: code }) : el('p', { className: 'muted small', textContent: 'No code.' }));
        }
        hist.append(item);
      });
      box.append(hist);
    }

    // One timeline: when they started, every compile and check, every submission, and what the page reported. Runs of the
    // same thing in the same second (holding Ctrl+V) are shown once with a count.
    const qn = (id) => `Q${qIndex.get(String(id)) || '?'}`;
    const where = (x) => [x.ip, x.device].filter(Boolean).join(' · ');
    const items = [
      { at: s.startedAt, type: 'start', text: `started the exam${where({ ip: s.startIp, device: s.startDevice }) ? ` (${where({ ip: s.startIp, device: s.startDevice })})` : ''}` },
      ...d.events.map((e) => ({
        at: e.at, type: e.type,
        text: e.type === 'run' ? `compiled ${qn(e.q)}${e.ok ? '' : ': did not compile'}`
          : e.type === 'moved' ? `opened the exam on another device${e.device ? ` (${e.device}${e.ip ? `, ${e.ip}` : ''})` : ''}; the earlier one was closed`
          : e.type === 'check' ? `checked the examples for ${qn(e.q)}: ${e.passed} of ${e.total} passed`
            : `${{ away: 'left the page', paste: 'tried to paste', drop: 'tried to drop text in', copy: 'tried to copy' }[e.type] || e.type}${e.ms ? ` for ${duration(e.ms)}` : ''}`,
      })),
      ...(d.submissions || []).map((x, n) => ({
        at: x.at, type: 'submit',
        text: `${x.auto ? 'submitted by the server (time up)' : `submitted (#${n + 1})`}${where(x) ? ` (${where(x)})` : ''}`,
      })),
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const log = [];
    for (const it of items) {
      const prev = log[log.length - 1];
      if (prev && prev.text === it.text && prev.type === it.type && ['paste', 'copy', 'drop'].includes(it.type) && Math.abs(Date.parse(it.at) - Date.parse(prev.last)) <= 1500) { prev.n += 1; prev.last = it.at; } else log.push({ ...it, n: 1, last: it.at });
    }
    const stamp = (v) => new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
    const lines = log.map((it) => `${stamp(it.at)}  ${it.text}${it.n > 1 ? `  ×${it.n}` : ''}`);
    const count = (type) => items.filter((it) => it.type === type).length;
    box.append(el('details', null,
      el('summary', { textContent: `Full log: ${plural(count('run'), 'compile')}, ${plural(count('check'), 'check')}, ${plural(count('submit'), 'submission')}, and ${items.length - 1 - count('run') - count('check') - count('submit')} page reports` }),
      el('pre', { className: 'x-log', textContent: lines.join('\n') || 'Nothing.' })));
    box.scrollIntoView({ block: 'start' });
  }

  // ---- Replay: how one answer was written ----

  const REPLAY_SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 16];
  const REPLAY_STEP_MS = 1000; // at 1×, one step a second
  let replaySpeed = 1; // kept from one answer to the next
  let replayMarks = true;

  /**
   * One step as lines: the lines the step added are green (+), and the ones it removed or replaced stay in place in red (-).
   * Only the stretch between the first and the last line that differ is marked.
   */
  function changeLines(before, after) {
    const a = before.split('\n');
    const b = after.split('\n');
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let ea = a.length;
    let eb = b.length;
    while (ea > p && eb > p && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
    const line = (text, kind) => el('span', { className: `x-line${kind ? ` x-${kind}` : ''}`, textContent: text === '' ? ' ' : text });
    return [
      ...b.slice(0, p).map((t) => line(t)),
      ...a.slice(p, ea).map((t) => line(t, 'removed')),
      ...b.slice(p, eb).map((t) => line(t, 'added')),
      ...b.slice(eb).map((t) => line(t)),
    ];
  }

  const histories = new Map(); // `${examId}:${uid}` -> Promise of the snapshots
  function replayBox(examId, uid, q, d) {
    const box = el('details', { className: 'x-replay' }, el('summary', { textContent: 'Replay how this answer was written' }));
    box.addEventListener('toggle', async () => {
      if (!box.open || box.dataset.ready) return;
      box.dataset.ready = '1';
      const key = `${examId}:${uid}`;
      if (!histories.has(key)) histories.set(key, call('GET', `/exams/${examId}/attempts/${uid}/history`));
      const r = await histories.get(key);
      if (!r.ok) { box.append(el('p', { className: 'muted', textContent: errText(r, 'Could not load the history.') })); return; }
      const snaps = r.json.snapshots.filter((x) => String(x.questionId) === String(q.id));
      if (!snaps.length) { box.append(el('p', { className: 'muted small', textContent: 'No history was recorded for this answer (it was not changed, or the exam ran before replays existed).' })); return; }
      const start = Date.parse(d.student.startedAt);
      const runs = d.events.filter((e) => e.type === 'run' && String(e.q) === String(q.id));
      const aways = d.events.filter((e) => e.type === 'away');
      const slider = el('input', { type: 'range', min: 0, max: snaps.length - 1, value: snaps.length - 1, step: 1, className: 'x-slider', 'aria-label': 'Step of the replay' });
      const info = el('p', { className: 'x-replay-info' });
      const pre = el('pre', { className: 'x-code x-replay-code' });
      const marks = el('input', { type: 'checkbox', checked: replayMarks });
      const last = snaps.length - 1;
      const at = () => Number(slider.value);
      const show = () => {
        const i = at();
        const cur = snaps[i];
        const before = i ? snaps[i - 1].code : (q.starter || '');
        const prevLen = before.length;
        const t = Date.parse(cur.at);
        const grow = cur.code.length - prevLen;
        const since = i ? Math.round((t - Date.parse(snaps[i - 1].at)) / 1000) : Math.round((t - start) / 1000);
        const compiled = runs.filter((e) => Date.parse(e.at) <= t).length;
        const awayBefore = aways.filter((e) => Date.parse(e.at) <= t).length;
        info.textContent = `Step ${i + 1} of ${snaps.length} · ${new Date(t).toLocaleTimeString()} (${duration(t - start)} into the exam) · `
          + `${grow >= 0 ? '+' : ''}${grow} characters in ${since}s · compiled ${compiled}× so far · left the page ${awayBefore}× so far`;
        info.classList.toggle('x-warn', grow >= 250 && since <= 20);
        if (marks.checked) pre.replaceChildren(...changeLines(before, cur.code)); else pre.textContent = cur.code;
        first.disabled = prev.disabled = i === 0;
        next.disabled = end.disabled = i === last;
      };
      const go = (i) => { slider.value = Math.max(0, Math.min(last, i)); show(); };
      const stop = () => { clearTimeout(box.timer); box.timer = null; play.textContent = '▶ Play'; };
      const tick = () => {
        if (!box.isConnected) return stop();
        if (at() >= last) return stop();
        go(at() + 1);
        if (at() >= last) return stop();
        box.timer = setTimeout(tick, REPLAY_STEP_MS / replaySpeed); // the speed is read again each step, so it can change while playing
      };
      slider.addEventListener('input', () => { stop(); show(); });
      marks.addEventListener('change', () => { replayMarks = marks.checked; show(); });
      const play = button('▶ Play', 'small', () => {
        if (box.timer) return stop();
        if (at() >= last) go(0);
        play.textContent = '❚❚ Pause';
        box.timer = setTimeout(tick, REPLAY_STEP_MS / replaySpeed);
      });
      const first = button('⏮', 'small', () => { stop(); go(0); });
      const prev = button('◀ Back', 'small', () => { stop(); go(at() - 1); });
      const next = button('Next ▶', 'small', () => { stop(); go(at() + 1); });
      const end = button('⏭', 'small', () => { stop(); go(last); });
      first.title = 'First step'; end.title = 'Last step (the final answer)';
      prev.title = 'One step back (or press ← on the slider)'; next.title = 'One step forward (or press → on the slider)';
      const speed = el('select', { 'aria-label': 'Playback speed', title: 'Playback speed: 1× is one step a second' });
      for (const v of REPLAY_SPEEDS) speed.append(new Option(`${v}×`, String(v), false, v === replaySpeed));
      speed.addEventListener('change', () => { replaySpeed = Number(speed.value); });
      box.append(
        el('div', { className: 'x-replay-bar' }, first, prev, play, next, end, slider),
        el('div', { className: 'x-replay-opts' }, el('label', null, 'Speed ', speed), el('label', null, marks, ' Show what changed in each step')),
        info, pre);
      show();
    });
    return box;
  }

  // ---- Answers that look alike ----

  /** Open the shared panel under the results (also used for one student's sitting). */
  function panel() {
    stopPoll();
    reviewAsked++;
    $('x-r-table').hidden = true;
    const box = $('x-review');
    box.hidden = false;
    box.replaceChildren();
    return box;
  }

  // Full screen is for the rank list alone: it is the panel that is enlarged, so it stays so while the list redraws.
  const leaveFullScreen = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  const fullScreenLabel = () => (document.fullscreenElement ? 'Exit full screen' : 'Full screen');
  document.addEventListener('fullscreenchange', () => {
    const b = document.querySelector('.x-full');
    if (b) b.textContent = fullScreenLabel();
  });

  /** Every marked student in order. Only the teacher sees this page. It reads the marks again like the table does. */
  async function showRankList(examId, quiet) {
    const asked = quiet ? reviewAsked : ++reviewAsked;
    const r = await call('GET', `/exams/${examId}/results`);
    if (asked !== reviewAsked || examId !== resultsFor) return; // left the list meanwhile
    if (!r.ok) return msg('x-r-msg', errText(r, 'Could not load the rank list.'), 'err');
    msg('x-r-msg', '');
    const { exam, students, sets = [] } = r.json;
    const ranked = ranking(students);
    const several = exam.classCount > 1;
    const withSets = sets.length > 1;
    const left = students.length - ranked.length;
    const box = panel();
    poll = setInterval(() => { if (!$('x-results-card').hidden) showRankList(examId, true); }, 15000);
    const full = box.requestFullscreen ? button(fullScreenLabel(), 'x-full', () => {
      if (document.fullscreenElement) return leaveFullScreen();
      box.requestFullscreen().catch(() => msg('x-r-msg', 'This browser would not go full screen.', 'err'));
    }) : null; // iPhones have no full screen for a part of a page
    box.append(el('div', { className: 'row x-review-head' },
      el('div', { className: 'grow' },
        el('h3', { textContent: 'Rank list' }),
        el('p', { className: 'x-rank-exam', textContent: exam.title }),
        el('p', { className: 'muted small x-rank-note', textContent: `Ranked by ${withSets ? 'percent of the set’s marks' : 'total marks'}; with equal marks, less time is higher, and the same marks in the same minutes share a place. Time runs from a student’s start to the last change in their code. Leaving the page does not change the rank. Only you can see this. This list refreshes itself.${left ? ` Not ranked (not submitted or not yet marked): ${left}.` : ''}` })),
      full,
      button('← All students', '', () => showResults(examId))));
    if (!ranked.length) return box.append(el('p', { className: 'muted', textContent: 'No one has a mark yet.' }));
    const head = ['Rank', 'Student', several ? 'Class' : null, withSets ? 'Set' : null, `Total / ${exam.totalPoints}`, 'Percent', 'Time taken', 'Left the page'].filter(Boolean);
    box.append(el('div', { className: 'table-wrap' }, el('table', { className: 'progress x-rank' },
      el('thead', null, el('tr', null, ...head.map((h) => el('th', { textContent: h, className: h === 'Left the page' ? 'x-private' : '' })))),
      el('tbody', null, ...ranked.map(({ rank, percent, minutes, s }) => el('tr', null,
        el('td', { className: 'x-score', textContent: String(rank) }),
        el('td', { className: 'user' }, el('span', { className: 'uname' }, who(s), s.studentId ? el('span', { className: 'sid', textContent: s.studentId }) : null,
          s.guest ? el('span', { className: 'pill x-warn-pill', title: 'Sat as a guest: the name and ID are what they typed', textContent: 'guest' }) : null)),
        several ? el('td', { textContent: s.className || (s.guest ? 'Guest' : '—') }) : null,
        withSets ? el('td', { textContent: s.set || '—' }) : null,
        el('td', { className: 'x-score', textContent: pts(s.total) + (s.outOf !== exam.totalPoints ? ` / ${s.outOf}` : '') }),
        el('td', { textContent: `${percent}%` }),
        el('td', { textContent: minutes === null ? '—' : `${minutes} min` }),
        el('td', { className: `x-private ${s.awayCount ? 'x-warn' : ''}`, textContent: s.awayCount ? `${s.awayCount}× · ${duration(s.awayMs)}` : 'never' }))))))); 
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

  $('x-r-rank').addEventListener('click', () => showRankList(resultsFor));
  $('x-r-sim').addEventListener('click', () => showSimilarity(resultsFor));

  // ---- The address: #exam=ID shows that exam's results (teachers) ----

  function route() {
    const m = /^#exam=(\d+)$/.exec(window.location.hash);
    if (ctx.teacher && m) return showResults(m[1]);
    leaveFullScreen();
    stopPoll();
    return showList();
  }
  window.addEventListener('hashchange', route);

  (async function init() {
    let me = null;
    try { me = await call('GET', '/me'); } catch { /* offline */ }
    $('loading').hidden = true;
    if (!me || !me.ok || !me.json.user) { $('signed-out').hidden = false; return; }
    ctx = { teacher: me.json.user.role === 'teacher' || me.json.user.role === 'superadmin' };
    $('exams').hidden = false;
    route();
  })();
})();
