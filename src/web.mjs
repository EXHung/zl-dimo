import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { chromium } from 'playwright';
import { z } from 'zod';
import { fault, formatMessage, identifier, timestamp } from './collector.mjs';
import { dateWindow, isContact, maxAttachment, parse, privateDirectory, sha256 } from './runtime.mjs';
import { sniffImage } from './photo-images.mjs';

export const zaloUrl = 'https://chat.zalo.me/';
const origin = new URL(zaloUrl).origin;
const groupLabel = value => (value ?? '').normalize('NFKC').replace(/\s+/gu,' ').trim();
const css = z.string().min(1).max(250);
const attribute = z.string().regex(/^[a-zA-Z][a-zA-Z0-9:_-]{0,49}$/);
const cdnOrigin = z.string().refine(value => {
  try {
    const url = new URL(value);
    return url.origin === value && url.protocol === 'https:' &&
      /\.(zalo\.me|zalo\.app|zaloapp\.com|zalo\.cloud|zadn\.vn)$/.test(url.hostname);
  } catch { return false; }
});

export const webSelectors = z.strictObject({
  ready: css,
  restricted: css,
  login: css,
  disconnected: css.optional(),
  account: css,
  accountIdAttribute: attribute,
  groupRow: css,
  // One-to-one chats in the same conversation list. Group ids start with "g"; every other row with an id is a 1–1 chat.
  contactRow: css.optional(),
  groupIdAttribute: attribute,
  groupName: css,
  messagePanel: css,
  panelGroupIdAttribute: attribute.optional(),
  zaloMessageIds: z.boolean().default(false),
  activeGroup: css.optional(),
  panelTitle: css.optional(),
  messageRow: css,
  messageIdAttribute: attribute,
  time: css.optional(),
  timeAttribute: attribute.optional(),
  text: css.optional(),
  edited: css.optional(),
  recalled: css.optional(),
  replyIdAttribute: attribute.optional(),
  image: css.optional(),
  document: css.optional(),
  documentName: css.optional(),
  documentSize: css.optional(),
  documentDownload: css.optional(),
  caption: css.optional(),
  // Zalo's photo viewer (its close button shows it is open) and the label of its "Lưu về máy" button: a photo is saved
  // from there at full size. Without them the preview shown in the chat is kept, as before.
  imageViewer: css.optional(),
  imageViewerSave: z.string().min(2).max(60).optional(),
  attachmentOrigins: z.array(cdnOrigin).max(8).default([]),
}).refine(s => s.zaloMessageIds ? !!s.activeGroup && !!s.panelTitle && s.messageIdAttribute === 'data-qid'
  : !!s.panelGroupIdAttribute, 'Group identity selectors are required');

export function loadWebSelectors(dirs) {
  let config;
  try {
    config = webSelectors.parse(parse(readFileSync(dirs.config, 'utf8')));
  } catch {
    throw fault('WEB_SELECTORS_REQUIRED');
  }
  // A saved Zalo selector file from before the photo viewer was used takes the viewer selectors from the defaults.
  if (config.zaloMessageIds && !config.imageViewer && !config.imageViewerSave) {
    const { imageViewer, imageViewerSave } = defaultWebSelectors();
    return { ...config, imageViewer, imageViewerSave };
  }
  return config;
}

// 1–1 chats share the conversation list with groups. Older saved selector files have no contactRow: the default below
// is the same list without the group rows. Without Zalo's own message ids there is no safe way to tell them apart.
export const contactRowFor = s => s.contactRow ?? (s.zaloMessageIds
  ? '#conversationList .msg-item[' + s.groupIdAttribute + ']:not([' + s.groupIdAttribute + '^="g"])' : null);

export function defaultWebSelectors() {
  return webSelectors.parse(parse(readFileSync(new URL('../config/zalo-web.json', import.meta.url), 'utf8')));
}

export async function launchProfile(dirs, headless, { acceptDownloads = false, viewport, timeout = 15000, args } = {}) {
  privateDirectory(dirs.profile);
  try {
    return await chromium.launchPersistentContext(dirs.profile, {
      channel: 'chrome', headless, acceptDownloads, viewport, timeout, ...(args?.length ? { args } : {}),
    });
  } catch (error) {
    // The code stays generic; the shared Chrome of the Mac dashboard reads the cause to say why.
    throw Object.assign(fault('BROWSER_UNAVAILABLE'), { cause: error });
  }
}

// The page is not on Zalo Web. Chrome shows its own error page (chrome-error://chromewebdata/) when a load fails for lack
// of network or an unreachable server: that is OFFLINE, retried by the next round, not a foreign page that stops the scan.
export function offZaloFault(url) {
  if (url.protocol === 'chrome-error:') return 'OFFLINE';
  if (url.protocol === 'https:' && ['id.zalo.me', 'account.zalo.me'].includes(url.hostname)) return 'LOGIN_REQUIRED';
  return 'WEB_ORIGIN_UNEXPECTED';
}

async function loadHome(page) {
  try {
    await page.goto(zaloUrl, { waitUntil: 'commit', timeout: 25000 });
  } catch {
    throw fault(page.isClosed() ? 'BROWSER_CLOSED' : 'OFFLINE');
  }
}

