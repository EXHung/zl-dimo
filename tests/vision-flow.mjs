// Automated acceptance of the analysis → "Tiếp tục bằng Codex" flow through the DIMO shortcut, on synthetic data.
// Runs on Windows and macOS (the macOS GitHub Actions workflow uses it). Uses real model quota.
//   node tests/vision-flow.mjs
// DIMO_FLOW_ENGINE picks the analysis engine: gemini (default on Windows) or codex. Gemini (agy) is locked on macOS,
// so there the run uses Codex alone: the dashboard must show Gemini as locked, Codex analyses the whole batch, and the
// image pass works on messages deferred the way a Gemini batch does it (a store prepared on Windows).
// DIMO_REPORT=PATH writes the JSON report there. On macOS, DIMO_ALLOW_LAUNCHAGENT=1 lets the run register a
// temporary LaunchAgent for the analysis and remove it afterwards; without it the analysis runs with the
// minimal PATH a LaunchAgent gets. Everything the run starts is stopped and its temporary folder is removed.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { project } from '../src/runtime.mjs';

const mac = platform() === 'darwin';
const engine = process.env.DIMO_FLOW_ENGINE ?? (mac ? 'codex' : 'gemini');
if (!['gemini', 'codex'].includes(engine) || (mac && engine === 'gemini')) throw new Error('DIMO_FLOW_ENGINE must be codex on macOS, gemini or codex elsewhere');
const windows = platform() === 'win32';
const helper = join(project, 'tests', 'vision-acceptance.mjs');
const cli = join(project, 'src', 'cli.mjs');
const report = { engine, system: { platform: platform(), release: release(), arch: arch(), node: process.versions.node }, steps: [] };
if (mac) report.system.macos = spawnSync('sw_vers', { encoding: 'utf8' }).stdout.trim().replace(/\s+/gu, ' ');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (args, env) => JSON.parse(execFileSync(process.execPath, [helper, ...args], { encoding: 'utf8', env: env ?? process.env }));

async function step(name, action) {
  const started = Date.now();
  try {
    const detail = await action();
    report.steps.push({ name, ok: true, seconds: Math.round((Date.now() - started) / 1000), ...(detail ? { detail } : {}) });
    console.log('PASS', name, detail ? JSON.stringify(detail) : '');
  } catch (error) {
    report.steps.push({ name, ok: false, seconds: Math.round((Date.now() - started) / 1000), error: error.message.slice(0, 600) });
    console.log('FAIL', name, error.message);
    throw error;
  }
}

async function until(check, { timeoutMs, everyMs = 2000, what }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('TIMEOUT ' + what);
    await delay(everyMs);
  }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

function children(pid) {
  if (windows) {
    const out = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `$all = Get-CimInstance Win32_Process; function t($p) { foreach ($c in $all | Where-Object { $_.ParentProcessId -eq $p }) { $c.ProcessId; t $c.ProcessId } }; t ${pid}`],
    { encoding: 'utf8' }).stdout;
    return out.split(/\s+/u).filter(Boolean).map(Number);
  }
  const direct = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split(/\s+/u).filter(Boolean).map(Number);
  return direct.flatMap(child => [child, ...children(child)]);
}

// Opens the shortcut the way a person does: Explorer on Windows, LaunchServices (as Finder does) on macOS.
function launch(shortcut) {
  if (windows) execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Process -FilePath $env:DIMO_SHORTCUT'],
    { env: { ...process.env, DIMO_SHORTCUT: shortcut } });
  else execFileSync('open', [shortcut]);
}

async function session(dataDir, previousPid = null) {
  const file = join(dataDir, 'dashboard-session.json');
  return until(() => {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      return value.pid !== previousPid && alive(value.pid) ? value : null;
    } catch { return null; }
  }, { timeoutMs: 60000, everyMs: 500, what: 'dashboard session' });
}

function shortcutError(base) {
  try {
    const codes = readFileSync(join(base, 'shortcut.stderr'), 'utf8').trim().split(/\r?\n/u)
      .filter(line => /^[A-Z][A-Z0-9_]{2,70}$/.test(line));
    return codes.at(-1) ?? null;
  } catch { return null; }
}

