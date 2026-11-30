import { launchProfile } from './web.mjs';

// The live macOS dashboard owns one persistent Chrome context. The existing
// Zalo profile is reused in place, including on a dashboard restart.
export function createSharedChrome(dirs, { launch = launchProfile } = {}) {
  let opening = null;
  let context = null;
  let spare = null;
  let closing = false;
  let queue = Promise.resolve();
  const tabs = new Map();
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

  function openTab(name, url) {
    const next = queue.then(async () => {
      const browser = await ready();
      const previous = tabs.get(name);
      let page = previous?.page;
      if (!isOpen(page)) {
        page = isOpen(spare) ? spare : await browser.newPage();
        spare = null;
      }
      if (previous?.page !== page || previous?.url !== url) {
        await page.goto(url, { waitUntil: 'commit', timeout: 20000 });
        tabs.set(name, { page, url });
      }
      await page.bringToFront();
    });
    queue = next.catch(() => {});
    return next;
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
        newPage: async () => track(await browser.newPage()),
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
    withTabs,
    hasTab: name => isOpen(tabs.get(name)?.page),
    close: async () => {
      closing = true;
      await opening?.catch(() => {});
      await context?.close().catch(() => {});
    },
  };
}
