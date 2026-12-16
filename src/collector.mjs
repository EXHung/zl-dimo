import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { beginGap, endGap, ingest, loadAttachment, setting, setSetting, transaction } from './database.mjs';
import { isContact, now, parse, paths, privateDirectory, sha256 } from './runtime.mjs';
import { runManualScan } from './manual-scans.mjs';

export const identifier = z.string().min(1).max(160).regex(/^[\p{L}\p{N}_.:@-]+$/u);
export const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
export const messageKind = z.enum(['text', 'image', 'document', 'mixed', 'other']);
export const formatMessage = z.strictObject({
  sourceId: identifier,
  sentAt: timestamp.nullable().default(null),
  sender: z.string().max(160).nullable().default(null),
  text: z.string().max(16000).nullable().default(null),
  kind: messageKind.default('text'),
  replyId: identifier.nullable().default(null),
  edited: z.boolean().nullable().default(null),
  recalled: z.boolean().nullable().default(null),
  attachments: z.array(z.strictObject({
    kind: z.enum(['image', 'document']),
    name: z.string().max(250).nullable().optional(),
    mime: z.string().max(64).nullable().optional(),
    data: z.string().max(128000).optional(),
  })).max(8).default([]),
});
const viewportLimit = 80;
const faults = new Set([
  'LOGIN_REQUIRED', 'ACCOUNT_RESTRICTED', 'ACCOUNT_MISMATCH', 'READ_APPROVAL_REQUIRED',
  'WEB_SELECTORS_REQUIRED', 'WEB_LAYOUT_CHANGED', 'WEB_ORIGIN_UNEXPECTED', 'WEB_APP_NOT_READY',
  'BROWSER_CLOSED', 'BROWSER_UNAVAILABLE', 'GROUP_UNAVAILABLE', 'GROUP_ID_MISMATCH',
  'GROUP_HISTORY_NOT_VISIBLE', 'GROUP_WEB_HISTORY_LIMIT',
  'OFFLINE', 'MESSAGE_ID_UNAVAILABLE', 'BAD_FIXTURE', 'COLLECTOR_ERROR',
]);
const stopFaults = new Set([
  'LOGIN_REQUIRED', 'ACCOUNT_RESTRICTED', 'ACCOUNT_MISMATCH', 'READ_APPROVAL_REQUIRED',
  'WEB_SELECTORS_REQUIRED', 'WEB_LAYOUT_CHANGED', 'WEB_ORIGIN_UNEXPECTED',
]);
// Faults where a group could not be opened at all. Several in a row usually mean Zalo Web itself is unusable.
const openFaults = new Set(['GROUP_UNAVAILABLE', 'GROUP_ID_MISMATCH']);
const probeAfter = 3;

export const fault = code => new Error(code);

function lockFile(path) {
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6) throw fault('COLLECTOR_ALREADY_RUNNING');
    throw error;
  }
  return () => lock.close();
}

export function lockCollector(dirs, accountId) {
  const releaseLocal = lockFile(dirs.lock);
  if (dirs.mode !== 'live' || !accountId) return releaseLocal;
  const locks = join(dirname(paths('live').root), 'account-locks');
  try {
    privateDirectory(locks);
    const releaseAccount = lockFile(join(locks, sha256(accountId) + '.sqlite'));
    return () => { try { releaseAccount(); } finally { releaseLocal(); } };
  } catch (error) {
    releaseLocal();
    throw error;
  }
}

// Adapters own session handling and provide bounded snapshots in display order.
export class MockCollector {
  constructor(fixture) { this.fixture = fixture; }

