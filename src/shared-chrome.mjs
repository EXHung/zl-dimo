import { setTimeout as delay } from 'node:timers/promises';
import { launchProfile, zaloUrl } from './web.mjs';

// The live macOS dashboard owns one persistent Chrome context. The existing
// Zalo profile is reused in place, including on a dashboard restart.
// DIMO keeps one Zalo Web tab in it: sign-in, the session check and the scans all
// use that tab, so Zalo Web never runs in two tabs of the same browser.
export function createSharedChrome(dirs, { launch = launchProfile } = {}) {
  let opening = null;
  let context = null;
  let spare = null;
  let closing = false;
  let queue = Promise.resolve();
  const tabs = new Map();
  const targets = new WeakMap();
  const isOpen = page => Boolean(page && !page.isClosed());

  async function ready() {
    if (closing) throw new Error('BROWSER_CLOSED');
    if (context) return context;
    opening ??= (async () => {
      const browser = await launch(dirs, false, { acceptDownloads: true, viewport: null });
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

  function openTab(name, url) {
    return serialized(async () => {
      const browser = await ready();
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
    hasTab: name => isOpen(tabs.get(name)?.page),
    close: async () => {
      closing = true;
      await opening?.catch(() => {});
      await context?.close().catch(() => {});
    },
  };
}