export async function interactiveLogin(dirs) {
  const context = await launchProfile(dirs, false);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    const closed = Promise.race([
      context.waitForEvent('close', { timeout: 0 }),
      page.waitForEvent('close', { timeout: 0 }),
    ]);
    await loadHome(page);
    process.stderr.write('Đăng nhập trong cửa sổ Chrome của DIMO rồi đóng cửa sổ để lưu phiên.\n');
    await closed;
  } finally {
    await context.close();
  }
}

export async function identifyGroup(dirs, s, label) {
  const context = await launchProfile(dirs, true);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await loadHome(page);
    if (new URL(page.url()).origin !== origin) throw fault('LOGIN_REQUIRED');
    const exact = page.getByText(label, { exact: true });
    const group = page.locator(s.groupRow).filter({ has: exact });
    await group.first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
    if (new URL(page.url()).origin !== origin || await page.locator(s.login).first().isVisible()) {
      throw fault('LOGIN_REQUIRED');
    }
    if (await page.locator(s.restricted).first().isVisible()) throw fault('ACCOUNT_RESTRICTED');
    if (await group.count() !== 1) throw fault('GROUP_UNAVAILABLE');
    const account = page.locator(s.account);
    if (await account.count() !== 1) throw fault('ACCOUNT_MISMATCH');
    const groupId = identifier.parse(await group.getAttribute(s.groupIdAttribute));
    const accountId = identifier.parse(await account.getAttribute(s.accountIdAttribute));
    return { groupId, accountId };
  } finally { await context.close(); }
}

export class WebCollector {
  // sharedPage: on the Mac, a function that returns DIMO's Zalo tab in the dashboard's Chrome. The collector then
  // reads in that tab instead of starting its own Chrome, and leaves the tab open when it stops.
  constructor(dirs, config, accountId, { sharedPage = null } = {}) {
    this.dirs = dirs;
    this.config = config;
    this.accountId = accountId;
    this.sharedPage = sharedPage;
    this.groupOffsets = new Map();
  }

  async connect() {
    if (this.page?.isClosed()) throw fault('BROWSER_CLOSED');
    if (this.page) return;
    if (this.sharedPage) {
      this.page = await this.sharedPage();
      await loadHome(this.page);
      return;
    }
    // Downloads are accepted only for the "Lưu về máy" button of a file in an approved group (see readAttachment).
    this.context = await launchProfile(this.dirs, true,
      { acceptDownloads: Boolean(this.config.documentDownload || this.config.imageViewerSave) });
    this.page = this.context.pages()[0] ?? await this.context.newPage();
    await loadHome(this.page);
  }

  async ensureSession() {
    await this.connect();
    let url = new URL(this.page.url());
    if (url.origin !== origin) throw fault(offZaloFault(url));
    const s = this.config;
    const located = key => this.page.locator(s[key]).first();
    const visible = key => s[key] ? located(key).isVisible() : false;
    await this.page.waitForFunction(({ ready, restricted, login, disconnected }) => {
      return [ready, restricted, login, disconnected].filter(Boolean)
        .some(selector => document.querySelector(selector)?.getClientRects().length);
    }, s, { timeout: 25000 }).catch(() => {});
    url = new URL(this.page.url());
    if (url.origin !== origin) throw fault(offZaloFault(url));
    if (await visible('restricted')) throw fault('ACCOUNT_RESTRICTED');
    if (await visible('login')) throw fault('LOGIN_REQUIRED');
    if (await visible('disconnected') || !(await this.page.evaluate(() => navigator.onLine))) throw fault('OFFLINE');
    if (!(await visible('ready'))) {
      if (s.zaloMessageIds && !(await this.page.locator('#sidebarNav .nav__tabs__zalo').isVisible())) {
        throw fault('WEB_APP_NOT_READY');
      }
      throw fault('WEB_LAYOUT_CHANGED');
    }
    const identity = await located('account').getAttribute(s.accountIdAttribute, { timeout: 2000 })
      .catch(() => null);
    if (identity !== this.accountId) throw fault('ACCOUNT_MISMATCH');
  }

  // Fresh load of Zalo Web, used when several groups in a row cannot be opened: tells a lost or broken session
  // apart from a few unreachable groups. Throws the session fault, or WEB_APP_NOT_READY when no chat list shows.
  async probeSession() {
    await this.close();
    await this.ensureSession();
    const { groupRow, login } = this.config;
    await this.page.waitForFunction(({ groupRow, login }) => document.querySelector(login)?.getClientRects().length ||
      [...document.querySelectorAll(groupRow)].some(row => row.getClientRects().length), { groupRow, login }, { timeout: 12000 })
      .catch(() => {});
    await this.ensureSession(); // again, for a login page or redirect that appears after the first paint
    if (!(await this.catalogVisible()).length) throw fault('WEB_APP_NOT_READY');
  }