  async snapshot(group) {
    let input;
    try {
      input = this.fixture ? parse(readFileSync(this.fixture, 'utf8')) : {};
    } catch {
      throw fault('BAD_FIXTURE');
    }
    if (input.status && faults.has(input.status)) throw fault(input.status);
    if (!input.groups || !Object.hasOwn(input.groups, group.id)) return { rows: [] };
    const rawRows = input.groups[group.id];
    if (!Array.isArray(rawRows)) throw fault('BAD_FIXTURE');
    const parsed = z.array(formatMessage).safeParse(rawRows.slice(-viewportLimit));
    if (!parsed.success) throw fault('BAD_FIXTURE');
    return { rows: parsed.data.map(row => ({
      ...row, attachments: row.attachments.map(({ data, ...item }) => ({
        ...item, bytes: data ? Buffer.from(data, 'base64') : undefined,
      })),
    })) };
  }
  // Groups are the fixture's message lists; 1–1 chats are listed under "contacts" as id → display name.
  async catalog({kind='group'}={}) {
    const input=this.fixture ? parse(readFileSync(this.fixture,'utf8')) : {};
    if(kind==='contact') return Object.entries(input.contacts ?? {}).map(([id,name])=>({id,name:String(name)}));
    return Object.keys(input.groups ?? {}).filter(id=>!Object.hasOwn(input.contacts ?? {},id)).map(id=>({id,name:id}));
  }
  async close() {}
}

export async function backfillGroup(db,dirs,adapter,group,accountId,shouldRun,period) {
  const source=dirs.mode==='mock' ? 'mock' : 'zalo-web';
  const known=db.prepare('SELECT id,revision,body,metadata FROM messages WHERE group_id=? AND source=? AND account_id=? AND source_key=?');
  const keptFiles=db.prepare('SELECT download_status AS status FROM attachments WHERE message_id=? AND revision=?');
  let downloads=40;
  let saved=0;
  let completeAttachments=true;
  let completeDates=true;
  const onRows=async rows=>{
    const events=[];
    for(const row of rows) {
      if(!shouldRun()) throw fault('SCAN_INTERRUPTED');
      const previous=known.get(group.id,source,accountId,'id:'+row.sourceId);
      // A message saved before DIMO could read its file, photo or caption is read again so its record is completed.
      if(previous) {
        const files=keptFiles.all(previous.id,previous.revision);
        if(files.length>=(row.attachmentCount ?? 0) && files.every(file=>settledFile(file.status)) && !(row.text && !previous.body)) continue;
      }
      if(period) {
        const sent=Date.parse(row.sentAt);
        if(!Number.isFinite(sent)) { completeDates=false; continue; }
        if(sent<period.since || sent>period.until) continue;
      }
      const {loadAttachments,attachmentCount,attachmentVersion,...data}=row;
      const attachments=loadAttachments && attachmentCount ? await loadAttachments(downloads) : data.attachments;
      downloads=Math.max(0,downloads-(attachmentCount ?? 0));
      const earlier=previous ? parse(previous.metadata) : null;
      events.push({...data,attachments,source,accountId,groupId:group.id,metadata:{...(earlier ?? {historical_evidence:true}),
        ...(attachmentVersion && {attachment_version:attachmentVersion})}});
      if(attachments?.some(file=>!file.bytes && (file.kind==='image' || !settledFile(file.downloadStatus)))) completeAttachments=false;
    }
    if(events.length) saved+=ingest(db,dirs,group,{events,preserveCollectionMark:true});
  };
  let history;
  if(adapter.history) history=await adapter.history(group,{shouldRun,onRows,since:period?.since});
  else {
    const {rows}=await adapter.snapshot(group);
    await onRows(rows);
    history={tail:rows.at(-1)?.sourceId ?? null,complete:true};
  }
  const checkpoint=group.checkpoint ? parse(group.checkpoint) : {tail:history.tail};
  if(!period) ingest(db,dirs,group,{events:[],checkpoint});
  else if(history.complete && completeDates) ingest(db,dirs,group,{events:[],preserveCheckpoint:true},new Date(period.until).toISOString());
  return {saved,complete:history.complete && completeDates && completeAttachments};
}

// Attachment states that need no further download: kept in the blob store, or permanently not kept (too large, other type).
const settledFile = status => ['stored', 'too_large', 'unsupported'].includes(status);

const zaloMessageTime = sourceId => {
  const epoch = Number(/^\d{13}@(\d{13})_\d{5,24}_[a-z]?\d{5,24}$/.exec(sourceId ?? '')?.[1]);
  return Number.isSafeInteger(epoch) && epoch >= Date.UTC(2015, 0, 1) ? epoch : null;
};

