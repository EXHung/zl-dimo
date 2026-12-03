import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { paths } from '../src/runtime.mjs';
import { createSharedChrome, profileHolder } from '../src/shared-chrome.mjs';
import { launchProfile } from '../src/web.mjs';

class Page extends EventEmitter {
  location = 'about:blank';
  navigations = 0;
  closed = false;
  async goto(url) { this.location = url; this.navigations++; }
  async bringToFront() {}
  url() { return this.location; }
  isClosed() { return this.closed; }
  async close() { this.closed = true; }
}

test('one persistent DIMO Chrome context reuses login and dashboard tabs and closes only task tabs', async t => {
  const profile = { profile: '/dimo/existing-zalo-profile' };
  const pages = [new Page()];
  const context = new EventEmitter();
  context.pages = () => pages;
  context.newPage = async () => {
    const page = new Page();
    pages.push(page);
    return page;
  };
  context.close = async () => context.emit('close');
  let launches = 0;
  const chrome = createSharedChrome(profile, { launch: async (dirs, headless) => {
    assert.equal(dirs, profile);
    assert.equal(headless, false);
    launches++;
    return context;
  } });
  t.after(() => chrome.close());
  const urls = [
    ['dashboard', 'http://127.0.0.1:5000/#operations'],
    ['zalo', 'https://chat.zalo.me/'],
    ['gmail', 'https://mail.google.com/'],
  ];
  await Promise.all(urls.map(([name, url]) => chrome.openTab(name, url)));
  await chrome.openTab(...urls[0]);
  assert.equal(launches, 1);
  assert.deepEqual(pages.map(page => [page.url(), page.navigations]), urls.map(([, url]) => [url, 1]));

  const taskPage = await chrome.withTabs(async task => {
    assert.deepEqual(task.pages(), []);
    return task.newPage();
  });
  assert.equal(taskPage.isClosed(), true);
  assert.ok(urls.every(([name]) => chrome.hasTab(name)));
});


// A dashboard that stopped abruptly (killed, or the Mac shut down) leaves its Chrome closing or a lock behind.
test('the next dashboard waits for the old DIMO Chrome and says why it cannot open', async () => {
  const context = () => Object.assign(new EventEmitter(), { pages: () => [], close: async () => {} });
  const chromeFor = ({ holders, launch, releaseMs = 2000 }) => {
    const seen = { launches: 0 };
    const chrome = createSharedChrome({ profile: '/dimo/profile' }, {
      holder: () => holders.length > 1 ? holders.shift() : holders[0],
      launch: async (dirs, headless, options) => { seen.launches++; return launch(seen.launches, options); },
      releaseMs, pollMs: 10,
    });
    return { chrome, seen };
  };

  let run = chromeFor({ holders: [4242, 4242, 4242, null], launch: () => context() });
  await run.chrome.ready();
  assert.equal(run.seen.launches, 1, 'waited for the old Chrome to close, then opened once');

  run = chromeFor({ holders: [4242], launch: () => context(), releaseMs: 50 });
  await assert.rejects(run.chrome.ready(), /BROWSER_PROFILE_IN_USE/);
  assert.equal(run.seen.launches, 0, 'never starts a second Chrome on a profile another Chrome has open');
  assert.equal(run.chrome.lastFailure().code, 'BROWSER_PROFILE_IN_USE');

  run = chromeFor({ holders: [null], launch: attempt => {
    if (attempt === 1) throw Object.assign(new Error('BROWSER_UNAVAILABLE'), { cause: new Error('Browser closed.') });
    return context();
  } });
  await run.chrome.ready();
  assert.equal(run.seen.launches, 2, 'one more try when the first start fails');
  assert.equal(run.chrome.lastFailure(), null);

  const timedOut = () => Object.assign(new Error('BROWSER_UNAVAILABLE'), { cause: Object.assign(new Error([
    'browserType.launchPersistentContext: Timeout 45000ms exceeded.',
    'Call log:',
    '  - <launching> /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/someone/Library/p about:blank',
    '  - [pid=4321][err] [1130/123456.789:ERROR:gpu_init.cc(526)] Passthrough is not supported, GL is disabled',
  ].join('\n')), { name: 'TimeoutError' }) });
  const calls = [];
  run = chromeFor({ holders: [null], launch: (attempt, options) => { calls.push([options.timeout, options.args ?? []]); throw timedOut(); } });
  await assert.rejects(run.chrome.ready(), /BROWSER_LAUNCH_TIMEOUT/);
  assert.deepEqual(calls, [[45000, []], [45000, ['--disable-gpu']]], 'a slow visible Chrome is tried again without the GPU');
  const failure = run.chrome.lastFailure();
  assert.equal(failure.detail, 'browserType.launchPersistentContext: Timeout 45000ms exceeded.');
  assert.equal(failure.tries, 2);
  assert.ok(failure.log.some(line => line.includes('[1130/123456.789:ERROR:gpu_init.cc(526)] Passthrough is not supported')),
    'what Chrome printed while starting is kept');
  assert.ok(!JSON.stringify(failure).includes('someone'), 'the reason carries no paths');
  // Work in the background gets the same answer at once for a while; the shortcut tries again.
  await assert.rejects(run.chrome.ready(), /BROWSER_LAUNCH_TIMEOUT/);
  assert.equal(calls.length, 2, 'no new slow start for a background check right after a failure');
  await assert.rejects(run.chrome.openTab('dashboard', 'about:blank', { force: true }), /BROWSER_LAUNCH_TIMEOUT/);
  assert.equal(calls.length, 4, 'the shortcut tries again');

  run = chromeFor({ holders: [null], launch: (attempt, options) => {
    if (!options.args) throw timedOut();
    return context();
  } });
  await run.chrome.ready();
  assert.equal(run.chrome.mode(), 'gpu-disabled', 'the dashboard says the Chrome draws without the GPU');
  assert.equal(run.chrome.lastFailure(), null);

  run = chromeFor({ holders: [null], launch: () => {
    throw Object.assign(new Error('BROWSER_UNAVAILABLE'), { cause: new Error('Failed to launch /Applications/Google Chrome.app/x at /Users/someone/y') });
  } });
  await assert.rejects(run.chrome.ready(), /BROWSER_UNAVAILABLE/);
  assert.ok(!run.chrome.lastFailure().detail.includes('someone'), 'the reason carries no paths');
});

