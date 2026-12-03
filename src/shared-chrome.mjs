import { spawnSync } from 'node:child_process';
import { existsSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchProfile, zaloUrl } from './web.mjs';

// A live PID may still own the profile. Leave ambiguous or stale locks for Chrome itself to resolve atomically.
export function profileHolder(profile, { platform = process.platform } = {}) {
  if (platform === 'win32') return null;
  let target;
  try { target = readlinkSync(join(profile, 'SingletonLock')); } catch { return null; }
  const pid = Number(String(target).split('-').at(-1));
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return null; }
  return pid;
}

// The reason a launch failed, in words without paths, for Kiểm tra hệ thống and the acceptance report: the first line
// of the error, and the last lines of Playwright's call log, which carry what Chrome itself printed while starting.
// A path starts a word (or follows = or a quote) and has at least one folder; Chrome's "[1130/1234.5:ERROR:…]" stays.
const withoutPaths = line => line.replace(/(?<=^|[\s='"(])(?:[A-Za-z]:)?[\\/](?:[^\s'"\\/]+[\\/])+[^\s'"]*/gu, '<path>');
const launchDetail = error => withoutPaths(String(error?.cause?.message ?? error?.message ?? '').split('\n')[0]).slice(0, 200);
const launchLog = error => String(error?.cause?.message ?? '').split('\n').slice(1).map(line => line.trim())
  .filter(line => line && !/^=+/u.test(line)).slice(-30).map(line => withoutPaths(line).slice(0, 160));
// Chrome in a virtual Mac without graphics acceleration can hang while it opens its first window. When a visible
// Chrome does not start in time, the second try draws without the GPU; a Mac where the first try works never needs it.
const withoutGpu = ['--disable-gpu'];
// A store that holds a file named chrome-diagnostics (the acceptance store does) asks the second try to print Chrome's
// own start-up log, which then appears in the reason. Real stores never have it.
const startupLog = ['--enable-logging=stderr', '--v=1'];

// macOS: the scheduling state of this process (priority 4 means macOS runs it as background work) and whether it runs
// as arm64 or as x86_64 under Rosetta; a program it starts, Chrome included, tends to follow the same choice.
function processState() {
  if (process.platform !== 'darwin') return null;
  const run = (command, args) => spawnSync(command, args, { encoding: 'utf8' }).stdout?.trim() ?? '';
  const ps = run('ps', ['-o', 'pri=,ni=,stat=', '-p', String(process.pid)]).replace(/\s+/gu, ' ');
  return [ps, 'arch=' + process.arch, 'translated=' + (run('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated']) || '?')]
    .filter(Boolean).join(' ');
}

