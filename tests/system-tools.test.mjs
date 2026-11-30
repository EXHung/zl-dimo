import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { openStore, setSetting } from '../src/database.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { paths } from '../src/runtime.mjs';
import { checkEnvironment, codexAppCandidates, geminiLocked, installCommand, openInstaller, resolveTool } from '../src/tools.mjs';
import { checkPreflightStep } from '../src/preflight.mjs';
import { skipAutoTours } from './tour-helper.mjs';

const windows = process.platform === 'win32';

// Temporary folder removed after everything opened in it (databases, servers, browsers) is closed, newest first.
function scratch(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const closers = [];
  t.after(async () => {
    try { for (const close of closers.reverse()) await close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  });
  return { root, closers };
}

function fakeExecutable(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, windows ? '' : '#!/bin/sh\n');
  if (!windows) chmodSync(path, 0o755);
  return path;
}

test('analysis CLIs are found in settings, on PATH or where the official installers put them', t => {
  const { root, closers } = scratch(t, 'dimo-tools-');
  const db = openStore(paths('mock', join(root, 'data')));
  closers.push(() => db.close());
  const exe = name => windows ? name + '.exe' : name;
  const empty = { PATH: '' };
  if (windows) {
    assert.equal(resolveTool(db, 'codex', { env: empty }), null);
    assert.equal(resolveTool(db, 'gemini', { env: empty }), null);
  }
  const bin = join(root, 'bin');
  const codex = fakeExecutable(join(bin, exe('codex')));
  assert.deepEqual(resolveTool(db, 'codex', { env: { PATH: bin } }), { command: codex, prefix: [] });
  // A saved absolute path wins; a saved path that no longer exists falls back to the search.
  const saved = fakeExecutable(join(root, 'app', exe('codex')));
  setSetting(db, 'manual_codex_command', saved);
  assert.equal(resolveTool(db, 'codex', { env: empty }).command, saved);
  setSetting(db, 'manual_codex_command', join(root, 'gone', exe('codex')));
  assert.equal(resolveTool(db, 'codex', { env: { PATH: bin } }).command, codex);
  // npm's global install is started through its JavaScript launcher with Node (codex.cmd needs a shell on Windows).
  const prefix = join(root, 'npm-prefix');
  const launcher = join(windows ? join(prefix, 'node_modules') : join(prefix, 'lib', 'node_modules'), '@openai', 'codex', 'bin', 'codex.js');
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, '');
  assert.deepEqual(resolveTool(db, 'codex', { env: { PATH: '', npm_config_prefix: prefix } }),
    { command: process.execPath, prefix: [launcher] });
  if (windows) {
    const agy = fakeExecutable(join(root, 'local', 'agy', 'bin', 'agy.exe'));
    assert.deepEqual(resolveTool(db, 'gemini', { env: { PATH: '', LOCALAPPDATA: join(root, 'local') } }), { command: agy, prefix: [] });
  }
});

test('start-up check lists what is missing and which parts can be installed', async t => {
  const { root, closers } = scratch(t, 'dimo-env-');
  const dirs = paths('mock', join(root, 'data'));
  const db = openStore(dirs);
  closers.push(() => db.close());
  const items = await checkEnvironment(db, dirs, { chrome: false, env: { PATH: '' }, platform: 'win32' });
  const byId = Object.fromEntries(items.map(item => [item.id, item]));
  assert.deepEqual(Object.keys(byId), ['node', 'deps', 'pdf', 'chrome', 'codex', 'gemini', 'storage']);
  assert.equal(byId.pdf.required, false);
  assert.equal(byId.node.ok, true);
  assert.equal(byId.deps.ok, true);
  assert.equal(byId.chrome.ok, false);
  assert.equal(byId.storage.ok, true);
  if (windows) {
    // With neither CLI, at least one becomes required and both offer the official installer.
    for (const tool of ['codex', 'gemini']) {
      assert.equal(byId[tool].ok, false);
      assert.equal(byId[tool].required, true);
      assert.equal(byId[tool].install, tool);
      assert.equal(byId[tool].command, installCommand(tool));
    }
  }
  for (const item of items) assert.doesNotMatch(item.label + item.detail, /antigravity|[a-z]+_[a-z_]+/iu);
  const live = paths('live', join(root, 'live'));
  const liveDb = openStore(live);
  closers.push(() => liveDb.close());
  const liveItems = await checkEnvironment(liveDb, live, { chrome: true, selectors: false, run: async () => { throw new Error('missing'); } });
  assert.equal(liveItems.find(item => item.id === 'selectors').ok, false);
  if (windows || process.platform === 'darwin') assert.equal(liveItems.find(item => item.id === 'service').ok, false);
});