  // Rows of the conversation list on screen: names and ids only, nothing inside a chat is opened or read.
  // For 1–1 chats, the account's own row (Cloud của tôi) and any group row are left out.
  async catalogVisible(kind = 'group') {
    const selector = kind === 'contact' ? contactRowFor(this.config) : this.config.groupRow;
    if (!selector) throw fault('WEB_LAYOUT_CHANGED');
    const found = await this.page.locator(selector).evaluateAll((rows, s) => rows
      .filter(row => row.getClientRects().length).slice(0, 200).map(row => ({
        id: row.getAttribute(s.groupIdAttribute),
        name: row.querySelector(s.groupName)?.textContent?.trim().slice(0, 250),
      })), this.config);
    return found.filter(row => identifier.safeParse(row.id).success && row.name &&
      (kind !== 'contact' || (!row.id.startsWith('g') && row.id !== this.accountId &&
        groupLabel(row.name).toLowerCase() !== 'cloud của tôi')));
  }

  async catalog({full=false,shouldRun=()=>true,kind='group'}={}) {
    await this.ensureSession();
    if(!full || !this.config.zaloMessageIds) return this.catalogVisible(kind);
    const rows=new Map();
    let top=0, lastBottom=null;
    for(let pass=0;pass<500;pass++) {
      if(!shouldRun()) throw fault('SCAN_INTERRUPTED');
      const bounds=await this.groupPage(top);
      for(const row of await this.catalogVisible(kind)) rows.set(row.id,row);
      if(!bounds.view) throw fault('WEB_APP_NOT_READY');
      if(bounds.top+bounds.view>=bounds.height-3) {
        if(lastBottom===bounds.height) return [...rows.values()];
        lastBottom=bounds.height;
        continue;
      }
      top=bounds.top+Math.max(1,Math.floor(bounds.view*.72));
    }
    throw fault('SCAN_CATALOG_INCOMPLETE');
  }

  async groupPage(top) {
    const s=this.config;
    const bounds=await this.page.locator(s.ready).evaluate((list,nextTop)=>{
      let container=list;
      while(container.parentElement && !/^(auto|scroll)$/.test(getComputedStyle(container).overflowY)) container=container.parentElement;
      container.scrollTop=nextTop;
      return {top:container.scrollTop,height:container.scrollHeight,view:container.clientHeight};
    },top);
    await this.page.waitForTimeout(250);
    const rows=[...await this.catalogVisible(), ...(contactRowFor(this.config) ? await this.catalogVisible('contact') : [])];
    for(const row of rows) this.groupOffsets.set(row.id,bounds.top);
    return bounds;
  }

  async locateGroup(id, contact = false) {
    const s = this.config;
    const row = this.page.locator(contact ? contactRowFor(s) : s.groupRow).and(this.page.locator('[' + s.groupIdAttribute + '="' + id + '"]'));
    if (await row.count() === 1 || !s.zaloMessageIds) return row;
    if (this.groupOffsets.has(id)) {
      await this.groupPage(this.groupOffsets.get(id));
      if (await row.count() === 1) return row;
    }
    let top = 0;
    for (let pass = 0; pass < 500; pass++) {
      const bounds = await this.groupPage(top);
      if (await row.count() === 1) return row;
      if (!bounds.view || bounds.top + bounds.view >= bounds.height - 3) break;
      top = bounds.top + Math.max(1, Math.floor(bounds.view * .72));
    }
    return row;
  }

  async history(group,{shouldRun,onRows,since}) {
    const initial=await this.snapshot(group);
    if(!this.config.zaloMessageIds) { await onRows(initial.rows); return {tail:initial.rows.at(-1)?.sourceId ?? null,complete:true}; }
    if(!initial.rows.length) {
      if(initial.webHistory?.limited) {
        const cutoffMs=Date.parse(initial.webHistory.cutoffAt);
        if(since!==undefined && Number.isFinite(cutoffMs) && since>=cutoffMs) {
          await onRows([]);
          return {tail:null,complete:true};
        }
        throw fault('GROUP_WEB_HISTORY_LIMIT');
      }
      throw fault('GROUP_HISTORY_NOT_VISIBLE');
    }
    const container=this.page.locator('#messageViewContainer');
    const bottom=()=>container.evaluate(node=>{node.scrollTop=node.scrollHeight;});
    const seen=new Set();
    let complete=false, tail=null, previous='', stagnant=0;
    try {
      await bottom();
      await this.page.waitForTimeout(400);
      for(let pass=0;;pass++) {
        if(!shouldRun()) throw fault('SCAN_INTERRUPTED');
        const rows=await readVisible(this.page,this.config,group.id,this.searchedTitle,isContact(group));
        if(pass===0) tail=rows.at(-1)?.sourceId ?? null;
        const firstTime=[];
        for(const row of rows) {
          if(seen.has(row.sourceId)) continue;
          seen.add(row.sourceId);
          const sent=Number(/^\d{13}@(\d{13})_/.exec(row.sourceId)?.[1]);
          firstTime.push({...row,sentAt:row.sentAt ?? (Number.isSafeInteger(sent) ? new Date(sent).toISOString() : null)});
        }
        await onRows(firstTime);
        if(since!==undefined && firstTime.some(row=>Date.parse(row.sentAt)<since)) { complete=true; break; }
        const shape=await container.evaluate(node=>({y:node.scrollTop,h:node.scrollHeight}));
        const signature=JSON.stringify([shape,rows.map(row=>row.sourceId)]);
        stagnant=signature===previous ? stagnant+1 : 0;
        previous=signature;
        if(stagnant>=4) { complete=shape.y<2; break; }
        await container.evaluate(node=>{node.scrollTop=Math.max(0,node.scrollTop-Math.max(120,node.clientHeight*.75));});
        await this.page.waitForTimeout(600);
      }
    } finally { await bottom().catch(()=>{}); }
    return {tail,complete};
  }