// The live macOS dashboard owns one persistent Chrome context. The existing
// Zalo profile is reused in place, including on a dashboard restart.
// DIMO keeps one Zalo Web tab in it: sign-in, the session check and the scans all
// use that tab, so Zalo Web never runs in two tabs of the same browser.
export function createSharedChrome(dirs, { launch = launchProfile, holder = profile => profileHolder(profile),
  launchTimeoutMs = 45000, releaseMs = 20000, pollMs = 500, cooldownMs = 180000 } = {}) {
  let opening = null;
  let context = null;
  let spare = null;
  let closing = false;
  let queue = Promise.resolve();
  const tabs = new Map();
  const targets = new WeakMap();
  const isOpen = page => Boolean(page && !page.isClosed());
  let lastFailure = null;
  let mode = null;

  // After an abrupt stop Chrome may still be closing. Wait for it, then let Chrome claim the profile itself.
  async function launchShared() {
    const started = Date.now();
    let failure = null;
    let args = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      let holding = holder(dirs.profile);
      while (holding && Date.now() - started < releaseMs) {
        await delay(pollMs);
        holding = holder(dirs.profile);
      }
      if (holding) {
        failure = { code: 'BROWSER_PROFILE_IN_USE', detail: 'Another Chrome process still has the DIMO profile open.' };
        break;
      }
      try {
        const browser = await launch(dirs, false, { acceptDownloads: true, viewport: null, timeout: launchTimeoutMs,
          ...(args.length ? { args } : {}) });
        mode = args.length ? 'gpu-disabled' : 'standard';
        return browser;
      } catch (error) {
        const timedOut = error?.cause?.name === 'TimeoutError' || error?.name === 'TimeoutError';
        failure = { code: timedOut ? 'BROWSER_LAUNCH_TIMEOUT' : 'BROWSER_UNAVAILABLE', detail: launchDetail(error),
          log: launchLog(error), tries: attempt + 1, dashboard: processState() };
        if (timedOut) args = existsSync(join(dirs.root ?? '', 'chrome-diagnostics')) ? [...withoutGpu, ...startupLog] : withoutGpu;
        if (attempt === 0) await delay(pollMs * 2);
      }
    }
    lastFailure = { ...failure, at: new Date().toISOString() };
    throw Object.assign(new Error(failure.code), { detail: failure.detail });
  }

  // After Chrome failed to open, work in the background (Kiểm tra hệ thống, a Gmail check) reports that at once for a
  // few minutes instead of waiting for another slow start; what the user asks for (the shortcut, Mở đăng nhập Zalo,
  // Mở Gmail DIMO) passes force and tries again.
  async function ready({ force = false } = {}) {
    if (closing) throw new Error('BROWSER_CLOSED');
    if (context) return context;
    if (!force && !opening && lastFailure && Date.now() - Date.parse(lastFailure.at) < cooldownMs) {
      throw Object.assign(new Error(lastFailure.code), { detail: lastFailure.detail });
    }
    opening ??= (async () => {
      const browser = await launchShared();
      lastFailure = null;
      context = browser;
      spare = browser.pages().find(page => page.url() === 'about:blank');
      browser.once('close', () => {
        if (context === browser) {
          context = null;
          spare = null;
          tabs.clear();
        }
      });
      return browser;
    })().finally(() => { opening = null; });
    return opening;
  }

  // The Chrome a scan may use: the open one. A scan never starts Chrome again after the user quit it.
  async function current() {
    if (closing) throw new Error('BROWSER_CLOSED');
    const browser = context ?? await opening?.catch(() => null);
    if (!browser) throw new Error('BROWSER_CLOSED');
    return browser;
  }

  async function targetOf(browser, page) {
    if (targets.has(page)) return targets.get(page);
    const session = await browser.newCDPSession(page);
    try {
      const { targetInfo } = await session.send('Target.getTargetInfo');
      targets.set(page, targetInfo.targetId);
      return targetInfo.targetId;
    } finally {
      await session.detach().catch(() => {});
    }
  }

  // A tab that opens behind the one the user is looking at, so a scan that starts does not cover the dashboard.
  // Playwright keeps such tabs rendering, so waits and clicks work there as in the front tab.
  async function backgroundTab(browser) {
    const anchor = browser.pages().find(isOpen);
    let session = null;
    try { if (anchor) session = await browser.newCDPSession(anchor); } catch {}
    if (!session) return browser.newPage();
    let targetId;
    try {
      ({ targetId } = await session.send('Target.createTarget', { url: 'about:blank', background: true }));
    } catch {
      await session.detach().catch(() => {});
      return browser.newPage(); // An ordinary tab still works; it only comes to the front.
    }
    try {
      for (let tries = 0; tries < 100; tries++) {
        for (const page of browser.pages()) {
          if (isOpen(page) && await targetOf(browser, page).catch(() => null) === targetId) return page;
        }
        await delay(100);
      }
      await session.send('Target.closeTarget', { targetId }).catch(() => {});
      throw new Error('BROWSER_UNAVAILABLE');
    } finally {
      await session.detach().catch(() => {});
    }
  }

  function serialized(task) {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  }

  function openTab(name, url, { force = false } = {}) {
    return serialized(async () => {
      const browser = await ready({ force });
      const previous = tabs.get(name);
      let page = previous?.page;
      if (!isOpen(page)) {
        page = isOpen(spare) ? spare : await browser.newPage();
        spare = null;
      }
      if (previous?.page !== page || previous?.url !== url || page.url() === 'about:blank') {
        await page.goto(url, { waitUntil: 'commit', timeout: 20000 });
        tabs.set(name, { page, url });
      }
      await page.bringToFront();
    });
  }

  // DIMO's Zalo Web tab for the scan. It is the tab sign-in opens; when it is not open yet, it opens behind the
  // dashboard. The scan loads Zalo Web in it itself.
  function zaloPage() {
    return serialized(async () => {
      const browser = await current();
      const open = tabs.get('zalo')?.page;
      if (isOpen(open)) return open;
      const page = isOpen(spare) ? spare : await backgroundTab(browser);
      spare = null;
      tabs.set('zalo', { page, url: zaloUrl });
      return page;
    });
  }

  async function withTabs(task, signal) {
    if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
    const browser = await ready();
    if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
    const pages = new Set();
    const track = page => {
      pages.add(page);
      page.on('popup', track);
      if (signal?.aborted) void page.close().catch(() => {});
      return page;
    };
    const closePages = () => Promise.all([...pages].map(page => page.close().catch(() => {})));
    const cancel = () => { void closePages(); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await task({
        pages: () => [...pages].filter(isOpen),
        newPage: async () => track(await serialized(() => backgroundTab(browser))),
        request: browser.request,
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
      await closePages();
    }
  }

  return {
    ready,
    openTab,
    zaloPage,
    withTabs,
    isOpen: () => Boolean(context) && !closing,
    lastFailure: () => lastFailure,
    isOpening: () => Boolean(opening),
    mode: () => mode,
    hasTab: name => isOpen(tabs.get(name)?.page),
    close: async () => {
      closing = true;
      await opening?.catch(() => {});
      await context?.close().catch(() => {});
    },
  };
}