export async function collectGroup(db, dirs, adapter, group, accountId) {
  const checkpoint = group.checkpoint ? parse(group.checkpoint) : null;
  const { rows, webHistory } = await adapter.snapshot(group);
  const ids = rows.map(row => row.sourceId);
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw fault('MESSAGE_ID_UNAVAILABLE');
  const tail = checkpoint?.tail ?? null;
  const anchor = ids.indexOf(tail);
  const cutoffMs = Date.parse(webHistory?.cutoffAt);
  const lastCollectedMs = Date.parse(group.last_collected_at);
  const tailMs = zaloMessageTime(tail);
  const rowsAfterCutoff = rows.every(row => {
    const sent = Date.parse(row.sentAt);
    const ms = Number.isFinite(sent) ? sent : zaloMessageTime(row.sourceId);
    return Number.isFinite(ms) && ms >= cutoffMs;
  });
  const tailExpiredByWebCutoff = !!webHistory?.limited && Number.isFinite(cutoffMs) &&
    Number.isFinite(lastCollectedMs) && lastCollectedMs >= cutoffMs &&
    rows.length < viewportLimit && rowsAfterCutoff &&
    (!tail || (tailMs !== null && tailMs < cutoffMs));
  if (!rows.length && webHistory?.limited && !tailExpiredByWebCutoff) {
    throw fault('GROUP_WEB_HISTORY_LIMIT');
  }
  let gap = tail && anchor < 0 && !tailExpiredByWebCutoff
    ? (rows.length ? 'checkpoint_outside_viewport' : 'empty_viewport_with_checkpoint')
    : null;
  // Zalo Web opens a chat on its last ~15 messages. When more arrived since the last visit, scroll back to the previous
  // checkpoint and save everything in between instead of skipping it; the gap is kept only if that is not possible.
  let recovered = 0;
  const since = tailMs ?? (Number.isFinite(lastCollectedMs) ? lastCollectedMs : null);
  if (gap === 'checkpoint_outside_viewport' && adapter.history && since !== null) {
    const result = await backfillGroup(db, dirs, adapter, group, accountId, () => true, { since, until: Date.now() });
    recovered = result.saved;
    if (result.complete) gap = null;
  }
  const source = dirs.mode === 'mock' ? 'mock' : 'zalo-web';
  const known = db.prepare('SELECT id,revision,kind,body,edited,recalled,metadata FROM messages WHERE group_id=? AND source=? AND account_id=? AND source_key=?');
  const savedFiles = db.prepare(`SELECT kind,name,mime,download_status AS downloadStatus,sha256 FROM attachments
    WHERE message_id=? AND revision=? ORDER BY slot`);
  // The largest full-size copy kept for each photo of a message, from any of its revisions.
  const fullSizeAll = db.prepare(`SELECT id,slot,kind,name,mime,bytes FROM attachments
    WHERE message_id=? AND kind='image' AND download_status='stored' AND image_source='viewer' ORDER BY slot,bytes DESC`);
  const previousFull = db.prepare(`SELECT COUNT(*) AS n FROM attachments
    WHERE message_id=? AND revision=? AND kind='image' AND download_status='stored' AND image_source='viewer'`);
  const fullSize = { all: messageId => [...new Map(fullSizeAll.all(messageId).reverse().map(item => [item.slot, item])).values()]
    .sort((a, b) => a.slot - b.slot) };
  const events = [];
  let downloads = 20;
  for (const [index, row] of rows.entries()) {
    const previous = checkpoint && known.get(group.id, source, accountId, 'id:' + row.sourceId);
    const shouldIngest = checkpoint && (!gap && index > anchor || previous);
    if (!shouldIngest) continue;
    const { loadAttachments, attachmentVersion, attachmentCount, ...normalized } = row;
    let attachments = row.attachments;
    let metadata = attachmentVersion ? { attachment_version: attachmentVersion } : normalized.metadata;
    let kind = normalized.kind;
    if (loadAttachments) {
      const current = db.prepare("SELECT 1 FROM groups WHERE id=? AND state='active' AND open_approved=1").get(group.id);
      if (!current) return 0;
      const previousMetadata = previous ? parse(previous.metadata) : {};
      // Chrome renders a lazy or background image after its bubble: a known image row seen with no attachment
      // and otherwise the same content is the same message, so it keeps the earlier files instead of a new revision.
      const notRendered = previous && !attachmentCount && normalized.recalled !== true && !previous.recalled &&
        (normalized.text ?? null) === previous.body &&
        (normalized.edited ?? null) === (previous.edited === null ? null : !!previous.edited);
      const earlier = notRendered ? savedFiles.all(previous.id, previous.revision) : [];
      if (earlier.some(item => item.kind === 'image')) {
        attachments = earlier.map(({ sha256: _hash, ...item }) => item);
        metadata = previousMetadata.attachment_version
          ? { attachment_version: previousMetadata.attachment_version } : normalized.metadata;
        kind = previous.kind;
      } else if (previous && previousMetadata.attachment_version !== attachmentVersion && !previous.recalled &&
        normalized.recalled !== true && (normalized.text ?? null) === previous.body && attachmentCount &&
        (() => { const saved = savedFiles.all(previous.id, previous.revision);
          return saved.length === attachmentCount && saved.every(item => item.kind === 'image')
            && previousFull.get(previous.id, previous.revision).n === attachmentCount; })()) {
        // Zalo only changed how it serves photos already kept at full size (a photo in a message never changes):
        // keep those files and the earlier version instead of a new revision with smaller previews.
        attachments = savedFiles.all(previous.id, previous.revision).map(({ sha256: _hash, ...item }) => item);
        metadata = { attachment_version: previousMetadata.attachment_version };
        kind = previous.kind;
      } else {
        const unchanged = previous && previousMetadata.attachment_version === attachmentVersion;
        const saved = unchanged ? savedFiles.all(previous.id, previous.revision) : [];
        // Only rows whose bytes are really in the blob store count as cached; anything else is downloaded again.
        const cached = saved.length === attachmentCount && saved.every(item =>
          item.downloadStatus === 'stored' && item.sha256 || ['too_large', 'unsupported'].includes(item.downloadStatus));
        attachments = cached ? saved.map(({ sha256: _hash, ...item }) => item) : await loadAttachments(downloads);
        if (!cached) downloads = Math.max(0, downloads - attachmentCount);
        // A photo read again only as a preview keeps the full-size copy already saved for the same place in the message.
        if (!cached && previous) {
          const kept = new Map(fullSize.all(previous.id).map(item => [item.slot, item]));
          attachments = attachments.map((item, slot) => {
            const full = kept.get(slot);
            if (!full || item.kind !== 'image' || item.imageSource === 'viewer') return item;
            try { return { kind: 'image', name: full.name, mime: full.mime, bytes: loadAttachment(db, dirs, full.id).bytes, imageSource: 'viewer' }; }
            catch { return item; }
          });
        }
        // A photo that did not load this time (Zalo loads it only on screen) is the same picture as the one already kept:
        // when nothing new could be read and the text is unchanged, keep the stored files instead of a new revision.
        const nothingRead = !cached && attachments.every(item => !item.bytes);
        const kept = nothingRead && previous && !previous.recalled && (normalized.text ?? null) === previous.body
          ? savedFiles.all(previous.id, previous.revision) : [];
        if (kept.length && kept.length >= attachmentCount && kept.every(item => item.downloadStatus === 'stored' && item.sha256)) {
          attachments = kept.map(({ sha256: _hash, ...item }) => item);
          metadata = previousMetadata.attachment_version ? { attachment_version: previousMetadata.attachment_version } : normalized.metadata;
          kind = previous.kind;
        }
      }
    }
    events.push({ ...normalized, sentAt: normalized.sentAt ?? (zaloMessageTime(row.sourceId) === null ? null
      : new Date(zaloMessageTime(row.sourceId)).toISOString()), kind, attachments, source, accountId, groupId: group.id, metadata });
  }
  return recovered + ingest(db, dirs, group, {
    events, checkpoint: { tail: ids.at(-1) ?? (checkpoint?.tail || null) },
    gap,
  });
}

