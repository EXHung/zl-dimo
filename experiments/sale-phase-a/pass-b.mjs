import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { recognizeImage } from '../../src/ocr.mjs';
import { py, sha } from './intake.mjs';
import { fileURLToPath } from 'node:url';

const digits = s => s.match(/\d+/g)?.join(',') ?? '';
export async function pdfMap(bytes, root, ocr = recognizeImage) {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false, verbosity: 0,
    standardFontDataUrl: fileURLToPath(new URL('../../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)).replaceAll('\\', '/') });
  try {
    const pdf = await task.promise;
    const zones = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = createCanvas(viewport.width, viewport.height);
      const layer = await page.getTextContent();
      const text = layer.items.map(t => t.str).join(' ').trim();
      const ops = await page.getOperatorList();
      const raster = ops.fnArray.some(id => [OPS.paintImageXObject, OPS.paintInlineImageXObject].includes(id));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const png = canvas.toBuffer('image/png');
      let scan = null;
      try { scan = await ocr({ root }, png, 'eng'); } catch { /* No external fallback. */ }
      const flags = [];
      if (!text) flags.push('NO_TEXT_LAYER');
      if (raster) flags.push('IMAGE_REGION');
      if (text.includes('\uFFFD')) flags.push('BROKEN_TEXT');
      if (!scan?.text || scan.confidence < 75) flags.push('OCR_UNCERTAIN');
      if (scan?.text && digits(text) !== digits(scan.text)) flags.push('OCR_DISAGREEMENT');
      if (/TABLE/i.test(text + ' ' + scan?.text)) flags.push('TABLE_CONTINUES');
      zones.push({ source: 'ANNEX_B', loc: 'p' + number, page: number, box: page.view, excerpt: text || null,
        renderSha256: sha(png), ocr: scan, flags, state: flags.length ? 'PARTIAL' : 'READ' });
      page.cleanup();
    }
    return { physical: pdf.numPages, zones };
  } finally { await task.destroy(); }
}

// Only originals enter this pass. No CSV, sales scenarios, register, snippets or DB.
export async function passB(files, root) {
  const office = {};
  for (const file of ['RATES.docx', 'MEALS.xlsx']) if (files[file]) office[file] = files[file].toString('base64');
  const map = py('blind.py', office);
  const pdf = files['ANNEX_B.pdf'] ? await pdfMap(files['ANNEX_B.pdf'], root) : null;
  map.zones.push(...(pdf?.zones ?? []));
  map.physicalPages = { RATES: null, MEALS: null, ANNEX_B: pdf?.physical ?? null };
  return map;
}
