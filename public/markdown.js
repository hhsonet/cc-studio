'use strict';

/*
 * Markdown for exam question text. It builds DOM nodes and never assigns HTML, so anything that looks like a tag
 * (<stdio.h>, <script>) is shown as the characters typed.
 *
 * Questions are written by people who teach C, so it differs from standard Markdown where that would mangle them:
 *  - a line break stays a line break, and spacing inside a line is kept (see markdown.css);
 *  - *, _ and ** only format when they hug the words, so a * b, char **argv and my_var_name stay as typed;
 *  - a line made only of * # + and spaces (a star pattern) is plain text;
 *  - images are offered as links: the site's security policy does not load pictures from elsewhere.
 */
(function () {
  const MAX_DEPTH = 8;
  const ART = /^[ \t*#+]*$/; // part of a printed pattern, never a list, heading or emphasis
  const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^`]*)$/;
  const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
  const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const QUOTE = /^ {0,3}>[ \t]?/;
  const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+)(?=\S)/;
  const DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
  const SAFE_URL = /^(?:https?:\/\/|mailto:)[^\s]+$/i;
  const WORD = /[\p{L}\p{N}_]/u;

  const node = (tag, children, attrs) => ({ tag, attrs: attrs || {}, children });
  const indentOf = (line) => line.length - line.replace(/^ +/, '').length;

  // ---- Inside a line ----

  /** The end of the code span opening at i: [index after it, its text], or null when it is never closed. */
  function codeSpan(s, i) {
    let n = 1;
    while (s[i + n] === '`') n++;
    for (let j = s.indexOf('`', i + n); j !== -1; j = s.indexOf('`', j)) {
      let m = 1;
      while (s[j + m] === '`') m++;
      if (m === n) {
        let text = s.slice(i + n, j).replace(/\n/g, ' ');
        if (text.length > 2 && text.startsWith(' ') && text.endsWith(' ')) text = text.slice(1, -1);
        return [j + n, text];
      }
      j += m;
    }
    return null;
  }

  /** [label](address) starting at the "[": [index after it, label, address], or null. */
  function linkAt(s, i) {
    let depth = 0;
    let j = i;
    for (; j < s.length; j++) {
      if (s[j] === '\\') j++;
      else if (s[j] === '[') depth++;
      else if (s[j] === ']' && --depth === 0) break;
    }
    if (s[j + 1] !== '(') return null;
    let open = 0;
    for (let k = j + 1; k < s.length && s[k] !== '\n'; k++) {
      if (s[k] === '(') open++;
      else if (s[k] === ')' && --open === 0) {
        const url = s.slice(j + 2, k).trim();
        return SAFE_URL.test(url) ? [k + 1, s.slice(i + 1, j), url] : null;
      }
    }
    return null;
  }

  const anchor = (url, children) => node('a', children, { href: url, target: '_blank', rel: 'noopener noreferrer' });

  /** Where the emphasis opened by `mark` at i closes, or -1. */
  function closer(s, i, mark) {
    const c = mark[0];
    const loose = mark === '**' || mark === '~~';
    const before = s[i - 1] || '';
    const first = s[i + mark.length] || '';
    if (!first || /\s/.test(first) || first === c || before === c) return -1;
    if (!loose && WORD.test(before)) return -1;
    for (let j = i + mark.length; j < s.length; j++) {
      if (s[j] === '\\') { j++; continue; }
      if (s[j] === '`') { const span = codeSpan(s, j); if (span) j = span[0] - 1; else while (s[j + 1] === '`') j++; continue; }
      if (s[j] === '\n' && s[j + 1] === '\n') return -1;
      if (!s.startsWith(mark, j) || /\s/.test(s[j - 1]) || s[j - 1] === c || s[j + mark.length] === c) continue;
      if (!loose && WORD.test(s[j + mark.length] || '')) continue;
      return j;
    }
    return -1;
  }

  function inline(s, depth) {
    if (depth > MAX_DEPTH) return [s];
    const out = [];
    let text = '';
    const push = (n) => { if (text) out.push(text); text = ''; out.push(n); };
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (i === 0 || s[i - 1] === '\n') {
        const end = s.indexOf('\n', i);
        const line = s.slice(i, end === -1 ? s.length : end);
        if (line && ART.test(line)) { text += line; i += line.length; continue; }
      }
      if (c === '\\' && /[!-/:-@[-`{-~]/.test(s[i + 1] || '')) { text += s[i + 1]; i += 2; continue; }
      if (c === '`') {
        const span = codeSpan(s, i);
        if (span) { push(node('code', [span[1]])); i = span[0]; continue; }
        while (s[i] === '`') { text += '`'; i++; }
        continue;
      }
      if (c === '[' || (c === '!' && s[i + 1] === '[')) {
        const image = c === '!';
        const link = linkAt(s, image ? i + 1 : i);
        if (link) {
          const [end, label, url] = link;
          push(anchor(url, image ? [`Image: ${label || url}`] : inline(label, depth + 1)));
          i = end;
          continue;
        }
      }
      if (c === '*' || c === '_' || c === '~') {
        const mark = c !== '_' && s[i + 1] === c ? c + c : c;
        if (mark !== '~') {
          const j = closer(s, i, mark);
          if (j !== -1) {
            const tag = mark === '**' ? 'strong' : mark === '~~' ? 'del' : 'em';
            push(node(tag, inline(s.slice(i + mark.length, j), depth + 1)));
            i = j + mark.length;
            continue;
          }
        }
        while (s[i] === c) { text += c; i++; } // the whole run stays as typed
        continue;
      }
      text += c;
      i++;
    }
    if (text) out.push(text);
    return out;
  }

  // ---- Blocks ----

  /** The cells of a table row; a | inside `code` or written \| does not split. */
  function cells(line) {
    const s = line.trim().replace(/^\|/, '');
    const out = [];
    let cell = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && s[i + 1] === '|') { cell += '|'; i++; }
      else if (s[i] === '`') {
        const span = codeSpan(s, i);
        const end = span ? span[0] : i + 1;
        cell += s.slice(i, end);
        i = end - 1;
      } else if (s[i] === '|') { out.push(cell.trim()); cell = ''; }
      else cell += s[i];
    }
    if (cell.trim()) out.push(cell.trim());
    return out;
  }

  const isTable = (lines, i) => lines[i].includes('|') && i + 1 < lines.length
    && lines[i + 1].includes('|') && lines[i + 1].includes('-') && DELIMITER.test(lines[i + 1]);

  const listItem = (line) => (ART.test(line) || RULE.test(line) ? null : ITEM.exec(line));

  /** Whether this line ends the paragraph above it. */
  function interrupts(lines, i) {
    const line = lines[i];
    if (ART.test(line)) return false;
    const item = listItem(line);
    // A numbered list may only start at 1 here, so that a sentence wrapped before "1984." stays a sentence.
    if (item && (!/\d/.test(item[2]) || parseInt(item[2], 10) === 1)) return true;
    return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || isTable(lines, i);
  }

  function list(lines, i, depth) {
    const first = listItem(lines[i]);
    const ordered = /\d/.test(first[2]);
    const items = [];
    while (i < lines.length) {
      const m = listItem(lines[i]);
      if (!m || /\d/.test(m[2]) !== ordered || m[1].length > first[1].length + 1) break;
      const width = m[1].length + m[2].length + 1; // how far a line must be indented to belong to this item
      const body = [lines[i].slice(m[0].length)];
      for (i++; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) {
          let k = i + 1;
          while (k < lines.length && !lines[k].trim()) k++;
          if (k >= lines.length || indentOf(lines[k]) < width) break;
          body.push('');
        } else if (indentOf(line) >= width) body.push(line.slice(Math.min(indentOf(line), m[0].length)));
        else break;
      }
      const inner = blocks(body, depth + 1);
      // A one-paragraph item is just its text.
      items.push(node('li', inner.length && inner[0].tag === 'p' && inner.filter((b) => b.tag === 'p').length === 1
        ? [...inner[0].children, ...inner.slice(1)] : inner));
      let k = i;
      while (k < lines.length && !lines[k].trim()) k++;
      if (k < lines.length && listItem(lines[k])) i = k;
    }
    const start = ordered ? parseInt(first[2], 10) : 1;
    return [node(ordered ? 'ol' : 'ul', items, start !== 1 ? { start: String(start) } : {}), i];
  }

  function blocks(lines, depth) {
    const out = [];
    if (depth > MAX_DEPTH) return [node('p', [lines.join('\n')])];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if (!line.trim()) { i++; continue; }
      if ((m = FENCE.exec(line))) {
        const [, indent, fence] = m;
        const close = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
        const code = [];
        for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i].slice(Math.min(indent.length, indentOf(lines[i]))));
        i++;
        out.push(node('pre', [node('code', [code.join('\n')])]));
      } else if (/^ {4}/.test(line)) {
        const code = [];
        for (; i < lines.length && (/^ {4}/.test(lines[i]) || !lines[i].trim()); i++) code.push(lines[i].slice(4));
        while (code.length && !code[code.length - 1].trim()) code.pop();
        out.push(node('pre', [node('code', [code.join('\n')])]));
      } else if (!ART.test(line) && (m = HEADING.exec(line))) {
        // h3 is the question's own title, so headings inside the text start below it.
        out.push(node(`h${Math.min(3 + m[1].length, 6)}`, inline(m[2], 0)));
        i++;
      } else if (RULE.test(line)) {
        out.push(node('hr', []));
        i++;
      } else if (QUOTE.test(line)) {
        const quoted = [];
        for (; i < lines.length && QUOTE.test(lines[i]); i++) quoted.push(lines[i].replace(QUOTE, ''));
        out.push(node('blockquote', blocks(quoted, depth + 1)));
      } else if (isTable(lines, i)) {
        const align = cells(lines[i + 1]).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'md-c' : 'md-r') : ''));
        const row = (tag, values) => node('tr', align.map((a, k) => node(tag, inline(values[k] || '', 0), a ? { class: a } : {})));
        const head = node('thead', [row('th', cells(lines[i]))]);
        const body = [];
        for (i += 2; i < lines.length && lines[i].includes('|'); i++) body.push(row('td', cells(lines[i])));
        out.push(node('div', [node('table', [head, node('tbody', body)])], { class: 'md-table' }));
      } else if (listItem(line)) {
        const [tree, next] = list(lines, i, depth);
        out.push(tree);
        i = next;
      } else {
        const para = [line];
        for (i++; i < lines.length && lines[i].trim() && !interrupts(lines, i); i++) para.push(lines[i]);
        out.push(node('p', inline(para.join('\n').replace(/[ \t]+$/gm, ''), 0)));
      }
    }
    return out;
  }

  const parse = (source) => blocks(String(source || '').replace(/\r\n?/g, '\n').replace(/^\t+/gm, (t) => '    '.repeat(t.length)).split('\n'), 0);

  function toDom(n) {
    if (typeof n === 'string') return document.createTextNode(n);
    const e = document.createElement(n.tag);
    for (const [k, v] of Object.entries(n.attrs)) e.setAttribute(k, v);
    e.append(...n.children.map(toDom));
    return e;
  }

  /** The text as an element ready to put on the page. */
  function render(source) {
    const box = document.createElement('div');
    box.className = 'md';
    box.append(...parse(source).map(toDom));
    return box;
  }

  const api = { parse, render };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.Markdown = api;
})();
