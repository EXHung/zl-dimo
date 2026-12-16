import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { runCollector } from '../src/collector.mjs';
import { claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { codexModelState, selectedAnalysisModel } from '../src/codex-models.mjs';
import { saveSupplierUpdate } from '../src/supplier-updates.mjs';
import { localDate, paths } from '../src/runtime.mjs';
import { saveRateSheet } from '../src/rate-sheets.mjs';
import { confirmPropertyContract } from '../src/property-contracts.mjs';
import { skipAutoTours } from './tour-helper.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-dashboard-'));
  let dashboard;
  let db;
  t.after(async () => {
    try {
      await dashboard?.close();
    } finally {
      try { db?.close(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
    }
  });
  const dirs = paths('mock', root);
  db = openStore(dirs);
  setSetting(db, 'excluded_group_names', ['Nhóm nội bộ mẫu']);
  const nextDate = days => localDate(new Date(Date.now() + days * 86400000));
  const scan = { from: nextDate(-6), through: nextDate(0), group_count: 6, messages_in_scope: 102,
    visually_checked_images: 12, offers: [], group_results: [
      { name:'Nguồn đã quét theo đợt', status:'scanned', messages:8 },
      { name:'Nguồn thiếu lịch sử', status:'partial', messages:2 },
      { name:'Nguồn chưa đọc được', status:'unavailable', messages:0 },
      { name:'Nhóm nội bộ mẫu', status:'unavailable', messages:0 },
    ] };
  const scanDir = join(root, 'weekly-results');
  mkdirSync(scanDir);
  writeFileSync(join(scanDir, `${scan.from}--${scan.through}.json`), JSON.stringify(scan));
  for (const [index, [name, price, days]] of [
    ['An Travel', 930000, 10], ['Hương Tour', 980000, 10], ['Nguồn thử đã hết hạn', 880000, -1],
  ].entries()) {
    const groupId = 'fixture-' + index;
    addGroup(db, { id: groupId, name, supplier: name });
    const group = db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
    const body = 'Khách sạn Mẫu Bờ Sông ưu đãi Deluxe ' + price + ' VND/phòng/đêm.';
    ingest(db, dirs, group, { checkpoint: { tail: 't' + index }, events: [{
      source: 'mock', accountId: 'synthetic', groupId, sourceId: 't' + index, kind: 'text',
      sentAt: new Date().toISOString(), text: body,
    }] });
    const batch = claimBatch(db);
    const message = batch.messages[0];
    submitBatch(db, submissionSchema.parse({
      batch_id: batch.id, results: [{ message_id: message.id, disposition: 'relevant' }],
      promotions: [{
        fields: { property:'Khách sạn Mẫu Bờ Sông', title:'Giá phòng Deluxe', status:'active',
          verification:'unverified', location:'Huế', booking_end:nextDate(days),
          conditions: { taxes_fees: 'Đã gồm thuế phí', inclusions: 'Có ăn sáng',
            cancellation: index === 0 ? 'Không hoàn tiền' : 'Hủy miễn phí trước 48 giờ' },
          rates: [{ room:'Deluxe · 2 người', price, currency:'VND', unit:'phòng/đêm',
            stay_start:nextDate(3), stay_end:nextDate(14) }] },
        sources: [{ message_id: message.id, excerpt: body }],
      }],
    }));
    completeBatch(db, batch.id);
  }
  saveSupplierUpdate(db,dirs,{groupId:'fixture-1',sourceDate:nextDate(0),
    classifications:[{source:{messageId:2},categories:['room_rate_sheet','room_policy']}],
    rateSheets:[{property:'Khách sạn Giá TA Mẫu',source:{messageId:2},currency:'VND',unit:'phòng/đêm',
      seasons:[{name:'Thấp điểm',from:nextDate(0),through:nextDate(10)}],rates:[{room:'Superior',prices:{'Thấp điểm':800000}}]}],
    policies:[{property:'Khách sạn Giá TA Mẫu',source:{messageId:2},category:'inclusions',detail:'Bao gồm ăn sáng'}]});
  skipAutoTours(db);
  const schema = db.prepare('PRAGMA user_version').get().user_version;
  db.close();
  db = null;
  dashboard = await startDashboard(dirs, {
    listCodexModels: async store => {
      setSetting(store, 'codex_models_catalog', {
        scannedAt: new Date().toISOString(),
        providers: { gemini: { ok: true, count: 1 }, codex: { ok: true, count: 2 } },
        models: [
          { provider: 'gemini', id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', description: null, isDefault: false, defaultReasoningEffort: null, reasoningEfforts: [] },
          { provider: 'codex', id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', description: 'Model nhanh cho tác vụ hằng ngày', isDefault: true, defaultReasoningEffort: 'medium', reasoningEfforts: ['low', 'medium', 'high'] },
          { provider: 'codex', id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', description: 'Model chuyên sâu cho phân tích phức tạp', isDefault: false, defaultReasoningEffort: 'low', reasoningEfforts: ['low', 'medium', 'high'] },
        ],
      });
      return codexModelState(store);
    },
  });
  return { dirs, schema, url:dashboard.url };
}

test('dashboard isolates local access, uses existing SQLite and exposes scoped data', async t => {
  const app = await fixture(t);
  const url = new URL(app.url);
  const headers = { 'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session') };
  const endpoint = view => url.origin + '/api/data?view=' + view;
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal((await fetch(url.origin)).status, 200);
  assert.equal((await fetch(endpoint('offers'))).status, 403);
  assert.equal((await fetch(endpoint('offers'), { headers: { ...headers, origin: 'http://example.test' } })).status, 403);
  const liveOffers = await (await fetch(endpoint('offers'), { headers })).json();
  assert.equal(liveOffers.rows.length, 2);
  const overview = await (await fetch(endpoint('overview'), { headers })).json();
  assert.equal(overview.weeklyScan.group_count, 6);
  assert.equal(overview.weeklyScan.group_results.length, 3);
  assert.equal(overview.groups.length, 3);
  assert.equal((await fetch(url.origin + '/api/action', { method: 'POST', headers, body: '{}' })).status, 403);
  assert.equal((await fetch(endpoint('experiences'), { headers })).status, 400);
  assert.equal((await fetch(url.origin + '/api/experience', { method: 'POST',
    headers: { ...headers, origin:url.origin }, body:'{}' })).status, 404);
  const rejected = await fetch(url.origin + '/api/action', { method: 'POST',
    headers: { ...headers, origin: url.origin }, body: JSON.stringify({ action:'archive', id:3, version:1 }) });
  assert.equal(rejected.status, 400);
  assert.equal((await fetch(url.origin + '/api/codex-models/scan', { method: 'POST', headers, body: '{"confirmed":true}' })).status, 403);
  assert.equal((await fetch(url.origin + '/api/codex-models/select', { method: 'POST',
    headers: { ...headers, origin: url.origin }, body: JSON.stringify({ model: 'gpt-6.2-astra', confirmed: true }) })).status, 400);
  assert.equal((await (await fetch(endpoint('expired'), { headers })).json()).rows.length, 1);
  const db = openStore(app.dirs);
  try { assert.equal(db.prepare('PRAGMA user_version').get().user_version, app.schema); }
  finally { db.close(); }
});

test('dashboard navigation, comparison, archive, restore, group control and export work in Chrome', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const app = await fixture(t);
  const browser = await chromium.launch({ channel:'chrome' });
  let worker;
  let workerDb;
  const workerAbort=new AbortController();
  try {
    const page = await browser.newPage({ viewport:{width:1366,height:900}, acceptDownloads:true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(app.url);
    await page.getByRole('heading',{name:'Thao tác',exact:true}).waitFor();
    assert.equal(await page.locator('#navigation button').first().getAttribute('data-view'),'operations');
    assert.equal(await page.locator('#navigation button[aria-current=page]').getAttribute('data-view'),'operations');
    await page.locator('[data-view=offers]').click();
    await page.locator('[data-compare]').first().waitFor();
    await page.locator('[data-compare]').first().check();
    await page.locator('[data-compare]').nth(1).check();
    assert.match(await page.locator('#comparison').innerText(), /50.000/);
    assert.match(await page.locator('#comparison').innerText(), /Khác nhau/);
    if (process.env.DIMO_UI_SCREENSHOTS === '1') {
      mkdirSync('docs/ui/screenshots',{recursive:true});
      await page.screenshot({path:'docs/ui/screenshots/after-desktop.png',fullPage:true});
    }
    await page.locator('[data-differences]').check();
    assert.equal(await page.locator('#comparison [data-same]:visible').count(), 0);
    await page.locator('[data-differences]').uncheck();
    await page.getByRole('button',{name:'Xem chi tiết'}).first().click();
    await page.locator('#source-detail').waitFor();
    assert.match(await page.locator('#source-detail .offer-fact-price').innerText(), /930.000/);
    assert.equal(await page.getByRole('button',{name:'Đánh dấu đã xác minh'}).count(), 0);
    await page.getByText('Trích đoạn tin Zalo (1)').click();
    assert.match(await page.locator('#source-detail mark').innerText(), /930000 VND/);
    await page.locator('[data-view=messages]').click();
    await page.locator('input[name=term]').fill('Deluxe');
    await page.getByRole('button',{name:'Áp dụng'}).click();
    await page.getByText('Xem nội dung').first().click();
    assert.match(await page.locator('details[open]').innerText(),/Deluxe/);
    await page.locator('[data-view=expired]').click();
    await page.getByRole('button',{name:'Lưu trữ',exact:true}).click();
    await page.getByRole('button',{name:'Xác nhận',exact:true}).click();
    await page.getByText('Chưa có ưu đãi trong mục này.').waitFor();
    await page.locator('[name=archived]').selectOption('1');
    await page.getByRole('button',{name:'Áp dụng'}).click();
    await page.getByRole('button',{name:'Khôi phục'}).click();
    await page.getByRole('button',{name:'Xác nhận',exact:true}).click();
    await page.getByText('Chưa có ưu đãi trong mục này.').waitFor();
    await page.locator('[data-view=groups]').click();
    await page.getByText('6 nhóm đã quét').waitFor();
    await page.getByText('Kết quả từng nhóm (3)').click();
    await page.getByText('Nguồn đã quét theo đợt').waitFor();
    await page.getByText('Quét một phần').waitFor();
    await page.getByText('Chưa đọc được',{exact:true}).waitFor();
    await page.getByText('Nhóm Zalo theo dõi định kỳ (3)').waitFor();
    assert.equal(await page.locator('[data-scan-kind]').count(),0);
    await page.getByRole('button',{name:'Tạm dừng'}).first().click();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('button',{name:'Tiếp tục',exact:true}).count(),0);
    await page.getByRole('button',{name:'Tạm dừng'}).first().click();
    await page.getByRole('button',{name:'Xác nhận',exact:true}).click();
    await page.getByRole('button',{name:'Tiếp tục',exact:true}).waitFor();
    await page.locator('[data-view=report]').click();
    const download = page.waitForEvent('download');
    await page.getByRole('button',{name:'Tải CSV'}).click();
    assert.equal((await download).suggestedFilename(),'dimo-report.csv');
    assert.equal(await page.locator('[data-view=experiences]').count(),0);
    await page.locator('[data-view=rates]').click();
    await page.getByRole('heading',{name:'Khách sạn Giá TA Mẫu'}).waitFor();
    assert.equal(await page.getByText('Bao gồm ăn sáng',{exact:true}).isVisible(),false);
    await page.getByText('Xem chi tiết',{exact:true}).click();
    await page.getByText('Bao gồm ăn sáng',{exact:true}).waitFor();
    await page.getByText('Thêm nguồn giá',{exact:true}).click();
    await page.getByLabel('Nhà cung cấp',{exact:true}).fill('Nhà cung cấp mẫu');
    await page.getByLabel('Google Sheets',{exact:true}).fill('https://docs.google.com/spreadsheets/d/TestSource1234567890/edit#gid=9');
    await page.getByRole('button',{name:'Lưu nguồn'}).click();
    await page.getByRole('heading',{name:'Nhà cung cấp mẫu'}).waitFor();
    workerDb=openStore(app.dirs);
    setSetting(workerDb,'enabled',true);
    const opened=[];
    const historyCalls=[];
    let failOnce=true;
    const row=(sourceId,text)=>({sourceId,text,kind:'text',sentAt:new Date().toISOString(),attachments:[]});
    const adapter={
      async catalog() { return [{id:'fresh',name:'Nhóm mới để thêm'},{id:'unselected',name:'Nhóm để trống'},
        {id:'excluded',name:'Nhóm nội bộ mẫu'}]; },
      async snapshot(group) { opened.push(group.id); return {rows:[row('t'+group.id.split('-').at(-1),'Tin mốc')]}; },
      async history(group,{onRows}) {
        opened.push(group.id);
        historyCalls.push(group.id);
        if(group.id==='fixture-1' && failOnce) { failOnce=false; throw new Error('GROUP_UNAVAILABLE'); }
        await onRows([row('old-'+group.id,'Lịch sử mẫu')]);
        return {complete:true,tail:'t'+group.id.split('-').at(-1)}; },
      async close() {},
    };
    worker=runCollector(workerDb,app.dirs,adapter,{signal:workerAbort.signal,intervalMs:500});
    await page.getByRole('button',{name:'Thao tác',exact:true}).click();
    await page.getByRole('heading',{name:'Thao tác',exact:true}).waitFor();
    await page.locator('#content[aria-busy=false]').waitFor();
    assert.deepEqual(await page.locator('[data-scan-kind]').allTextContents(),
      ['Quét nhóm','Quét người','Quét tin tiếp','Quét tin tất cả','Quét tin nhóm đã lưu']);
    await page.getByRole('button',{name:'Quét nhóm',exact:true}).click();
    const candidateDialog=page.getByRole('dialog',{name:'Nhóm chưa theo dõi'});
    await candidateDialog.waitFor();
    assert.equal(await candidateDialog.getByText('Nhóm nội bộ mẫu').count(),0);
    assert.equal(opened.includes('fresh'),false);
    await candidateDialog.getByLabel('Nhóm mới để thêm').check();
    await candidateDialog.getByRole('button',{name:'Thêm nhóm đã chọn'}).click();
    await page.getByText('Đã thêm 1 nhóm vào danh sách theo dõi.').waitFor();
    await page.getByRole('button',{name:'Quét tin tất cả'}).click();
    await page.getByRole('button',{name:'Xác nhận',exact:true}).click();
    await page.getByText(/Quét tin tất cả · Kết thúc, còn nhóm chưa quét đủ/).waitFor();
    assert.match(await page.locator('#manual-scan-status').innerText(),/2 hội thoại quét thành công/);
    assert.equal(workerDb.prepare("SELECT COUNT(*) AS count FROM messages WHERE body='Lịch sử mẫu'").get().count,2);
    assert.ok(opened.includes('fresh'));
    assert.ok(!opened.includes('unselected') && !opened.includes('excluded'));
    await page.getByText('Xem nhóm gặp lỗi (1)',{exact:true}).click();
    await page.getByRole('button',{name:'Quét lại nhóm lỗi',exact:true}).click();
    await page.getByRole('button',{name:'Xác nhận',exact:true}).click();
    await page.getByText(/Quét lại nhóm lỗi · Đã xong/).waitFor();
    assert.deepEqual(historyCalls.slice(3),['fixture-1']);
    assert.equal(workerDb.prepare("SELECT COUNT(*) AS count FROM messages WHERE body='Lịch sử mẫu'").get().count,3);
    assert.equal(await page.getByText('Xem nhóm gặp lỗi (1)',{exact:true}).count(),0);
    await page.getByRole('button',{name:'Quét tin nhóm đã lưu'}).click();
    await page.getByRole('button',{name:'Xác nhận',exact:true}).click();
    await page.getByText(/Quét tin nhóm đã lưu · (Đã xong|Kết thúc, còn nhóm chưa quét đủ)/).waitFor();
    await page.getByRole('heading',{name:'Model phân tích',exact:true}).waitFor();
    await page.getByRole('button',{name:'Quét model',exact:true}).click();
    await page.getByText('Đã quét được 3 model (1 model Gemini · 2 model Codex).').waitFor();
    if (process.platform === 'darwin') {
      // Gemini is locked on macOS for now: its option cannot be chosen; Codex models can.
      assert.equal(await page.locator('input[name="model"][value="gemini:gemini-4-neon-high"]').isDisabled(), true);
      await page.locator('[data-gemini-locked]').waitFor({ state: 'attached' });
      await page.locator('input[name="model"][value^="codex:"]').first().check();
      await page.getByRole('button',{name:'Lưu model phân tích',exact:true}).click();
      await page.getByText(/Đã chọn model Codex · .+ để dùng khi phân tích\./u).waitFor();
      assert.equal(selectedAnalysisModel(workerDb).provider,'codex');
    } else {
      await page.locator('input[name="model"][value="gemini:gemini-4-neon-high"]').check();
      await page.getByRole('button',{name:'Lưu model phân tích',exact:true}).click();
      await page.getByText('Đã chọn model Gemini · Gemini 4 Neon (High) để dùng khi phân tích.').waitFor();
      assert.deepEqual(selectedAnalysisModel(workerDb),{provider:'gemini',id:'gemini-4-neon-high'});
    }
    for (const width of [1024,768,390,320]) {
      await page.setViewportSize({width,height:820});
      for (const view of ['offers','rates','messages','expired','operations','groups','report']) {
        await page.locator('[data-view='+view+']').click();
        await page.locator('#content[aria-busy=false]').waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), view + ' at ' + width);
      }
    }
    if (process.env.DIMO_UI_SCREENSHOTS === '1') {
      await page.setViewportSize({width:390,height:820});
      await page.locator('[data-view=offers]').click();
      await page.locator('[data-compare]').first().waitFor();
      await page.screenshot({path:'docs/ui/screenshots/after-mobile.png',fullPage:true});
    }
    assert.deepEqual(errors,[]);
  } finally {
    workerAbort.abort();
    try { await worker; }
    finally { workerDb?.close(); }
    await browser.close();
  }
});

test('startup preflight enforces skip rules, cancels active check on skip, auto-enters on success, and offers read-only fallback', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-preflight-'));
  let dashboard;
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
    }
  });
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  skipAutoTours(db);
  db.close();

  let scenario = 'all-ok';
  let geminiAborted = false;
  dashboard = await startDashboard(dirs, {
    preflightCheck: async (_store, _dirs, step, { signal }) => {
      if(step==='system') return {ok:true,step,detail:'Đủ Node.js, thư viện, Chrome, Codex CLI, Gemini và thư mục dữ liệu.',items:[]};
      if(step==='gmail') return {ok:true,step,detail:'Đã xác minh Gmail công việc.'};
      if (scenario === 'all-ok') {
        if (step === 'chrome') return { ok: true, step, detail: 'Đã kết nối Chrome.' };
        if (step === 'zalo') return { ok: true, step, detail: 'Đã đăng nhập Zalo.' };
        if (step === 'codex') return { ok: true, step, activeModel: 'GPT-6.2-Sol', isSelectedEngine: true, detail: 'Đang dùng để phân tích · GPT-6.2-Sol' };
        return { ok: true, step, activeModel: 'Gemini 4 Neon (High)', isSelectedEngine: false, detail: 'Sẵn sàng (27 model)' };
      }
      if (scenario === 'skip-gemini') {
        if (step === 'chrome') return { ok: true, step, detail: 'Đã kết nối Chrome.' };
        if (step === 'zalo') return { ok: true, step, detail: 'Đã đăng nhập Zalo.' };
        if (step === 'codex') return { ok: true, step, activeModel: 'GPT-6.2-Sol', isSelectedEngine: true, detail: 'Đang dùng để phân tích · GPT-6.2-Sol' };
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ ok: true, step, detail: 'Sẵn sàng' }), 15000);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            geminiAborted = true;
            reject(new Error('PREFLIGHT_ABORTED'));
          }, { once: true });
        });
      }
      if (step === 'chrome') return { ok: true, step, detail: 'Đã kết nối Chrome.' };
      if (step === 'zalo') return { ok: false, step, code: 'LOGIN_REQUIRED', canLogin: true, message: 'Phiên Zalo chưa đăng nhập.' };
      return { ok: false, step, code: 'CODEX_MODEL_SCAN_FAILED', message: 'Chưa kết nối được AI.' };
    },
  });

  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  // 1. All 4 pass -> displays models and auto-enters dashboard
  await page.goto(dashboard.url + '&preflight=1');
  await page.locator('#preflight-screen').waitFor({ state: 'visible' });
  await page.getByText('Model đang dùng: GPT-6.2-Sol').waitFor();
  await page.getByText('Model khả dụng: Gemini 4 Neon (High)').waitFor();
  await page.locator('#preflight-screen').waitFor({ state: 'hidden', timeout: 5000 });

  // 2. Skip allowed once Zalo + Codex are OK while Gemini is running -> aborts backend Gemini check
  scenario = 'skip-gemini';
  await page.locator('#open-preflight').click();
  await page.locator('#preflight-screen').waitFor({ state: 'visible' });
  await page.locator('[data-step="gemini"][data-status="running"]').waitFor();
  await page.locator('#preflight-skip:not([disabled])').click();
  await page.locator('#preflight-screen').waitFor({ state: 'hidden' });
  assert.match(await page.locator('#notice').innerText(), /Đã bỏ qua bước Kiểm tra Gemini/);
  for (let i = 0; i < 20 && !geminiAborted; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(geminiAborted, true);

  // 3. Blocked when Zalo fails -> Skip stays disabled, error shown, read-only secondary button works
  scenario = 'blocked';
  await page.locator('#open-preflight').click();
  await page.locator('#preflight-screen').waitFor({ state: 'visible' });
  await page.getByText('Phiên Zalo chưa đăng nhập.').waitFor();
  await page.locator('#preflight-readonly').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#preflight-skip').isDisabled(), true);
  await page.locator('#preflight-readonly').click();
  await page.locator('#preflight-screen').waitFor({ state: 'hidden' });
  assert.match(await page.locator('#notice').innerText(), /chế độ xem dữ liệu đã lưu cục bộ/);
  assert.deepEqual(errors, []);
});

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const TINY_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n' +
  '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\nxref\n0 4\n0000000000 65535 f \n' +
  '0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n',
  'utf8',
);

