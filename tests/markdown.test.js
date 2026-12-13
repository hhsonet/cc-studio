'use strict';

// Tests for the question-text Markdown (public/markdown.js). parse() is pure, so no browser is needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('../public/markdown.js');

const html = (n) => (typeof n === 'string'
  ? n.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  : `<${n.tag}${Object.entries(n.attrs).map(([k, v]) => ` ${k}="${v}"`).join('')}>${n.children.map(html).join('')}</${n.tag}>`);
const md = (s) => parse(s).map(html).join('');
const link = (url, label) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;

test('the usual Markdown', () => {
  assert.equal(md('# Title\n\n**bold**, *italic*, _also_ and `a[i] | b`'),
    '<h4>Title</h4><p><strong>bold</strong>, <em>italic</em>, <em>also</em> and <code>a[i] | b</code></p>');
  assert.equal(md('Rules:\n- one\n- two\n  - inner\n\n3. c\n4. d'),
    '<p>Rules:</p><ul><li>one</li><li>two<ul><li>inner</li></ul></li></ul><ol start="3"><li>c</li><li>d</li></ol>');
  assert.equal(md('```c\n#include <stdio.h>\n\n  int x;\n```\nafter'),
    '<pre><code>#include &lt;stdio.h&gt;\n\n  int x;</code></pre><p>after</p>');
  assert.equal(md('| n | sum |\n|---|----:|\n| 2 | `a|b` |'),
    '<div class="md-table"><table><thead><tr><th>n</th><th class="md-r">sum</th></tr></thead><tbody><tr><td>2</td><td class="md-r"><code>a|b</code></td></tr></tbody></table></div>');
  assert.equal(md('> note\n\n---\n[docs](https://example.com/a_(b))'),
    `<blockquote><p>note</p></blockquote><hr></hr><p>${link('https://example.com/a_(b)', 'docs')}</p>`);
});

test('plain text written before Markdown reads the same', () => {
  const lines = 'Print the labels exactly:\nEnter spice: \nTotal spice: ';
  assert.equal(md(lines), '<p>Print the labels exactly:\nEnter spice:\nTotal spice:</p>');
  assert.equal(md('1.\tTake n.\n2.\tShow it.'), '<ol><li>Take n.</li><li>Show it.</li></ol>');
  for (const s of ['a * b * c and 2*3*4', 'int **p, char **argv', 'int *p, *q;', 'my_var_name and __LINE__', 'print "\\n" (1 <= n <= 100)', 'a ~ b ~~ c']) {
    assert.equal(md(s), html({ tag: 'p', attrs: {}, children: [s] }), s);
  }
});

test('star patterns are not turned into bullets, bold or rules', () => {
  const art = '*\n**\n***\n* * *\n*****';
  assert.equal(md(art), `<p>${art}</p>`);
  assert.equal(md('    *\n   ***'), '<pre><code>*</code></pre><p>   ***</p>');
});

test('nothing typed becomes HTML or a script address', () => {
  assert.equal(md('<script>alert(1)</script> <img src=x onerror=y>'),
    '<p>&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=y&gt;</p>');
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', '/api/logout']) {
    assert.ok(!md(`[x](${url})`).includes('<a'), url);
  }
  assert.equal(md('![tree](https://example.com/t.png)'), `<p>${link('https://example.com/t.png', 'Image: tree')}</p>`);
});

test('very deep or unfinished input is handled quickly', () => {
  const started = Date.now();
  for (const s of ['>'.repeat(8000), '['.repeat(8000), '*a '.repeat(2700), '`'.repeat(8000), '- '.repeat(4000) + 'x', '```\nnever closed']) parse(s);
  assert.ok(Date.now() - started < 4000);
});
