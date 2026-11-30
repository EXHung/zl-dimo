import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { runCollector } from './collector.mjs';
import { setting } from './database.mjs';
import { loadWebSelectors, WebCollector } from './web.mjs';

// On the Mac the dashboard's Chrome is the only Chrome DIMO opens, and it holds the Zalo profile. A collector in its
// own process cannot open that profile, so the dashboard runs the Zalo scan itself, in DIMO's one Zalo tab:
// - the scan buttons work while the dashboard is open, whether or not background scanning is switched on;
// - the periodic round runs only while background scanning is on (setting `enabled`), as on Windows;
// - the collector lock is held as usual, so no second collector can read this store at the same time.
// After the user quits Chrome, the scan waits until Chrome is open again; it never starts Chrome by itself.
export function hostZaloScans(dirs, sharedChrome, { intervalMs = 120000, pollMs = 2000, collect = runCollector,
  createAdapter = null } = {}) {
  const stop = new AbortController();
  let running = false;
  let web = null;
  let queue = Promise.resolve();
  const exclusive = task => {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  };
  const open = accountId => createAdapter ? createAdapter(accountId)
    : new WebCollector(dirs, loadWebSelectors(dirs), accountId, { sharedPage: () => sharedChrome.zaloPage() });
  // Reads of Zalo Web and the session check of Kiểm tra hệ thống take turns on the one tab.
  const serialized = adapter => new Proxy(adapter, {
    get(target, key) {
      const value = Reflect.get(target, key);
      return typeof value === 'function' && ['snapshot', 'history', 'catalog', 'probeSession'].includes(key)
        ? (...args) => exclusive(() => value.apply(target, args)) : value;
    },
  });

  // The loop never ends the dashboard: a failure here only means trying again a little later.
  const done = (async () => {
    let db = null;
    while (!stop.signal.aborted) {
      let adapter = null;
      try {
        db ??= new DatabaseSync(dirs.db, { timeout: 5000 });
        const accountId = setting(db, 'account_id', dirs.mode === 'mock' ? 'synthetic' : null);
        if (accountId && sharedChrome.isOpen()) {
          try { web = open(accountId); adapter = serialized(web); } catch { web = null; }
        }
      } catch {}
      if (adapter) {
        const chromeGone = new AbortController();
        const watch = setInterval(() => { if (!sharedChrome.isOpen()) chromeGone.abort(); }, pollMs);
        running = true;
        try {
          await collect(db, dirs, adapter, { intervalMs, background: () => setting(db, 'enabled', false),
            signal: AbortSignal.any([stop.signal, chromeGone.signal]) });
        } catch {
          // Lock held by another collector, no account yet, or Chrome closed: try again shortly.
        } finally {
          clearInterval(watch);
          running = false;
          web = null;
        }
      }
      await sleep(pollMs, undefined, { signal: stop.signal }).catch(() => {});
    }
    try { db?.close(); } catch {}
  })();

  return {
    running: () => running,
    // Kiểm tra hệ thống: the session as Zalo Web shows it in DIMO's tab, checked between two reads of the scan.
    verify: accountId => exclusive(async () => (web ?? open(accountId)).ensureSession()),
    stop: () => stop.abort(),
    done,
  };
}
