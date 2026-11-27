import { readFileSync } from 'node:fs';
import tesseract from 'tesseract.js';

const [langPath, languages] = process.argv.slice(2);
const image = readFileSync(0);
const worker = await tesseract.createWorker(languages.split('+'), tesseract.OEM.LSTM_ONLY, {
  langPath, cacheMethod: 'none',
});
try {
  const result = await worker.recognize(image);
  process.stdout.write(JSON.stringify({ text: result.data.text.trim().slice(0, 12000), confidence: result.data.confidence }));
} finally { await worker.terminate(); }
