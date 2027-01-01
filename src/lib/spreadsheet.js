// Read any uploaded spreadsheet into { headers, rows: [{ header: value }] }.
// The file's real content decides how it is read, not its name, so a CSV or an HTML export
// saved as ".xlsx" still works. Reads: Excel .xlsx (also Strict Open XML and files the main
// reader can't handle), LibreOffice/OpenOffice .ods and flat .fods, Excel 2003 XML, HTML tables,
// CSV / TSV / semicolon / pipe files in UTF-8, UTF-16 or Windows-1252, and JSON.
// Old binary Excel (.xls), .xlsb, Apple Numbers, password-protected files and non-spreadsheets
// get a clear message saying what to do.
import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { HttpError } from './auth.js';

const MAX_ROWS = 100000;
const MAX_COLS = 300;

/* ------------------------------------------------------------------ helpers */

/** Same column name twice ("Follow-up", "Follow-up") -> "Follow-up", "Follow-up 2", so no column is lost */
function uniqueHeaders(list) {
  const seen = new Map();
  return list.map((h) => {
    const base = String(h);
    if (!seen.has(base.toLowerCase())) { seen.set(base.toLowerCase(), 1); return base; }
    let n = seen.get(base.toLowerCase()) + 1;
    while (seen.has(`${base} ${n}`.toLowerCase())) n++;
    seen.set(base.toLowerCase(), n);
    seen.set(`${base} ${n}`.toLowerCase(), 1);
    return `${base} ${n}`;
  });
}

const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return XML_ENT[e.toLowerCase()] ?? m;
  });
}
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s(?:[\\w-]+:)?${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3]) : null;
};
const clean = (v) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();

/** Excel date serial -> "YYYY-MM-DD" (or with time when it has one) */
function serialToDate(n) {
  const ms = Math.round((Number(n) - 25569) * 86400000);
  if (!Number.isFinite(ms)) return String(n);
  const d = new Date(ms);
  const iso = d.toISOString();
  return d.getUTCHours() || d.getUTCMinutes() ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}
/** Number as a person would type it: no "0.30000000000000004" or "1e+21" */
function numText(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 0 });
  return String(Number(n.toPrecision(15)));
}

/**
 * Rows of cells -> headers + row objects. The header row is the first row that looks like one
 * (so a title line such as "Leads export - January" above the real headers is skipped).
 */
export function tableFromMatrix(matrix) {
  const rows = matrix.map((r) => (r || []).slice(0, MAX_COLS).map(clean));
  const filled = (r) => r.filter(Boolean).length;
  const top = rows.slice(0, 20);
  const widest = Math.max(0, ...top.map(filled));
  if (!widest) return { headers: [], rows: [] };
  // Skip title lines (a single filled cell like "Leads export - January") when the real header row has more
  let h = top.findIndex((r) => filled(r) >= Math.min(2, widest));
  if (h < 0) h = top.findIndex((r) => filled(r) > 0);
  const width = Math.max(...rows.slice(h).map((r) => r.length));
  const headers = uniqueHeaders(Array.from({ length: width }, (_, i) => rows[h][i] || `Column ${i + 1}`));
  const out = [];
  for (const r of rows.slice(h + 1)) {
    if (!filled(r)) continue;
    const obj = {};
    headers.forEach((name, i) => { obj[name] = r[i] ?? ''; });
    out.push(obj);
    if (out.length >= MAX_ROWS) break;
  }
  return { headers, rows: out };
}

/* ------------------------------------------------------------------ text files */

function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  // UTF-16 without a byte-order mark: every other byte is zero
  const probe = buf.subarray(0, 400);
  let evenZero = 0; let oddZero = 0;
  for (let i = 0; i < probe.length; i++) if (probe[i] === 0) (i % 2 ? oddZero++ : evenZero++);
  if (probe.length > 8 && oddZero > probe.length * 0.3 && evenZero < probe.length * 0.05) return new TextDecoder('utf-16le').decode(buf);
  if (probe.length > 8 && evenZero > probe.length * 0.3 && oddZero < probe.length * 0.05) return new TextDecoder('utf-16be').decode(buf);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* not UTF-8 */ }
  return new TextDecoder('windows-1252').decode(buf); // older Excel "CSV" on Windows
}

