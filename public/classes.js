'use strict';

(function () {
  const $ = (id) => document.getElementById(id);

  // ---- Helpers ----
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
  const fmtDate = (v) => (v ? new Date(v).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
  const fmtDateTime = (v) => (v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  function msg(id, text, kind) {
    const el = $(id);
    el.textContent = text || '';
    el.className = `msg ${kind || ''}`.trim();
    el.hidden = !text;
  }
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    Object.assign(n, props || {});
    for (const k of kids) if (k != null) n.append(k);
    return n;
  }
  const button = (text, cls, onClick) => el('button', { type: 'button', className: `btn ${cls || ''}`.trim(), textContent: text, onclick: onClick });
  const who = (u) => u.fullName || u.username || u.email;

  let role = null; // 'teacher' | 'student'

  // ---- Class list ----
  async function showList() {
    $('detail').hidden = true;
    $('list').hidden = false;
    const r = await call('GET', '/classes');
    if (!r.ok) return;
    role = r.json.role;
    const teacher = role === 'teacher';
    $('join-card').hidden = teacher;
    $('new-card').hidden = !teacher;
    $('list-title').textContent = teacher ? 'My classes' : 'Classes I joined';
    $('list-empty').hidden = r.json.classes.length > 0;
    $('list-empty').textContent = teacher ? 'You have no classes yet. Create one above.' : 'You have not joined a class yet. Enter a class code above.';
    const ul = $('classes');
    ul.replaceChildren();
    for (const c of r.json.classes) {
      const meta = teacher ? `${c.studentCount} student${c.studentCount === 1 ? '' : 's'} · code ${c.code}` : `Teacher: ${c.teacher}`;
      ul.append(el('li', null,
        el('a', { className: 'title', href: `#class=${c.id}`, textContent: c.name }),
        el('span', { className: 'meta', textContent: meta })));
    }
  }

  $('new-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    msg('new-msg', '');
    const r = await call('POST', '/classes', { name: $('new-name').value });
    if (!r.ok) return msg('new-msg', errText(r, 'Could not create the class.'), 'err');
    $('new-name').value = '';
    window.location.hash = `#class=${r.json.class.id}`;
  });

  $('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    msg('join-msg', '');
    const r = await call('POST', '/classes/join', { code: $('join-code').value });
    if (!r.ok) return msg('join-msg', errText(r, 'Could not join.'), 'err');
    $('join-code').value = '';
    msg('join-msg', `Joined ${r.json.class.name}.`, 'ok');
    showList();
  });

  // ---- One class ----
  let current = null; // class id

  let isTeacher = false;
  async function showClass(id, tab, examId) {
    if (id !== current) $('d-search').value = '';
    current = id;
    $('list').hidden = true;
    $('detail').hidden = false;
    msg('d-msg', '');
    const r = await call('GET', `/classes/${id}`);
    if (!r.ok) { window.location.hash = ''; return; }
    const c = r.json.class;
    const teacher = c.isTeacher;
    isTeacher = teacher;
    $('d-name').textContent = c.name;
    $('d-sub').textContent = teacher ? 'You teach this class.' : `Teacher: ${c.teacher}`;
    $('d-leave').hidden = teacher;
    $('d-delete').hidden = !teacher;
    $('d-code-row').hidden = !teacher;
    if (teacher) $('d-code').textContent = c.code;
    $('roster-card').hidden = !teacher;
    $('a-form').hidden = !teacher;
    $('a-hint').hidden = !teacher;
    renderAssignments(c);
    if (teacher) { renderRoster(c); loadFolders(); }
    $('d-tabs').hidden = false;
    $('tab-progress').hidden = !teacher; // students get Overview and Exams
    setTab(tab === 'exams' || tab === 'marks' || (teacher && tab === 'progress') ? tab : 'overview', examId);
  }

  // ---- Tabs on a class: Overview (assignments, roster), Exams, and for the teacher Progress ----
  let tab = 'overview';
  function setTab(name, examId) {
    tab = name;
    for (const b of document.querySelectorAll('#d-tabs .tab')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    for (const p of document.querySelectorAll('#detail [data-pane]')) p.classList.toggle('pane-off', p.dataset.pane !== name);
    if (name === 'progress') loadProgress(false);
    if (name === 'exams') window.CCExams.open(current, isTeacher, examId); else window.CCExams.close();
    if (name === 'marks') window.CCMarks.open(current, isTeacher);
    searchSoon();
  }
  for (const b of document.querySelectorAll('#d-tabs .tab')) {
    b.addEventListener('click', () => { window.location.hash = b.dataset.tab === 'overview' ? `#class=${current}` : `#class=${current}&tab=${b.dataset.tab}`; });
  }

  // ---- Progress: saved work in cc-studio next to activity in each student's GitHub repository ----
  const STATUS = { none: ['—', 'p-none'], started: ['Started', 'p-started'], edited: ['Edited', 'p-edited'] };
  const GH_NOTE = {
    'not-connected': 'Not connected', 'no-repo': 'No repo linked', empty: 'No commits yet', missing: 'Repo not found',
    reconnect: 'Needs to reconnect', unavailable: 'GitHub is off on this server', error: 'Could not read GitHub',
  };

  function githubProgress(g) {
    if (g.state !== 'ok') {
      const note = el('span', { className: 'meta', textContent: GH_NOTE[g.state] || '—' });
      return g.login && g.repo ? el('span', null, repoLink(g), el('br'), note) : note;
    }
    return el('span', null, repoLink(g), el('br'),
      el('span', { className: 'gh-n', textContent: `${g.commits}${g.more ? '+' : ''} commit${g.commits === 1 ? '' : 's'}` }),
      el('span', { className: 'meta', textContent: ` · ${g.last7} in 7 days · last ${fmtDate(g.lastCommitAt)}` }));
  }
  const repoLink = (g) => el('a', { className: 'repo', href: `https://github.com/${encodeURIComponent(g.login)}/${encodeURIComponent(g.repo)}`, target: '_blank', rel: 'noopener noreferrer', textContent: `${g.login}/${g.repo}` });

  function tile(label, value, sub) {
    return el('div', { className: 'tile' }, el('div', { className: 'tile-v', textContent: value }), el('div', { className: 'tile-l', textContent: label }), sub ? el('div', { className: 'meta', textContent: sub }) : null);
  }

  function renderProgress(data) {
    const { assignments, students } = data;
    $('p-empty').hidden = students.length > 0;
    $('p-table').hidden = students.length === 0;
    $('p-tiles').hidden = students.length === 0;
    if (students.length === 0) return;

    const total = assignments.length;
    const edited = students.reduce((n, s) => n + s.studio.edited, 0);
    const avg = total ? Math.round((edited / (total * students.length)) * 100) : 0;
    const connected = students.filter((s) => s.github.state !== 'not-connected').length;
    const active = students.filter((s) => s.github.state === 'ok' && s.github.last7 > 0).length;
    $('p-tiles').replaceChildren(
      tile('Students', String(students.length)),
      tile('Average work edited', total ? `${avg}%` : '—', total ? `${total} assignment${total === 1 ? '' : 's'}` : 'No assignments yet'),
      tile('GitHub connected', `${connected}/${students.length}`),
      tile('Committed in 7 days', `${active}/${students.length}`));

    $('p-head').replaceChildren(el('tr', null,
      el('th', { textContent: 'Student' }), el('th', { textContent: 'cc-studio' }),
      ...assignments.map((a) => el('th', { className: 'a-col', title: a.title, textContent: a.title })),
      el('th', { textContent: 'Last saved' }), el('th', { textContent: 'GitHub' })));

    const body = $('p-body');
    body.replaceChildren();
    for (const s of students) {
      const pct = total ? Math.round((s.studio.edited / total) * 100) : 0;
      const bar = el('div', { className: 'bar', title: `${s.studio.edited} of ${total} edited, ${s.studio.started} started` }, el('div', { className: 'bar-fill' }));
      bar.firstChild.style.width = `${pct}%`;
      const contact = s.fullName ? (s.username || s.email) : (s.username ? s.email : null);
      const tr = el('tr', null,
        el('td', { className: 'user' }, el('span', { className: 'uname' }, who(s), s.studentId ? el('span', { className: 'sid', textContent: s.studentId }) : null),
          contact ? el('span', { className: 'ucontact', textContent: contact }) : null),
        el('td', { className: 'p-total' }, bar, el('span', { className: 'meta', textContent: total ? `${s.studio.edited}/${total} edited` : 'No assignments' })));
      for (const [i, a] of assignments.entries()) {
        const it = s.studio.items[i];
        const [label, cls] = STATUS[it.status];
        const cell = el('td', { className: 'a-cell' }, el('span', { className: `pill ${cls}`, textContent: label }));
        if (s.github.onGithub.includes(a.folder)) cell.append(el('span', { className: 'pill p-gh', title: 'This folder is in their GitHub repository', textContent: 'GitHub' }));
        tr.append(cell);
      }
      tr.append(el('td', { textContent: fmtDateTime(s.savedAt) }), el('td', { className: 'gh' }, githubProgress(s.github)));
      body.append(tr);
    }
  }

  async function loadProgress(refresh) {
    msg('p-msg', '');
    $('p-loading').hidden = false;
    $('p-refresh').disabled = true;
    const id = current;
    const r = await call('GET', `/classes/${id}/progress${refresh ? '?refresh=1' : ''}`);
    if (id !== current) return; // moved to another class while waiting
    $('p-loading').hidden = true;
    $('p-refresh').disabled = false;
    if (!r.ok) return msg('p-msg', errText(r, 'Could not load progress.'), 'err');
    renderProgress(r.json);
  }
  $('p-refresh').addEventListener('click', () => loadProgress(true));

  function renderAssignments(c) {
    const ul = $('a-list');
    ul.replaceChildren();
    $('a-empty').hidden = c.assignments.length > 0;
    $('a-empty').textContent = c.isTeacher ? 'Nothing here yet.' : 'Your teacher has not shared anything yet.';
    for (const a of c.assignments) {
      const shared = a.kind === 'shared';
      const meta = `${shared ? 'Shared program' : `${a.fileCount} file${a.fileCount === 1 ? '' : 's'}`} · ${fmtDate(a.createdAt)}`;
      const li = el('li', null, el('span', { className: 'title', textContent: a.title }), el('span', { className: 'meta', textContent: meta }));
      if (c.isTeacher) {
        li.append(button('Delete', 'danger small', async () => {
          if (!window.confirm(`Delete "${a.title}"? Students who already started it keep their copy.`)) return;
          const r = await call('DELETE', `/classes/${c.id}/assignments/${a.id}`);
          if (r.ok) showClass(c.id); else msg('d-msg', errText(r, 'Could not delete.'), 'err');
        }));
      } else {
        li.append(button(shared ? 'Get code' : 'Get starter code', 'primary small', () => startAssignment(c.id, a, false)));
      }
      ul.append(li);
    }
  }

  async function startAssignment(classId, a, overwrite) {
    msg('d-msg', '');
    const r = await call('POST', `/classes/${classId}/assignments/${a.id}/start`, overwrite ? { overwrite: true } : {});
    if (r.status === 409) {
      if (window.confirm(`${r.json.error}\n\nReplace it with a fresh copy?`)) startAssignment(classId, a, true);
      return;
    }
    if (!r.ok) return msg('d-msg', errText(r, 'Could not copy the starter code.'), 'err');
    $('d-msg').textContent = '';
    $('d-msg').append(`Copied into your files, in the folder "${r.json.folder}". `, el('a', { href: '/', textContent: 'Open the editor' }), '.');
    $('d-msg').className = 'msg ok';
    $('d-msg').hidden = false;
  }

  /** The student's linked repository (a link to it), or just their GitHub account, or a dash. */
  function githubCell(s) {
    if (!s.githubLogin) return el('span', { className: 'meta', textContent: 'Not connected' });
    const enc = encodeURIComponent;
    if (!s.githubRepo) return el('span', null, el('a', { href: `https://github.com/${enc(s.githubLogin)}`, target: '_blank', rel: 'noopener noreferrer', textContent: `@${s.githubLogin}` }), el('span', { className: 'meta', textContent: ' · no repo linked' }));
    return el('a', { className: 'repo', href: `https://github.com/${enc(s.githubLogin)}/${enc(s.githubRepo)}`, target: '_blank', rel: 'noopener noreferrer', title: 'Open on GitHub', textContent: `${s.githubLogin}/${s.githubRepo}` });
  }

  // ---- Activity: a 12-week strip per student on the roster; clicking it opens their 15-week grid ----
  const fmtDay = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

  function openActivity(s) {
    $('act-title').textContent = `${who(s)}: activity`;
    const holder = el('div'); // fresh each time, so a slow answer for another student lands nowhere
    holder.dataset.heatmap = String(s.id);
    holder.append(el('p', { className: 'muted', textContent: 'Loading…' }));
    $('act-body').replaceChildren(holder);
    window.CCHeatmap.load(holder).then(() => {
      if (holder.hidden) { holder.hidden = false; holder.replaceChildren(el('p', { className: 'muted', textContent: 'Could not load the activity.' })); }
    });
    $('act-dialog').showModal();
  }
  $('act-close').addEventListener('click', () => $('act-dialog').close());
  $('act-dialog').addEventListener('click', (e) => { if (e.target === $('act-dialog')) $('act-dialog').close(); }); // click outside

  async function loadStrips(c) {
    const r = await call('GET', `/activity/class/${c.id}`);
    if (!r.ok || String(current) !== String(c.id)) return;
    const { today, students } = r.json;
    for (const s of c.students) {
      const cell = document.querySelector(`#r-body td.act[data-uid="${s.id}"]`);
      if (!cell) continue;
      const a = students[s.id] || { days: [], activeDays: 0, lastActive: null };
      const note = a.lastActive ? `${a.activeDays} active ${a.activeDays === 1 ? 'day' : 'days'} · last ${a.lastActive === today ? 'today' : fmtDay(a.lastActive)}` : 'No activity yet';
      const btn = el('button', { type: 'button', className: 'act-strip', title: `${note}. Click for the last 15 weeks.`, 'aria-label': `${who(s)}: ${note}. Open the full activity grid.` },
        window.CCHeatmap.mini(a.days, today), el('span', { className: 'act-note', textContent: note }));
      btn.addEventListener('click', () => openActivity(s));
      cell.replaceChildren(btn);
    }
  }

  function actCell(s) {
    const td = el('td', { className: 'act' });
    td.dataset.uid = String(s.id);
    return td;
  }

  function renderRoster(c) {
    if (c.students.length) loadStrips(c);
    $('r-count').textContent = `(${c.students.length})`;
    $('r-empty').hidden = c.students.length > 0;
    $('r-table').hidden = c.students.length === 0;
    const body = $('r-body');
    body.replaceChildren();
    for (const s of c.students) {
      const actions = el('div', { className: 'actions-cell' },
        s.savedAt
          ? el('a', { className: 'btn small', href: `/?view=${c.id}:${s.id}`, textContent: 'View / run code' })
          : el('span', { className: 'meta', textContent: 'No files yet' }),
        button('Reset password', 'small', async () => {
          const pw = window.prompt(`New password for ${who(s)} (at least 8 characters). Tell them the new password; they will be signed out everywhere.`);
          if (pw === null) return;
          const r = await call('POST', `/classes/${c.id}/students/${s.id}/password`, { newPassword: pw });
          msg('d-msg', r.ok ? `Password changed for ${who(s)}.` : errText(r, 'Could not change the password.'), r.ok ? 'ok' : 'err');
        }),
        button('Remove', 'danger small', async () => {
          if (!window.confirm(`Remove ${who(s)} from ${c.name}? Their files are not deleted.`)) return;
          const r = await call('DELETE', `/classes/${c.id}/students/${s.id}`);
          if (r.ok) showClass(c.id); else msg('d-msg', errText(r, 'Could not remove.'), 'err');
        }));
      const contact = s.fullName ? (s.username || s.email) : (s.username ? s.email : null);
      const tr = el('tr', null,
        el('td', { className: 'user' }, el('span', { className: 'uname' }, who(s), s.studentId ? el('span', { className: 'sid', textContent: s.studentId }) : null),
          contact ? el('span', { className: 'ucontact', textContent: contact }) : null),
        actCell(s),
        el('td', { className: 'gh' }, githubCell(s)),
        el('td', { textContent: fmtDate(s.joinedAt) }),
        el('td', { textContent: fmtDateTime(s.savedAt) }),
        el('td', { textContent: String(s.fileCount || 0) }));
      tr.append(el('td', null, actions));
      body.append(tr);
    }
  }

  /** Folders of the teacher's own saved files, for the "Starter files" choice. */
  async function loadFolders() {
    const sel = $('a-folder');
    sel.replaceChildren(el('option', { value: '', textContent: 'All my saved files' }));
    const r = await call('GET', '/workspace');
    const files = r.ok && r.json.workspace ? Object.keys(r.json.workspace.files) : [];
    const folders = [...new Set(files.filter((p) => p.includes('/')).map((p) => p.split('/')[0]))].sort();
    for (const f of folders) sel.append(el('option', { value: f, textContent: `Folder: ${f}/` }));
    if (folders.length) sel.value = folders[0];
  }

  $('a-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    msg('d-msg', '');
    const r = await call('POST', `/classes/${current}/assignments`, { title: $('a-title').value, folder: $('a-folder').value });
    if (!r.ok) return msg('d-msg', errText(r, 'Could not add the assignment.'), 'err');
    $('a-title').value = '';
    showClass(current);
  });

  $('d-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('d-code').textContent); msg('d-msg', 'Code copied.', 'ok'); } catch { msg('d-msg', 'Select the code and copy it.', 'err'); }
  });
  $('d-delete').addEventListener('click', async () => {
    if (!window.confirm('Delete this class, its assignments and its roster? Students keep their own files. This cannot be undone.')) return;
    const r = await call('DELETE', `/classes/${current}`);
    if (r.ok) window.location.hash = ''; else msg('d-msg', errText(r, 'Could not delete.'), 'err');
  });
  $('d-leave').addEventListener('click', async () => {
    if (!window.confirm('Leave this class? Your own files stay as they are.')) return;
    const r = await call('DELETE', `/classes/${current}/membership`);
    if (r.ok) window.location.hash = ''; else msg('d-msg', errText(r, 'Could not leave.'), 'err');
  });

  // ---- Search: filters the rows of whatever this class shows (roster, progress, assignments, exams, exam results) ----
  // Matching is on what the row shows (name, student ID, email, GitHub repo, title), not on its buttons.
  // Every word typed must appear; case does not matter. Rows are re-filtered whenever a table is redrawn.
  const SEARCHED = '#r-body > tr, #p-body > tr, #x-r-body > tr, #m-body > tr, #a-list > li, #x-list > li, #m-mine > li';
  const STUDENT_ROWS = new Set(['r-body', 'p-body', 'x-r-body', 'm-body']);
  function rowText(node) {
    if (node.dataset.search) return node.dataset.search; // rows whose text is in inputs (Marks) say what to match
    const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
      acceptNode: (t) => (t.parentElement.closest('button, .btn') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    let text = '';
    while (walk.nextNode()) text += ` ${walk.currentNode.nodeValue}`;
    return text.toLowerCase();
  }
  function applySearch() {
    const words = $('d-search').value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    let total = 0;
    let kind = 'items';
    for (const row of document.querySelectorAll(SEARCHED)) {
      const ok = !words.length || words.every((w) => rowText(row).includes(w));
      row.hidden = !ok;
      if (row.parentElement.closest('.pane-off, [hidden]')) continue; // count only what the open tab shows
      total += 1;
      if (ok) shown += 1;
      if (STUDENT_ROWS.has(row.parentElement.id)) kind = 'students';
    }
    const note = words.length ? `${shown} of ${total} ${kind}` : '';
    // Only write when it changes: the observer below would otherwise see this text change and run again, forever.
    if ($('d-search-n').textContent !== note) $('d-search-n').textContent = note;
  }
  let searchFrame = 0;
  const searchSoon = () => { cancelAnimationFrame(searchFrame); searchFrame = requestAnimationFrame(applySearch); };
  $('d-search').addEventListener('input', searchSoon);
  $('d-search').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; applySearch(); } });
  // Tables are redrawn on load, refresh and every 15 s on exam results: filter the new rows too.
  new MutationObserver(searchSoon).observe($('detail'), { childList: true, subtree: true });
  // "/" jumps to the search box, as on many sites (not while typing somewhere else).
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || $('detail').hidden || e.target.closest('input, textarea, select, [contenteditable]')) return;
    e.preventDefault();
    $('d-search').focus();
  });

  // ---- Routing by hash: "" is the list, "#class=ID" is one class, "&tab=progress" or "&tab=exams" a tab of it, "&exam=ID" an exam's results ----
  function route() {
    const m = /^#class=(\d+)(?:&tab=(progress|exams|marks))?(?:&exam=(\d+))?$/.exec(window.location.hash);
    if (!m) return showList();
    if (m[1] === current && !$('detail').hidden && !$('d-tabs').hidden) return setTab(m[2] === 'progress' && !isTeacher ? 'overview' : (m[2] || 'overview'), m[3]); // same class: just switch tab
    tab = m[2] || 'overview';
    return showClass(m[1], tab, m[3]);
  }
  window.addEventListener('hashchange', route);

  (async function init() {
    let me;
    try { me = await call('GET', '/me'); } catch { me = null; }
    $('loading').hidden = true;
    if (!me || !me.ok || !me.json.user) { $('signed-out').hidden = false; return; }
    route();
  })();
})();
