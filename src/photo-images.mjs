// Image checks for room photos, without new dependencies: the file type and size are read from the header here; pixels
// are decoded by the Chrome the tool already uses (headless, a blank page, no profile). HEIC is decoded first by the
// system (sips on macOS, ffmpeg where installed) because Chrome cannot read it. Nothing is edited: a photo is only
// re-encoded as JPEG quality 90, longest side at most 4000 px, when DIMO would refuse the original (over 15 MB,
// HEIC or AVIF), with no crop, colour change or text.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SEND_MAX_BYTES = 15 * 1024 * 1024;
export const MIN_SHORT_SIDE = 400;
export const JPEG_MAX_SIDE = 4000;
export const sendableFormats = new Set(['jpeg', 'png', 'webp']);
export const formatMime = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', avif: 'image/avif' };

// Type and pixel size from the first bytes: JPEG (SOFn), PNG (IHDR), WEBP (VP8/VP8L/VP8X), GIF, HEIC/AVIF (ftyp + ispe).
export function sniffImage(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) { at++; continue; }
      const marker = b[at + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      const length = b.readUInt16BE(at + 2);
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { format: 'jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      }
      at += 2 + length;
    }
    return { format: 'jpeg', width: null, height: null };
  }
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { format: 'webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return { format: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (b.length >= 10 && /^GIF8[79]a$/u.test(b.toString('ascii', 0, 6))) return { format: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 16 && b.toString('ascii', 4, 8) === 'ftyp') {
    const brands = b.toString('ascii', 8, Math.min(b.length, 8 + b.readUInt32BE(0)));
    const format = /avif|avis/u.test(brands) ? 'avif' : /heic|heix|heim|heis|hevc|hevx|mif1|msf1/u.test(brands) ? 'heic' : null;
    if (!format) return { format: null, width: null, height: null };
    const ispe = b.indexOf('ispe', 0, 'ascii');
    return ispe > 0 && ispe + 16 <= b.length
      ? { format, width: b.readUInt32BE(ispe + 8), height: b.readUInt32BE(ispe + 12) }
      : { format, width: null, height: null };
  }
  return { format: null, width: null, height: null };
}

// 64-bit perceptual hash (DCT of a 32×32 greyscale copy, low 8×8 frequencies against their median), as 16 hex digits.
export function perceptualHash(gray32) {
  const n = 32;
  const cos = Array.from({ length: 8 }, (_, u) => Array.from({ length: n }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * n))));
  const values = [];
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let sum = 0;
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) sum += gray32[y * n + x] * cos[u][y] * cos[v][x];
      values.push(sum);
    }
  }
  const sorted = values.slice(1).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    let nibble = 0;
    for (let j = 0; j < 4; j++) nibble = (nibble << 1) | (values[i + j] > median ? 1 : 0);
    hex += nibble.toString(16);
  }
  return hex;
}

export function hammingDistance(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { distance += x & 1; x >>= 1; }
  }
  return distance;
}

function run(command, args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, signal: AbortSignal.timeout(timeoutMs) });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('CONVERTER_FAILED')));
  });
}