function readDelimited(text) {
  let body = text.replace(/^\uFEFF/, '');
  let delimiter = null;
  const hint = body.match(/^\s*sep=(.)\s*\r?\n/i); // Excel's "sep=;" first line
  if (hint) { delimiter = hint[1]; body = body.slice(hint[0].length); }
  if (!delimiter) {
    // The character that splits the first lines most consistently (ignoring text inside quotes)
    const lines = body.split(/\r?\n/).filter((l) => l.trim()).slice(0, 10).map((l) => l.replace(/"[^"]*"/g, ''));
    let best = ','; let bestScore = 0;
    for (const d of [',', ';', '\t', '|']) {
      const counts = lines.map((l) => l.split(d).length - 1);
      const min = Math.min(...counts);
      const score = min > 0 ? min * 10 + counts[0] : counts[0];
      if (score > bestScore) { best = d; bestScore = score; }
    }
    delimiter = best;
  }
  try {
    return parse(body, { delimiter, bom: true, skip_empty_lines: true, relax_column_count: true, relax_quotes: true, trim: true });
  } catch (err) {
    throw new HttpError(400, `Could not read the file as CSV: ${err.message}`);
  }
}

function readJson(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new HttpError(400, 'This looks like JSON but it is not valid JSON'); }
  if (!Array.isArray(data)) data = Array.isArray(data?.data) ? data.data : Array.isArray(data?.rows) ? data.rows : Array.isArray(data?.contacts) ? data.contacts : null;
  if (!data) throw new HttpError(400, 'The JSON file should hold a list of contacts, like [{"email": "..."}]');
  if (Array.isArray(data[0])) return data.map((r) => r.map((v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))));
  const keys = [...new Set(data.flatMap((o) => (o && typeof o === 'object' ? Object.keys(o) : [])))];
  return [keys, ...data.map((o) => keys.map((k) => (o?.[k] == null ? '' : typeof o[k] === 'object' ? JSON.stringify(o[k]) : String(o[k]))))];
}

/** HTML tables (many CRMs export these and call them ".xls") */
export function readHtmlTable(html) {
  const tables = [...html.matchAll(/<table\b[\s\S]*?<\/table>/gi)].map((m) => m[0]);
  const rowsOf = (t) => [...t.matchAll(/<tr\b[\s\S]*?(?=<tr\b|<\/table>)/gi)].map((m) => m[0]);
  const table = tables.sort((a, b) => rowsOf(b).length - rowsOf(a).length)[0];
  if (!table) throw new HttpError(400, 'No table found in the file');
  return rowsOf(table).map((tr) => {
    const cells = [];
    for (const m of tr.matchAll(/<(td|th)\b([^>]*)>([\s\S]*?)(?=<(?:td|th)\b|<\/tr>|$)/gi)) {
      const text = decodeEntities(m[3].replace(/<\/(td|th)>[\s\S]*$/i, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div)>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ');
      cells.push(text);
      const span = Math.min(50, Number(attr(`<x ${m[2]}>`, 'colspan')) || 1);
      for (let i = 1; i < span; i++) cells.push('');
    }
    return cells;
  });
}

/** Excel 2003 "XML Spreadsheet" */
export function readXml2003(xml) {
  const sheets = [...xml.matchAll(/<(?:\w+:)?Worksheet\b[\s\S]*?<\/(?:\w+:)?Worksheet>/g)].map((m) => m[0]);
  for (const ws of sheets.length ? sheets : [xml]) {
    const matrix = [];
    for (const rm of ws.matchAll(/<(?:\w+:)?Row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?Row>)/g)) {
      const ri = Number(attr(`<x ${rm[1]}>`, 'Index'));
      if (ri) while (matrix.length < ri - 1) matrix.push([]);
      const row = [];
      for (const cm of (rm[2] || '').matchAll(/<(?:\w+:)?Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?Cell>)/g)) {
        const ci = Number(attr(`<x ${cm[1]}>`, 'Index'));
        if (ci) while (row.length < ci - 1) row.push('');
        const data = (cm[2] || '').match(/<(?:\w+:)?Data\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?Data>/);
        let v = data ? decodeEntities(data[2].replace(/<[^>]+>/g, '')) : '';
        if (data && attr(`<x ${data[1]}>`, 'Type') === 'DateTime') v = v.replace(/T00:00:00(\.000)?$/, '').replace('T', ' ').replace(/:00(\.000)?$/, '');
        row.push(v);
        const across = Number(attr(`<x ${cm[1]}>`, 'MergeAcross')) || 0;
        for (let i = 0; i < Math.min(across, 50); i++) row.push('');
      }
      matrix.push(row);
    }
    if (matrix.some((r) => r.some((c) => clean(c)))) return matrix;
  }
  return [];
}