  async openFromSearch(group) {
    // Use only a matching conversation-list row for a contact until its search result markup is verified.
    if (isContact(group)) throw fault('GROUP_UNAVAILABLE');
    const s=this.config;
    const search=this.page.locator('#contact-search-input');
    const result=this.page.locator('[id="group-item-'+group.id+'"]').first();
    if(!s.zaloMessageIds || !group.name || await search.count()!==1 || !await search.isVisible()) throw fault('GROUP_UNAVAILABLE');
    try {
      await search.fill(groupLabel(group.name));
      await result.waitFor({state:'visible',timeout:4500});
      const title=await result.locator(s.groupName).first().textContent({timeout:1000});
      if(groupLabel(title)!==groupLabel(group.name) || new URL(this.page.url()).origin!==origin) throw fault('GROUP_UNAVAILABLE');
      await result.click({timeout:3500});
      return group.name;
    } catch { throw fault('GROUP_UNAVAILABLE'); }
    finally {
      if(await search.isVisible().catch(()=>false)) await search.press('Escape').catch(()=>{});
    }
  }

  async snapshot(group) {
    if (!group.open_approved || !identifier.safeParse(group.id).success) throw fault('READ_APPROVAL_REQUIRED');
    await this.ensureSession();
    this.searchedTitle=null;
    const s = this.config;
    const contact = isContact(group);
    if (contact && !contactRowFor(s)) throw fault('WEB_LAYOUT_CHANGED');
    const row = await this.locateGroup(group.id, contact);
    if(await row.count()===1) {
      const panelMatches = s.zaloMessageIds ? await row.locator(s.activeGroup).count() === 1
        : await this.page.locator(s.messagePanel).count() === 1 &&
          await this.page.locator(s.messagePanel).getAttribute(s.panelGroupIdAttribute,{timeout:2000})===group.id;
      if(!panelMatches) {
        try { await row.click({timeout:4000}); }
        catch { this.searchedTitle=await this.openFromSearch(group); }
      }
    } else {
      this.searchedTitle=await this.openFromSearch(group);
    }
    const check={s,id:group.id,origin,expectedTitle:this.searchedTitle,checkOnly:true,contact};
    try { await this.page.waitForFunction(browserSnapshot,check,{timeout:7000}); }
    catch {
      if(await this.page.evaluate(browserSnapshot,{...check,checkOnly:'empty'}).catch(()=>false)) {
        throw fault('GROUP_HISTORY_NOT_VISIBLE');
      }
      throw fault('GROUP_ID_MISMATCH');
    }
    let cutoff=s.zaloMessageIds ? await this.page.evaluate(browserSnapshot,{...check,checkOnly:'cutoff'}).catch(()=>null) : null;
    if(cutoff?.empty) {
      await this.page.waitForFunction(({s})=>{
        const panel=document.querySelector(s.messagePanel);
        return !!panel && (panel.querySelectorAll('.chat-message').length>0 || panel.querySelectorAll('[data-qid]').length>0);
      },{s},{timeout:1800}).catch(()=>{});
      try { await this.page.waitForFunction(browserSnapshot,check,{timeout:3000}); }
      catch {
        if(await this.page.evaluate(browserSnapshot,{...check,checkOnly:'empty'}).catch(()=>false)) {
          throw fault('GROUP_HISTORY_NOT_VISIBLE');
        }
        throw fault('GROUP_ID_MISMATCH');
      }
      cutoff=await this.page.evaluate(browserSnapshot,{...check,checkOnly:'cutoff'}).catch(()=>null);
    }
    if (s.zaloMessageIds && s.image) {
      const photo = this.page.locator(s.messagePanel).locator('.card--group-photo__row__item').last();
      if (await photo.count()) await photo.locator(s.image).first().waitFor({ state: 'attached', timeout: 1800 }).catch(() => {});
    }
    let rows=await readVisible(this.page, s, group.id, this.searchedTitle, contact);
    const savedTail=group.checkpoint ? (() => { try { return parse(group.checkpoint)?.tail ?? null; } catch { return null; } })() : null;
    if(s.zaloMessageIds && rows.length && rows.length<80 && !cutoff?.limited && savedTail && !rows.some(item=>item.sourceId===savedTail)) {
      await this.page.waitForFunction(browserSnapshot,{...check,checkOnly:'cutoff'},{timeout:2500}).catch(()=>{});
      cutoff=await this.page.evaluate(browserSnapshot,{...check,checkOnly:'cutoff'}).catch(()=>null);
      rows=await readVisible(this.page, s, group.id, this.searchedTitle, contact);
    }
    let webHistory;
    if(cutoff?.limited) {
      let cutoffAt=null;
      if(cutoff.cutoffDay) {
        try {
          const [start]=dateWindow(cutoff.cutoffDay);
          if(Date.parse(start)<=Date.now()) cutoffAt=start;
        } catch {}
      }
      webHistory={limited:true,cutoffAt};
    }
    return webHistory ? { rows, webHistory } : { rows };
  }

