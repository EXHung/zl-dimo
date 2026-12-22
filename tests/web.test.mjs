import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultWebSelectors, launchProfile, offZaloFault, readVisible, WebCollector, webSelectors } from '../src/web.mjs';
import { recognizeImage } from '../src/ocr.mjs';
import { evidencedPrices } from '../src/price-evidence.mjs';
import { paths } from '../src/runtime.mjs';

test('headless Chrome fixture verifies account, allowlist, DOM, attachment bytes, reload and persisted session', {
  skip: process.env.DIMO_TEST_BROWSER !== '1' && 'Run with DIMO_TEST_BROWSER=1 and desktop Chrome installed',
  timeout: 60000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-web-'));
  const dirs = paths('mock', root);
  const html = readFileSync(new URL('./fixtures/web.html', import.meta.url), 'utf8');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSx8AAAAASUVORK5CYII=', 'base64');
  const config = webSelectors.parse({
    ready: '#ready', restricted: '#restricted', login: '#login', disconnected: '#offline',
    account: '#account', accountIdAttribute: 'data-id', groupRow: '.group',
    groupIdAttribute: 'data-id', groupName: 'span', messagePanel: '#panel', panelGroupIdAttribute: 'data-id',
    messageRow: 'article', messageIdAttribute: 'data-message-id', time: 'time', timeAttribute: 'datetime',
    text: 'p', edited: '.edited', recalled: '.recalled', replyIdAttribute: 'data-reply-id',
    image: '.poster', document: '.document',
  });
  const create = async () => {
    const context = await launchProfile(dirs, true);
    await context.route('**/*', route => {
      if (route.request().url() === 'https://chat.zalo.me/') return route.fulfill({ body: html, contentType: 'text/html; charset=utf-8' });
      if (route.request().url() === 'https://chat.zalo.me/synthetic-poster.png') return route.fulfill({ body: png, contentType: 'image/png' });
      return route.abort();
    });
    const adapter = new WebCollector(dirs, config, 'synthetic-123');
    adapter.context = context;
    adapter.page = context.pages()[0] ?? await context.newPage();
    await adapter.page.goto('https://chat.zalo.me/');
    return adapter;
  };
  let adapter;
  try {
    adapter = await create();
    const group = { id: 'approved', open_approved: 1 };
    await assert.rejects(adapter.snapshot({ id: 'outside', open_approved: 0 }), /READ_APPROVAL_REQUIRED/);
    const { rows } = await adapter.snapshot(group);
    assert.equal(rows[0].text, 'Giá Deluxe 1tr2 phòng/đêm');
    assert.equal(rows[0].sentAt, '2026-11-26T01:13:00.000Z');
    assert.equal(rows[1].edited, true);
    assert.equal(rows[1].replyId, 'a');
    const files = await rows[1].loadAttachments();
    assert.deepEqual(files[0].bytes, png);
    assert.equal(files[1].name, 'bang-gia-mau.pdf');
    await adapter.page.evaluate(() => localStorage.setItem('fixture-session', 'persisted'));
    await adapter.page.reload();
    assert.equal((await adapter.snapshot(group)).rows.length, 2);
    await adapter.close();
    adapter = await create();
    assert.equal(await adapter.page.evaluate(() => localStorage.getItem('fixture-session')), 'persisted');
    await adapter.page.locator('#account').evaluate(element => element.setAttribute('data-id','wrong-account'));
    await assert.rejects(adapter.snapshot(group), /ACCOUNT_MISMATCH/);
  } finally {
    await adapter?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Zalo DOM fixture matches the qualified group ID and reads a same-origin blob', {
  skip: process.env.DIMO_TEST_BROWSER !== '1' && 'Run with DIMO_TEST_BROWSER=1 and desktop Chrome installed',
  timeout: 60000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-dom-'));
  let context;
  try {
    const id = 'g1234567890123456789';
    const sentAt = '2026-11-26T02:35:00.000Z';
    const qid = '8999999999999@' + Date.parse(sentAt) + '_1234567890123456789_' + id;
    context = await launchProfile(paths('mock', root), true);
    await context.route('**/*', route => route.request().url() === 'https://chat.zalo.me/'
      ? route.fulfill({ body: '<!doctype html><meta charset="utf-8">', contentType: 'text/html' }) : route.abort());
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto('https://chat.zalo.me/');
    await page.evaluate(({ id, qid }) => {
      document.body.innerHTML = `
        <div id="conversationList"><div class="msg-item" anim-data-id="${id}">
          <div class="conv-item selected"><span class="conv-item-title__name"><span class="truncate">Nhóm mẫu</span></span></div>
        </div></div>
        <div id="chatViewContainer"><div class="header-title">Nhóm mẫu</div>
          <div id="messageViewScroll"><div class="chat-message">
            <div class="card--group-photo__row__item" data-qid="${qid}">
              <span class="card-send-time__sendTime">9:35</span><img class="zimg-el">
            </div>
          </div></div>
        </div>
      `;
      const alphabet = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSx8AAAAASUVORK5CYII=');
      const image = new Blob([Uint8Array.from(alphabet, c => c.charCodeAt(0))], {type: 'image/png'});
      document.querySelector('img').src = URL.createObjectURL(image);
    }, { id, qid });
    const s = defaultWebSelectors();
    const [message] = await readVisible(page, s, id);
    assert.equal(message.sourceId, qid);
    assert.equal(message.sentAt, sentAt);
    assert.equal(message.kind, 'image');
    const files = await message.loadAttachments();
    assert.equal(files[0].mime, 'image/png');
    assert.ok(files[0].bytes.length > 8);
    const poster = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 1050;
      canvas.height = 150;
      const render = canvas.getContext('2d');
      render.fillStyle = 'white';
      render.fillRect(0, 0, canvas.width, canvas.height);
      render.fillStyle = 'black';
      render.font = 'bold 56px Arial';
      render.fillText('Ưu đãi Deluxe 950.000 VND', 48, 100);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    const localOcr = await recognizeImage(paths('mock', root), Buffer.from(poster, 'base64'));
    assert.match(localOcr.text, /Deluxe/i);
    assert.ok(evidencedPrices(localOcr.text).has(950000));
    assert.ok(localOcr.confidence >= 75);
    await page.locator('[data-qid]').evaluate(node => { node.dataset.qid = node.dataset.qid.replace(/_g\d+$/, '_g9876543210987654321'); });
    await assert.rejects(readVisible(page, s, id), /GROUP_ID_MISMATCH/);
    const farId = 'g9876543210987654321';
    await page.locator(s.ready).evaluate((list, groupId) => {
      const scroller = document.createElement('div');
      scroller.style.cssText = 'height: 100px; overflow-y: scroll';
      list.style.height = '330px';
      list.before(scroller);
      scroller.append(list);
      scroller.addEventListener('scroll', () => {
        const item = list.querySelector('[anim-data-id="' + groupId + '"]');
        if (scroller.scrollTop < 180) item?.remove();
        else if (!item) {
          const group = document.createElement('div');
          group.className = 'msg-item';
          group.setAttribute('anim-data-id', groupId);
          list.append(group);
        }
      });
    }, farId);
    const adapter = new WebCollector(paths('mock', root), s, 'synthetic');
    adapter.page = page;
    assert.equal(await page.locator(`[anim-data-id="${farId}"]`).count(), 0);
    assert.equal(await (await adapter.locateGroup(farId)).count(), 1);
    assert.equal(await page.locator(`${s.groupRow} ${s.activeGroup}`).count(), 1);
    const searchId='g6789012345678901234';
    const searchName='Nhóm chỉ có trong tìm kiếm';
    await page.evaluate(({ searchId,searchName,sentAt })=>{
      const list=document.querySelector('#conversationList');
      const search=document.createElement('input');
      search.id='contact-search-input';
      list.before(search);
      search.addEventListener('input',()=>{
        if(search.value!==searchName) return;
        const result=document.createElement('button');
        result.id='group-item-'+searchId;
        result.innerHTML='<span class="conv-item-title__name"><span class="truncate">'+searchName+'</span></span>';
        search.after(result);
        result.addEventListener('click',()=>{
          document.querySelector('.header-title').textContent=searchName;
          document.querySelector('#messageViewScroll').innerHTML='<div class="chat-message"><div class="message-frame" data-qid="8999999999999@'+
            Date.parse(sentAt)+'_1234567890123456789_'+searchId+'"><span class="text-message__container">Tin đúng mã nhóm</span></div></div>';
          result.remove();
        });
      });
    },{searchId,searchName,sentAt});
    adapter.ensureSession=async()=>{};
    const found=await adapter.snapshot({id:searchId,name:searchName,open_approved:1});
    assert.equal(found.rows[0].text,'Tin đúng mã nhóm');

    const cutoffId='g5555555555555555555';
    const cutoffName='Nhóm ngoài mốc 14 ngày';
    const emptyId='g4444444444444444444';
    const emptyName='Nhóm mở trống không có thẻ mốc';
    const wrongCutoffId='g3333333333333333333';
    const wrongCutoffName='Nhóm sai mã trong thẻ mốc';
    await page.evaluate(({ cutoffId, cutoffName, emptyId, emptyName, wrongCutoffId, wrongCutoffName }) => {
      const search=document.querySelector('#contact-search-input');
      const cases=[
        [cutoffId, cutoffName, () => {
          document.querySelector('.header-title').textContent=cutoffName;
          document.querySelector('#messageViewScroll').innerHTML=
            '<div class="flx-centralized"><div class="tds-bubble-info-ecard-web__container">' +
            '<div id="roll-msg-suggest-container-' + cutoffId + '" class="tds-bubble-info-ecard-web__suggestion-wrapper collapsed">' +
            '<div></div><div><span>Sử dụng Zalo PC để tìm tin nhắn trước ngày 13/11/2026.</span>' +
            '<a class="tds-bubble-info-ecard-web__action-wrapper">Tải Zalo PC</a></div></div></div></div>';
        }],
        [emptyId, emptyName, () => {
          document.querySelector('.header-title').textContent=emptyName;
          document.querySelector('#messageViewScroll').innerHTML='';
        }],
        [wrongCutoffId, wrongCutoffName, () => {
          document.querySelector('.header-title').textContent=wrongCutoffName;
          document.querySelector('#messageViewScroll').innerHTML=
            '<div class="flx-centralized"><div class="tds-bubble-info-ecard-web__container">' +
            '<div id="roll-msg-suggest-container-g9999999999999999999" class="tds-bubble-info-ecard-web__suggestion-wrapper collapsed">' +
            '<div><span>Sử dụng Zalo PC để tìm tin nhắn trước ngày 13/11/2026.</span></div></div></div></div>';
        }],
      ];
      search.addEventListener('input', () => {
        for (const [cid, cname, open] of cases) {
          if (search.value !== cname) continue;
          document.getElementById('group-item-' + cid)?.remove();
          const result=document.createElement('button');
          result.id='group-item-' + cid;
          result.innerHTML='<span class="conv-item-title__name"><span class="truncate">' + cname + '</span></span>';
          search.after(result);
          result.addEventListener('click', () => { open(); result.remove(); });
        }
      });
    }, { cutoffId, cutoffName, emptyId, emptyName, wrongCutoffId, wrongCutoffName });

    const cutoffSnap=await adapter.snapshot({ id: cutoffId, name: cutoffName, open_approved: 1 });
    assert.deepEqual(cutoffSnap.rows, []);
    assert.deepEqual(cutoffSnap.webHistory, { limited: true, cutoffAt: '2026-11-12T17:00:00.000Z' });
    const nextAfterCutoff=await adapter.history({ id: cutoffId, name: cutoffName, open_approved: 1 }, {
      shouldRun: () => true, onRows: async () => {}, since: Date.parse('2026-11-26T16:48:00.000Z'),
    });
    assert.deepEqual(nextAfterCutoff, { tail: null, complete: true });
    await assert.rejects(adapter.history({ id: cutoffId, name: cutoffName, open_approved: 1 }, {
      shouldRun: () => true, onRows: async () => {}, since: Date.parse('2026-11-12T00:00:00.000Z'),
    }), /GROUP_WEB_HISTORY_LIMIT/);
    await assert.rejects(adapter.history({ id: cutoffId, name: cutoffName, open_approved: 1 }, {
      shouldRun: () => true, onRows: async () => {},
    }), /GROUP_WEB_HISTORY_LIMIT/);
    await assert.rejects(adapter.snapshot({ id: emptyId, name: emptyName, open_approved: 1 }), /GROUP_HISTORY_NOT_VISIBLE/);
    await assert.rejects(adapter.snapshot({ id: wrongCutoffId, name: wrongCutoffName, open_approved: 1 }), /GROUP_ID_MISMATCH/);

    const delayedId='g2222222222222222222';
    const delayedName='Nhóm hoạt động lại sau 14 ngày';
    const freshSent='2026-11-27T04:00:00.000Z';
    const freshQid='8999999999999@'+Date.parse(freshSent)+'_1234567890123456789_'+delayedId;
    await page.evaluate(({ delayedId, delayedName, freshQid }) => {
      const search=document.querySelector('#contact-search-input');
      search.addEventListener('input', () => {
        if (search.value !== delayedName) return;
        document.getElementById('group-item-' + delayedId)?.remove();
        const result=document.createElement('button');
        result.id='group-item-' + delayedId;
        result.innerHTML='<span class="conv-item-title__name"><span class="truncate">' + delayedName + '</span></span>';
        search.after(result);
        result.addEventListener('click', () => {
          document.querySelector('.header-title').textContent=delayedName;
          const panel=document.querySelector('#messageViewScroll');
          panel.innerHTML='<div class="chat-message"><div class="message-frame" data-qid="' + freshQid + '">' +
            '<span class="text-message__container">Tin khuyến mãi mới</span></div></div>';
          result.remove();
          setTimeout(() => {
            const card=document.createElement('div');
            card.className='flx-centralized';
            card.innerHTML='<div class="tds-bubble-info-ecard-web__container">' +
              '<div id="roll-msg-suggest-container-' + delayedId + '" class="tds-bubble-info-ecard-web__suggestion-wrapper collapsed">' +
              '<div><span>Sử dụng Zalo PC để tìm tin nhắn trước ngày 13/11/2026.</span></div></div></div>';
            panel.prepend(card);
          }, 150);
        });
      });
    }, { delayedId, delayedName, freshQid });
    const delayedSnap=await adapter.snapshot({
      id: delayedId, name: delayedName, open_approved: 1,
      checkpoint: JSON.stringify({ tail: '8999999999999@' + Date.parse('2026-11-12T04:00:00.000Z') + '_1234567890123456789_' + delayedId }),
    });
    assert.equal(delayedSnap.rows[0].sourceId, freshQid);
    assert.deepEqual(delayedSnap.webHistory, { limited: true, cutoffAt: '2026-11-12T17:00:00.000Z' });
  } finally {
    await context?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Zalo files, captioned photos, link previews and lazy photos are read with their content', {
  skip: process.env.DIMO_TEST_BROWSER !== '1' && 'Run with DIMO_TEST_BROWSER=1 and desktop Chrome installed',
  timeout: 60000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-zalo-files-'));
  let context;
  try {
    const id = 'g1234567890123456789';
    const base = Date.parse('2026-11-26T02:35:00.000Z');
    const qid = n => '8999999999999@' + (base + n * 60000) + '_123456789012345678' + n + '_' + id;
    const pdf = Buffer.from('%PDF-1.4\n% bảng giá mẫu\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSx8AAAAASUVORK5CYII=', 'base64');
    context = await launchProfile(paths('mock', root), true, { acceptDownloads: true });
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url === 'https://chat.zalo.me/') return route.fulfill({ body: '<!doctype html><meta charset="utf-8">', contentType: 'text/html' });
      return route.abort();
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto('https://chat.zalo.me/');
    await page.evaluate(({ id, ids, png, pdf }) => {
      const file = (row, name, body) => `<div class="chat-message"><div class="message-frame" data-qid="${row}"><div class="file-message-v2">
        <div class="file-message__content-title truncate" title="${name}">${name.slice(0, 12)}…</div>
        <span class="file-message__content-info-size">203.99 KB</span>
        <a class="clickable file-message__actions download" title="Lưu về máy" data-body="${body}" data-name="${name}">tải</a></div></div></div>`;
      // Like Zalo Web, "Lưu về máy" hands the file over as a blob download.
      document.addEventListener('click', event => {
        const button = event.target.closest('.file-message__actions.download');
        if (!button) return;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([Uint8Array.from(atob(button.dataset.body), c => c.charCodeAt(0))]));
        link.download = button.dataset.name;
        document.body.append(link);
        link.click();
        link.remove();
      });
      document.body.innerHTML = `
        <div id="conversationList"><div class="msg-item" anim-data-id="${id}">
          <div class="conv-item selected"><span class="conv-item-title__name"><span class="truncate">Nhóm mẫu</span></span></div>
        </div></div>
        <div id="chatViewContainer"><div class="header-title">Nhóm mẫu</div><div id="messageViewScroll">
          ${file(ids[0], 'Bảng giá TA 2027 - Khách sạn mẫu.pdf', pdf)}
          ${file(ids[1], 'Tệp giả mạo.pdf', btoa('not a pdf'))}
          ${file(ids[2], 'Ghi âm.m4a', btoa('audio'))}
          <div class="chat-message"><div class="message-non-frame"><div data-qid="${ids[3]}"><div class="img-msg-v2 photo-message-v2">
            <div class="img-msg-v2__bub"></div><div class="img-msg-v2__cap"><span class="text">Ưu đãi Deluxe 950.000 VND</span></div></div></div></div></div>
          <div class="chat-message"><div class="message-frame" data-qid="${ids[4]}"><div class="link-message">
            <div class="link-message__text-wrapper">https://example.com/uu-dai</div>
            <div class="link-message__link-title">Ưu đãi mùa đông</div></div></div></div>
        </div></div>`;
      // The photo appears a moment after its bubble is shown, as Zalo Web loads it lazily.
      setTimeout(() => {
        const image = document.createElement('img');
        image.className = 'zimg-el';
        image.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))], { type: 'image/png' }));
        document.querySelector('.img-msg-v2__bub').append(image);
      }, 600);
    }, { id, ids: [0, 1, 2, 3, 4].map(qid), png: png.toString('base64'), pdf: pdf.toString('base64') });
    const s = defaultWebSelectors();
    const rows = await readVisible(page, s, id);
    assert.deepEqual(rows.map(row => row.kind), ['document', 'document', 'document', 'mixed', 'text']);
    const [rate] = await rows[0].loadAttachments();
    assert.deepEqual({ ...rate, bytes: rate.bytes.toString() }, { kind: 'document', name: 'Bảng giá TA 2027 - Khách sạn mẫu.pdf',
      mime: 'application/pdf', bytes: pdf.toString() });
    // A download whose bytes are not the declared type is not kept; an unsupported type is not downloaded at all.
    assert.deepEqual(await rows[1].loadAttachments(), [{ kind: 'document', name: 'Tệp giả mạo.pdf', downloadStatus: 'unsupported' }]);
    assert.deepEqual(await rows[2].loadAttachments(), [{ kind: 'document', name: 'Ghi âm.m4a', downloadStatus: 'unsupported' }]);
    assert.equal(rows[3].text, 'Ưu đãi Deluxe 950.000 VND');
    const [photo] = await rows[3].loadAttachments();
    assert.equal(photo.mime, 'image/png');
    assert.deepEqual(photo.bytes, png);
    assert.equal(rows[4].text, 'https://example.com/uu-dai\nƯu đãi mùa đông');
  } finally {
    await context?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('a page that left Zalo Web is told apart: Chrome network error page, Zalo sign-in, or a foreign site', () => {
  assert.equal(offZaloFault(new URL('chrome-error://chromewebdata/')), 'OFFLINE');
  assert.equal(offZaloFault(new URL('https://id.zalo.me/account?continue=x')), 'LOGIN_REQUIRED');
  assert.equal(offZaloFault(new URL('https://example.test/somewhere')), 'WEB_ORIGIN_UNEXPECTED');
  assert.equal(offZaloFault(new URL('http://id.zalo.me/')), 'WEB_ORIGIN_UNEXPECTED');
});

test('when the network drops, Zalo Web turns into Chrome\'s error page and the session check says OFFLINE, not a foreign page', {
  skip: process.env.DIMO_TEST_BROWSER !== '1' && 'Run with DIMO_TEST_BROWSER=1 and desktop Chrome installed',
  timeout: 60000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-web-offline-'));
  const dirs = paths('mock', root);
  const config = webSelectors.parse({
    ready: '#ready', restricted: '#restricted', login: '#login', disconnected: '#offline',
    account: '#account', accountIdAttribute: 'data-id', groupRow: '.group',
    groupIdAttribute: 'data-id', groupName: 'span', messagePanel: '#panel', panelGroupIdAttribute: 'data-id',
    messageRow: 'article', messageIdAttribute: 'data-message-id', time: 'time', timeAttribute: 'datetime', text: 'p',
  });
  let network = true;
  const context = await launchProfile(dirs, true);
  const adapter = new WebCollector(dirs, config, 'synthetic-123');
  try {
    await context.route('**/*', route => {
      if (!network) return route.abort('internetdisconnected');
      const url = route.request().url();
      if (url === 'https://chat.zalo.me/') {
        return route.fulfill({ contentType: 'text/html; charset=utf-8',
          body: '<main id="ready"><div id="account" data-id="synthetic-123">Zalo Web mẫu</div></main>' });
      }
      if (url === 'https://example.test/') return route.fulfill({ contentType: 'text/html', body: '<p>Trang khác</p>' });
      return route.abort();
    });
    adapter.context = context;
    adapter.page = context.pages()[0] ?? await context.newPage();
    await adapter.page.goto('https://chat.zalo.me/');
    await adapter.ensureSession();

    network = false;
    await adapter.page.evaluate(() => location.reload()).catch(() => {});
    for (let i = 0; i < 50 && !adapter.page.url().startsWith('chrome-error:'); i++) await adapter.page.waitForTimeout(100);
    assert.equal(adapter.page.url(), 'chrome-error://chromewebdata/');
    await assert.rejects(adapter.ensureSession(), { message: 'OFFLINE' });

    network = true;
    await adapter.page.goto('https://example.test/');
    await assert.rejects(adapter.ensureSession(), { message: 'WEB_ORIGIN_UNEXPECTED' });
  } finally {
    await adapter.close().catch(() => {});
    await context.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
