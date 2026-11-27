import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAttachment } from './database.mjs';
import { maxAttachment, privateDirectory } from './runtime.mjs';

const require = createRequire(import.meta.url);
const workerScript = fileURLToPath(new URL('./ocr-worker.mjs', import.meta.url));
const available = ['vie','eng'];

function prepareModels(dirs, languages) {
  const folder = join(dirs.root, 'ocr-models');
  privateDirectory(folder);
  for (const language of languages) {
    const file = language + '.traineddata.gz';
    const installed = require.resolve('@tesseract.js-data/' + language + '/4.0.0_best_int/' + file);
    const destination = join(folder, file);
    if (existsSync(destination)) continue;
    const staged = destination + '.' + randomUUID() + '.part';
    try {
      copyFileSync(installed, staged);
      renameSync(staged, destination);
    } finally { rmSync(staged, { force: true }); }
  }
  return folder;
}

export async function recognizeImage(dirs, bytes, languages = 'vie+eng') {
  const requested = languages.split('+');
  if (!requested.length || requested.some(lang => !available.includes(lang)) ||
      new Set(requested).size !== requested.length) throw new Error('INVALID_OCR_LANGUAGE');
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxAttachment) throw new Error('OCR_IMAGE_REQUIRED');
  return new Promise((resolve, reject) => {
    const engine = execFile(process.execPath, ['--max-old-space-size=256', workerScript,
      prepareModels(dirs, requested), languages], {
      windowsHide: true, encoding: 'utf8', timeout: 45000, maxBuffer: 256000,
    }, (error, stdout) => {
      if (error) return reject(new Error(error.killed ? 'OCR_TIMEOUT' : 'OCR_FAILED'));
      try {
        const result = JSON.parse(stdout);
        if (typeof result.text !== 'string' || !Number.isFinite(result.confidence)) throw new Error('INVALID_OCR_OUTPUT');
        resolve(result);
      } catch { reject(new Error('OCR_FAILED')); }
    });
    engine.stdin.on('error', () => {});
    engine.stdin.end(bytes);
  });
}

export async function runOcr(db, dirs, id, languages = 'vie+eng') {
  const { row, bytes } = loadAttachment(db, dirs, id);
  if (row.kind !== 'image') throw new Error('OCR_IMAGE_REQUIRED');
  if (['complete','low_confidence','empty'].includes(row.ocr_status)) {
    return { attachment_id: id, status: row.ocr_status, characters: row.ocr_text?.length ?? 0 };
  }
  let result;
  try { result = await recognizeImage(dirs, bytes, languages); }
  catch (error) {
    if (error.message !== 'INVALID_OCR_LANGUAGE') db.prepare("UPDATE attachments SET ocr_status='failed' WHERE id=?").run(id);
    throw error;
  }
  const status = !result.text ? 'empty' : result.confidence >= 75 ? 'complete' : 'low_confidence';
  db.prepare('UPDATE attachments SET ocr_text=?,ocr_status=? WHERE id=?').run(result.text, status, id);
  return { attachment_id: id, status, characters: result.text.length };
}
