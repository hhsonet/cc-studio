'use strict';

/*
 * A small Excel (.xlsx) writer: one sheet with a bold, frozen header row. Text goes in as text, so a name or an answer
 * that starts with "=" is never run as a formula. Numbers stay numbers; null and '' are empty cells.
 * No library: an .xlsx is a zip of a few XML files, stored here without compression.
 */
(function (root) {
  const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = 'http://schemas.openxmlformats.org';

  /** Text safe inside XML: the few characters XML cannot hold at all are dropped. */
  const esc = (s) => String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const column = (i) => (i < 26 ? '' : column(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));

  function sheet(rows) {
    const widths = [];
    const body = rows.map((row, r) => {
      const cells = row.map((v, c) => {
        if (v === null || v === undefined || v === '') return '';
        widths[c] = Math.min(40, Math.max(widths[c] || 8, String(v).length + 2));
        const at = `r="${column(c)}${r + 1}"${r === 0 ? ' s="1"' : ''}`;
        if (typeof v === 'number' && Number.isFinite(v)) return `<c ${at}><v>${v}</v></c>`;
        return `<c ${at} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
      }).join('');
      return `<row r="${r + 1}">${cells}</row>`;
    }).join('');
    const count = Math.max(1, ...rows.map((r) => r.length));
    const cols = Array.from({ length: count }, (_, i) => `<col min="${i + 1}" max="${i + 1}" width="${widths[i] || 8}" customWidth="1"/>`).join('');
    return `${XML}<worksheet xmlns="${NS}/spreadsheetml/2006/main">`
      + '<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>'
      + `<cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`;
  }

  function parts(name, rows) {
    const title = String(name).replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Sheet1';
    const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
    const rel = `${NS}/officeDocument/2006/relationships`;
    const relations = (list) => `${XML}<Relationships xmlns="${NS}/package/2006/relationships">${list.map(([kind, target], i) => `<Relationship Id="rId${i + 1}" Type="${rel}/${kind}" Target="${target}"/>`).join('')}</Relationships>`;
    return [
      ['[Content_Types].xml', `${XML}<Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
        + `<Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/></Types>`],
      ['_rels/.rels', relations([['officeDocument', 'xl/workbook.xml']])],
      ['xl/workbook.xml', `${XML}<workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets><sheet name="${esc(title)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ['xl/_rels/workbook.xml.rels', relations([['worksheet', 'worksheets/sheet1.xml'], ['styles', 'styles.xml']])],
      ['xl/styles.xml', `${XML}<styleSheet xmlns="${NS}/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>`
        + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders>'
        + '<cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf xfId="0"/><xf xfId="0" fontId="1" applyFont="1"/></cellXfs></styleSheet>'],
      ['xl/worksheets/sheet1.xml', sheet(rows)],
    ];
  }

  const CRC = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (bytes) => (bytes.reduce((c, b) => CRC[(c ^ b) & 255] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;

  /** A zip of [name, text] files, uncompressed. */
  function zip(files) {
    const enc = new TextEncoder();
    const out = [];
    const index = [];
    let offset = 0;
    const record = (size, fields) => {
      const b = new Uint8Array(size);
      const view = new DataView(b.buffer);
      let at = 0;
      for (const [bytes, v] of fields) {
        if (bytes === 2) view.setUint16(at, v, true); else view.setUint32(at, v, true);
        at += bytes;
      }
      return b;
    };
    for (const [name, text] of files) {
      const n = enc.encode(name);
      const data = enc.encode(text);
      // version, flags (UTF-8 names), method (stored), time, date (1 January 1980), crc, sizes, name length, extra length
      const common = [[2, 20], [2, 0x0800], [2, 0], [2, 0], [2, 0x21], [4, crc32(data)], [4, data.length], [4, data.length], [2, n.length], [2, 0]];
      out.push(record(30, [[4, 0x04034b50], ...common]), n, data);
      index.push(record(46, [[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), n);
      offset += 30 + n.length + data.length;
    }
    const size = index.reduce((s, b) => s + b.length, 0);
    out.push(...index, record(22, [[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0]]));
    const all = new Uint8Array(out.reduce((s, b) => s + b.length, 0));
    let at = 0;
    for (const b of out) { all.set(b, at); at += b.length; }
    return all;
  }

  const api = { build: (name, rows) => zip(parts(name, rows)), parts };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Xlsx = api;
}(this));
