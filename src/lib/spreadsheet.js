// Read an uploaded CSV, TSV or Excel (.xlsx) file into { headers, rows: [{ header: value }] }
import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { HttpError } from './auth.js';

function cellText(c) {
  const v = c.value;
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.text !== undefined) return typeof v.text === 'object' && v.text.richText ? v.text.richText.map((r) => r.text).join('') : String(v.text);
    if (v.hyperlink) return String(v.hyperlink).replace(/^mailto:/i, '');
    if (v.result !== undefined) return String(v.result ?? '');
    return '';
  }
  return String(v);
}

async function readXlsx(buffer) {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer); } catch { throw new HttpError(400, "Could not open the Excel file. Make sure it's a real .xlsx file (not .xls or a renamed CSV)."); }
  // First sheet that has something in it
  const ws = wb.worksheets.find((s) => s.actualRowCount > 0);
  if (!ws) throw new HttpError(400, 'The Excel file is empty');
  // Header row = first non-empty row
  let headerRowNo = 1;
  for (let n = 1; n <= Math.min(ws.rowCount, 20); n++) {
    const vals = []; ws.getRow(n).eachCell((c) => vals.push(cellText(c).trim()));
    if (vals.some(Boolean)) { headerRowNo = n; break; }
  }
  const headers = [];
  ws.getRow(headerRowNo).eachCell({ includeEmpty: true }, (c, i) => { headers[i - 1] = cellText(c).trim() || `Column ${i}`; });
  for (let i = 0; i < headers.length; i++) if (!headers[i]) headers[i] = `Column ${i + 1}`;
  headers.splice(0, headers.length, ...uniqueHeaders(headers));
  const rows = [];
  ws.eachRow((row, n) => {
    if (n <= headerRowNo) return;
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cellText(row.getCell(i + 1)).trim(); });
    if (Object.values(obj).some(Boolean)) rows.push(obj);
  });
  return { headers, rows };
}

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

export async function readSpreadsheet(file) {
  if (!file) throw new HttpError(400, 'Upload a CSV or Excel (.xlsx) file');
  const name = (file.originalname || '').toLowerCase();
  const isZip = file.buffer[0] === 0x50 && file.buffer[1] === 0x4b; // .xlsx files are zip archives
  if (name.endsWith('.xlsx') || isZip) return readXlsx(file.buffer);
  if (name.endsWith('.xls')) throw new HttpError(400, 'Old .xls files are not supported. In Excel choose File → Save As → Excel Workbook (.xlsx), or CSV.');
  const text = file.buffer.toString('utf8');
  const first = text.split('\n')[0];
  const delimiter = name.endsWith('.tsv') || first.split('\t').length > first.split(',').length ? '\t'
    : first.split(';').length > first.split(',').length ? ';' : ',';
  let rows;
  try {
    rows = parse(text, { columns: (h) => uniqueHeaders(h.map((x, i) => String(x).trim() || `Column ${i + 1}`)), bom: true, skip_empty_lines: true, trim: true, relax_column_count: true, delimiter });
  } catch (err) {
    throw new HttpError(400, `Could not read the file: ${err.message}`);
  }
  return { headers: rows.length ? Object.keys(rows[0]) : [], rows };
}