// What this runner allows by itself: a visible Chrome on a fresh profile started from this process, not through the
// shortcut, first as DIMO starts it and then without the GPU. It tells a runner that cannot show a visible Chrome
// apart from a fault in the way DIMO starts its Chrome.
async function visibleChromeProbe(base) {
  const result = {};
  for (const [name, args] of [['standard', []], ['gpu-disabled', ['--disable-gpu']]]) {
    const dir = join(base, 'visible-chrome-probe-' + name);
    const started = Date.now();
    let context = null;
    try {
      context = await chromium.launchPersistentContext(dir, { channel: 'chrome', headless: false, viewport: null, timeout: 45000,
        ...(args.length ? { args } : {}) });
      result[name] = { ok: true, seconds: Math.round((Date.now() - started) / 1000) };
    } catch (error) {
      result[name] = { ok: false, seconds: Math.round((Date.now() - started) / 1000), error: String(error.message).split('\n')[0].slice(0, 200) };
    } finally {
      await context?.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    if (result[name].ok) break;
  }
  return result;
}

// The same visible Chrome, started by a Node process spawned the way the shortcut spawns the dashboard (detached, no
// stdio, an IPC channel it then drops) but from this process instead of from the shortcut's app. Together with the
// probe above it tells the spawn mode apart from the app the shortcut runs in.
async function detachedChildProbe(base) {
  const dir = join(base, 'visible-chrome-probe-detached');
  const source = String.raw`
    const { createRequire } = await import('node:module');
    const { chromium } = createRequire(${JSON.stringify(join(project, 'package.json'))})('playwright');
    const started = Date.now();
    let context = null;
    let answer;
    try {
      context = await chromium.launchPersistentContext(${JSON.stringify(dir)}, { channel: 'chrome', headless: false, viewport: null, timeout: 45000 });
      answer = { ok: true, seconds: Math.round((Date.now() - started) / 1000) };
    } catch (error) {
      answer = { ok: false, seconds: Math.round((Date.now() - started) / 1000), error: String(error.message).split('\n')[0].slice(0, 200) };
    }
    await context?.close().catch(() => {});
    process.send(answer, () => process.disconnect());`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { cwd: project, detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ ok: false, error: 'no answer in 90 s' }), 90000);
      child.once('message', answer => { clearTimeout(timer); resolve(answer); });
      child.once('exit', code => { clearTimeout(timer); resolve({ ok: false, error: 'exited ' + code }); });
      child.once('error', () => { clearTimeout(timer); resolve({ ok: false, error: 'could not start probe' }); });
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function sampleChrome(dataDir, pid) {
  const file = join(dataDir, 'chrome-start-sample.txt');
  try {
    spawnSync('sudo', ['-n', 'sample', String(pid), '1', '-file', file], { encoding: 'utf8', timeout: 30000 });
    return readFileSync(file, 'utf8');
  } catch { return ''; }
  finally { rmSync(file, { force: true }); }
}

// While DIMO's Chrome is slow to start: how macOS runs it (priority, role, the app responsible for it), where its main
// thread waits, and the same for the dashboard and for this process. The runner has sudo; elsewhere those parts are empty.
function chromeStartSnapshot(dataDir, dashboardPid) {
  const run = (command, args) => spawnSync(command, args, { encoding: 'utf8', timeout: 30000 }).stdout ?? '';
  const clean = line => line.replace(/(?<=^|[\s='"(])(?:[A-Za-z]:)?[\\/](?:[^\s'"\\/]+[\\/])+[^\s'"]*/gu, '<path>').trimEnd().slice(0, 160);
  const profile = join(dataDir, 'browser-profile');
  const pids = run('pgrep', ['-f', '--', '--user-data-dir=' + profile]).split(/\s+/u).filter(Boolean).map(Number);
  const main = pids.find(pid => !run('ps', ['-o', 'command=', '-p', String(pid)]).includes('--type='));
  const ps = pid => run('ps', ['-o', 'pid=,ppid=,pri=,ni=,stat=,%cpu=,time=', '-p', String(pid)]).trim().replace(/\s+/gu, ' ');
  // A process translated by Rosetta has the Rosetta runtime among its open files.
  const rosetta = pid => /rosetta|\/oah\//iu.test(run('lsof', ['-p', String(pid), '-Fn']));
  const procinfo = pid => run('sudo', ['-n', 'launchctl', 'procinfo', String(pid)]).split('\n')
    .filter(line => /^\s*(?:responsible(?: (?:pid|process))?|spawn(?: type)?|role|jetsam priority|coalition(?: id)?|darwin(?: role)?|qos|background|nap)\s*[:=]/iu.test(line))
    .slice(0, 25).map(line => clean(line.trim()));
  const sample = pid => {
    const out = sampleChrome(dataDir, pid);
    const at = out.indexOf('Call graph:');
    return at < 0 ? [] : out.slice(at).split('\n').slice(1, 45).filter(Boolean)
      .map(line => clean(line.replace(/\s+\(in [^)]*\)/gu, '').replace(/\s*\[0x[0-9a-f,]+\]/giu, '').replace(/\s+\+\s*\d+/gu, '')));
  };
  return {
    chromeProcesses: pids.length,
    chrome: main ? { ps: ps(main), rosetta: rosetta(main), procinfo: procinfo(main), mainThread: sample(main) } : null,
    dashboard: { ps: ps(dashboardPid), rosetta: rosetta(dashboardPid), procinfo: procinfo(dashboardPid) },
    test: { ps: ps(process.pid), rosetta: rosetta(process.pid), procinfo: procinfo(process.pid) },
  };
}

