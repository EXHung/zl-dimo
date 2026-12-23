import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { detectPython } from '../../tests/dimo-v3-python.mjs';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = obj => sha(JSON.stringify(obj));
export const python = detectPython();
if (!python) throw Error('Cần Python 3 để kiểm kê OOXML và chạy parser DIMO tại kho.');
export function py(file, data = {}) {
  const path = fileURLToPath(new URL(file, import.meta.url));
  return JSON.parse(execFileSync(python.cmd, [...python.baseArgs, '-X', 'utf8', path], {
    encoding: 'utf8', input: JSON.stringify(data), windowsHide: true,
  }));
}

// Fake delivery register, fixed before either pass. Expected page count comes from the sender.
const register = [
  { id: 'RATES', file: 'RATES.docx', hotels: ['DEMO_A', 'DEMO_B'], kind: 'CONTRACT' },
  { id: 'MEALS', file: 'MEALS.xlsx', hotels: ['DEMO_A'], kind: 'AMENDMENT', supplements: 'RATES' },
  { id: 'ANNEX_B', file: 'ANNEX_B.pdf', hotels: ['DEMO_B'], kind: 'AMENDMENT', supplements: 'RATES', expectedPages: 3 },
  { id: 'RETRY', file: 'ANNEX_B-copy.pdf', hotels: ['DEMO_B'], status: 'FAILED', reason: 'Lỗi tải bản phụ lục đầy đủ' },
  { id: 'RACK', file: 'RACK.csv', hotels: ['DEMO_A'], status: 'EXCLUDED', reason: 'Giá công bố, không dùng cho kênh TA' },
];

// Two physical pages, only one text layer. Page 2 is entirely raster.
function pdf() {
  const canvas = createCanvas(800, 160);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, 800, 160);
  ctx.fillStyle = 'black';
  ctx.font = 'bold 38px Arial';
  ctx.fillText('TABLE   2 / 3', 40, 60);
  ctx.fillText('SEE   PAGE   3', 40, 125);
  const pixels = Buffer.from(ctx.getImageData(0, 0, 800, 160).data).filter((_, i) => i % 4 === 0);
  const stream = (data, extra = '') => `<< /Length ` + data.length + ' ' + extra + ' >>\nstream\n' + data + '\nendstream';
  const page = n => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 100] /Contents ${n} 0 R /Resources << /Font << /F1 7 0 R >> /XObject << /Im 8 0 R >> >> >>`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    page(5), page(6), stream('BT /F1 18 Tf 20 60 Td (DEMO_B   TABLE   1 / 3) Tj ET'),
    stream('q 400 0 0 80 0 10 cm /Im Do Q'), '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(deflateSync(pixels).toString('latin1'),
      '/Type /XObject /Subtype /Image /Width 800 /Height 160 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode')];
  let data = '%PDF-1.4\n';
  let xref = 'xref\n0 9\n0000000000 65535 f \n';
  for (const [index, object] of objects.entries()) {
    xref += String(data.length).padStart(10, '0') + ' 00000 n \n';
    data += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  return Buffer.from(data + xref + 'trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF\n', 'latin1');
}

export function receive() {
  const files = Object.fromEntries(Object.entries(py('fixtures.py')).map(([n, base64]) => [n, Buffer.from(base64, 'base64')]));
  files['ANNEX_B.pdf'] = pdf();
  files['RACK.csv'] = Buffer.from('DEMO_A,Deluxe Garden,RACK,2180000,VND\n');
  const ledger = register.map(item => ({ version: 1, received: '2026-12-18T07:00:00Z', status: 'RECEIVED',
    ...item, sha256: files[item.file] ? sha(files[item.file]) : null }));
  return { ledger, files };
}