  // The full-size copy of one photo already stored: opens the approved group, scrolls back to the message (Zalo
  // message id) and saves the photo from Zalo's viewer. Returns { bytes, mime } or { reason }.
  async saveImage(group, sourceId, index = 0) {
    const s = this.config;
    if (!s.imageViewer || !s.imageViewerSave || !s.zaloMessageIds) return { reason: 'VIEWER_NOT_CONFIGURED' };
    if (!ownMessage(sourceId, group.id, isContact(group))) return { reason: 'OTHER_CHAT' };
    if (this.openGroupId !== group.id) {
      await this.snapshot(group);
      this.openGroupId = group.id;
    }
    const row = this.page.locator(s.messagePanel).locator('[' + s.messageIdAttribute + '="' + sourceId + '"]');
    const container = this.page.locator('#messageViewContainer');
    const sentAt = Number(/@(\d{13})_/u.exec(sourceId)?.[1]);
    // Back through the history with the mouse wheel, as a person would: Zalo loads older messages only on a wheel at
    // the top. Stops when the message shows up, when older messages than it are on screen, or when nothing more loads.
    const oldest = () => this.page.evaluate(([panel, attribute]) => {
      const times = [...document.querySelectorAll(panel + ' [' + attribute + ']')]
        .map(node => Number(/@(\d{13})_/u.exec(node.getAttribute(attribute))?.[1])).filter(Number.isFinite);
      return times.length ? Math.min(...times) + ':' + times.length : 'none';
    }, [s.messagePanel, s.messageIdAttribute]);
    // Already scrolled past it (an earlier photo was older): start again from the latest messages.
    if (!await row.count() && Number(String(await oldest()).split(':')[0]) < sentAt) await this.snapshot(group);
    let previous = null;
    let still = 0;
    for (let pass = 0; pass < 600 && !await row.count(); pass++) {
      const box = await container.boundingBox();
      if (!box) break;
      await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
      await this.page.mouse.wheel(0, -600);
      await this.page.waitForTimeout(500);
      const shape = await oldest();
      if (Number.isFinite(sentAt) && Number(shape.split(':')[0]) < sentAt - 60_000 && !await row.count()) break;
      still = shape === previous ? still + 1 : 0;
      if (still >= 40) break;
      previous = shape;
    }
    if (!await row.count()) return { reason: 'MESSAGE_NOT_FOUND' };
    return saveImageFromViewer(this.page, s, sourceId, index);
  }

  async close() {
    this.openGroupId = null;
    const context = this.context;
    this.page = null;
    this.context = null;
    this.searchedTitle=null;
    this.groupOffsets.clear();
    if (context) await context.close();
  }
}