// macOS: identify the Chrome process for this profile and require positive architecture evidence.
function chromeArch(dataDir) {
  const run = (command, args) => spawnSync(command, args, { encoding: 'utf8', timeout: 30000 }).stdout ?? '';
  const pids = run('pgrep', ['-f', '--', '--user-data-dir=' + join(dataDir, 'browser-profile')]).split(/\s+/u).filter(Boolean);
  const main = pids.find(pid => {
    const command = run('ps', ['-o', 'command=', '-p', pid]);
    return command.includes('Google Chrome') && !command.includes('--type=');
  });
  if (!main) return null;
  const sample = sampleChrome(dataDir, main);
  const codeType = /^\s*Code Type:\s*([^\r\n]+)/imu.exec(sample)?.[1] ?? '';
  if (/^ARM-?64\b/iu.test(codeType)) return 'native';
  if (/translated|com\.apple\.rosetta\.exceptionserver/iu.test(sample) || /rosetta|\/oah\//iu.test(run('lsof', ['-p', main, '-Fn']))) {
    return 'x86_64 (Rosetta)';
  }
  return null;
}

// macOS: the shortcut opens DIMO's own Chrome for the dashboard, Zalo and Gmail. Wait until it is open or has failed.
// When it failed, the dashboard's reason (code, Chrome's own log, no paths), a snapshot taken while Chrome was starting
// and two direct tries go to the report. If this runner opens a visible Chrome directly, DIMO is at fault and the step
// fails. If it cannot, the check is recorded as not possible here and the Codex flow goes on; a real Mac covers it.
async function sharedChromeOpen(current, base, dataDir) {
  if (!mac) return null;
  let health = null;
  const started = Date.now();
  let snapshot = null;
  await until(async () => {
    health = await fetch(current.origin + '/api/health', { headers: { 'x-dimo-session': current.token } })
      .then(reply => reply.json()).catch(() => null);
    if (!snapshot && health?.chromeOpening && Date.now() - started > 25000) snapshot = chromeStartSnapshot(dataDir, current.pid);
    return health?.chromeOpen === true || (health && !health.chromeOpening && health.chromeFailure) ? true : null;
  }, { timeoutMs: 150000, everyMs: 1000, what: 'DIMO Chrome to open' }).catch(() => null);
  if (health?.chromeOpen) {
    return { open: true, mode: health.chromeMode, dashboardArch: health.arch, chrome: chromeArch(dataDir),
      seconds: Math.round((Date.now() - started) / 1000) };
  }
  report.chrome ??= {};
  report.chrome.failures = [...(report.chrome.failures ?? []), { shortcut: shortcutError(base),
    ...(health?.chromeFailure ?? { opening: !!health?.chromeOpening }), ...(snapshot ? { snapshot } : {}) }];
  report.chrome.probe ??= { direct: await visibleChromeProbe(base), detachedChild: await detachedChildProbe(base) };
  const failure = JSON.stringify(report.chrome.failures.at(-1)).slice(0, 400);
  if (report.chrome.probe.detachedChild.ok || Object.values(report.chrome.probe.direct).some(item => item.ok)) {
    throw new Error('DIMO Chrome did not open although this runner opens a visible Chrome: ' + failure);
  }
  console.log('NOTE this runner cannot open a visible Chrome; DIMO Chrome is left to the real Mac check', JSON.stringify(report.chrome.probe));
  return { skipped: 'runner cannot open a visible Chrome', probe: report.chrome.probe };
}