test('installers open a visible terminal with the official command on Windows and macOS only', t => {
  const calls = [];
  const launch = (file, args, options) => { calls.push({ file, args, options }); return { unref() {} }; };
  assert.deepEqual(openInstaller('codex', { platform: 'win32', launch }), { command: 'npm.cmd install -g @openai/codex' });
  const win = calls.pop();
  assert.equal(win.file, 'cmd.exe');
  assert.equal(win.options.windowsVerbatimArguments, true);
  const line = win.args.at(-1);
  assert.match(line, /^start "DIMO Travel" powershell\.exe -NoExit -NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/u);
  const script = Buffer.from(line.split(' ').at(-1), 'base64').toString('utf16le');
  assert.match(script, /npm\.cmd install -g @openai\/codex/u);
  assert.match(script, /Quay lại DIMO Travel và bấm Thử lại/u);
  openInstaller('gemini', { platform: 'win32', launch });
  assert.match(Buffer.from(calls.pop().args.at(-1).split(' ').at(-1), 'base64').toString('utf16le'),
    /irm https:\/\/antigravity\.google\/cli\/install\.ps1 \| iex/u);

  assert.deepEqual(openInstaller('gemini', { platform: 'darwin', launch }),
    { command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' });
  const macCall = calls.pop();
  assert.deepEqual(macCall.args.slice(0, 2), ['-a', 'Terminal']);
  const file = macCall.args[2];
  t.after(() => rmSync(dirname(file), { recursive: true, force: true }));
  assert.match(file, /\.command$/u);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^#!\/bin\/bash\nrm -f -- "\$0"/u);
  assert.match(text, /if curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash; then/u);
  if (!windows) assert.equal(statSync(file).mode & 0o777, 0o700);
  openInstaller('deps', { platform: 'darwin', launch });
  const depsFile = calls.pop().args[2];
  t.after(() => rmSync(dirname(depsFile), { recursive: true, force: true }));
  assert.match(readFileSync(depsFile, 'utf8'), /cd -- '.+' \|\| exit 1\nif npm ci --ignore-scripts --no-fund; then/u);

  assert.throws(() => openInstaller('codex', { platform: 'linux', launch }), /INSTALLER_UNSUPPORTED/u);
  assert.throws(() => openInstaller('rm -rf', { platform: 'win32', launch }));
  assert.equal(calls.length, 0);
});

test('install API needs the page origin, confirmation and a known tool, and stays off in the sample store', async t => {
  const { root, closers } = scratch(t, 'dimo-install-api-');
  const dirs = paths('mock', join(root, 'data'));
  openStore(dirs).close();
  const opened = [];
  let dashboard = await startDashboard(dirs);
  closers.push(() => dashboard.close());
  const call = async (body, origin) => {
    const url = new URL(dashboard.url);
    const response = await fetch(url.origin + '/api/tools/install', { method: 'POST', body: JSON.stringify(body),
      headers: { origin: origin ?? url.origin, 'content-type': 'application/json',
        'x-dimo-session': new URLSearchParams(url.hash.slice(1)).get('session') } });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual(await call({ tool: 'codex', confirmed: true }), { status: 400, body: { error: 'LIVE_MODE_REQUIRED' } });
  await dashboard.close();
  dashboard = await startDashboard(dirs, { installer: async tool => { opened.push(tool); return { command: 'fake ' + tool }; } });
  assert.equal((await call({ tool: 'codex', confirmed: true }, 'http://127.0.0.1:1')).status, 403);
  assert.equal((await call({ tool: 'codex' })).body.error, 'INVALID_ARGUMENTS');
  assert.equal((await call({ tool: 'powershell', confirmed: true })).body.error, 'INVALID_ARGUMENTS');
  assert.deepEqual(await call({ tool: 'gemini', confirmed: true }), { status: 200, body: { ok: true, command: 'fake gemini' } });
  assert.deepEqual(opened, ['gemini']);
});

test('preflight shows missing tools with an install button that confirms the command first', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const { root, closers } = scratch(t, 'dimo-install-ui-');
  const dirs = paths('mock', join(root, 'data'));
  const db = openStore(dirs);
  skipAutoTours(db);
  db.close();
  const opened = [];
  const command = installCommand('codex', 'win32');
  const items = [
    { id: 'node', label: 'Node.js', ok: true, required: true, detail: 'Phiên bản 24' },
    { id: 'codex', label: 'Codex CLI', ok: false, required: true, detail: 'Chưa cài.', install: 'codex', command },
    { id: 'gemini', label: 'Gemini (lệnh agy)', ok: false, required: true, detail: 'Chưa cài.', install: 'gemini',
      command: installCommand('gemini', 'win32') },
  ];
  const dashboard = await startDashboard(dirs, {
    installer: async tool => { opened.push(tool); return { command }; },
    preflightCheck: async (_db, _dirs, step) => {
      if (step === 'system') return { ok: false, step, code: 'SYSTEM_REQUIREMENTS_MISSING', items,
        message: 'Máy còn thiếu: Codex CLI, Gemini (lệnh agy).' };
      if (step === 'codex') return { ok: false, step, code: 'CODEX_CLI_UNAVAILABLE', install: 'codex', command,
        message: 'Chưa cài Codex CLI trên máy này.' };
      if (step === 'gemini') return { ok: false, step, code: 'GEMINI_CLI_UNAVAILABLE', install: 'gemini',
        command: installCommand('gemini', 'win32'), message: 'Chưa cài Gemini (lệnh agy) trên máy này.' };
      return { ok: true, step, detail: 'Sẵn sàng.' };
    },
  });
  closers.push(() => dashboard.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  closers.push(() => browser.close());
  const errors = [];
  for (const [width, height] of [[1366, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(dashboard.url + '&preflight=1');
    const system = page.locator('[data-step="system"]');
    await system.locator('[data-status="error"], .step-items').first().waitFor();
    await page.locator('[data-step="gemini"][data-status="error"]').waitFor();
    assert.equal(await system.locator('.step-items li').count(), 3);
    assert.equal(await page.locator('[data-install="codex"]').count(), 2);
    assert.equal(await page.locator('#preflight-readonly').isVisible(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    assert.doesNotMatch(await page.locator('#preflight-screen').innerText(), /antigravity/iu);
    if (width !== 1366) { await page.close(); continue; }
    await page.locator('[data-step="codex"] [data-install="codex"]').click();
    const confirm = page.locator('#confirm-dialog');
    await confirm.waitFor();
    assert.match(await page.locator('#confirm-text').innerText(), /npm\.cmd install -g @openai\/codex/u);
    await confirm.getByRole('button', { name: 'Quay lại', exact: true }).click();
    assert.deepEqual(opened, []);
    await page.locator('[data-step="gemini"] [data-install="gemini"]').click();
    await confirm.getByRole('button', { name: 'Xác nhận', exact: true }).click();
    await page.getByText('Đã mở cửa sổ cài Gemini (lệnh agy). Cài xong, quay lại đây và bấm Thử lại.').waitFor();
    assert.deepEqual(opened, ['gemini']);
    assert.equal(await page.locator('#preflight-retry').isVisible(), true);
    await page.close();
  }
  assert.deepEqual(errors, []);
  assert.equal(existsSync(join(root, 'data')), true);
});

test('sample connections never count as real sign-ins on the API or dashboard', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const { root, closers } = scratch(t, 'dimo-demo-preflight-');
  const dirs = paths('mock', join(root, 'sample'));
  const db = openStore(dirs);
  skipAutoTours(db);
  const steps = ['chrome', 'zalo', 'gmail'];
  for (const step of steps) {
    const result = await checkPreflightStep(db, dirs, step);
    assert.equal(result.ok, false);
    assert.equal(result.demo, true);
  }
  db.close();

  const live = paths('live', join(root, 'live'));
  const liveDb = openStore(live);
  try {
    assert.equal((await checkPreflightStep(liveDb, live, 'zalo')).code, 'LOGIN_REQUIRED');
    assert.equal((await checkPreflightStep(liveDb, live, 'gmail')).code, 'MAIL_ACCOUNT_REQUIRED');
  } finally { liveDb.close(); }

  const dashboard = await startDashboard(dirs, {
    preflightCheck: (store, paths, step) => steps.includes(step)
      ? checkPreflightStep(store, paths, step) : { ok: true, step },
  });
  closers.push(() => dashboard.close());
  const browser = await chromium.launch({ channel: 'chrome' });
  closers.push(() => browser.close());
  const page = await browser.newPage();
  await page.goto(dashboard.url + '&preflight=1');
  await page.getByText('Đang dùng kho mẫu', { exact: true }).waitFor();
  for (const step of steps) {
    const item = page.locator('[data-step="' + step + '"][data-status="demo"]');
    await item.waitFor();
    assert.equal(await item.getAttribute('data-status'), 'demo');
    assert.match(await item.innerText(), /Chế độ mẫu/u);
  }
  await page.getByRole('button', { name: 'Mở sổ giá mẫu' }).click();
  await page.locator('#preflight-screen').waitFor({ state: 'hidden' });
});

test('the Codex CLI bundled with the Codex desktop app is found without PATH', () => {
  const packages = () => ['OpenAI.Codex_26.9.1.0_x64__abc', 'OpenAI.Codex_26.10.0.0_x64__abc', 'OpenAI.CodexPrimaryRuntime.v26_1.0_x64__def', 'bad;name'];
  assert.deepEqual(codexAppCandidates({ ProgramFiles: join('X:', 'PF') }, 'win32', { listPackages: packages }), [
    join('X:', 'PF', 'WindowsApps', 'OpenAI.Codex_26.10.0.0_x64__abc', 'app', 'resources', 'codex.exe'),
    join('X:', 'PF', 'WindowsApps', 'OpenAI.Codex_26.9.1.0_x64__abc', 'app', 'resources', 'codex.exe'),
  ], 'newest Store package first; other packages ignored');
  assert.deepEqual(codexAppCandidates({}, 'win32', { listPackages: packages }), [], 'a bare test environment is not searched');
  const mac = codexAppCandidates({ HOME: '/Users/sample' }, 'darwin');
  assert.ok(mac.includes('/opt/homebrew/bin/codex'), 'Finder and LaunchAgent processes miss Homebrew on PATH');
  assert.ok(mac.includes('/Applications/Codex.app/Contents/Resources/codex'));
});

test('Gemini (agy) is locked on macOS: Codex alone is required and the Gemini step reports the lock', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-gemini-lock-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  assert.deepEqual([geminiLocked('darwin'), geminiLocked('win32'), geminiLocked('linux')], [true, false, false]);
  const items = Object.fromEntries((await checkEnvironment(db, dirs, { chrome: false, env: { PATH: '' }, platform: 'darwin' })).map(item => [item.id, item]));
  assert.deepEqual([items.gemini.ok, items.gemini.required, items.gemini.detail, items.gemini.install], [false, false, 'Tạm khóa trên macOS.', undefined]);
  assert.equal(items.codex.required, true, 'without Gemini, Codex is the analysis engine that must be installed');
  let called = false;
  const step = await checkPreflightStep(db, dirs, 'gemini', { platform: 'darwin', queryGemini: async () => { called = true; return []; } });
  assert.deepEqual([step.ok, step.locked, step.code, called], [false, true, 'GEMINI_LOCKED_ON_MACOS', false]);
});
