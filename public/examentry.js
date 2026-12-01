'use strict';

// "Enter the exam code": a small dialog any page can open with CCExamEntry.open(). The invigilator gives out a 4-digit
// code; typing it starts the exam. Someone signed in as a student just types the code. Someone with no account also
// gives a name, student ID and section, and sits the exam as a guest (nothing else on the site is open to them).
(function () {
  let dialog = null;

  const el = (tag, props, ...kids) => { const n = document.createElement(tag); Object.assign(n, props || {}); for (const k of kids) if (k != null) n.append(k); return n; };

  async function whoAmI() {
    try {
      const r = await fetch('/api/me', { credentials: 'same-origin' });
      const body = await r.json();
      return body && body.user ? body.user : null;
    } catch { return null; }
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
    const d = el('dialog', { className: 'ee-dialog' }, form);
    document.body.append(d);
    cancel.addEventListener('click', () => d.close());
    d.addEventListener('mousedown', (e) => { if (e.target === d) d.close(); });
    const say = (text) => { msg.textContent = text || ''; msg.hidden = !text; };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      say('');
      if (!/^\d{4}$/.test(code.value)) { say('The code is 4 digits.'); code.focus(); return; }
      const body = { code: code.value };
      if (!guest.hidden) Object.assign(body, { fullName: name.value, studentId: sid.value, section: section.value });
      go.disabled = true;
      let r; let json = null;
      try {
        r = await fetch('/api/exams/enter', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        try { json = await r.json(); } catch { /* empty */ }
      } catch { r = null; }
      go.disabled = false;
      if (r && r.ok && json && json.examId) { window.location.href = `/?exam=${json.examId}`; return; }
      say((json && json.error) || (r ? 'Could not enter the exam.' : 'No connection. Try again.'));
    });
    return { d, code, guest, say, go };
  }

  /** Open the dialog. `title` is only for the heading (the exam the banner named); the code decides which exam it is. */
  async function open({ title } = {}) {
    if (!dialog) dialog = build();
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
})();
