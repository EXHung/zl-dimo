// Acceptance helper for the Gemini → "Tiếp tục bằng Codex" flow on synthetic data, on Windows and macOS.
// It never touches the real store: everything lives in a temporary folder whose name contains a space.
//   node tests/vision-acceptance.mjs setup                 create the synthetic live-mode store
//   node tests/vision-acceptance.mjs shortcut BASE         create the DIMO shortcut for that store inside BASE
//   node tests/vision-acceptance.mjs add-waiting BASE     add one more image message left waiting by Gemini (restart test)
//   node tests/vision-acceptance.mjs check-image BASE IMAGE_PRICE  verify the Codex price against imagePrice printed by setup
//   node tests/vision-acceptance.mjs check BASE [ENGINE]           verify the store after the analysis and the Codex image pass
//   node tests/vision-acceptance.mjs cleanup BASE          stop what the run started and remove BASE
// Between "shortcut" and "check": open the shortcut, choose Gemini, run
//   node src/cli.mjs analyze --live --data-dir "BASE/store"
// then press "Tiếp tục bằng Codex" on Thao tác. See ROADMAP.md (AI-VISION) for the full script.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, platform, release, arch, tmpdir } from 'node:os';
import { join } from 'node:path';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { paths, project } from '../src/runtime.mjs';

const [command, baseArg] = process.argv.slice(2);
const store = base => paths('live', join(base, 'store'));
const out = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');

// Price images Codex can actually read; OCR is set unreadable for the one that needs the picture.
async function picture(lines) {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const canvas = createCanvas(900, 120 + lines.length * 70);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fdf6e3';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#073642';
    lines.forEach((line, index) => { g.font = (index ? '' : 'bold ') + '34px Arial'; g.fillText(line, 50, 80 + index * 70); });
    return canvas.toBuffer('image/png');
  } catch {
    return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSx8AAAAASUVORK5CYII=', 'base64');
  }
}

async function setup() {
  const imagePrice = randomInt(2100, 2800) * 1000;
  const base = mkdtempSync(join(tmpdir(), 'dimo vision '));
  const dirs = store(base);
  const db = openStore(dirs);
  try {
    setSetting(db, 'account_id', 'synthetic');
    setSetting(db, 'ai_approve_tracked', true);
    addGroup(db, { id: 'g900000001', name: 'Khách sạn Mẫu Hoa Sen', openApproved: true });
    const group = db.prepare("SELECT * FROM groups WHERE id='g900000001'").get();
    const at = minute => new Date(Date.UTC(2026, 10, 25, 3, minute)).toISOString();
    const image = async (name, lines) => [{ kind: 'image', name, mime: 'image/png', bytes: await picture(lines) }];
    const event = (id, kind, text, attachments = []) => ({ groupId: group.id, sourceId: 'vision-' + id, source: 'zalo-web',
      accountId: 'synthetic', kind, text, sentAt: at(id), attachments });
    ingest(db, dirs, group, { checkpoint: { tail: 'vision-3' }, events: [
      event(1, 'text', 'Khách sạn Mẫu Hoa Sen ưu đãi tháng 12: Deluxe 950.000 VND/phòng/đêm, đặt đến 30/12/2026, lưu trú 01–20/12/2026.'),
      event(2, 'image', 'Ưu đãi Suite tháng 12', await image('suite.png',
        ['KHÁCH SẠN MẪU HOA SEN', 'Ưu đãi Suite 1.850.000 VND/phòng/đêm', 'Lưu trú 01–20/12/2026'])),
      event(3, 'image', 'Bảng giá Villa tháng 1 em gửi trong ảnh, chị xem giúp em', await image('villa.png',
        ['KHÁCH SẠN MẪU HOA SEN - ƯU ĐÃI THÁNG 1', 'Villa Sen ' + imagePrice.toLocaleString('vi-VN') + ' VND/phòng/đêm', 'Lưu trú 05/01/2027 – 28/02/2027', 'Đặt trước 31/12/2026'])),
    ] });
    const files = db.prepare('SELECT a.id, m.source_id FROM attachments a JOIN messages m ON m.id=a.message_id').all();
    const file = id => files.find(row => row.source_id === id).id;
    db.prepare("UPDATE attachments SET ocr_status='complete', ocr_text=? WHERE id=?")
      .run('KHÁCH SẠN MẪU HOA SEN Ưu đãi Suite 1.850.000 VND/phòng/đêm Lưu trú 01–20/12/2026', file('vision-2'));
    db.prepare("UPDATE attachments SET ocr_status='low_confidence', ocr_text='## chữ mờ ##' WHERE id=?").run(file('vision-3'));
  } finally { db.close(); }
  out({ base, dataDir: dirs.root, imagePrice, system: { platform: platform(), release: release(), arch: arch() } });
}

