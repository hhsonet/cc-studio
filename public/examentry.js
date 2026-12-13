'use strict';

// "Enter the exam code": a small dialog any page can open with CCExamEntry.open(). The invigilator gives out a 4-digit
// code; typing it starts the exam. Someone signed in as a student just types the code. Someone with no account also
// gives a name, student ID and section, and sits the exam as a guest (nothing else on the site is open to them).
// A right code typed before the start time turns the dialog into a waiting screen that counts down and enters by itself.
(function () {
  let dialog = null;
  const KEY = 'cc-exam-wait'; // kept for this tab, so a reload does not lose the waiting screen

  const el = (tag, props, ...kids) => { const n = document.createElement(tag); Object.assign(n, props || {}); for (const k of kids) if (k != null) n.append(k); return n; };

  const store = (value) => {
    try { if (value) sessionStorage.setItem(KEY, JSON.stringify(value)); else sessionStorage.removeItem(KEY); } catch { /* storage is off */ }
  };
  const stored = () => { try { return JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; } };

  async function whoAmI() {
    try {
      const r = await fetch('/api/me', { credentials: 'same-origin' });
      const body = await r.json();
      return body && body.user ? body.user : null;
    } catch { return null; }
  }

  async function request(url, options) {
    try {
      const r = await fetch(url, { credentials: 'same-origin', ...options });
      let json = null;
      try { json = await r.json(); } catch { /* empty */ }
      return { status: r.status, ok: r.ok, json: json || {} };
    } catch { return { status: 0, ok: false, json: {} }; }
  }

  const enter = (body) => request('/api/exams/enter', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  /** 10:20, or 1:05:09 when it is more than an hour away. */
  function left(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const two = (n) => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    return `${h ? `${h}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
  }

  function field(label, input) { return el('label', { className: 'ee-field' }, label, input); }

  function build() {
    const code = el('input', { type: 'text', inputMode: 'numeric', autocomplete: 'off', maxLength: 4, pattern: '\\d{4}', placeholder: '0000', className: 'ee-code', spellcheck: false });
    code.setAttribute('aria-label', 'Exam code');
    code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 4); });
    const name = el('input', { type: 'text', autocomplete: 'name', maxLength: 80, placeholder: 'Your full name' });
    const sid = el('input', { type: 'text', autocomplete: 'off', maxLength: 32, placeholder: 'e.g. 2026001' });
    const section = el('input', { type: 'text', autocomplete: 'off', maxLength: 32, placeholder: 'e.g. B1' });
    const guest = el('div', { className: 'ee-guest' },
      el('p', { className: 'ee-note', textContent: 'You are not logged in, so you sit this exam as a guest. Tell us who you are:' }),
      field('Full name', name), field('Student ID', sid), field('Section', section));
    const msg = el('p', { className: 'ee-msg', role: 'alert', hidden: true });
    const go = el('button', { type: 'submit', className: 'ee-go', textContent: 'Enter exam' });
    const cancel = el('button', { type: 'button', className: 'ee-cancel', textContent: 'Cancel' });
    const form = el('form', { className: 'ee-form', method: 'dialog', noValidate: true },
      el('h2', { className: 'ee-title', textContent: 'Enter the exam code' }),
      el('p', { className: 'ee-note', textContent: 'Your invigilator will give you a 4-digit code.' }),
      code, guest, msg, el('div', { className: 'ee-actions' }, cancel, go));

    const waitTitle = el('h2', { className: 'ee-title' });
    const waitLabel = el('p', { className: 'ee-note' });
    const count = el('div', { className: 'ee-count', role: 'timer' });
    const waitNote = el('p', { className: 'ee-note' });
    const leave = el('button', { type: 'button', className: 'ee-cancel', textContent: 'Leave' });
    const wait = el('div', { className: 'ee-wait', hidden: true }, waitTitle, waitLabel, count, waitNote, leave);

    const d = el('dialog', { className: 'ee-dialog' }, form, wait);
    document.body.append(d);
    const say = (text) => { msg.textContent = text || ''; msg.hidden = !text; };

    let waiting = null; // { body, examId, title, opensAt, offset, checkAt, busy }
    let timer = null;

    function stopWaiting() {
      clearInterval(timer);
      timer = null;
      waiting = null;
      store(null);
      wait.hidden = true;
      form.hidden = false;
      d.classList.remove('ee-waiting');
    }

    /** Back to the form with the reason, for anything that waiting cannot fix. */
    function giveUp(text) {
      const body = waiting.body;
      stopWaiting();
      code.value = body.code;
      say(text);
    }

    const serverNow = () => Date.now() + waiting.offset;

    function paint() {
      const ms = waiting.opensAt - serverNow();
      waitLabel.textContent = ms > 0 ? 'The exam starts in' : 'Starting';
      count.textContent = left(ms);
    }

    /** Ask when the exam lets people in (the teacher may move it); once it does, enter with the code. */
    async function check() {
      const w = waiting;
      const g = await request(`/api/exams/${w.examId}/gate`);
      if (waiting !== w) return;
      if (g.status === 404) return giveUp(g.json.error || 'This exam is no longer available.');
      // Ask often when the start is near, seldom when it is far.
      const next = (ms) => { w.checkAt = Date.now() + ms; };
      if (!g.ok) { waitNote.textContent = 'No connection. Trying again…'; return next(5000); }
      w.opensAt = g.json.opensAt ? Date.parse(g.json.opensAt) : 0;
      w.offset = Date.parse(g.json.serverNow) - Date.now();
      store({ body: w.body, examId: w.examId, title: w.title, opensAt: w.opensAt });
      paint();
      const ms = w.opensAt - serverNow();
      // The random part spreads a whole room's requests over a couple of seconds at the start.
      if (ms > 0) { waitNote.textContent = 'Keep this page open. The exam starts by itself.'; return next(Math.min(ms + Math.random() * 1500, 30000)); }
      if (g.json.closesAt && Date.parse(g.json.closesAt) <= serverNow()) return giveUp('This exam is closed.');
      if (!g.json.entryOpen) { waitNote.textContent = 'Waiting for your teacher to open entry. Keep this page open.'; return next(4000 + Math.random() * 2000); }

      const r = await enter(w.body);
      if (waiting !== w) return;
      if (r.ok && r.json.examId) { clearInterval(timer); store(null); window.location.href = `/?exam=${r.json.examId}`; return; }
      if (r.status === 429) { waitNote.textContent = 'Many students are entering. Trying again in a minute…'; return next(60000 + Math.random() * 15000); }
      if (r.json.code === 'early') { w.opensAt = Date.parse(r.json.opensAt); return next(2000); }
      // 404 once can be entry closing just as we asked; twice with entry open means the code was changed.
      if (r.status === 400 || r.status === 403 || r.status === 409 || (r.status === 404 && ++w.misses > 1)) return giveUp(r.json.error);
      waitNote.textContent = `${r.json.error || 'No connection.'} Trying again…`;
      return next(10000);
    }

    async function tick() {
      if (!waiting) return;
      paint();
      if (waiting.busy || Date.now() < waiting.checkAt) return;
      const w = waiting;
      w.busy = true;
      await check();
      w.busy = false;
    }

    function startWaiting({ body, examId, title, opensAt, offset }) {
      stopWaiting();
      waiting = { body, examId, title, opensAt, offset: offset || 0, checkAt: 0, busy: false, misses: 0 };
      store({ body, examId, title, opensAt });
      waitTitle.textContent = title || 'Your exam';
      waitNote.textContent = 'Keep this page open. The exam starts by itself.';
      form.hidden = true;
      wait.hidden = false;
      d.classList.add('ee-waiting');
      if (!d.open) d.showModal();
      timer = setInterval(tick, 250);
      tick();
    }

    cancel.addEventListener('click', () => d.close());
    leave.addEventListener('click', () => d.close());
    d.addEventListener('cancel', (e) => { if (waiting) e.preventDefault(); }); // Escape does not throw the wait away
    d.addEventListener('close', () => { if (waiting) stopWaiting(); });
    d.addEventListener('mousedown', (e) => { if (e.target === d && !waiting) d.close(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      say('');
      if (!/^\d{4}$/.test(code.value)) { say('The code is 4 digits.'); code.focus(); return; }
      const body = { code: code.value };
      if (!guest.hidden) Object.assign(body, { fullName: name.value, studentId: sid.value, section: section.value });
      go.disabled = true;
      const r = await enter(body);
      go.disabled = false;
      if (r.ok && r.json.examId) { window.location.href = `/?exam=${r.json.examId}`; return; }
      if (r.json.code === 'early' && d.open) {
        startWaiting({ body: { ...body, pass: r.json.pass }, examId: r.json.examId, title: r.json.title, opensAt: Date.parse(r.json.opensAt), offset: Date.parse(r.json.serverNow) - Date.now() });
        return;
      }
      say(r.json.error || (r.status ? 'Could not enter the exam.' : 'No connection. Try again.'));
    });
    return { d, code, guest, say, go, startWaiting, isWaiting: () => Boolean(waiting) };
  }

  /** Open the dialog. `title` is only for the heading (the exam the banner named); the code decides which exam it is. */
  async function open({ title } = {}) {
    if (!dialog) dialog = build();
    if (dialog.isWaiting()) { if (!dialog.d.open) dialog.d.showModal(); return; }
    const me = await whoAmI();
    dialog.say('');
    dialog.guest.hidden = Boolean(me);
    if (me && me.role !== 'student') dialog.say('Only students sit exams. Log out to enter as a guest.');
    dialog.d.querySelector('.ee-title').textContent = title ? `Enter the code for “${title}”` : 'Enter the exam code';
    if (!dialog.d.open) dialog.d.showModal();
    dialog.code.value = '';
    dialog.code.focus();
  }

  window.CCExamEntry = { open };

  // The page was reloaded (or another page opened in this tab) during a wait: carry on.
  const saved = stored();
  if (saved && saved.body && saved.examId) {
    dialog = build();
    dialog.startWaiting(saved);
  }
})();