// HEIC to PNG through the system; the files live in a private temporary folder that is removed afterwards.
export async function decodeHeic(bytes, { platform = process.platform, runCommand = run } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'dimo-heic-'));
  try {
    const input = join(folder, 'in.heic');
    const output = join(folder, 'out.png');
    writeFileSync(input, bytes);
    const tries = platform === 'darwin'
      ? [['/usr/bin/sips', ['-s', 'format', 'png', input, '--out', output]], ['ffmpeg', ['-v', 'error', '-y', '-i', input, '-frames:v', '1', output]]]
      : [['ffmpeg', ['-v', 'error', '-y', '-i', input, '-frames:v', '1', output]]];
    for (const [command, args] of tries) {
      try {
        await runCommand(command, args);
        return readFileSync(output);
      } catch {}
    }
    throw new Error('HEIC_CONVERTER_MISSING');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// Pixel work in a headless Chrome page. One worker serves a whole album; close() ends Chrome.
export function createImageWorker({ launch = null, thumbSide = 640, decodeHeicImpl = decodeHeic } = {}) {
  let browser = null;
  let page = null;
  let current = null;
  async function ready() {
    if (page) return page;
    if (launch) browser = await launch();
    else {
      const { chromium } = await import('playwright');
      browser = await chromium.launch({ channel: 'chrome', headless: true });
    }
    page = await browser.newPage();
    await page.route('https://image.local/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/img') return route.fulfill({ status: 200, body: current.bytes, contentType: current.mime });
      return route.fulfill({ status: 200, body: '<!doctype html><title>image</title>', contentType: 'text/html' });
    });
    await page.goto('https://image.local/');
    return page;
  }

  async function inPage(bytes, format, options) {
    let input = bytes;
    let mime = formatMime[format] ?? 'application/octet-stream';
    if (format === 'heic') {
      input = await decodeHeicImpl(bytes);
      mime = 'image/png';
    }
    const target = await ready();
    current = { bytes: input, mime };
    const result = await target.evaluate(pageWork, options);
    if (result?.error) throw new Error('IMAGE_DECODE_FAILED');
    return result;
  }

  return {
    // Pixel size after orientation, sharpness (variance of the Laplacian), mean brightness, perceptual hash, thumbnail.
    async inspect(bytes, format) {
      const result = await inPage(bytes, format, { mode: 'inspect', thumbSide });
      return { width: result.width, height: result.height, sharpness: result.sharpness, brightness: result.brightness,
        phash: perceptualHash(result.gray32), thumb: Buffer.from(result.thumb, "base64") };
    },
    async toJpeg(bytes, format, { maxSide = JPEG_MAX_SIDE, quality = 0.9 } = {}) {
      const result = await inPage(bytes, format, { mode: 'jpeg', maxSide, quality });
      return Buffer.from(result.jpeg, 'base64');
    },
    async close() {
      const closing = browser;
      browser = null;
      page = null;
      await closing?.close().catch(() => {});
    },
  };
}

// Runs inside the page.
async function pageWork(options) {
  const blob = await (await fetch('/img')).blob();
  let bitmap;
  try { bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { return { error: 'DECODE' }; }
  const width = bitmap.width;
  const height = bitmap.height;
  const draw = (w, h) => {
    const canvas = new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return { canvas, context };
  };
  const base64 = async (canvas, quality) => {
    const out = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality })).arrayBuffer());
    let text = '';
    for (let i = 0; i < out.length; i += 0x8000) text += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
    return btoa(text);
  };
  const gray = (data) => {
    const values = new Float64Array(data.length / 4);
    for (let i = 0; i < values.length; i++) values[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    return values;
  };
  if (options.mode === 'jpeg') {
    const scale = Math.min(1, options.maxSide / Math.max(width, height));
    const { canvas } = draw(Math.round(width * scale), Math.round(height * scale));
    return { jpeg: await base64(canvas, options.quality) };
  }
  const gray32 = Array.from(gray(draw(32, 32).context.getImageData(0, 0, 32, 32).data));
  const scale = Math.min(1, 512 / Math.max(width, height));
  const w = Math.max(3, Math.round(width * scale));
  const h = Math.max(3, Math.round(height * scale));
  const g = gray(draw(w, h).context.getImageData(0, 0, w, h).data);
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  let light = 0;
  for (let i = 0; i < g.length; i++) light += g[i];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const at = y * w + x;
      const value = g[at - 1] + g[at + 1] + g[at - w] + g[at + w] - 4 * g[at];
      sum += value;
      sumSq += value * value;
      count++;
    }
  }
  const mean = sum / count;
  const thumbScale = Math.min(1, options.thumbSide / Math.max(width, height));
  const { canvas } = draw(Math.round(width * thumbScale), Math.round(height * thumbScale));
  return { width, height, gray32, sharpness: sumSq / count - mean * mean, brightness: light / g.length, thumb: await base64(canvas, 0.85) };
}
