import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createSharedChrome } from '../src/shared-chrome.mjs';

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