test('source file viewer mints scoped tickets, previews verified PDF/images inline, and forces attachment for non-previewable files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-fileview-'));
  let dashboard;
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
    }
  });
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  addGroup(db, { id: 'grp-file', name: 'Khách sạn Biển Xanh - DIMO', openApproved: true });
  const group = db.prepare("SELECT * FROM groups WHERE id='grp-file'").get();
  const fakeDocx = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from('synthetic-docx')]);
  const disguisedHtml = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');
  ingest(db, dirs, group, {
    checkpoint: { tail: 'm3' },
    events: [
      { source: 'mock', accountId: 'synthetic', groupId: 'grp-file', sourceId: 'm1', kind: 'document',
        text: 'Gửi bảng giá PDF 2027', sentAt: '2026-12-01T02:00:00.000Z',
        attachments: [{ kind: 'document', name: 'Bang Gia 2027.pdf', mime: 'application/pdf', bytes: TINY_PDF }] },
      { source: 'mock', accountId: 'synthetic', groupId: 'grp-file', sourceId: 'm2', kind: 'image',
        text: 'Ảnh bảng giá 2027', sentAt: '2026-12-01T02:01:00.000Z',
        attachments: [{ kind: 'image', name: 'Bang_Gia_Anh.png', mime: 'image/png', bytes: TINY_PNG }] },
      { source: 'mock', accountId: 'synthetic', groupId: 'grp-file', sourceId: 'm3', kind: 'document',
        text: 'Tệp docx và html giả mạo', sentAt: '2026-12-01T02:02:00.000Z',
        attachments: [
          { kind: 'document', name: 'HopDong.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: fakeDocx },
          { kind: 'document', name: 'evil.pdf', mime: 'application/pdf', bytes: disguisedHtml },
        ] },
    ],
  });
  const atts = db.prepare('SELECT id, message_id, name FROM attachments ORDER BY id').all();
  db.prepare("UPDATE attachments SET ocr_status='complete', ocr_text=? WHERE id=?").run(
    'KHÁCH SẠN BIỂN XANH\nÁp dụng 01/01/2027 - 31/12/2027\nĐơn vị: VND phòng/đêm\nDeluxe | 1.200.000',
    atts[0].id,
  );
  db.prepare("UPDATE attachments SET ocr_status='complete', ocr_text=? WHERE id=?").run(
    'KHÁCH SẠN BIỂN XANH\nÁp dụng 01/01/2027 - 31/12/2027\nĐơn vị: VND phòng/đêm\nSuite | 1.800.000',
    atts[1].id,
  );
  const pdfSheet = saveRateSheet(db, {
    groupId: 'grp-file',
    source: { messageId: atts[0].message_id, attachmentId: atts[0].id },
    property: { name: 'Khách sạn Biển Xanh', province_city: 'Đà Nẵng' },
    rate_type: 'CONTRACT',
    currency: 'VND',
    stay_start: '2027-01-01',
    stay_end: '2027-12-31',
    sheet_excerpts: ['Áp dụng 01/01/2027 - 31/12/2027', 'Đơn vị: VND phòng/đêm'],
    lines: [{ room: 'Deluxe', price: 1200000, currency: 'VND', unit: 'phòng/đêm', excerpt: 'Deluxe | 1.200.000' }],
  });
  const pngSheet = saveRateSheet(db, {
    groupId: 'grp-file',
    source: { messageId: atts[1].message_id, attachmentId: atts[1].id },
    property: { name: 'Khách sạn Biển Xanh', province_city: 'Đà Nẵng' },
    rate_type: 'TA',
    currency: 'VND',
    stay_start: '2027-01-01',
    stay_end: '2027-12-31',
    sheet_excerpts: ['Áp dụng 01/01/2027 - 31/12/2027', 'Đơn vị: VND phòng/đêm'],
    lines: [{ room: 'Suite', price: 1800000, currency: 'VND', unit: 'phòng/đêm', excerpt: 'Suite | 1.800.000' }],
  }, { vision: true });
  confirmPropertyContract(db, dirs, { propertyId: pdfSheet.property_id, sourceKind: 'attachment', fileId: atts[2].id, confirmed: true });
  skipAutoTours(db);
  db.close();

  dashboard = await startDashboard(dirs);
  const url = new URL(dashboard.url);
  const token = new URLSearchParams(url.hash.slice(1)).get('session');
  const headers = { 'x-dimo-session': token, origin: url.origin, 'content-type': 'application/json' };

  // Auth & unknown ticket checks
  assert.equal((await fetch(url.origin + '/api/source-file/ticket', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: url.origin },
    body: JSON.stringify({ kind: 'rate_sheet', id: pdfSheet.id }),
  })).status, 403);
  assert.equal((await fetch(url.origin + '/api/source-file/ticket', {
    method: 'POST', headers: { 'x-dimo-session': token, origin: 'http://evil.test', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'rate_sheet', id: pdfSheet.id }),
  })).status, 403);
  assert.equal((await fetch(url.origin + '/api/file-view/' + 'a'.repeat(64) + '/missing.pdf')).status, 404);

  // PDF rate sheet -> inline application/pdf
  const pdfTicket = await (await fetch(url.origin + '/api/source-file/ticket', {
    method: 'POST', headers, body: JSON.stringify({ kind: 'rate_sheet', id: pdfSheet.id }),
  })).json();
  assert.equal(pdfTicket.inline, true);
  const pdfRes = await fetch(url.origin + pdfTicket.url);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.match(pdfRes.headers.get('content-disposition'), /^inline; filename\*=UTF-8''Bang%20Gia%202027\.pdf$/u);
  assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await pdfRes.arrayBuffer()), TINY_PDF);

  // PNG rate sheet -> inline image/png
  const pngTicket = await (await fetch(url.origin + '/api/source-file/ticket', {
    method: 'POST', headers, body: JSON.stringify({ kind: 'rate_sheet', id: pngSheet.id }),
  })).json();
  assert.equal(pngTicket.inline, true);
  const pngRes = await fetch(url.origin + pngTicket.url);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.match(pngRes.headers.get('content-disposition'), /^inline;/u);

  // Disguised HTML named .pdf -> NEVER inline, forced octet-stream attachment
  const evilTicket = await (await fetch(url.origin + '/api/source-file/ticket', {
    method: 'POST', headers, body: JSON.stringify({ kind: 'attachment', id: atts[3].id }),
  })).json();
  assert.equal(evilTicket.inline, false);
  const evilRes = await fetch(url.origin + evilTicket.url);
  assert.equal(evilRes.headers.get('content-type'), 'application/octet-stream');
  assert.match(evilRes.headers.get('content-disposition'), /^attachment;/u);

  if (process.env.DIMO_TEST_BROWSER === '1') {
    browser = await chromium.launch({ channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(dashboard.url);
    await page.locator('[data-view=hotels]').click();
    await page.locator('[data-rate-sheet="' + pngSheet.id + '"] [data-file-open]').waitFor();

    // Open PNG rate sheet in a new browser tab
    const [pngTab] = await Promise.all([
      page.waitForEvent('popup'),
      page.locator('[data-rate-sheet="' + pngSheet.id + '"] [data-file-open]').click(),
    ]);
    await pngTab.waitForURL(/\/api\/file-view\/[0-9a-f]{64}\//u);
    const dims = await pngTab.evaluate(() => {
      const img = document.querySelector('img');
      return img ? { w: img.naturalWidth, h: img.naturalHeight } : null;
    });
    assert.deepEqual(dims, { w: 1, h: 1 });
    await pngTab.close();

    // Open PDF rate sheet in a new browser tab
    const [pdfTab] = await Promise.all([
      page.waitForEvent('popup'),
      page.locator('[data-rate-sheet="' + pdfSheet.id + '"] [data-file-open]').click(),
    ]);
    await pdfTab.waitForURL(/\/api\/file-view\/[0-9a-f]{64}\/Bang%20Gia%202027\.pdf$/u);
    await pdfTab.close();

    // Click Mở tệp gốc on DOCX confirmed contract -> downloads directly
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('.contract-row.confirmed [data-file-open]').click(),
    ]);
    assert.equal(download.suggestedFilename(), 'HopDong.docx');
    assert.deepEqual(errors, []);
  }
});
