'use strict';

// A chip in the top bar for students: the exam they are sitting right now (with the time left), one they can start,
// or one that opens within the hour. It is added to whatever page has a .topbar (the shell pages and the editor) and
// stays out of the way on the exam screen itself. Teachers and signed-out visitors get nothing.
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
    } else if (e.state === 'open') {
      const closes = e.closesAt ? Date.parse(e.closesAt) - now : null;
      text = `${e.title} is open${closes !== null ? `, closes in ${inWords(closes)}` : ''}`; tone = 'open'; action = 'Start';
    } else {
      const wait = Date.parse(e.opensAt) - now;
      if (wait <= 0) { load(); return; }
      text = `${e.title} starts in ${inWords(wait)}`; action = 'Details';
    }
    const more = exams.length > 1 ? ` (+${exams.length - 1} more)` : '';
    const link = el('a', { className: 'ec-go', href, textContent: action });
    if (e.state === 'open') link.addEventListener('click', (ev) => startExam(e, ev));
    const next = el('div', { className: `exam-chip ec-${tone}`, role: 'status', title: `${e.title} · ${e.className}` },
      el('span', { className: 'ec-dot', 'aria-hidden': 'true' }), el('span', { className: 'ec-text', textContent: text + more }), link);
    if (chip) chip.replaceWith(next); else (bar.querySelector('.grow') || bar.firstChild).after(next);
    chip = next;
  }

  /** The exam being sat right now (or null), for the editor, which switches itself off while one runs. */
  function tell(sitting) {
    window.CCSitting = sitting;
    window.dispatchEvent(new CustomEvent('exam:sitting', { detail: sitting }));
  }

  async function load() {
    let r = null;
    try { r = await fetch('/api/exams/next', { credentials: 'same-origin' }); } catch { r = null; }
    if (r && r.status === 401) { clearInterval(poll); exams = []; paint(); tell(null); return; } // not signed in: nothing to show or ask again
    if (!r || !r.ok) { exams = []; paint(); return; }
    const body = await r.json();
    offset = Date.parse(body.serverNow) - Date.now();
    exams = body.exams || [];
    paint();
    tell(body.sitting || null);
  }

  load();
  const poll = setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
  setInterval(paint, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
})();
