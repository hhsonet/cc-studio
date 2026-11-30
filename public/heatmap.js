'use strict';

// The contributions grid (like GitHub's): one square per day for the last 15 weeks (the server decides), darker for busier days.
// Put <div data-heatmap></div> in a page (inside a .card); this script fills it from /api/activity and hides the card
// when nobody is logged in. What counts is explained in lib/activity.js.
(function () {
  const WHAT = [
    ['runs', 'compile', 'compiles'],
    ['edits', 'editing session', 'editing sessions'],
    ['pushes', 'GitHub push', 'GitHub pushes'],
    ['submits', 'exam submission', 'exam submissions'],
    ['starts', 'assignment started', 'assignments started'],
  ];
  const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;

  function el(tag, props, ...kids) {
    const node = document.createElement(tag);
    Object.assign(node, props || {});
    for (const k of kids) if (k != null) node.append(k);
    return node;
  }
  const parse = (day) => new Date(`${day}T00:00:00Z`);
  const iso = (d) => d.toISOString().slice(0, 10);
  const addDays = (d, k) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + k); return x; };
  const longDate = (d) => d.toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const monthName = (d) => d.toLocaleDateString(undefined, { timeZone: 'UTC', month: 'short' });

  /** What a day's square says: "5 contributions on Mon, 30 Nov 2026: 3 compiles, 2 editing sessions". */
  function describe(d, row) {
    if (!row) return `No contributions on ${longDate(d)}`;
    const parts = WHAT.filter(([k]) => row[k] > 0).map(([k, one, many]) => n(row[k], one, many));
    return `${n(row.count, 'contribution', 'contributions')} on ${longDate(d)}: ${parts.join(', ')}`;
  }

  function render(holder, data) {
    const byDay = new Map(data.days.map((r) => [r.day, r]));
    const max = data.days.reduce((m, r) => Math.max(m, r.count), 0);
    const level = (c) => (!c ? 0 : Math.min(4, Math.max(1, Math.ceil((c / max) * 4))));

    const today = parse(data.today);
    const from = parse(data.from); // the first day shown (the server's window: the last 15 weeks, from a Sunday)
    const first = addDays(from, -from.getUTCDay()); // the Sunday of that week
    const cols = Math.floor((today - first) / (7 * 864e5)) + 1;
    const detail = el('p', { className: 'hm-detail', textContent: 'Point at a square to see that day.' });
    const grid = el('div', { className: 'hm-grid', role: 'grid' });
    const months = el('div', { className: 'hm-months' });
    grid.style.gridTemplateColumns = `repeat(${cols}, 11px)`;
    months.style.gridTemplateColumns = `repeat(${cols}, 11px)`;
    let lastMonth = -1;
    let lastLabel = null;
    for (let col = 0; col < cols; col++) {
      const weekStart = addDays(first, col * 7);
      const shown = weekStart < from ? from : weekStart; // the first column starts part way through the week
      const m = shown.getUTCMonth();
      if (m !== lastMonth) {
        // Two labels too close together: keep the later one (the month that has most of its weeks here).
        if (lastLabel && col - Number(lastLabel.style.gridColumn) + 1 < 3) lastLabel.remove();
        lastLabel = el('span', { textContent: monthName(shown) });
        lastLabel.style.gridColumn = String(col + 1);
        months.append(lastLabel);
        lastMonth = m;
      }
      for (let dow = 0; dow < 7; dow++) {
        const d = addDays(weekStart, dow);
        const cell = el('span', { className: 'hm-cell' });
        cell.style.gridColumn = String(col + 1);
        cell.style.gridRow = String(dow + 1);
        if (d > today || d < from) { cell.classList.add('hm-future'); grid.append(cell); continue; }
        const row = byDay.get(iso(d));
        const text = describe(d, row);
        cell.dataset.level = String(level(row ? row.count : 0));
        cell.title = text;
        cell.tabIndex = -1;
        cell.setAttribute('aria-label', text);
        const show = () => { detail.textContent = text; };
        cell.addEventListener('mouseenter', show);
        cell.addEventListener('focus', show);
        cell.addEventListener('click', show); // phones have no hover
        grid.append(cell);
      }
    }

    const days = el('div', { className: 'hm-days' }, ...['', 'Mon', '', 'Wed', '', 'Fri', ''].map((t) => el('span', { textContent: t })));
    const scroller = el('div', { className: 'hm-scroll' }, el('div', { className: 'hm-body' }, el('span'), months, days, grid));
    const legend = el('div', { className: 'hm-legend' }, 'Less', ...[0, 1, 2, 3, 4].map((l) => { const s = el('span', { className: 'hm-cell' }); s.dataset.level = String(l); return s; }), 'More');

    const { current, longest } = data.streak;
    const stat = (value, label) => el('div', { className: 'hm-stat' }, el('b', { textContent: value }), el('span', { textContent: label }));
    holder.replaceChildren(
      el('h2', { className: 'hm-title', textContent: `${n(data.total, 'contribution', 'contributions')} in the last ${data.weeks || 15} weeks` }),
      el('div', { className: 'hm-box' }, scroller, el('div', { className: 'hm-foot' }, detail, legend)),
      el('div', { className: 'hm-stats' },
        stat(n(current, 'day', 'days'), 'current streak'),
        stat(n(longest, 'day', 'days'), 'longest streak'),
        stat(String(data.activeDays), 'active days'),
        ...WHAT.map(([k, , many]) => stat(String(data.totals[k]), many))),
      el('p', { className: 'hm-note', textContent: 'A contribution is a compile, a stretch of editing (at most one per 10 minutes), a GitHub push, an exam submission or an assignment started. Days follow Bangladesh time.' }));
    scroller.scrollLeft = scroller.scrollWidth; // on a narrow screen, show the latest weeks
  }

  async function load(holder) {
    let res;
    try { res = await fetch(`/api/activity${holder.dataset.heatmap ? `/${encodeURIComponent(holder.dataset.heatmap)}` : ''}`, { credentials: 'same-origin' }); } catch { res = null; }
    const card = holder.closest('.card') || holder;
    if (!res || !res.ok) { card.hidden = true; return; }
    render(holder, await res.json());
    card.hidden = false;
  }

  /**
   * The small version for a roster row: the last `weeks` weeks ending today, one square per day. Levels use fixed
   * steps (not this person's busiest day), so rows can be compared: 1-2, 3-5, 6-10, 11 or more a day.
   */
  function mini(days, todayStr, weeks = 12) {
    const byDay = new Map(days.map((r) => [r.day, r.count]));
    const level = (c) => (!c ? 0 : c <= 2 ? 1 : c <= 5 ? 2 : c <= 10 ? 3 : 4);
    const today = parse(todayStr);
    const first = addDays(today, -((weeks - 1) * 7) - today.getUTCDay());
    const grid = el('span', { className: 'hm-mini' });
    grid.style.gridTemplateColumns = `repeat(${weeks}, 7px)`;
    for (let col = 0; col < weeks; col++) {
      for (let dow = 0; dow < 7; dow++) {
        const d = addDays(first, col * 7 + dow);
        const cell = el('span', { className: 'hm-cell' });
        cell.style.gridColumn = String(col + 1);
        cell.style.gridRow = String(dow + 1);
        if (d > today) cell.classList.add('hm-future');
        else cell.dataset.level = String(level(byDay.get(iso(d)) || 0));
        grid.append(cell);
      }
    }
    return grid;
  }

  for (const holder of document.querySelectorAll('[data-heatmap]')) load(holder);
  window.CCHeatmap = { render, load, mini };
})();
