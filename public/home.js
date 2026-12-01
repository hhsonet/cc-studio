'use strict';

// Home (/home): where a student sees, in one place, their exams (open now, coming up, finished), what their teachers
// added lately and their classes. A teacher gets their classes and their exams, with the ones running right now first.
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
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    Object.assign(n, props || {});
    for (const k of kids) if (k != null) n.append(k);
    return n;
  }
  const button = (text, cls, onClick) => el('button', { type: 'button', className: `btn ${cls || ''}`.trim(), textContent: text, onclick: onClick });
  const link = (text, cls, href) => el('a', { className: `btn ${cls || ''}`.trim(), href, textContent: text });
  const pill = (text, cls) => el('span', { className: `pill ${cls || ''}`.trim(), textContent: text });
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const when = (v) => new Date(v).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const day = (v) => new Date(v).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const pts = (n) => String(Math.round(n * 100) / 100);
  function msg(id, text, kind) {
    const n = $(id);
    n.textContent = text || '';
    n.className = `msg ${kind || ''}`.trim();
    n.hidden = !text;
  }

  // ---- Countdowns: every element with data-deadline shows the time left, by the server's clock ----
  let offset = 0;
  function left(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const p = (n) => String(n).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}h ${p(Math.floor((s % 3600) / 60))}m left` : `${p(Math.floor(s / 60))}:${p(s % 60)} left`;
  }
  function tick() {
    for (const n of document.querySelectorAll('[data-deadline]')) {
      const ms = Number(n.dataset.deadline) - (Date.now() + offset);
      n.textContent = ms > 0 ? left(ms) : 'time is up';
      n.classList.toggle('warn', ms < 5 * 60 * 1000);
    }
  }
  const countdown = (deadline) => {
    const n = el('span', { className: 'h-left' });
    n.dataset.deadline = String(Date.parse(deadline));
    return n;
  };

  // ---- Student ----

  function startExam(e) {
    if (e.requireCode) { if (window.CCExamEntry) window.CCExamEntry.open({ title: e.title }); return; }
    if (!window.confirm(`Start "${e.title}"?\n\nYou have ${e.durationMin} minutes from now and the clock does not stop if you leave. `
      + 'The editor will show only the exam, with GitHub switched off. Leaving the page and pasting are recorded for your teacher.')) return;
    window.location.href = `/?exam=${e.id}`;
  }

  function studentExams(exams) {
    const now = exams.filter((e) => e.state === 'in_progress' || e.state === 'open' || (e.state === 'submitted' && e.open));
    const soon = exams.filter((e) => e.state === 'upcoming' || e.state === 'waiting').sort((a, b) => (Date.parse(a.opensAt) || 0) - (Date.parse(b.opensAt) || 0));
    const done = exams.filter((e) => (e.state === 'submitted' && !e.open) || e.state === 'closed').slice(0, 5);
    const box = $('h-exams');
    box.replaceChildren();
    const group = (title, list, row) => {
      if (!list.length) return;
      box.append(el('div', { className: 'h-group', textContent: title }), el('ul', { className: 'list' }, ...list.map(row)));
    };
    group('Now', now, (e) => {
      const li = el('li', null, el('span', { className: 'title', textContent: e.title }));
      if (e.state === 'in_progress') {
        li.append(pill('In progress', 'p-live'), countdown(e.deadlineAt), link('Continue', 'primary small', `/?exam=${e.id}`));
      } else if (e.state === 'submitted') {
        li.append(pill(e.submissionCount > 1 ? `Submitted ${e.submissionCount}×` : 'Submitted', 'p-edited'), countdown(e.deadlineAt),
          link('Continue', 'small', `/?exam=${e.id}`));
      } else {
        li.append(pill(`${e.durationMin} min`), button(e.requireCode ? 'Enter code' : 'Start', 'primary small', () => startExam(e)));
      }
      li.append(el('span', { className: 'sub', textContent: `${e.className} · ${plural(e.questionCount, 'question')} · ${e.totalPoints} points${e.state === 'open' && e.closesAt ? ` · closes ${when(e.closesAt)}` : ''}` }));
      return li;
    });
    group('Coming up', soon, (e) => el('li', null,
      el('span', { className: 'title', textContent: e.title }), pill(e.state === 'waiting' ? 'Waiting for your teacher to open entry' : `Opens ${when(e.opensAt)}`),
      el('span', { className: 'sub', textContent: `${e.className} · ${e.durationMin} min · ${plural(e.questionCount, 'question')}` })));
    group('Finished', done, (e) => el('li', null,
      el('span', { className: 'title', textContent: e.title }),
      e.state === 'closed' ? pill('Missed', 'p-none') : pill('Submitted', 'p-edited'),
      e.score !== null ? el('span', { className: 'x-score', textContent: `${pts(e.score)} / ${e.totalPoints}` }) : null,
      el('span', { className: 'sub', textContent: `${e.className}${e.submittedAt ? ` · submitted ${day(e.submittedAt)}` : ''}` })));
    $('h-exams-empty').hidden = box.childElementCount > 0;
    $('h-exams-empty').textContent = 'No exams right now.';
  }

  const STATUS = { none: ['Not started', 'p-none'], started: ['Started', 'p-started'], edited: ['Working on it', 'p-edited'] };

  async function getCode(a, overwrite) {
    msg('h-work-msg', '');
    const r = await call('POST', `/classes/${a.classId}/assignments/${a.id}/start`, overwrite ? { overwrite: true } : {});
    if (r.status === 409) {
      if (window.confirm(`${r.json.error}\n\nReplace it with a fresh copy?`)) getCode(a, true);
      return;
    }
    if (!r.ok) return msg('h-work-msg', (r.json && r.json.error) || 'Could not copy the files.', 'err');
    const n = $('h-work-msg');
    n.replaceChildren(`Copied into your files, in the folder "${r.json.folder}". `, el('a', { href: '/', textContent: 'Open the editor' }), '.');
    n.className = 'msg ok';
    n.hidden = false;
    loadWork();
  }

  async function loadWork() {
    const r = await call('GET', '/classes/recent');
    const items = r.ok ? r.json.items : [];
    $('h-work-card').hidden = false;
    $('h-work-empty').hidden = items.length > 0;
    $('h-work').replaceChildren(...items.map((a) => {
      const shared = a.kind === 'shared';
      const [label, cls] = STATUS[a.status];
      return el('li', null,
        el('span', { className: 'title', textContent: a.title }),
        pill(shared && a.status !== 'none' ? 'Copied' : label, cls),
        a.status === 'none'
          ? button(shared ? 'Get code' : 'Get starter code', 'primary small', () => getCode(a, false))
          : link('Open editor', 'small', '/'),
        el('span', { className: 'sub', textContent: `${a.className} · ${shared ? 'shared program' : plural(a.fileCount, 'file')} · ${day(a.createdAt)}${a.status !== 'none' ? ` · folder ${a.folder}/` : ''}` }));
    }));
  }

  // ---- Teacher ----

  function teacherExams(exams) {
    const live = exams.filter((e) => e.published && e.sitting > 0);
    const rest = exams.filter((e) => !live.includes(e)).slice(0, 8);
    const box = $('h-exams');
    box.replaceChildren();
    const results = (e) => link('Results', 'small', `/exams#exam=${e.id}`);
    if (live.length) {
      box.append(el('div', { className: 'h-group', textContent: 'Running now' }), el('ul', { className: 'list' }, ...live.map((e) => el('li', null,
        el('span', { className: 'title', textContent: e.title }), pill(`${e.sitting} sitting`, 'p-live'), pill(`${e.submitted} submitted`), results(e),
        el('span', { className: 'sub', textContent: e.className })))));
    }
    if (rest.length) {
      box.append(el('div', { className: 'h-group', textContent: live.length ? 'Other exams' : 'Your exams' }), el('ul', { className: 'list' }, ...rest.map((e) => el('li', null,
        el('span', { className: 'title', textContent: e.title }),
        pill(e.published ? 'Published' : 'Draft', e.published ? 'p-edited' : 'p-none'),
        e.attempts ? pill(`${e.submitted}/${e.attempts} submitted`) : null,
        results(e),
        el('span', { className: 'sub', textContent: `${e.className} · ${e.durationMin} min · ${plural(e.questionCount, 'question')}${e.opensAt ? ` · opens ${when(e.opensAt)}` : ''}` })))));
    }
    $('h-exams-empty').hidden = box.childElementCount > 0;
    $('h-exams-empty').textContent = 'No exams yet. Create one on the Exams page.';
  }

  // ---- Both ----

  function renderClasses(role, classes) {
    const teacher = role === 'teacher';
    $('h-classes-title').textContent = teacher ? 'Classes I teach' : 'My classes';
    $('h-classes-empty').hidden = classes.length > 0;
    $('h-classes-empty').textContent = teacher ? 'No classes yet. Create one on the Classes page.' : 'You have not joined a class yet. Ask your teacher for the class code.';
    $('h-classes').replaceChildren(...classes.map((c) => el('li', null,
      el('a', { className: 'title', href: `/classes#class=${c.id}`, textContent: c.name }),
      el('span', { className: 'meta', textContent: teacher ? `${plural(c.studentCount, 'student')} · code ${c.code}` : `Teacher: ${c.teacher}` }))));
  }

  function hello(user) {
    const h = new Date().getHours();
    const part = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
    const name = (user.full_name || user.fullName || '').split(' ')[0] || user.username || (user.email || '').split('@')[0];
    $('h-hello').textContent = `${part}, ${name}`;
    $('h-date').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  }

  (async function init() {
    let me;
    try { me = await call('GET', '/me'); } catch { me = null; }
    $('loading').hidden = true;
    const user = me && me.ok && me.json.user;
    if (!user) { $('signed-out').hidden = false; return; }
    hello(user);
    $('home').hidden = false;
    const [classes, exams] = await Promise.all([call('GET', '/classes'), call('GET', '/exams/mine')]);
    const role = classes.ok ? classes.json.role : 'student';
    $('h-classes-btn').textContent = role === 'teacher' ? 'Manage classes' : 'Join a class';
    renderClasses(role, classes.ok ? classes.json.classes : []);
    if (exams.ok) {
      offset = Date.parse(exams.json.serverNow) - Date.now();
      if (exams.json.role === 'teacher') teacherExams(exams.json.exams); else studentExams(exams.json.exams);
    }
    if (role !== 'teacher') loadWork();
    tick();
    setInterval(tick, 1000);
  })();
})();