// Chrome's own lock on macOS: a symlink named SingletonLock that reads "host-pid".
test('a live Chrome lock PID prevents a second launch and stale locks stay with the browser', {
  skip: process.platform === 'win32' && 'Chrome on Windows frees the profile when it exits',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-lock-'));
  try {
    const profile = join(root, 'browser-profile');
    mkdirSync(profile);
    assert.equal(profileHolder(profile), null);
    symlinkSync('synthetic-host-999999999', join(profile, 'SingletonLock'));
    assert.equal(profileHolder(profile), null, 'the process that wrote the lock is gone');
    assert.equal(readlinkSync(join(profile, 'SingletonLock')), 'synthetic-host-999999999');
    rmSync(join(profile, 'SingletonLock'));
    symlinkSync('synthetic-host-' + process.pid, join(profile, 'SingletonLock'));
    assert.equal(readlinkSync(join(profile, 'SingletonLock')), 'synthetic-host-' + process.pid);
    assert.equal(profileHolder(profile), process.pid, 'a live PID is treated as a possible profile holder');
    assert.equal(profileHolder(profile, { platform: 'win32' }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('after the dashboard holding DIMO Chrome is killed, the next dashboard opens the same profile', {
  skip: process.env.DIMO_TEST_BROWSER !== '1' && 'Run with DIMO_TEST_BROWSER=1 and desktop Chrome installed',
  timeout: 120000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-shared-kill-'));
  let chrome = null;
  let holder = null;
  try {
    const dirs = paths('mock', root);
    const headless = (profileDirs, _visible, options) => launchProfile(profileDirs, true, options);
    // A dashboard process with its Chrome open, then killed without any chance to close Chrome.
    const source = `
      const { createSharedChrome } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'src', 'shared-chrome.mjs')).href)});
      const { launchProfile } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'src', 'web.mjs')).href)});
      const chrome = createSharedChrome(${JSON.stringify(dirs)}, { launch: (d, v, o) => launchProfile(d, true, o) });
      await chrome.openTab('dashboard', 'about:blank');
      await chrome.zaloPage();
      console.log('ready');
      setInterval(() => {}, 1000);`;
    holder = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => {
      holder.stdout.on('data', data => { if (String(data).includes('ready')) resolve(); });
      holder.once('exit', code => reject(new Error('the first dashboard exited with ' + code)));
    });
    holder.kill('SIGKILL');
    chrome = createSharedChrome(dirs, { launch: headless });
    await chrome.ready();
    await chrome.openTab('dashboard', 'about:blank');
    assert.ok(chrome.isOpen());
    assert.equal(chrome.lastFailure(), null);
  } finally {
    holder?.kill('SIGKILL');
    await chrome?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});


// Apple silicon: the shortcut is a script, which macOS may start under Rosetta; the dashboard and its Chrome must not.
test('on Apple silicon the shortcut and the dashboard run natively, with x86_64 only as a fallback', async () => {
  const { nativeCommand } = await import('../src/runtime.mjs');
  assert.deepEqual(nativeCommand('/opt/node/bin/node', ['src/cli.mjs', 'dashboard'], { platform: 'darwin', arm: () => true }),
    ['/usr/bin/arch', ['-arm64', '-x86_64', '/opt/node/bin/node', 'src/cli.mjs', 'dashboard']]);
  assert.deepEqual(nativeCommand('/usr/local/bin/node', ['x'], { platform: 'darwin', arm: () => false }), ['/usr/local/bin/node', ['x']]);
  assert.deepEqual(nativeCommand('node.exe', ['x'], { platform: 'win32', arm: () => true }), ['node.exe', ['x']]);
  const { readFileSync } = await import('node:fs');
  const script = readFileSync(new URL('../deploy/macos/create-shortcut.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(script, /<key>LSArchitecturePriority<\/key>\s*<array>\s*<string>arm64<\/string>\s*<string>x86_64<\/string>/u);
  assert.match(script, /<key>LSRequiresNativeExecution<\/key>\s*<true\/>/u);
  assert.match(script, /dimo_native="\/usr\/bin\/arch -arm64 -x86_64"/u);
  assert.match(script, /\$dimo_native \$\{\[nodeBin, cliPath, 'open'/u, 'the launcher starts Node natively');
});