function browserSnapshot({ s, id, origin, checkOnly, expectedTitle, contact }) {
  if (location.origin !== origin) return null;
  const panels = document.querySelectorAll(s.messagePanel);
  if (panels.length !== 1) return null;
  const panel = panels[0];
  if (!panel.getClientRects().length) return null;
  const get = (row, selector) => selector ? row?.querySelector(selector) : null;
  const visible = [...panel.querySelectorAll(s.messageRow)].filter(row => row.getClientRects().length).slice(-80);
  const qid = /^(\d{13})@(\d{13})_\d{5,24}_([a-z]?\d{5,24})$/;
  // A message belongs to this chat when its id ends with the chat id. For a 1–1 chat Zalo may put one letter before it.
  const ours = suffix => !!suffix && (suffix === id || (contact && /^[a-z]$/.test(suffix[0]) && suffix.slice(1) === id));
  const contactRow = s.contactRow ?? '#conversationList .msg-item[' + s.groupIdAttribute + ']:not([' + s.groupIdAttribute + '^="g"])';
  if (s.zaloMessageIds) {
    const selected = [...document.querySelectorAll(contact ? contactRow : s.groupRow)].filter(row =>
      row.getAttribute(s.groupIdAttribute) === id && get(row, s.activeGroup));
    const label = value => value?.normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const title = label(document.querySelector(s.panelTitle)?.textContent);
    const reference=expectedTitle ?? (selected.length===1 ? get(selected[0],s.groupName)?.textContent : null);
    if(!title || title!==label(reference)) return null;
    const cutoffNodes=[...panel.querySelectorAll('.tds-bubble-info-ecard-web__container [id^="roll-msg-suggest-container-"]')]
      .filter(node=>node.getClientRects().length);
    if(cutoffNodes.some(node=>node.id!=='roll-msg-suggest-container-'+id)) return null;
    const cutoffNode=cutoffNodes.length===1 && cutoffNodes[0].id==='roll-msg-suggest-container-'+id ? cutoffNodes[0] : null;
    const chatMessages=[...panel.querySelectorAll('.chat-message')].filter(row=>row.getClientRects().length);
    const emptyCutoff=!visible.length && !!cutoffNode && chatMessages.length===0 && panel.querySelectorAll('[data-qid]').length===0;
    if(checkOnly==='empty') return visible.length===0;
    if(checkOnly==='cutoff') {
      if(!cutoffNode) return null;
      const matched=cutoffNode.textContent?.match(/trước ngày\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/u);
      const cutoffDay=matched ? `${matched[3]}-${matched[2].padStart(2,'0')}-${matched[1].padStart(2,'0')}` : null;
      return {limited:true,cutoffDay,empty:emptyCutoff};
    }
    if(visible.length) {
      if(visible.some(row=>!ours(row.getAttribute(s.messageIdAttribute)?.match(qid)?.[3]))) return null;
    } else if(!emptyCutoff) return null;
  } else if (panel.getAttribute(s.panelGroupIdAttribute) !== id) return null;
  if (checkOnly) return true;
  if (!visible.length) return [];
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return visible.map(row => {
      const time = get(row, s.time) || (s.zaloMessageIds ? get(row.closest('.chat-message'), s.time) : null);
      const sourceId = row.getAttribute(s.messageIdAttribute);
      let sentAt = time && s.timeAttribute ? time.getAttribute(s.timeAttribute) : null;
      if (s.zaloMessageIds && !sentAt) {
        // Zalo shows a clock only on the last bubble of a run, so most bubbles have no label. The second number in the
        // message id is the send time in ms; it matched the displayed time on every labelled message checked (49 of 49).
        const sent = Number(sourceId.match(qid)?.[2]);
        if (sent >= Date.UTC(2015, 0, 1) && sent <= Date.now() + 86400000) sentAt = new Date(sent).toISOString();
        const displayedClock = time?.textContent?.trim().match(/^\d{1,2}:\d{2}$/)?.[0]?.padStart(5, '0');
        if (sentAt && displayedClock && clock.format(new Date(sentAt)) !== displayedClock) sentAt = null;
      }
      const text = get(row, s.text);
      const recalled = s.recalled ? !!get(row, s.recalled) : null;
      // Photo captions and link previews are not in the text bubble; an album row never takes its bubble's caption.
      const bubble = row.closest('.chat-message');
      const ownBubble = bubble && bubble.querySelectorAll(s.messageRow).length === 1 ? bubble : row;
      const caption = !text && s.caption && !recalled ? [...ownBubble.querySelectorAll(s.caption)]
        .map(element => element.innerText?.trim()).filter(Boolean).join('\n') || null : null;
      const images = s.image && !recalled ? [...row.querySelectorAll(s.image)].slice(0, 8).map((element, elementIndex) => ({
        kind: 'image', url: element.currentSrc || element.src || null, elementId: element.id || null, elementIndex,
      })) : [];
      if (s.zaloMessageIds && !recalled && !images.length &&
        (row.matches('.card--group-photo__row__item') || ownBubble.querySelector('.img-msg-v2, .photo-message-v2'))) {
        images.push({ kind: 'image', url: null, elementId: null });
      }
      const documents = s.document && !recalled ? [...ownBubble.querySelectorAll(s.document)]
        .slice(0, 8 - images.length).map(element => {
          const title = s.documentName ? element.querySelector(s.documentName) : null;
          return { kind: 'document',
            name: (title?.getAttribute('title') || title?.textContent || element.textContent)?.trim().slice(0, 250) || null,
            sizeText: s.documentSize ? element.querySelector(s.documentSize)?.textContent?.trim().slice(0, 40) || null : null };
        }) : [];
      return {
        sourceId,
        sentAt,
        text: recalled ? null : text ? text.innerText.slice(0, 16000) : caption?.slice(0, 16000) ?? null,
        edited: s.edited ? !!get(row, s.edited) : null,
        recalled,
        replyId: s.replyIdAttribute ? row.getAttribute(s.replyIdAttribute) : null,
        attachments: [...images, ...documents],
      };
  });
}

export async function readVisible(page, s, id, expectedTitle, contact = false) {
  const result = await page.evaluate(browserSnapshot, { s, id, origin, checkOnly: false, expectedTitle, contact });
  if (!result) throw fault('GROUP_ID_MISMATCH');
  return result.map(({ attachments, ...row }) => {
    const time = timestamp.safeParse(row.sentAt);
    const hasDocument = attachments.some(item => item.kind === 'document');
    const hasImage = attachments.some(item => item.kind === 'image');
    const kind = (hasDocument && hasImage) || (attachments.length && row.text) ? 'mixed'
      : hasDocument ? 'document' : hasImage ? 'image' : row.text ? 'text' : 'other';
    const parsed = formatMessage.safeParse({ ...row, kind, sentAt: time.success ? time.data : null });
    if (!parsed.success) throw fault('MESSAGE_ID_UNAVAILABLE');
    const attachmentVersion = attachments.length ? sha256(JSON.stringify(attachments.map(({ url, elementIndex: _index, ...item }) =>
      ({ ...item, url: url?.startsWith('blob:') ? 'blob' : url?.split('?')[0], edited: row.edited })))) : undefined;
    return { ...parsed.data, attachmentVersion, attachmentCount: attachments.length,
      loadAttachments: (limit = 8) => Promise.all(attachments.map((item, index) => index < limit
        ? readAttachment(page, s, item, id, row.sourceId, contact) : { kind: item.kind, name: item.name })) };
  });
}