/** OpenDocument spreadsheet content (content.xml of .ods, or a whole flat .fods file) */
export function readOdsContent(xml) {
  const tables = [...xml.matchAll(/<table:table\b[^>]*>([\s\S]*?)<\/table:table>/g)].map((m) => m[1]);
  for (const t of tables) {
    const matrix = [];
    for (const rm of t.matchAll(/<table:table-row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:table-row>)/g)) {
      const row = [];
      for (const cm of (rm[2] || '').matchAll(/<table:(?:covered-)?table-cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:covered-)?table-cell>)/g)) {
        const a = `<x ${cm[1]}>`;
        let v = '';
        const type = attr(a, 'value-type');
        if (type === 'date') v = (attr(a, 'date-value') || '').replace(/T00:00:00$/, '').replace('T', ' ');
        else if (['float', 'percentage', 'currency'].includes(type) && attr(a, 'value') !== null && !/<text:p/.test(cm[2] || '')) v = numText(attr(a, 'value'));
        else if (type === 'boolean') v = attr(a, 'boolean-value') === 'true' ? 'TRUE' : 'FALSE';
        if (!v) {
          v = [...(cm[2] || '').matchAll(/<text:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/text:p>)/g)].map((p) => decodeEntities((p[1] || '')
            .replace(/<text:s\b[^>]*?\/>/g, (s) => ' '.repeat(Number(attr(s, 'c')) || 1))
            .replace(/<text:(tab)\b[^>]*?\/>/g, '\t').replace(/<text:line-break\b[^>]*?\/>/g, '\n')
            .replace(/<[^>]+>/g, ''))).join('\n');
        }
        // Repeated cells: LibreOffice writes "1,000 empty cells" at row ends; never expand those
        const rep = Number(attr(a, 'number-columns-repeated')) || 1;
        const n = v ? Math.min(rep, MAX_COLS) : Math.min(rep, 50);
        for (let i = 0; i < n; i++) row.push(v);
      }
      const rrep = Number(attr(`<x ${rm[1]}>`, 'number-rows-repeated')) || 1;
      const hasData = row.some((c) => clean(c));
      for (let i = 0; i < (hasData ? Math.min(rrep, 1000) : Math.min(rrep, 5)); i++) matrix.push(row);
      if (matrix.length > MAX_ROWS + 50) break;
    }
    if (matrix.some((r) => r.some((c) => clean(c)))) return matrix;
  }
  return [];
}

/* ------------------------------------------------------------------ .xlsx */

function excelCellText(c) {
  const v = c.value;
  if (v == null) return '';
  if (v instanceof Date) { const iso = v.toISOString(); return v.getUTCHours() || v.getUTCMinutes() ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10); }
  if (typeof v === 'number') return numText(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.text !== undefined) return typeof v.text === 'object' && v.text?.richText ? v.text.richText.map((r) => r.text).join('') : String(v.text);
    if (v.hyperlink) return String(v.hyperlink).replace(/^mailto:/i, '');
    if (v.result !== undefined) return v.result !== null && typeof v.result === 'object' && !(v.result instanceof Date) ? '' : excelCellText({ value: v.result });
    if (v.error) return '';
    return '';
  }
  return String(v);
}