function visionJob(dataDir) {
  const out = spawnSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});
    const row=db.prepare("SELECT value FROM settings WHERE key='vision_job'").get();console.log(row?.value ?? 'null');`,
  join(dataDir, 'dimo.sqlite')], { encoding: 'utf8' });
  assert.equal(out.status, 0, 'cannot read the synthetic vision job');
  return JSON.parse(out.stdout);
}

async function completedPass(page, dataDir, jobId) {
  const job = await until(() => {
    const current = visionJob(dataDir);
    return current?.id === jobId && !['queued', 'running'].includes(current.status) ? current : null;
  }, { timeoutMs: 15 * 60000, what: 'Codex pass completion' });
  const result = { status: job.status, processed: job.processed, needsReview: job.needsReview, remaining: job.remaining, error: job.error };
  assert.equal(job.status, 'done', JSON.stringify(result));
  assert.equal(job.remaining, 0, JSON.stringify(result));
  assert.equal(job.processed + job.needsReview, 1, JSON.stringify(result));
  await page.getByText(`Codex đã xử lý ${job.processed} tin, còn 0 tin chờ.`).waitFor();
  return result;
}

// The analysis a scan would run. On macOS it runs from launchd, so it gets launchd's environment, not Terminal's.
async function analyze(base, dataDir) {
  const output = join(base, 'analyze.json');
  if (mac && process.env.DIMO_ALLOW_LAUNCHAGENT === '1') {
    const label = 'vn.dimotravel.acceptance.analyze.' + process.pid;
    const plist = join(base, label + '.plist');
    const errors = join(base, 'analyze.err');
    const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[process.execPath, cli, 'analyze', '--live', '--data-dir', dataDir].map(arg => '<string>' + escape(arg) + '</string>').join('')}</array>
<key>EnvironmentVariables</key><dict><key>DIMO_CODEX_DIAGNOSTICS</key><string>1</string></dict>
<key>StandardOutPath</key><string>${escape(output)}</string>
<key>StandardErrorPath</key><string>${escape(errors)}</string>
<key>RunAtLoad</key><true/>
</dict></plist>
`);
    const domain = 'gui/' + process.getuid();
    execFileSync('launchctl', ['bootstrap', domain, plist]);
    try {
      const result = await until(() => { try { return JSON.parse(readFileSync(output, 'utf8')); } catch { return null; } },
        { timeoutMs: 15 * 60000, everyMs: 5000, what: 'LaunchAgent analysis' });
      // Only DIMO's fixed diagnostic codes go into the public acceptance report.
      const diagnostics = readFileSync(errors, 'utf8').split(/\r?\n/u)
        .filter(line => line.startsWith('DIMO_CODEX_DIAGNOSTICS '))
        .map(line => JSON.parse(line.slice('DIMO_CODEX_DIAGNOSTICS '.length)));
      return { ...result, diagnostics };
    } finally { spawnSync('launchctl', ['bootout', domain + '/' + label]); }
  }
  const env = mac ? { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...(process.env.GEMINI_API_KEY ? { GEMINI_API_KEY: process.env.GEMINI_API_KEY } : {}) } : process.env;
  const child = spawn(process.execPath, [cli, 'analyze', '--live', '--data-dir', dataDir], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.on('data', chunk => { text += chunk; });
  const code = await new Promise(resolve => child.once('close', resolve));
  if (code !== 0) throw new Error('analyze exited ' + code);
  return JSON.parse(text);
}