// Files DIMO keeps from a Zalo "Lưu về máy" download: original bytes, checked against the expected file signature.
const documentTypes = {
  '.pdf': ['application/pdf', data => data.subarray(0, 5).toString() === '%PDF-'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data => data.subarray(0, 4).toString('hex') === '504b0304'],
  '.xlsm': ['application/vnd.ms-excel.sheet.macroenabled.12', data => data.subarray(0, 4).toString('hex') === '504b0304'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', data => data.subarray(0, 4).toString('hex') === '504b0304'],
  '.pptx': ['application/vnd.openxmlformats-officedocument.presentationml.presentation', data => data.subarray(0, 4).toString('hex') === '504b0304'],
  '.xls': ['application/vnd.ms-excel', data => data.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'],
  '.doc': ['application/msword', data => data.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'],
  '.csv': ['text/csv', data => !data.includes(0)],
  '.jpg': ['image/jpeg', data => data.subarray(0, 3).toString('hex') === 'ffd8ff'],
  '.jpeg': ['image/jpeg', data => data.subarray(0, 3).toString('hex') === 'ffd8ff'],
  '.png': ['image/png', data => data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'],
};

// The message id ends with its chat id (for a 1–1 chat possibly after one letter): a file is read only from its own chat.
const ownMessage = (sourceId, chatId, contact) => sourceId.endsWith('_' + chatId) ||
  (contact && new RegExp('_[a-z]' + chatId.replace(/[^\p{L}\p{N}]/gu, '') + '$', 'u').test(sourceId));

async function readDocument(page, config, item, groupId, sourceId, contact) {
  const kept = { kind: 'document', name: item.name };
  const type = documentTypes[extname(item.name ?? '').toLowerCase()];
  if (!config.documentDownload || !config.zaloMessageIds || !ownMessage(sourceId, groupId, contact)) return kept;
  if (!type) return { ...kept, downloadStatus: 'unsupported' };
  const row = page.locator(config.messagePanel).locator('[' + config.messageIdAttribute + '="' + sourceId + '"]').first();
  const button = row.locator('xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " chat-message ")][1]')
    .locator(config.documentDownload).first();
  if (!await button.count().catch(() => 0)) return kept;
  try {
    await button.scrollIntoViewIfNeeded({ timeout: 3000 });
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), button.click({ timeout: 4000 })]);
    try {
      const path = await download.path();
      const data = path ? readFileSync(path) : null;
      if (!data?.length) return kept;
      if (data.length > maxAttachment) return { ...kept, downloadStatus: 'too_large' };
      if (!type[1](data)) return { ...kept, downloadStatus: 'unsupported' };
      return { kind: 'document', name: item.name, mime: type[0], bytes: data };
    } finally {
      await download.delete().catch(() => {});
    }
  } catch {
    return kept;
  }
}

async function readAttachment(page, config, item, groupId, sourceId, contact) {
  if (item.kind === 'document') return readDocument(page, config, item, groupId, sourceId, contact);
  if (item.kind !== 'image' || (!item.url && !config.zaloMessageIds) || item.url?.length > 4000) {
    return { kind: item.kind, name: item.name };
  }
  // Full size first: the photo as Zalo keeps it, saved from its viewer. Any failure falls back to the chat preview
  // and says why, so the post still goes out.
  let note = null;
  if (config.imageViewer && config.imageViewerSave && config.zaloMessageIds && ownMessage(sourceId, groupId, contact)) {
    // Two saves in a row that never arrive (downloads blocked in this browser): the rest of this page keeps previews.
    if ((slowSaves.get(page) ?? 0) >= 2) note = 'VIEWER_SKIPPED_AFTER_TIMEOUTS';
    else {
      const saved = await saveImageFromViewer(page, config, sourceId, item.elementIndex ?? 0);
      slowSaves.set(page, saved.reason === 'NOT_SAVED_IN_30_SECONDS' ? (slowSaves.get(page) ?? 0) + 1 : 0);
      if (saved.bytes) return { kind: 'image', mime: saved.mime, bytes: saved.bytes, imageSource: 'viewer' };
      if (saved.stop) throw fault(saved.stop);
      note = saved.reason;
    }
  }
  const preview = await readPreview(page, config, item, groupId, sourceId, contact);
  return note ? { ...preview, imageSource: 'preview', imageNote: note } : preview;
}

const slowSaves = new WeakMap();
const viewerTypes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };

