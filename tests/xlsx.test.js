'use strict';

// Tests for the Excel writer (public/xlsx.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { build, parts } = require('../public/xlsx.js');

const file = (name, rows, path) => parts(name, rows).find(([p]) => p === path)[1];

test('text stays text, numbers stay numbers, empty cells are left out', () => {
  const xml = file('Marks', [['Student', 'Total'], ['=HYPERLINK("x")', 7.5], ['<A & B>\u0007', null], ['রহিম', 0]], 'xl/worksheets/sheet1.xml');
  assert.doesNotMatch(xml, /<f>/, 'no formulas');
  assert.match(xml, /<c r="A2" t="inlineStr"><is><t xml:space="preserve">=HYPERLINK\(&quot;x&quot;\)<\/t>/);
  assert.match(xml, /<c r="B2"><v>7\.5<\/v><\/c>/);
  assert.match(xml, /&lt;A &amp; B&gt;<\/t>/);
  assert.match(xml, /রহিম/);
  assert.doesNotMatch(xml, /r="B3"/);
  assert.match(xml, /<c r="B4"><v>0<\/v><\/c>/, 'a zero is a mark, not an empty cell');
  assert.match(file('Marks', [Array(28).fill(1)], 'xl/worksheets/sheet1.xml'), /r="AB1"/);
});

test('the sheet name is one Excel accepts, and the file is a zip', () => {
  assert.match(file("Mid: [loops] / arrays? and a very long title indeed", [['a']], 'xl/workbook.xml'), /<sheet name="Mid   loops    arrays  and a ve"/);
  const bytes = build('Marks', [['a']]);
  assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 3, 4]);
  assert.deepEqual([...bytes.slice(-22, -18)], [0x50, 0x4b, 5, 6]);
});