let base;
let browser;
try {
  let dataDir;
  let imagePrice;
  let shortcut;
  let current;
  let page;
  await step('setup synthetic store and shortcut', () => {
    ({ base, dataDir, imagePrice } = json(['setup']));
    // The synthetic store asks DIMO for Chrome's own start-up log when its Chrome is slow to open (see shared-chrome.mjs).
    if (mac) writeFileSync(join(dataDir, 'chrome-diagnostics'), '');
    ({ shortcut } = json(['shortcut', base]));
    if (mac) {
      const launcher = join(shortcut, 'Contents', 'MacOS', 'dimo-travel');
      assert.ok(spawnSync('test', ['-x', launcher]).status === 0, 'the app launcher is executable');
      const target = "'" + join(base, 'shortcut.stderr').replaceAll("'", "'\\''") + "'";
      const script = readFileSync(launcher, 'utf8');
      assert.ok(script.includes('>/dev/null 2>&1'), 'the launcher has a diagnostics redirect');
      writeFileSync(launcher, script.replace('>/dev/null 2>&1', '>/dev/null 2>> ' + target));
    }
    return { base, shortcut, spaceInPath: base.includes(' ') };
  });
  await step('open the shortcut and detect the CLIs', async () => {
    launch(shortcut);
    current = await session(dataDir);
    const chrome = await sharedChromeOpen(current, base, dataDir);
    browser = await chromium.launch({ channel: 'chrome' });
    page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.goto(current.origin + '/#session=' + current.token + '&preflight=1');
    const steps = page.locator('#preflight-steps');
    await until(async () => /Kiểm tra Gemini[\s\S]*(Sẵn sàng|Lỗi|Tạm khóa)/u.test(await steps.innerText()) &&
      /Kiểm tra Codex[\s\S]*(Sẵn sàng|Lỗi)/u.test(await steps.innerText()), { timeoutMs: 180000, what: 'Codex and Gemini checks' });
    const text = await steps.innerText();
    assert.match(text, /Codex CLI\s*Đã cài/u);
    assert.equal(await page.locator('[data-step="codex"]').getAttribute('data-status'), 'ok', 'Codex is installed, signed in and has models');
    if (mac) {
      assert.match(text, /Gemini \(lệnh agy\)\s*Tạm khóa trên macOS/u);
      assert.equal(await page.locator('[data-step="gemini"]').getAttribute('data-status'), 'locked');
    } else if (engine === 'gemini') assert.match(text, /Gemini \(lệnh agy\)\s*Đã cài/u);
    return { pid: current.pid, gemini: await page.locator('[data-step="gemini"]').getAttribute('data-status'), ...(mac ? { chrome } : {}) };
  });
  await step(engine === 'gemini' ? 'choose Gemini in the dashboard' : 'choose Codex in the dashboard', async () => {
    await page.getByRole('button', { name: 'Chỉ xem dữ liệu đã lưu' }).click();
    await page.getByRole('heading', { name: 'Thao tác', exact: true }).waitFor();
    await delay(1500);
    if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
    await page.locator('details.model-picker > summary').click();
    if (engine === 'gemini') {
      await page.locator('label.model-option', { hasText: 'Gemini 4 Neon (Medium)' }).click();
      await page.getByRole('button', { name: 'Lưu model phân tích' }).click();
      await page.locator('#codex-models-panel', { hasText: 'Gemini 4 Neon (Medium)' }).waitFor();
      return null;
    }
    const geminiOptions = page.locator('input[name="model"][value^="gemini:"]');
    if (mac) {
      await page.locator('[data-gemini-locked]').waitFor();
      for (const option of await geminiOptions.all()) assert.equal(await option.isDisabled(), true, 'Gemini cannot be chosen on macOS');
    }
    const codexOption = page.locator('input[name="model"][value^="codex:"]').first();
    const model = (await codexOption.getAttribute('value')).slice('codex:'.length);
    await codexOption.check();
    await page.getByRole('button', { name: 'Lưu model phân tích' }).click();
    await page.getByText(/Đã chọn model Codex · .+ để dùng khi phân tích\./u).waitFor();
    return { model, geminiOptionsLocked: mac ? await geminiOptions.count() : 0 };
  });
  await step(engine === 'gemini' ? 'Gemini settles what text and OCR prove' : 'Codex analyses the whole batch, picture included', async () => {
    const result = await analyze(base, dataDir);
    if (engine === 'gemini') {
      assert.equal(result.outcome, 'image_required');
      assert.equal(result.image.waiting, 1);
      return { outcome: result.outcome, waiting: result.image.waiting, reason: result.image.reasons[0]?.reason };
    }
    assert.equal(result.outcome, 'processed', JSON.stringify({ outcome: result.outcome, pending: result.pending, diagnostics: result.diagnostics }));
    assert.equal(result.image.waiting, 0);
    const imageEvidence = json(['check-image', base, String(imagePrice)]);
    // A store prepared where Gemini runs can still hold messages waiting for an image reader.
    json(['add-waiting', base]);
    return { outcome: result.outcome, pending: result.pending, imageEvidence, deferredForImagePass: 1 };
  });
  const continueWithCodex = async ({ doubleClick = false } = {}) => {
    const control = page.getByRole('button', { name: 'Tiếp tục bằng Codex' });
    if (doubleClick) await control.dblclick(); else await control.click();
    await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  };
  await step('notice, double click, repeated request and reload start one Codex pass', async () => {
    await page.goto(current.origin + '/#session=' + current.token);
    await page.getByText('Có 1 tin cần đọc ảnh gốc. Đổi sang Codex để xử lý tiếp.').waitFor();
    await continueWithCodex({ doubleClick: true });
    // Once the pass from the button is recorded, a repeated request must join it instead of starting another.
    const job = await until(() => visionJob(dataDir), { timeoutMs: 30000, everyMs: 500, what: 'pass recorded' });
    const again = await page.evaluate(async token => (await fetch('/api/vision/continue', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dimo-session': token }, body: JSON.stringify({ confirmed: true }) })).json(), current.token);
    assert.ok(again.started === false || again.error === 'VISION_NOTHING_WAITING', JSON.stringify(again));
    await page.reload();
    return completedPass(page, dataDir, job.id);
  });
  await step('a dashboard killed mid-pass leaves no Codex process and resumes', async () => {
    json(['add-waiting', base]);
    await page.reload();
    await page.getByText('Có 1 tin cần đọc ảnh gốc.').waitFor();
    const previousJob = visionJob(dataDir);
    await continueWithCodex();
    const running = await until(() => {
      const pids = children(current.pid);
      const job = visionJob(dataDir);
      if (!job || job.id === previousJob.id || job.status === 'queued') return null;
      assert.equal(job.status, 'running', 'Codex completed before the restart could be tested');
      return pids.length ? { jobId: job.id, pids } : null;
    }, { timeoutMs: 120000, what: 'Codex started' });
    await delay(10000);
    const started = [...new Set([...running.pids, ...children(current.pid)])];
    assert.equal(visionJob(dataDir)?.status, 'running', 'Codex completed before the restart could be tested');
    process.kill(current.pid, 'SIGKILL');
    const stopped = [current.pid, ...started];
    const left = await until(() => { const rest = stopped.filter(alive); return rest.length ? null : 'none'; },
      { timeoutMs: 180000, everyMs: 5000, what: 'dashboard and child processes to exit' }).catch(() => stopped.filter(alive));
    if (Array.isArray(left)) {
      for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch {}
      throw new Error('processes still running after the dashboard died: ' + left.join(','));
    }
    const previous = current.pid;
    launch(shortcut);
    try { current = await session(dataDir, previous); }
    catch (error) { throw new Error(`${error.message} (shortcut: ${shortcutError(base) ?? 'no error code'})`); }
    // The Chrome of the killed dashboard has closed (checked above); the new dashboard opens DIMO's Chrome again.
    const chromeAgain = await sharedChromeOpen(current, base, dataDir);
    await page.goto(current.origin + '/#session=' + current.token);
    await page.getByText('Lượt Codex trước bị dừng giữa chừng.', { exact: false }).waitFor();
    await continueWithCodex();
    const resumed = await until(() => {
      const job = visionJob(dataDir);
      return job && job.id !== running.jobId ? job : null;
    }, { timeoutMs: 30000, everyMs: 500, what: 'resumed pass recorded' });
    return { childProcesses: started.length, ...(mac ? { chromeAgain } : {}), resumed: await completedPass(page, dataDir, resumed.id) };
  });
  await step('store check', () => {
    const output = execFileSync(process.execPath, [helper, 'check', base, engine], { encoding: 'utf8' });
    assert.match(output, /vision acceptance check passed/u);
  });
} catch {
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (base) {
    try { report.cleanup = json(['cleanup', base]); } catch (error) { report.cleanup = { error: error.message }; }
    if (existsSync(base)) rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  report.ok = report.steps.length === 7 && report.steps.every(item => item.ok) && report.cleanup?.removed === true;
  if (!report.ok) process.exitCode = 1;
  const text = JSON.stringify(report, null, 2) + '\n';
  if (process.env.DIMO_REPORT) writeFileSync(process.env.DIMO_REPORT, text);
  process.stdout.write(text);
}