function writeFault(db, id, code) {
  const changedAt = now();
  const previous = id && db.prepare('SELECT last_collected_at FROM groups WHERE id=?').get(id);
  db.prepare('INSERT INTO collection_errors(group_id,occurred_at,code) VALUES(?,?,?)').run(id, changedAt, code);
  beginGap(db, id, previous?.last_collected_at ?? changedAt, code.toLowerCase());
  setSetting(db, 'collector_error', { code, time: changedAt });
}

export function systemStatus(db) {
  const last = setting(db, 'heartbeat');
  const state = setting(db, 'collector_status', 'never_started');
  const staleMs = setting(db, 'heartbeat_timeout_ms', 240000);
  const stale = last && Date.now() - Date.parse(last) > staleMs;
  const latest = db.prepare('SELECT MAX(last_collected_at) AS time FROM groups WHERE state=?').get('active').time;
  return {
    collector: stale && ['running','connecting','retrying','waiting_groups','manual_only'].includes(state) ? 'heartbeat_stale' : state,
    source: setting(db, 'mode'), heartbeat: last, heartbeat_stale: !!stale,
    browser_session: setting(db, 'browser_session', 'not_started'), last_collection: latest,
    last_error: setting(db, 'collector_error'), database_version: db.prepare('PRAGMA user_version').get().user_version,
    enabled: setting(db, 'enabled', false),
  };
}