// The restart test: one more message waiting for an image reader, deferred exactly as a Gemini batch does it.
async function addWaiting(base) {
  const dirs = store(base);
  const db = openStore(dirs);
  try {
    const group = db.prepare("SELECT * FROM groups WHERE id='g900000001'").get();
    // Each call adds a new message, so the restart test can run more than once on the same store.
    const next = 'vision-' + (1 + Math.max(...db.prepare('SELECT source_id FROM messages').all().map(row => Number(row.source_id.split('-')[1]) || 0)));
    ingest(db, dirs, group, { checkpoint: { tail: next }, events: [{ groupId: group.id, sourceId: next, source: 'zalo-web',
      accountId: 'synthetic', kind: 'image', text: 'Bảng giá Bungalow tháng 3 trong ảnh', sentAt: new Date(Date.UTC(2026, 10, 25, 3, 4)).toISOString(),
      attachments: [{ kind: 'image', name: 'bungalow.png', mime: 'image/png', bytes: await picture(
        ['KHÁCH SẠN MẪU HOA SEN - ƯU ĐÃI THÁNG 3', 'Bungalow Biển 1.650.000 VND/phòng/đêm', 'Lưu trú 01/03/2027 – 31/03/2027']) }] }] });
    db.prepare("UPDATE attachments SET ocr_status='low_confidence', ocr_text='Bvng@l0w ## 1.6?0' WHERE message_id=(SELECT id FROM messages WHERE source_id=?)").run(next);
    const batch = claimBatch(db, { extractor: 'gemini' });
    submitBatch(db, submissionSchema.parse({ batch_id: batch.id, promotions: [], results: batch.messages.map(message => ({
      message_id: message.id, disposition: 'needs_image', reason: 'Cần xem ảnh gốc để đọc giá Bungalow tháng 3' })) }), { engine: 'gemini' });
    out(completeBatch(db, batch.id, { engine: 'gemini' }));
  } finally { db.close(); }
}

function shortcut(base) {
  const dirs = store(base);
  const folder = join(base, 'shortcut');
  if (platform() === 'win32') {
    const result = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      join(project, 'deploy', 'windows', 'create-shortcut.ps1'), '-Live', '-DataDir', dirs.root, '-ShortcutDir', folder], { encoding: 'utf8' });
    return out({ shortcut: result.trim(), open: 'Start-Process -FilePath "' + result.trim() + '"' });
  }
  const result = execFileSync('bash', [join(project, 'deploy', 'macos', 'create-shortcut.sh')], { encoding: 'utf8',
    env: { ...process.env, DIMO_LIVE: '1', DIMO_DATA_DIR: dirs.root, DIMO_SHORTCUT_DIR: folder } });
  out({ shortcut: result.trim(), open: 'open "' + result.trim() + '"' });
}

function checkImage(base, imagePrice) {
  const db = openStore(store(base));
  try {
    const image = db.prepare(`SELECT m.id AS message_id, a.id AS attachment_id, r.submission
      FROM messages m JOIN attachments a ON a.message_id=m.id
      JOIN batch_messages b ON b.message_id=m.id JOIN processing_runs r ON b.run_id=r.id
      WHERE m.source_id='vision-3' AND a.kind='image' AND r.extractor='codex' AND r.queue='pending' AND r.status='complete'`).get();
    assert.ok(image, 'Codex completed an analysis batch containing the picture');
    const proposals = JSON.parse(image.submission).promotions.filter(item => item.sources.some(source =>
      source.message_id === image.message_id && source.attachment_id === image.attachment_id));
    const rate = proposals.flatMap(item => item.fields.rates ?? []).find(item =>
      /villa sen/iu.test(item.room ?? '') && item.price === imagePrice && item.currency === 'VND');
    assert.ok(rate, 'Codex must submit the exact price shown only in the original image and cite that image');
    out({ sourceId: 'vision-3', room: rate.room, price: rate.price, currency: rate.currency });
  } finally { db.close(); }
}

