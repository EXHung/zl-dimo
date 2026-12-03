import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { privateDirectory } from './runtime.mjs';

export function workChromeProfile(dirs) {
  if (process.platform === 'darwin' && dirs.mode === 'live') return dirs.profile;
  return join(dirs.root, 'work-browser-profile');
}

export function dashboardChromeProfile(dirs) {
  return join(dirs.root, 'dashboard-browser-profile');
}

export function desktopChromeExecutable() {
  if (process.platform === 'win32') {
    const candidates = [
      join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
    return candidates.find(candidate => candidate && existsSync(candidate)) ?? null;
  }
  if (process.platform === 'darwin') {
    const bundles = [
      '/Applications/Google Chrome.app',
      join(process.env.HOME || '', 'Applications', 'Google Chrome.app'),
    ];
    return bundles.find(bundle => bundle && existsSync(bundle)) ?? null;
  }
  const candidates = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

export function isProfileInUse(profile) {
  if (!existsSync(profile)) return false;
  if (process.platform === 'win32') {
    const lock = join(profile, 'lockfile');
    if (!existsSync(lock)) return false;
    try {
      const fd = openSync(lock, 'r+');
      closeSync(fd);
      return false;
    } catch (error) {
      return ['EBUSY', 'EPERM', 'EACCES'].includes(error?.code);
    }
  }
  const singleton = join(profile, 'SingletonLock');
  if (!existsSync(singleton)) return false;
  try {
    const target = readlinkSync(singleton);
    const pid = Number(target.split('-').at(-1));
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function launchVisibleChrome(profile, url) {
  privateDirectory(profile);
  const chrome = desktopChromeExecutable();
  if (!chrome) throw new Error('WORK_CHROME_UNAVAILABLE');
  const args = ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', url];
  const child = process.platform === 'darwin'
    ? spawn('open', ['-na', 'Google Chrome', '--args', ...args], { detached: true, stdio: 'ignore' })
    : spawn(chrome, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
}

function workLockPath(dirs) {
  return join(dirs.root, 'work-browser.sqlite');
}

function acquireWorkLock(dirs) {
  privateDirectory(dirs.root);
  const lock = new DatabaseSync(workLockPath(dirs), { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
  return () => {
    try { lock.exec('ROLLBACK'); } catch {}
    try { lock.close(); } catch {}
  };
}

function classifyLaunchError(error, profile) {
  const detail = String(error?.message ?? '');
  if (/ProcessSingleton|SingletonLock|in use|already running|user data directory|exitCode=21/iu.test(detail) ||
    isProfileInUse(profile)) {
    return new Error('WORK_BROWSER_BUSY');
  }
  return new Error('WORK_CHROME_UNAVAILABLE');
}

export async function verifyGmailIdentity(page, expected, { timeout = 15000 } = {}) {
  const current = new URL(page.url());
  if (current.origin === 'https://accounts.google.com') return 'login';
  const identity = await page.waitForFunction(() => {
    if (location.origin === 'https://accounts.google.com') return { login: true };
    if (location.origin !== 'https://mail.google.com') return null;
    const controls = document.querySelectorAll(
      '#gb [aria-label], #gb [title], [role="banner"] [aria-label], a[href*="SignOutOptions"][aria-label]',
    );
    const addresses = new Set();
    for (const control of controls) {
      if (!control.getClientRects().length || control.closest('[role="dialog"], [role="search"]')) continue;
      for (const attr of ['aria-label', 'title']) {
        const value = control.getAttribute(attr) ?? '';
        for (const match of value.toLowerCase().matchAll(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gu)) {
          addresses.add(match[0]);
        }
      }
    }
    const mailbox = document.querySelector('input[name="q"], [role="search"] input, [role="main"]');
    return addresses.size === 1 && mailbox?.getClientRects().length ? { address: [...addresses][0] } : null;
  }, null, { timeout });
  try {
    const account = await identity.jsonValue();
    if (account.login) return 'login';
    return account.address === expected.toLowerCase() ? 'ready' : 'mismatch';
  } finally {
    await identity.dispose();
  }
}

export function createWorkBrowser(dirs, { sharedChrome = null } = {}) {
  let queueTail = Promise.resolve();
  let activeBackground = 0;
  let queuedBackground = 0;
  const activeHeadless = new Set();

  async function waitLock(signal, waitMs) {
    const deadline = Date.now() + waitMs;
    const profile = workChromeProfile(dirs);
    while (true) {
      if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
      if (activeBackground === 0 && isProfileInUse(profile)) throw new Error('WORK_BROWSER_BUSY');
      const release = acquireWorkLock(dirs);
      if (release) return release;
      if (Date.now() >= deadline) throw new Error('WORK_BROWSER_BUSY');
      await delay(250, undefined, { signal }).catch(() => { throw new Error('PREFLIGHT_ABORTED'); });
    }
  }

  function enqueue(task) {
    queuedBackground++;
    const next = queueTail.then(async () => {
      queuedBackground = Math.max(0, queuedBackground - 1);
      activeBackground++;
      try {
        return await task();
      } finally {
        activeBackground = Math.max(0, activeBackground - 1);
      }
    });
    queueTail = next.catch(() => {});
    return next;
  }

  // Standalone work uses headless Chrome. A shared dashboard uses task-owned
  // tabs in its existing context, so closing a task cannot close the user's tabs.
  async function withHeadless(task, { signal, acceptDownloads = false, waitMs = 6000 } = {}) {
    if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
    if (sharedChrome) {
      return enqueue(async () => {
        try {
          return await sharedChrome.withTabs(task, signal);
        } catch (error) {
          if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
          throw error;
        }
      });
    }
    const profile = workChromeProfile(dirs);
    if (activeBackground === 0 && isProfileInUse(profile)) throw new Error('WORK_BROWSER_BUSY');
    return enqueue(async () => {
      if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
      const release = await waitLock(signal, waitMs);
      let context = null;
      const cancel = () => { void context?.close().catch(() => {}); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
        privateDirectory(profile);
        if (isProfileInUse(profile)) throw new Error('WORK_BROWSER_BUSY');
        try {
          context = await chromium.launchPersistentContext(profile, {
            channel: 'chrome',
            headless: true,
            acceptDownloads,
            viewport: { width: 1366, height: 900 },
            timeout: 15000,
          });
        } catch (error) {
          if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
          throw classifyLaunchError(error, profile);
        }
        activeHeadless.add(context);
        if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
        return await task(context);
      } catch (error) {
        if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
        throw error;
      } finally {
        signal?.removeEventListener('abort', cancel);
        if (context) {
          activeHeadless.delete(context);
          await context.close().catch(() => {});
        }
        release();
      }
    });
  }

  async function checkMail(expected, signal) {
    // A Gmail scan can hold the work profile for many minutes; report busy instead of waiting behind it.
    if (activeBackground > 0 || queuedBackground > 0) throw new Error('WORK_BROWSER_BUSY');
    return withHeadless(async context => {
      const page = context.pages()[0] ?? await context.newPage();
      try {
        await page.goto('https://mail.google.com/mail/u/0/#inbox', { waitUntil: 'domcontentloaded', timeout: 20000 });
        return await verifyGmailIdentity(page, expected);
      } catch (error) {
        if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
        try {
          if (new URL(page.url()).origin === 'https://accounts.google.com') return 'login';
        } catch {}
        throw error;
      }
    }, { signal, acceptDownloads: false });
  }

  // Visible native Chrome is ONLY opened when the user explicitly clicks "Mở Gmail DIMO" / "Mở email nguồn"
  // (or runs `mail open`). Only Gmail pages over HTTPS can be opened in the work profile.
  async function openGmailLogin(url = 'https://mail.google.com/') {
    const target = new URL(url);
    if (target.origin !== 'https://mail.google.com' || target.username || target.password) throw new Error('INVALID_ARGUMENTS');
    if (activeBackground > 0 || queuedBackground > 0) throw new Error('WORK_BROWSER_SCAN_BUSY');
    if (sharedChrome) await sharedChrome.openTab('gmail', target.href, { force: true });
    else launchVisibleChrome(workChromeProfile(dirs), target.href);
    return { ok: true };
  }

  return {
    openGmailLogin,
    withHeadless,
    checkMail,
    status: () => ({
      interactiveOpen: activeBackground === 0 &&
        (sharedChrome ? sharedChrome.hasTab('gmail') : isProfileInUse(workChromeProfile(dirs))),
      activeBackground,
      queuedBackground,
    }),
    close: async () => {
      for (const context of [...activeHeadless]) await context.close().catch(() => {});
    },
  };
}
