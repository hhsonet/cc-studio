'use strict';

// The Marks tab on a class page: the gradebook. Nothing in it fills itself in.
//   Teachers: add a column (name, out of how many), type marks into the cells (saved as you leave each one), or import
//   an exam's results into a new column; import it again when you want newer exam marks. Publish a column to let
//   students see it. Export everything as CSV.
//   Students: their own marks in published columns, and the total.
// classes.js calls CCMarks.open(classId, isTeacher) when the tab is shown.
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
  function msg(text, kind) {
    const n = $('m-msg');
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
  const button = (text, cls, onClick, title) => el('button', { type: 'button', className: `btn ${cls || ''}`.trim(), textContent: text, onclick: onClick, title: title || '' });
  const who = (u) => u.fullName || u.username || u.email;
  const fmt = (n) => (n === null || n === undefined ? '' : String(Math.round(n * 100) / 100));
  const pct = (got, max) => (max > 0 ? `${Math.round((got / max) * 1000) / 10}%` : '—');

  let ctx = null; // { classId, teacher }
  let book = null; // the teacher's last answer from the server

  // ---- Teacher ----

  function totals(uid) {
    let got = 0;
    let max = 0;
    for (const c of book.columns) {
      max += c.maxPoints;
      const v = (book.marks[c.id] || {})[uid];
      if (typeof v === 'number') got += v;
    }
    return { got, max };
  }

  async function save(col, uid, input) {
    const raw = input.value.trim();
    const value = raw === '' ? null : Number(raw);
    const before = (book.marks[col.id] || {})[uid];
    if ((value ?? null) === (before ?? null)) { input.classList.remove('m-bad'); return; }
    if (value !== null && (!Number.isFinite(value) || value < 0 || value > col.maxPoints)) {
      input.classList.add('m-bad');
      input.title = `From 0 to ${col.maxPoints}`;
      msg(`Marks in "${col.title}" must be from 0 to ${col.maxPoints}.`, 'err');
      return;
    }
    input.classList.remove('m-bad');
    input.classList.add('m-saving');
    const r = await call('PUT', `/marks/columns/${col.id}/marks`, { marks: { [uid]: value } });
    input.classList.remove('m-saving');
    if (!r.ok) { input.classList.add('m-bad'); msg(errText(r, 'Could not save that mark.'), 'err'); return; }
    msg('');
    (book.marks[col.id] ||= {});
    if (value === null) delete book.marks[col.id][uid]; else book.marks[col.id][uid] = value;
    input.classList.add('m-saved');
    setTimeout(() => input.classList.remove('m-saved'), 900);
    const t = totals(uid);
    const cell = document.querySelector(`#m-body tr[data-uid="${uid}"] .m-total`);
    if (cell) cell.textContent = `${fmt(t.got)} / ${fmt(t.max)} · ${pct(t.got, t.max)}`;
    renderFoot();
  }

  function columnMenu(col, i) {
    const menu = el('details', { className: 'm-menu' }, el('summary', { textContent: '⋯', title: 'Column options' }));
    const close = () => { menu.open = false; };
    const list = el('div', { className: 'm-menu-list' },
      button(col.published ? 'Hide from students' : 'Publish to students', 'small', async () => {
        close();
        const r = await call('PUT', `/marks/columns/${col.id}`, { published: !col.published });
        if (r.ok) { msg(col.published ? `"${col.title}" is hidden from students.` : `Students can now see their "${col.title}" marks.`, 'ok'); load(); } else msg(errText(r, 'Could not change that.'), 'err');
      }),
      button('Rename or change maximum', 'small', async () => {
        close();
        const title = window.prompt('Column name:', col.title);
        if (title === null) return;
        const max = window.prompt('Out of how many points?', String(col.maxPoints));
        if (max === null) return;
        const r = await call('PUT', `/marks/columns/${col.id}`, { title, maxPoints: Number(max) });
        if (r.ok) load(); else msg(errText(r, 'Could not change the column.'), 'err');
      }),
      col.source ? button('Import the exam again', 'small', async () => {
        close();
        if (!window.confirm(`Bring in the latest results of "${col.source.examTitle}"?\n\nThe marks of students who have a marked submission are replaced with their current exam total. Other cells stay as they are.`)) return;
        const r = await call('POST', `/marks/columns/${col.id}/reimport`, {});
        if (r.ok) { msg(`Imported ${r.json.imported} result${r.json.imported === 1 ? '' : 's'}.${r.json.pending ? ` ${r.json.pending} still being marked: import again later.` : ''}`, 'ok'); load(); } else msg(errText(r, 'Could not import.'), 'err');
      }) : null,
      i > 0 ? button('Move left', 'small', async () => { close(); await call('PUT', `/marks/columns/${col.id}`, { move: 'left' }); load(); }) : null,
      i < book.columns.length - 1 ? button('Move right', 'small', async () => { close(); await call('PUT', `/marks/columns/${col.id}`, { move: 'right' }); load(); }) : null,
      button('Delete column', 'danger small', async () => {
        close();
        if (!window.confirm(`Delete "${col.title}" and all its marks? This cannot be undone.`)) return;
        const r = await call('DELETE', `/marks/columns/${col.id}`);
        if (r.ok) load(); else msg(errText(r, 'Could not delete.'), 'err');
      }));
    menu.append(list);
    return menu;
  }

  function renderFoot() {
    const n = book.students.length;
    const avg = (c) => {
      const vals = Object.values(book.marks[c.id] || {}).filter((v) => typeof v === 'number');
      return vals.length ? `${fmt(vals.reduce((a, b) => a + b, 0) / vals.length)} avg · ${vals.length}/${n}` : '—';
    };
    $('m-foot').replaceChildren(el('tr', null, el('td', { className: 'm-foot-label', textContent: 'Class average' }),
      ...book.columns.map((c) => el('td', { className: 'm-avg', textContent: avg(c) })), el('td')));
  }

  function renderTeacher() {
    const { columns, students } = book;
    $('m-tools').hidden = false;
    $('m-export').hidden = !(columns.length && students.length);
    $('m-sub').textContent = 'Add a column for anything you mark, then type the marks in: each one is saved when you leave its box. Columns stay hidden from students until you publish them.';
    $('m-empty').hidden = columns.length > 0 && students.length > 0;
    $('m-empty').textContent = !students.length ? 'No students in this class yet.' : 'No columns yet. Add one above, or import an exam.';
    $('m-table').hidden = !(columns.length && students.length);
    $('m-mine').hidden = true;
    if (!columns.length || !students.length) return;

    $('m-head').replaceChildren(el('tr', null,
      el('th', { textContent: 'Student' }),
      ...columns.map((c, i) => el('th', { className: 'm-col' },
        el('div', { className: 'm-col-top' }, el('span', { className: 'm-col-title', title: c.title, textContent: c.title }), columnMenu(c, i)),
        el('div', { className: 'm-col-sub' },
          `out of ${fmt(c.maxPoints)}`,
          el('span', { className: `pill ${c.published ? 'p-edited' : 'p-none'}`, textContent: c.published ? 'Published' : 'Hidden' }),
          c.source ? el('span', { className: 'pill', title: `Imported from the exam "${c.source.examTitle}" on ${new Date(c.source.importedAt).toLocaleString()}`, textContent: 'Exam' }) : null))),
      el('th', { textContent: 'Total' })));

    const body = $('m-body');
    body.replaceChildren();
    students.forEach((s, row) => {
      const t = totals(s.id);
      const tr = el('tr', null,
        el('td', { className: 'user' }, el('span', { className: 'uname' }, who(s), s.studentId ? el('span', { className: 'sid', textContent: s.studentId }) : null)),
        ...columns.map((c, col) => {
          const input = el('input', { type: 'number', min: 0, max: c.maxPoints, step: 'any', value: fmt((book.marks[c.id] || {})[s.id]), className: 'm-cell', inputMode: 'decimal' });
          input.setAttribute('aria-label', `${c.title} for ${who(s)}`);
          input.dataset.row = String(row);
          input.dataset.col = String(col);
          input.addEventListener('change', () => save(c, s.id, input));
          input.addEventListener('keydown', (e) => {
            // Enter and arrow keys move like a spreadsheet; the change is saved on the way.
            const go = { Enter: [1, 0], ArrowDown: [1, 0], ArrowUp: [-1, 0] }[e.key];
            if (!go || (e.key !== 'Enter' && e.altKey)) return;
            e.preventDefault();
            const next = document.querySelector(`#m-body .m-cell[data-row="${row + go[0]}"][data-col="${col}"]`);
            if (next) { next.focus(); next.select(); } else input.blur();
          });
          return el('td', null, input);
        }),
        el('td', { className: 'm-total', textContent: `${fmt(t.got)} / ${fmt(t.max)} · ${pct(t.got, t.max)}` }));
      tr.dataset.uid = String(s.id);
      tr.dataset.search = [who(s), s.studentId, s.username, s.email].filter(Boolean).join(' ').toLowerCase();
      body.append(tr);
    });
    renderFoot();
  }

  async function loadExams() {
    const r = await call('GET', `/exams?class=${ctx.classId}`);
    const sel = $('m-exam');
    const exams = r.ok ? r.json.exams : [];
    sel.replaceChildren(el('option', { value: '', textContent: exams.length ? 'Pick an exam…' : 'No exams in this class yet' }),
      ...exams.map((e) => el('option', { value: e.id, textContent: `${e.title} (${e.totalPoints} points, ${e.submitted}/${e.attempts} submitted)` })));
    sel.disabled = !exams.length;
  }

  $('m-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await call('POST', '/marks/columns', { classId: ctx.classId, title: $('m-title').value, maxPoints: Number($('m-max').value) });
    if (!r.ok) return msg(errText(r, 'Could not add the column.'), 'err');
    $('m-title').value = '';
    msg(`Added "${r.json.column.title}". Type the marks in below.`, 'ok');
    load();
  });

  $('m-import').addEventListener('submit', async (e) => {
    e.preventDefault();
    const examId = $('m-exam').value;
    if (!examId) return msg('Pick an exam to import.', 'err');
    const r = await call('POST', '/marks/import', { classId: ctx.classId, examId });
    if (!r.ok) return msg(errText(r, 'Could not import the exam.'), 'err');
    msg(`Imported "${r.json.column.title}": ${r.json.imported} result${r.json.imported === 1 ? '' : 's'}.${r.json.pending ? ` ${r.json.pending} still being marked: use "Import the exam again" later.` : ''} It stays hidden from students until you publish it.`, 'ok');
    load();
  });

  /** CSV of the whole gradebook, for spreadsheets and official records. */
  $('m-export').addEventListener('click', () => {
    // Names are typed by students: Excel would run one that starts with =, +, - or @ as a formula, so it gets a ' in front.
    const q = (v) => {
      let t = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
      return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const head = ['Student', 'Student ID', 'Email or username', ...book.columns.map((c) => `${c.title} (/${fmt(c.maxPoints)})`), 'Total', 'Out of', 'Percent'];
    const rows = book.students.map((s) => {
      const t = totals(s.id);
      return [who(s), s.studentId || '', s.email || s.username || '', ...book.columns.map((c) => fmt((book.marks[c.id] || {})[s.id])), fmt(t.got), fmt(t.max), pct(t.got, t.max)];
    });
    const csv = `﻿${[head, ...rows].map((r) => r.map(q).join(',')).join('\r\n')}\r\n`; // the BOM makes Excel read Bangla names right
    const a = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: `marks-${(document.getElementById('d-name').textContent || 'class').replace(/[^\w-]+/g, '-')}.csv` });
    a.click();
    URL.revokeObjectURL(a.href);
  });

  // ---- Student ----

  function renderStudent(columns) {
    $('m-tools').hidden = true;
    $('m-export').hidden = true;
    $('m-table').hidden = true;
    $('m-sub').textContent = 'Your marks in this class, as your teacher publishes them.';
    $('m-empty').hidden = columns.length > 0;
    $('m-empty').textContent = 'No marks published yet.';
    const ul = $('m-mine');
    ul.hidden = !columns.length;
    let got = 0;
    let max = 0;
    ul.replaceChildren(...columns.map((c) => {
      max += c.maxPoints;
      if (typeof c.points === 'number') got += c.points;
      return el('li', null, el('span', { className: 'title', textContent: c.title }),
        el('span', { className: 'x-score', textContent: typeof c.points === 'number' ? `${fmt(c.points)} / ${fmt(c.maxPoints)}` : `— / ${fmt(c.maxPoints)}` }));
    }));
    if (columns.length) ul.append(el('li', { className: 'm-mine-total' }, el('span', { className: 'title', textContent: 'Total' }), el('span', { className: 'x-score', textContent: `${fmt(got)} / ${fmt(max)} · ${pct(got, max)}` })));
  }

  async function load() {
    const id = ctx.classId;
    const r = await call('GET', `/marks?class=${id}`);
    if (!ctx || id !== ctx.classId) return;
    if (!r.ok) return msg(errText(r, 'Could not load the marks.'), 'err');
    if (r.json.role === 'teacher') { book = r.json; renderTeacher(); } else renderStudent(r.json.columns);
  }

  window.CCMarks = {
    open(classId, teacher) {
      ctx = { classId, teacher };
      msg('');
      load();
      if (teacher) loadExams();
    },
  };
})();