function check(base, engine = 'gemini') {
  const dirs = store(base);
  const db = openStore(dirs);
  try {
    const status = Object.fromEntries(db.prepare('SELECT source_id, processing_status FROM messages').all()
      .map(row => [row.source_id, row.processing_status]));
    const requests = db.prepare(`SELECT m.source_id, q.requested_by, q.status, q.resolved_by, q.reason FROM image_requests q
      JOIN messages m ON m.id=q.message_id`).all().map(row => ({ ...row }));
    const runs = db.prepare("SELECT extractor, queue, status, COUNT(*) AS n FROM processing_runs GROUP BY 1,2,3").all().map(row => ({ ...row }));
    const promotions = db.prepare('SELECT property, title, COUNT(*) AS n FROM promotions GROUP BY 1,2').all().map(row => ({ ...row }));
    const reviews = db.prepare('SELECT m.source_id, r.reason FROM review_items r JOIN messages m ON m.id=r.message_id').all().map(row => ({ ...row }));
    const job = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='vision_job'").get()?.value ?? 'null');
    const model = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='codex_analysis_model'").get()?.value ?? 'null');
    const leftovers = existsSync(join(homedir(), '.gemini')) ? readdirSync(join(homedir(), '.gemini')).filter(name => name.startsWith('dimo-acp-')) : [];
    const report = { status, requests, runs, promotions, reviews, job: job && { status: job.status, processed: job.processed,
      remaining: job.remaining, needsReview: job.needsReview }, model, agyLeftovers: leftovers };
    assert.ok(Object.values(status).every(value => value === 'processed'), 'every synthetic message is settled');
    // With Gemini, the picture-only price table waits for Codex. With Codex alone (Gemini locked on macOS), Codex reads it
    // during the analysis and the image queue holds only the messages deferred the way a Gemini batch does it.
    if (engine === 'gemini') assert.ok(requests.some(row => row.source_id === 'vision-3'), 'Gemini left the picture-only price table for an image reader');
    else assert.ok(requests.length && !requests.some(row => row.source_id === 'vision-3'), 'Codex read the picture-only price table itself');
    for (const row of requests) {
      assert.deepEqual([row.requested_by, row.resolved_by], ['gemini', 'codex']);
      assert.ok(['resolved', 'needs_review'].includes(row.status));
    }
    const codexBatches = db.prepare(`SELECT b.message_id, COUNT(*) AS n FROM batch_messages b JOIN processing_runs r ON r.id=b.run_id
      WHERE r.extractor='codex' AND r.status='complete' GROUP BY 1`).all();
    assert.ok(codexBatches.every(row => row.n === 1), 'no message went through two Codex passes');
    assert.ok(runs.some(run => run.extractor === engine && run.queue === 'pending' && run.status === 'complete'));
    assert.ok(runs.some(run => run.extractor === 'codex' && run.queue === 'image' && run.status === 'complete'));
    assert.ok(promotions.every(row => row.n === 1), 'no promotion was stored twice');
    assert.equal(job?.status, 'done');
    if (engine === 'gemini') assert.equal(model?.provider, 'gemini', 'Gemini stays the saved choice');
    else assert.notEqual(model?.provider, 'gemini', 'no Gemini choice where Gemini is locked');
    assert.deepEqual(leftovers, []);
    out(report);
    process.stdout.write('vision acceptance check passed\n');
  } finally { db.close(); }
}

function cleanup(base) {
  const dirs = store(base);
  const stopped = [];
  try {
    const session = JSON.parse(readFileSync(join(dirs.root, 'dashboard-session.json'), 'utf8'));
    process.kill(session.pid);
    stopped.push('dashboard ' + session.pid);
  } catch {}
  // Chrome windows opened by the shortcut for this store use the store's own profile; nothing else is closed.
  const profile = join(dirs.root, 'dashboard-browser-profile');
  if (platform() === 'win32') {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:DIMO_PROFILE) } | " +
      'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }';
    const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, DIMO_PROFILE: profile } });
    if (result.stdout.trim()) stopped.push('chrome ' + result.stdout.trim().split(/\s+/u).length + ' processes');
  } else {
    spawnSync('pkill', ['-f', profile]);
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  out({ stopped, removed: !existsSync(base) });
}

if (command === 'setup') await setup();
else if (command === 'shortcut' && baseArg) shortcut(baseArg);
else if (command === 'add-waiting' && baseArg) await addWaiting(baseArg);
else if (command === 'check-image' && baseArg) checkImage(baseArg, Number(process.argv[4]));
else if (command === 'check' && baseArg) check(baseArg, process.argv[4] ?? 'gemini');
else if (command === 'cleanup' && baseArg) cleanup(baseArg);
else { process.stderr.write('usage: node tests/vision-acceptance.mjs setup | shortcut BASE | add-waiting BASE | check-image BASE IMAGE_PRICE | check BASE [ENGINE] | cleanup BASE\n'); process.exitCode = 2; }