async function readXlsxWithExcelJS(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  for (const ws of wb.worksheets) {
    const matrix = [];
    ws.eachRow({ includeEmpty: true }, (row, n) => {
      while (matrix.length < n - 1) matrix.push([]);
      const cells = [];
      row.eachCell({ includeEmpty: true }, (c, i) => { cells[i - 1] = excelCellText(c); });
      matrix.push(Array.from(cells, (x) => x ?? ''));
    });
    if (matrix.some((r) => r.some((c) => clean(c)))) return matrix;
  }
  return [];
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);
const colIndex = (ref) => { let n = 0; for (const ch of ref.replace(/\d+$/, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
const tag = (name) => new RegExp(`<(?:\\w+:)?${name}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/(?:\\w+:)?${name}>)`, 'g');
const texts = (xml) => [...(xml || '').matchAll(tag('t'))].map((m) => decodeEntities(m[2] || '')).join('');

/**
 * Our own reader for the inside of an .xlsx file. Used when the main reader can't open a file:
 * Strict Open XML, files from other tools, files with content the main reader trips over.
 */
export async function readXlsxRaw(zip) {
  const read = async (p) => { const f = zip.file(p) || zip.file(p.replace(/^\//, '')); return f ? f.async('string') : ''; };
  const wb = await read('xl/workbook.xml');
  const rels = await read('xl/_rels/workbook.xml.rels');
  const relTarget = {};
  for (const m of rels.matchAll(tag('Relationship'))) relTarget[attr(`<x ${m[1]}>`, 'Id')] = attr(`<x ${m[1]}>`, 'Target');
  const sheetPaths = [...wb.matchAll(tag('sheet'))].map((m) => {
    const a = `<x ${m[1]}>`;
    const id = a.match(/\sr:id\s*=\s*"([^"]+)"|\s(?:\w+:)?id\s*=\s*"(rId[^"]+)"/i);
    const t = relTarget[id?.[1] || id?.[2]] || '';
    return t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`;
  }).filter(Boolean);
  if (!sheetPaths.length) sheetPaths.push(...Object.keys(zip.files).filter((p) => /^xl\/worksheets\/[^/]+\.xml$/.test(p)).sort());

  const shared = [...(await read('xl/sharedStrings.xml')).matchAll(tag('si'))].map((m) => texts((m[2] || '').replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '')));
  // Which cell styles are dates, so date cells show as dates and not numbers like 46023
  const styles = await read('xl/styles.xml');
  const customFmt = {};
  for (const m of styles.matchAll(tag('numFmt'))) customFmt[Number(attr(`<x ${m[1]}>`, 'numFmtId'))] = attr(`<x ${m[1]}>`, 'formatCode') || '';
  const xfs = (styles.match(/<(?:\w+:)?cellXfs\b[\s\S]*?<\/(?:\w+:)?cellXfs>/) || [''])[0];
  const dateStyle = [...xfs.matchAll(tag('xf'))].map((m) => {
    const id = Number(attr(`<x ${m[1]}>`, 'numFmtId')) || 0;
    const code = (customFmt[id] || '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    return BUILTIN_DATE_FORMATS.has(id) || (/[dmyh]/i.test(code) && !/^[#0.,%\s]*$/.test(code));
  });

  for (const path of sheetPaths) {
    const xml = await read(path);
    const matrix = [];
    for (const rm of xml.matchAll(tag('row'))) {
      const rowNo = Number(attr(`<x ${rm[1]}>`, 'r')) || matrix.length + 1;
      while (matrix.length < rowNo - 1) matrix.push([]);
      const row = [];
      let next = 0;
      for (const cm of (rm[2] || '').matchAll(tag('c'))) {
        const a = `<x ${cm[1]}>`;
        const ref = attr(a, 'r');
        const ci = ref ? colIndex(ref) : next;
        next = ci + 1;
        if (ci >= MAX_COLS) continue;
        const type = attr(a, 't') || 'n';
        const inner = cm[2] || '';
        const raw = decodeEntities((inner.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/) || [])[1] || '');
        let v = '';
        if (type === 's') v = shared[Number(raw)] ?? '';
        else if (type === 'inlineStr') v = texts((inner.match(/<(?:\w+:)?is\b[\s\S]*?<\/(?:\w+:)?is>/) || [''])[0]);
        else if (type === 'str') v = raw;
        else if (type === 'b') v = raw === '1' ? 'TRUE' : raw ? 'FALSE' : '';
        else if (type === 'e') v = '';
        else if (type === 'd') v = raw.replace(/T00:00:00(\.\d+)?Z?$/, '').replace('T', ' ');
        else if (raw !== '') v = dateStyle[Number(attr(a, 's')) || 0] ? serialToDate(raw) : numText(raw);
        while (row.length < ci) row.push('');
        row[ci] = v;
      }
      matrix.push(row);
      if (matrix.length > MAX_ROWS + 50) break;
    }
    if (matrix.some((r) => r.some((c) => clean(c)))) return matrix;
  }
  return [];
}

/* ------------------------------------------------------------------ the entry point */

const SAVE_AS = 'Open it in Excel (or Google Sheets / LibreOffice) and save it as "Excel Workbook (.xlsx)" or "CSV UTF-8", then upload that.';

export async function readSpreadsheet(file) {
  if (!file?.buffer) throw new HttpError(400, 'Upload a CSV or Excel file');
  const buf = file.buffer;
  const name = (file.originalname || '').toLowerCase();
  if (!buf.length) throw new HttpError(400, 'The file is empty');
  let matrix;
  try {
    matrix = await readAny(buf, name);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.warn(`[import] could not read ${file.originalname}: ${err.message}`);
    throw new HttpError(400, `Could not read this file (${err.message.slice(0, 120)}). ${SAVE_AS}`);
  }
  const table = tableFromMatrix(matrix);
  if (!table.headers.length) throw new HttpError(400, 'The file has no data in it');
  return table;
}

async function readAny(buf, name) {
  const b = (i) => buf[i];
  // ZIP container: .xlsx, .ods, or something that isn't a spreadsheet
  if (b(0) === 0x50 && b(1) === 0x4b && (b(2) === 0x03 || b(2) === 0x05) && (b(3) === 0x04 || b(3) === 0x06)) {
    let zip;
    try { zip = await JSZip.loadAsync(buf); } catch { throw new HttpError(400, `The file looks damaged (it could not be unpacked). ${SAVE_AS}`); }
    const has = (p) => Object.keys(zip.files).some((f) => f === p || f.startsWith(p));
    if (has('xl/workbook.xml')) {
      let matrix = [];
      try { matrix = await readXlsxWithExcelJS(buf); } catch (err) { console.warn(`[import] main Excel reader failed (${err.message}); using the fallback reader`); }
      if (!matrix.length) matrix = await readXlsxRaw(zip);
      return matrix;
    }
    if (has('xl/workbook.bin')) throw new HttpError(400, `This is an Excel Binary Workbook (.xlsb), which can't be read here. ${SAVE_AS}`);
    if (has('content.xml') && /spreadsheet/.test(await zip.file('mimetype')?.async('string') || 'spreadsheet')) return readOdsContent(await zip.file('content.xml').async('string'));
    if (has('Index/') || has('Index.zip')) throw new HttpError(400, 'This is an Apple Numbers file. In Numbers choose File → Export To → Excel (or CSV), then upload that.');
    if (has('word/')) throw new HttpError(400, 'This is a Word document, not a spreadsheet. Put the contacts in Excel, Google Sheets or a CSV file.');
    if (has('ppt/')) throw new HttpError(400, 'This is a PowerPoint file, not a spreadsheet.');
    throw new HttpError(400, 'This is a zip archive, not a spreadsheet. Unzip it and upload the spreadsheet inside.');
  }
  // Old Office container: .xls, or a password-protected file
  if (b(0) === 0xd0 && b(1) === 0xcf && b(2) === 0x11 && b(3) === 0xe0) {
    const u16 = (s) => Buffer.from(s, 'utf16le');
    if (buf.includes(u16('EncryptedPackage')) || buf.includes(u16('EncryptionInfo'))) throw new HttpError(400, 'This file is password-protected. Open it in Excel, remove the password (File → Info → Protect Workbook → Encrypt with Password → clear it), save, and upload again.');
    if (buf.includes(u16('WordDocument'))) throw new HttpError(400, 'This is a Word document, not a spreadsheet.');
    if (buf.includes(u16('Workbook')) || buf.includes(u16('Book'))) throw new HttpError(400, `This is an old Excel 97-2003 file (.xls), which can't be read here. ${SAVE_AS}`);
    throw new HttpError(400, `This is an old Office file that can't be read here. ${SAVE_AS}`);
  }
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') throw new HttpError(400, 'This is a PDF. Contacts need to be in a spreadsheet: Excel, Google Sheets or a CSV file.');
  if ((b(0) === 0xff && b(1) === 0xd8) || (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e)) throw new HttpError(400, 'This is an image, not a spreadsheet.');

  // Everything else is text
  const text = decodeText(buf);
  if (/[\u0000-\u0008\u000e-\u001f]/.test(text.slice(0, 2000).replace(/[\t\n\r]/g, ''))) throw new HttpError(400, `This file isn't a spreadsheet or text file we recognise. ${SAVE_AS}`);
  const start = text.replace(/^\uFEFF/, '').trimStart();
  if (start.startsWith('<')) {
    const head = start.slice(0, 5000);
    if (/urn:schemas-microsoft-com:office:spreadsheet/i.test(head) || /<(\w+:)?Workbook\b/.test(head)) return readXml2003(start);
    if (/<office:document\b/.test(head) || /<table:table\b/.test(start)) return readOdsContent(start);
    if (/<table\b/i.test(start)) return readHtmlTable(start);
    throw new HttpError(400, `This looks like a web page or XML file without a table of contacts. ${SAVE_AS}`);
  }
  if ((start.startsWith('[') || start.startsWith('{')) && (name.endsWith('.json') || /^[[{]\s*["{[\]]/.test(start))) return readJson(start);
  return readDelimited(text);
}