// Opens Zalo's viewer on one photo of one message (the album item itself for an album), presses its "Lưu về máy" button
// and closes the viewer with Escape. Nothing else is clicked. The saved file must be an image no larger than the local
// limit and shaped like the photo in the chat (so the viewer showed that photo). Returns { bytes, mime } or { reason }.
export async function saveImageFromViewer(page, config, sourceId, index = 0, { timeout = 30000 } = {}) {
  const row = page.locator(config.messagePanel).locator('[' + config.messageIdAttribute + '="' + sourceId + '"]').first();
  const picture = row.locator(config.image).nth(index);
  const viewer = page.locator(config.imageViewer).first();
  const started = Date.now();
  let download = null;
  try {
    // Zalo draws a photo only once its message is on screen: bring the message up and give the photo time to load.
    await row.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await picture.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {});
    if (!await picture.count()) return { reason: 'PHOTO_NOT_ON_SCREEN' };
    await picture.scrollIntoViewIfNeeded({ timeout: 3000 });
    await picture.evaluate(img => img.complete || new Promise(done => { img.addEventListener('load', done, { once: true }); setTimeout(done, 4000); }));
    const shown = await picture.evaluate(img => ({ w: img.naturalWidth, h: img.naturalHeight }));
    await picture.click({ timeout: 4000 });
    try { await viewer.waitFor({ state: 'visible', timeout: 6000 }); }
    catch { return { reason: 'VIEWER_NOT_OPENED' }; }
    if (await page.locator(config.login).first().isVisible().catch(() => false)) return { reason: 'LOGIN_REQUIRED', stop: 'LOGIN_REQUIRED' };
    // The button is found by its own label, nothing else: index among the viewer's buttons.
    const at = await page.evaluate(label => [...document.querySelectorAll('.z--btn--v2')].findIndex(node => node.getClientRects().length &&
      ['title', 'aria-label', 'data-tooltip', 'data-translate-title'].some(name => node.getAttribute(name)?.trim() === label)), config.imageViewerSave);
    if (at < 0) return { reason: 'SAVE_BUTTON_NOT_FOUND' };
    const left = Math.max(1000, timeout - (Date.now() - started));
    [download] = await Promise.all([page.waitForEvent('download', { timeout: left }),
      page.locator('.z--btn--v2').nth(at).click({ timeout: 4000 })]);
    const path = await download.path();
    const bytes = path ? readFileSync(path) : null;
    if (!bytes?.length) return { reason: 'DOWNLOAD_EMPTY' };
    if (bytes.length > maxAttachment) return { reason: 'OVER_8_MB' };
    const sniff = sniffImage(bytes);
    if (!viewerTypes[sniff.format] || !sniff.width || !sniff.height) return { reason: 'NOT_AN_IMAGE' };
    if (shown.w && shown.h && Math.abs(sniff.width / sniff.height - shown.w / shown.h) > 0.03 * (shown.w / shown.h)) {
      return { reason: 'OTHER_PHOTO_SAVED' };
    }
    return { bytes, mime: viewerTypes[sniff.format] };
  } catch (error) {
    return { reason: /timeout/iu.test(error?.message ?? '') ? 'NOT_SAVED_IN_30_SECONDS' : 'VIEWER_ERROR' };
  } finally {
    await download?.delete().catch(() => {});
    if (await viewer.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => {});
      await viewer.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
      if (await viewer.isVisible().catch(() => false)) {
        await page.keyboard.press('Escape').catch(() => {});
        await viewer.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
      }
    }
    // A viewer that stays open would hide the chat: the round ends and the next one starts on a fresh page.
    if (await viewer.isVisible().catch(() => false)) throw fault('WEB_APP_NOT_READY');
  }
}

async function readPreview(page, config, item, groupId, sourceId, contact) {
  const image = await page.evaluate(async ({ url, origins, max, s, groupId, sourceId, owned }) => {
    const panel = document.querySelector(s.messagePanel);
    if (location.origin !== origins[0] || !panel) return null;
    if (s.zaloMessageIds) {
      const row = [...panel.querySelectorAll(s.messageRow)].find(item =>
        item.getClientRects().length && item.getAttribute(s.messageIdAttribute) === sourceId);
      if (!owned || !row) return null;
      if (!url && s.image) {
        // Zalo loads a photo only when it comes into view: bring the bubble on screen and wait for the picture.
        const bubble = row.closest('.chat-message') ?? row;
        const picture = () => (row.querySelector(s.image) ?? (bubble.querySelectorAll(s.messageRow).length === 1 ? bubble.querySelector(s.image) : null));
        if (!picture()?.currentSrc) {
          row.scrollIntoView({ block: 'center' });
          for (let wait = 0; wait < 20 && !(picture()?.currentSrc || picture()?.src); wait++) await new Promise(done => setTimeout(done, 200));
        }
        const element = picture();
        url = element?.currentSrc || element?.src;
      }
    } else if (panel.getAttribute(s.panelGroupIdAttribute) !== groupId) return null;
    if (!url || url.length > 4000) return null;
    const resolved = new URL(url, location.href);
    const approvedBlob = resolved.protocol === 'blob:' && resolved.origin === origins[0];
    if (!(approvedBlob || resolved.protocol === 'https:' && origins.includes(resolved.origin)) ||
      resolved.username || resolved.password) return null;
    try {
      const response = await fetch(resolved.href, {
        credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      const mime = response.headers.get('content-type')?.split(';')[0];
      if (!response.ok || !/^image\/(png|jpeg|webp|gif)$/.test(mime) ||
          Number(response.headers.get('content-length')) > max || !response.body) return null;
      const reader = response.body.getReader();
      const output = [];
      let length = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > max) {
          await reader.cancel();
          return null;
        }
        let binary = '';
        for (const byte of value) binary += String.fromCharCode(byte);
        output.push(btoa(binary));
      }
      return { mime, output };
    } catch {
      return null;
    }
  }, { url: item.url, origins: [origin, ...config.attachmentOrigins], max: maxAttachment,
    s: config, groupId, sourceId, owned: ownMessage(sourceId, groupId, contact) });
  return image ? {
    kind: 'image', mime: image.mime, bytes: Buffer.concat(image.output.map(chunk => Buffer.from(chunk, 'base64'))),
  } : { kind: 'image' };
}
