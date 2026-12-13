'use strict';

// A chip in the top bar for students: the exam they are sitting right now (with the time left), one they can start,
// or one that opens within the hour. It is added to whatever page has a .topbar (the shell pages and the editor) and
// stays out of the way on the exam screen itself. Teachers get nothing. A published exam is shown to everyone, signed in
// or not: with a 4-digit code the chip says whether entry is open (a guest types the code too: public/examentry.js).
(function () {
  const bar = document.querySelector('.topbar');
  if (!bar || /(?:^|[?&])exam=/.test(window.location.search)) return;

  const REFRESH_MS = 60 * 1000;
  let exams = [];
  let offset = 0; // server time minus this computer's clock
  let chip = null;

  const el = (tag, props, ...kids) => { const n = document.createElement(tag); Object.assign(n, props || {}); for (const k of kids) if (k != null) n.append(k); return n; };
  const clock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    return h ? `${h}:${m}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
  };
  const inWords = (ms) => {
    const min = Math.ceil(ms / 60000);
    return min <= 1 ? 'under a minute' : min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
  };

  function startExam(e, ev) {
    if (ev) ev.preventDefault();
    if (e.state === 'join') { if (window.CCExamEntry) window.CCExamEntry.open({}); return; } // the code says which exam
    if (e.requireCode || e.state === 'entry') { if (window.CCExamEntry) window.CCExamEntry.open({ title: e.title }); return; }
    if (!window.confirm(`Start "${e.title}"?\n\nYou have ${e.durationMin} minutes from now and the clock does not stop if you leave. `
      + 'The editor will show only the exam, with GitHub switched off. Leaving the page and pasting are recorded for your teacher.')) return;
    window.location.href = `/?exam=${e.id}`;
  }

  /** What the chip says for the most urgent exam, and where it leads. */
  function paint() {
    if (!exams.length) { if (chip) { chip.remove(); chip = null; } return; }
    const e = exams[0];
    const now = Date.now() + offset;
    let text; let tone = 'soon'; let action; let href = '/home';
    if (e.state === 'in_progress') {
      const left = Date.parse(e.deadlineAt) - now;
      if (left <= -15000) { load(); return; } // time is up: the server submits it, so look again
      text = `${e.title}: ${clock(left)} left`; tone = 'live'; action = 'Continue'; href = `/?exam=${e.id}`;
    } else if (e.state === 'join') {
      text = 'Join exam'; tone = 'open'; action = 'Enter code'; // no exam is named: the code decides which one
    } else if (e.state === 'entry' || (e.state === 'open' && e.requireCode)) {
      text = `${e.title}: entry is open`; tone = 'open'; action = 'Enter code';
    } else if (e.state === 'published') {
      text = `${e.title} is published: entry opens when your teacher says`; tone = 'soon'; action = null;
    } else if (e.state === 'login') {
      text = `${e.title} is open: log in to start`; tone = 'open'; action = 'Log in'; href = '/';
    } else if (e.state === 'open') {
      const closes = e.closesAt ? Date.parse(e.closesAt) - now : null;
      text = `${e.title} is open${closes !== null ? `, closes in ${inWords(closes)}` : ''}`; tone = 'open'; action = 'Start';
    } else {
      const wait = Date.parse(e.opensAt) - now;
      if (wait <= 0) { load(); return; }
      text = `${e.title} starts in ${inWords(wait)}`; action = 'Details';
    }
    const more = exams.length > 1 ? ` (+${exams.length - 1} more)` : '';
    const link = action ? el('a', { className: 'ec-go', href, textContent: action }) : null;
    if (link && (e.state === 'open' || e.state === 'entry' || e.state === 'join')) link.addEventListener('click', (ev) => startExam(e, ev));
    const next = el('div', { className: `exam-chip ec-${tone}`, role: 'status', title: e.className ? `${e.title} · ${e.className}` : e.title },
      el('span', { className: 'ec-dot', 'aria-hidden': 'true' }), el('span', { className: 'ec-text', textContent: text + more }), link);
    if (chip) chip.replaceWith(next); else (bar.querySelector('.grow') || bar.firstChild).after(next);
    chip = next;
  }

  /** The exam being sat right now (or null), for the editor, which switches itself off while one runs. */
  function tell(sitting) {
    window.CCSitting = sitting;
    window.dispatchEvent(new CustomEvent('exam:sitting', { detail: sitting }));
  }

  // ---- While an exam runs, it is the only page. Logging out does not open the others: this browser stays covered until the time is up. ----
  const LOCK = 'cc-studio:exam-lock';
  let cover = null;
  function holdToExam(sitting, signedOut) {
    let lock = null;
    try {
      if (sitting) localStorage.setItem(LOCK, JSON.stringify({ id: sitting.id, until: Date.parse(sitting.deadlineAt) - offset }));
      else if (!signedOut) localStorage.removeItem(LOCK);
      lock = JSON.parse(localStorage.getItem(LOCK));
    } catch { /* storage is off */ }
    const onExam = location.pathname === '/' && new URLSearchParams(location.search).has('exam');
    if (sitting && !onExam) { location.replace(`/?exam=${sitting.id}`); return; }
    const locked = signedOut && lock && Date.now() < lock.until;
    if (locked && !cover) {
      cover = el('div', { className: 'exam-cover' },
        el('p', { textContent: 'An exam is still running in this browser. Log in to go back to it.' }),
        el('a', { className: 'ec-go', href: `/?exam=${lock.id}`, textContent: 'Log in' }));
      document.body.append(cover);
    } else if (!locked && cover) { cover.remove(); cover = null; }
  }

  /** The published exams anyone may see (no class, no code in the answer). */
  async function publishedExams() {
    try {
      const r = await fetch('/api/exams/open', { credentials: 'same-origin' });
      return r.ok ? await r.json() : { exams: [] };
    } catch { return { exams: [] }; }
  }

  async function load() {
    let r = null;
    try { r = await fetch('/api/exams/next', { credentials: 'same-origin' }); } catch { r = null; }
    const pub = await publishedExams();
    const signedOut = Boolean(r && r.status === 401);
    let body = { exams: [], sitting: null };
    if (r && r.ok) {
      body = await r.json();
      offset = Date.parse(body.serverNow) - Date.now();
    }
    const mine = body.exams || [];
    // Published and not already in my list (a guest, or a student of another class). A teacher gets nothing.
    const teacher = Boolean(r && r.ok && body.role && body.role !== 'student');
    if (!offset && pub.serverNow) offset = Date.parse(pub.serverNow) - Date.now();
    const extra = teacher ? [] : (pub.exams || []).filter((x) => !mine.some((m) => String(m.id) === String(x.id))).map((x) => {
      const base = { id: x.id, title: x.title, className: '', requireCode: x.requireCode, opensAt: x.opensAt, closesAt: x.closesAt };
      const wait = x.opensAt ? Date.parse(x.opensAt) - (Date.now() + offset) : 0;
      if (wait > 0) return { ...base, state: 'upcoming' };
      if (x.requireCode) return { ...base, state: x.entryOpen ? 'entry' : 'published' };
      return signedOut ? { ...base, state: 'login' } : null; // a class exam: its students already have it in their own list
    }).filter(Boolean);
    // Exams entered with a code are one message, "Join exam", whatever their number: the code decides which one.
    const viaCode = (x) => x.state === 'entry' || x.state === 'published' || (x.requireCode && (x.state === 'open' || x.state === 'upcoming'));
    const all = [...mine, ...extra];
    const joinable = all.filter(viaCode);
    const rest = all.filter((x) => !viaCode(x));
    if (joinable.length) rest.push({ id: 'join', title: 'Join exam', className: '', state: 'join' }); // always asks for the code; the server says if entry is closed
    const rank = { in_progress: 0, join: 1, entry: 1, open: 1, login: 1, upcoming: 2, published: 2 };
    exams = rest.sort((a, b) => (rank[a.state] ?? 3) - (rank[b.state] ?? 3)).slice(0, 3);
    paint();
    tell(signedOut ? null : (body.sitting || null));
    if (signedOut || (r && r.ok)) holdToExam(body.sitting, signedOut);
  }

  load();
  const poll = setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
  setInterval(paint, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
})();