// background: set when the dashboard hosts the collector (macOS, one shared Chrome). The loop then runs until the
// signal aborts, answers the scan buttons at any time and does the periodic round only while background() is true.
export async function runCollector(db, dirs, adapter, { once = false, intervalMs = 120000, signal, background = null } = {}) {
  const accountId = setting(db, 'account_id', dirs.mode === 'mock' ? 'synthetic' : null);
  const release = lockCollector(dirs, accountId);
  let count = 0;
  let failures = 0;
  let completed = false;
  let halted = false;
  let wasActive = false;
  const shouldRun = () => !signal?.aborted && (once || !!background || setting(db, 'enabled', false));
  const readRequestedGroup=async (id,kind,active)=>{
    const group=db.prepare("SELECT * FROM groups WHERE id=? AND state='active'").get(id);
    // A 1–1 chat is read only after the user confirmed it, whatever the mode.
    if(!group || ((dirs.mode==='live' || isContact(group)) && !group.open_approved)) throw fault('READ_APPROVAL_REQUIRED');
    if(kind==='history') return backfillGroup(db,dirs,adapter,group,accountId,active);
    if(kind==='next') {
      const previous=Date.parse(group.last_collected_at);
      if(!Number.isFinite(previous)) throw fault('SCAN_NO_PREVIOUS_MARK');
      const since=Math.floor(previous/1000)*1000+1000;
      const until=Math.floor(Date.now()/1000)*1000-1;
      if(since>until) return {saved:0,complete:true};
      return backfillGroup(db,dirs,adapter,group,accountId,active,{since,until});
    }
    const saved=await collectGroup(db,dirs,adapter,group,accountId);
    const gap=db.prepare("SELECT 1 FROM collection_errors WHERE group_id=? AND code IN ('checkpoint_outside_viewport','empty_viewport_with_checkpoint') AND occurred_at>=?");
    return {saved,complete:!!group.checkpoint && !gap.get(id,nowBeforeScan)};
  };
  let nowBeforeScan;
  const requested=async()=>{
    if(once || !shouldRun()) return false;
    nowBeforeScan=now();
    return runManualScan(db,dirs,adapter,readRequestedGroup,shouldRun,signal);
  };
  const stopBrowser = () => { void adapter.close().catch(() => {}); };
  const watch = setInterval(() => { if (!shouldRun()) stopBrowser(); }, 1000);
  watch.unref();
  signal?.addEventListener('abort', stopBrowser, { once: true });
  try {
    if (!accountId) throw fault('ACCOUNT_MISMATCH');
    const previousBeat = setting(db, 'heartbeat');
    const previousState = setting(db, 'collector_status');
    if (previousBeat && !['waiting_groups', 'manual_only'].includes(previousState) && (!background || background()) &&
        Date.now() - Date.parse(previousBeat) > Math.min(240000, intervalMs * 2)) {
      beginGap(db, null, previousBeat, 'collector_interrupted');
    }
    setSetting(db, 'heartbeat_timeout_ms', Math.max(240000, intervalMs * 2 + 30000));
    while (shouldRun()) {
      const lastBeat = setting(db, 'heartbeat');
      if (wasActive && lastBeat && Date.now() - Date.parse(lastBeat) > Math.max(240000, intervalMs * 2 + 30000)) {
        beginGap(db, null, lastBeat, 'heartbeat_interrupted');
      }
      setSetting(db, 'heartbeat', now());
      await requested();
      // The background round reads groups only. 1–1 chats are read when the user presses a scan button, so a person
      // does not see their chat opened every few minutes.
      const rounds = !background || background();
      const active = rounds ? db.prepare("SELECT * FROM groups WHERE state='active' ORDER BY id").all().filter(group => !isContact(group)) : [];
      wasActive = !!active.length;
      if (wasActive) setSetting(db, 'collector_status', 'connecting');
      // A scan that stopped itself for a sign-in stays marked that way, so the session check can switch it back on.
      else if (rounds || setting(db, 'collector_status') !== 'action_required') {
        setSetting(db, 'collector_status', rounds ? 'waiting_groups' : 'manual_only');
      }
      let failed = false;
      let unopened = 0;
      let probed = false;
      const halt = () => {
        setSetting(db, 'collector_status', 'action_required');
        setSetting(db, 'enabled', false);
        halted = true;
      };
      for (const group of active) {
        if (!shouldRun()) break;
        if(await requested()) break;
        try {
          if (dirs.mode === 'live' && !group.open_approved) throw fault('READ_APPROVAL_REQUIRED');
          count += await collectGroup(db, dirs, adapter, group, accountId);
          unopened = 0;
          setSetting(db, 'heartbeat', now());
          setSetting(db, 'browser_session', dirs.mode === 'mock' ? 'synthetic' : 'connected');
        } catch (error) {
          if (!shouldRun()) break;
          const code = faults.has(error.message) ? error.message : 'COLLECTOR_ERROR';
          writeFault(db, group.id, code);
          setSetting(db, 'browser_session', code);
          failed = true;
          if (stopFaults.has(code)) {
            halt();
            break;
          }
          // A signed-out Zalo Web can keep its page up while every group fails to open, so the session check passes
          // and the round crawls through all groups. After a few groups in a row, reload once to check the session.
          if (openFaults.has(code) && ++unopened >= probeAfter && !probed && adapter.probeSession) {
            probed = true;
            const lost = await adapter.probeSession().then(() => null,
              problem => faults.has(problem?.message) ? problem.message : 'COLLECTOR_ERROR');
            if (!shouldRun()) break;
            if (lost) {
              writeFault(db, null, lost);
              setSetting(db, 'browser_session', lost);
              if (stopFaults.has(lost)) halt();
              break; // Zalo Web itself is not usable: end the round now and retry later.
            }
            setSetting(db, 'heartbeat', now());
          }
        }
      }
      if (halted) break;
      if (failed) {
        failures++;
        setSetting(db, 'collector_status', 'retrying');
        await adapter.close();
      } else if (wasActive && !signal?.aborted && (once || setting(db, 'enabled', false))) {
        failures = 0;
        endGap(db, null, now());
        setSetting(db, 'collector_status', 'running');
      }
      if (once) break;
      const delay = failures > 6 ? 900000 : Math.min(intervalMs * 2 ** failures, 900000);
      const until = Date.now() + delay;
      while (Date.now() < until && shouldRun()) {
        if(await requested()) break;
        if (background && !rounds && background()) break; // background scanning was just switched on
        await sleep(Math.min(2000, until - Date.now()), undefined, { signal }).catch(error => {
          if (error.name !== 'AbortError') throw error;
        });
        const latest = setting(db, 'heartbeat');
        if (wasActive && latest && Date.now() - Date.parse(latest) > 90000) {
          beginGap(db, null, latest, 'heartbeat_interrupted');
        }
        setSetting(db, 'heartbeat', now());
      }
    }
    completed = true;
    return { changes: count, failed: halted || failures > 0, status: systemStatus(db) };
  } finally {
    clearInterval(watch);
    signal?.removeEventListener('abort', stopBrowser);
    try {
      await adapter.close();
      transaction(db, () => {
        if (wasActive) beginGap(db, null, now(), halted ? 'action_required' : completed ? 'collector_stopped' : 'collector_crash');
        if (!halted) setSetting(db, 'collector_status', completed ? 'stopped' : 'crashed');
        if (!halted) setSetting(db, 'browser_session', 'closed');
      });
    } finally {
      release();
    }
  }
}
