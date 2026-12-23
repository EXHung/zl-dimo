import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { blobPath, groups, loadAttachment, messageById, messages, changeGroup, setting, setSetting } from './database.mjs';
import { aiAllowed, archiveExpiredPromotion, bounds, dateSchema, idSchema, promotionHistory, queryPromotions,
  restoreArchivedPromotion, reviewItems, verifyPromotion } from './extraction.mjs';
import { buildReport, renderReport } from './reporting.mjs';
import { identifier, systemStatus } from './collector.mjs';
import { codeStamp, localDate, sha256 } from './runtime.mjs';
import { latestWeeklyScan, weeklyLocalOffers } from './weekly-local-offers.mjs';
import { rateDashboard, rateSources, saveRateSourceLink } from './rate-sources.mjs';
import { enrollScanGroups, manualScanKind, requestManualScan, scanCandidates, scanFailures, scanInProgress, scanStatus } from './manual-scans.mjs';
import { hostZaloScans } from './hosted-collector.mjs';
import { codexModelId, codexModelState, modelProvider, scanCodexModels, selectCodexModel } from './codex-models.mjs';
import { checkPreflightStep, launchZaloLogin, preflightStep } from './preflight.mjs';
import { listMailMessages, listSupplierMail, mailOffersByValidity, mailScanSnapshot, mailSourceUrl, mailStats,
  readSupplierMailFile } from './supplier-mail.mjs';
import { createGmailScanManager, mailScanRequestSchema } from './gmail-scan.mjs';
import { createWorkBrowser } from './work-browser.mjs';
import { zaloUrl } from './web.mjs';
import { buildDailyNotice } from './daily-notice.mjs';
import { installableTool, openInstaller } from './tools.mjs';
import { requestVisionRun, runVisionJob, visionState } from './vision-queue.mjs';
import { analysisState, requestAnalysisRun, runAnalysisJob } from './analysis-job.mjs';
import { cachedQuota, refreshCodexQuota } from './codex-quota.mjs';
import { createWeather, saveWeatherPrefs, weatherPrefsSchema } from './weather.mjs';
import { getProperty, hasTable, listProperties, mergeProperties, propertyMergeSchema, updateProperty } from './properties.mjs';
import { listRateSheets, rateSheetMessage, verifyRateSheet } from './rate-sheets.mjs';
import { answerHotelHold } from './hotel-names.mjs';
import { hasNoRoomLines } from '../frontend/rate-line-kind.mjs';
import { confirmPropertyLocation, expandMapsShortLink } from './property-maps.mjs';
import { confirmPropertyContract, listPropertyContracts, listStoredContractCandidates, pendingReplyWithFiles, rejectPropertyContract, withPendingFiles } from './property-contracts.mjs';
import { createDimoClient, DimoApiError, MAX_CONTRACT_BYTES } from './dimo-client.mjs';
import { createDimoSecretStore } from './dimo-secret.mjs';
import { createDriveClient, DriveError, driveSignIn, driveTokenProvider } from './gdrive.mjs';
import { createSharePointClient } from './sharepoint.mjs';
import { createImageWorker } from './photo-images.mjs';
import { codexRoomClassifier } from './room-photo-ai.mjs';
import { editRoomPhotoPlan, photoThumb, roomPhotoState, runRoomPhotoTask, setPropertyAlbum } from './room-photos.mjs';
import { checkTypedDimoHotels, connectDimo, decideDimoPending, decideDimoPendingBatch, dimoClient, disconnectDimo, fetchDimoPending,
  getDimoConnection, promotionDimoStatuses, pushToDimo, refreshDimoPromotions, resumeDimoRun,
  listDimoHotelsNeedingPrices, retryContractUpload, searchDimoHotels } from './dimo-sync.mjs';
import { listOfferPosts, OFFER_SCOPE, offerPost, offerPostAction, offerPublishSetting, publishOfferPosts, refreshOfferPosts,
  refreshOfferPostStatuses, setOfferPublish, setOfferPublishingPaused } from './offer-posts.mjs';
import { exportHotelsV3Csv, listV3ExportCandidates, makeHotelRef } from './dimo-v3-export.mjs';
import { contractV3PushInfo, pushContractV3 } from './dimo-v3-push.mjs';
import { HEADER as V3_HEADER, parseCsvText as parseV3CsvText, serializeCsvRows as serializeV3CsvRows, validateForZlDimoExport } from './dimo-v3-validate.mjs';

const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/dashboard.css', ['dashboard.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'application/javascript; charset=utf-8']],
  ['/dimo-ui.mjs', ['dimo-ui.mjs', 'application/javascript; charset=utf-8']],
  ['/offer-posts-ui.mjs', ['offer-posts-ui.mjs', 'application/javascript; charset=utf-8']],
  ['/contract-push-ui.mjs', ['contract-push-ui.mjs', 'application/javascript; charset=utf-8']],
  ['/album-url.mjs', ['album-url.mjs', 'application/javascript; charset=utf-8']],
  ['/friendly-text.mjs', ['friendly-text.mjs', 'application/javascript; charset=utf-8']],
  ['/rate-line-kind.mjs', ['rate-line-kind.mjs', 'application/javascript; charset=utf-8']],
  ['/tour.mjs', ['tour.mjs', 'application/javascript; charset=utf-8']],
  ['/tours.mjs', ['tours.mjs', 'application/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);
const fontFile = /^\/fonts\/(?:[4567]00\.css|files\/ibm-plex-mono-[a-z-]+-[4567]00-normal\.woff2)$/;
const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('verify'), id: idSchema, version: idSchema, confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal('archive'), id: idSchema, version: idSchema, confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal('restore'), id: idSchema, confirmed: z.literal(true) }),
  z.strictObject({ action: z.enum(['pause','resume','remove']), id: identifier, confirmed: z.literal(true) }),
]);
const sourceFileSchema = z.strictObject({
  kind: z.enum(['rate_sheet', 'attachment', 'mail_file']),
  id: idSchema,
});
const FILE_TICKET_TTL_MS = 120_000;
const MAX_FILE_TICKETS = 64;
const fileViewPattern = /^\/api\/file-view\/([0-9a-f]{64})(?:\/[^/]*)?$/u;

// Inline preview is restricted to verified PDF and raster image magic bytes; everything else downloads as octet-stream.
function detectSafeInlineMime(bytes) {
  if (!bytes?.length) return null;
  if (bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) return 'application/pdf';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
    bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif';
  return null;
}

function readSourceFile(db, dirs, { kind, id }) {
  if (kind === 'mail_file') {
    const file = readSupplierMailFile(db, dirs, id);
    return { name: file.name || ('tep-' + id), bytes: file.data };
  }
  let row = null;
  if (kind === 'rate_sheet') {
    if (!hasTable(db, 'rate_sheets')) throw new Error('FILE_NOT_FOUND');
    row = db.prepare('SELECT file_name AS name, file_bytes AS bytes, file_sha256 AS sha256 FROM rate_sheets WHERE id=?').get(id);
  } else {
    row = db.prepare(`SELECT a.name, a.bytes, a.sha256 FROM attachments a
      JOIN messages m ON m.id=a.message_id JOIN groups g ON g.id=m.group_id
      WHERE a.id=? AND a.download_status='stored' AND g.state!='removed'`).get(id);
  }
  if (!row || !/^[0-9a-f]{64}$/u.test(row.sha256 ?? '') || !Number.isInteger(row.bytes) || row.bytes < 1 || row.bytes > MAX_CONTRACT_BYTES) {
    throw new Error('FILE_NOT_FOUND');
  }
  const target = blobPath(dirs, row.sha256);
  if (!existsSync(target)) throw new Error('FILE_NOT_FOUND');
  const bytes = readFileSync(target);
  if (bytes.length !== row.bytes || sha256(bytes) !== row.sha256) throw new Error('FILE_INTEGRITY_ERROR');
  return { name: row.name || ('tep-' + id), bytes };
}

function encodeContentDisposition(disposition, filename) {
  const safe = String(filename || 'file').replace(/[\x00-\x1f\x7f\\/]+/gu, '_').slice(0, 180) || 'file';
  const encoded = encodeURIComponent(safe).replace(/['()*]/gu, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return `${disposition}; filename*=UTF-8''${encoded}`;
}

// Product tour progress lives in SQLite: the dashboard listens on a new port each launch, so browser storage
// (scoped to that origin) would forget it. Keys are the tour ids defined in frontend/tours.mjs.
export const tourKey = 'dashboard_tours';
const tourSchema = z.strictObject({
  tour: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/u),
  version: z.number().int().min(1).max(9999),
  status: z.enum(['completed', 'dismissed']),
});

export function savedTours(db) {
  const value = setting(db, tourKey, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function recordTour(db, input) {
  const { tour, version, status } = tourSchema.parse(input);
  const tours = savedTours(db);
  if (!Object.hasOwn(tours, tour) && Object.keys(tours).length >= 50) throw new Error('INVALID_ARGUMENTS');
  tours[tour] = { version: Math.max(version, tours[tour]?.version ?? 0), status, at: new Date().toISOString() };
  setSetting(db, tourKey, tours);
  return tours;
}

function resource(path) {
  const entry = publicFiles.get(path);
  if (entry) return [new URL('../frontend/' + entry[0], import.meta.url), entry[1]];
  if (fontFile.test(path)) {
    return [new URL('../node_modules/@fontsource/ibm-plex-mono/' + path.slice(7), import.meta.url),
      path.endsWith('.css') ? 'text/css; charset=utf-8' : 'font/woff2'];
  }
  return null;
}

async function body(request,limit=4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('INVALID_ARGUMENTS');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); }
  catch { throw new Error('INVALID_ARGUMENTS'); }
}

function pageOf(rows, limit) {
  return { rows: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].id : null };
}

const sourceSummary = dirs => rateSources(dirs).map(({ provider, title, tabs, spreadsheetId }) =>
  ({ provider, title: title ?? null, tabCount: tabs.length, spreadsheetId }));

function data(db, dirs, params) {
  const limit = 25;
  const after = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).parse(params.get('after') ?? 0);
  const from = dateSchema.optional().parse(params.get('from') ?? undefined);
  const through = dateSchema.optional().parse(params.get('through') ?? undefined);
  const groupId = identifier.optional().parse(params.get('group') || undefined);
  const term = z.string().max(120).parse(params.get('term') ?? '');
  const scope = { groupId, after, limit: limit + 1 };
  const view = params.get('view');
  if (view === 'rates') return {...rateDashboard(dirs,term),
    mailRates:listSupplierMail(db,{kind:'rate_sheet',term}),mailPolicies:listSupplierMail(db,{kind:'policy',term})};
  if (view === 'scan') return {job:scanStatus(db),catalog:scanCandidates(db),failures:scanFailures(db),aiReady:aiAllowed(db),codex:codexModelState(db),
    mailAccount:setting(db,'mail_expected_account'),notice:buildDailyNotice(db),vision:visionState(db),analysis:analysisState(db)};
  if (view === 'overview') {
    const active = queryPromotions(db, { status: 'active', limit: 101 });
    const weeklyScan = latestWeeklyScan(db, dirs);
    const sources = sourceSummary(dirs);
    return {
      today: localDate(), collector: systemStatus(db).collector,
      groups: groups(db).map(({ id, name, state, supplier, messages, last_collected_at, metadata }) => ({
        id, name, state, supplier, messages, last_collected_at, kind: metadata?.kind === 'contact' ? 'contact' : 'group',
      })),
      active: active.length, expired: queryPromotions(db, { status: 'expired', limit: 101 }).length,
      weekly: weeklyLocalOffers(db, { through: weeklyScan?.through, limit: 101 }).length,
      weeklyScan, mail: mailStats(db), tours: savedTours(db),
      sheets: { sources: sources.length, tabs: sources.reduce((sum, item) => sum + item.tabCount, 0) },
      dimoConnected: Boolean(setting(db, 'dimo_connection', null)),
      dimoPending: hasTable(db, 'dimo_pending_cache') ? db.prepare('SELECT COUNT(*) AS n FROM dimo_pending_cache').get().n : 0,
    };
  }
  if (view === 'groups') return { ...mailScanSnapshot(db), stored: mailStats(db), sources: sourceSummary(dirs) };
  if (view === 'offers') {
    const mail = after || groupId ? null : mailOffersByValidity(db,term);
    const dimoMap = promotionDimoStatuses(db);
    const paged = pageOf(queryPromotions(db, { ...scope, property: term || undefined, status: 'active' }), limit);
    paged.rows = paged.rows.map(row => ({ ...row, dimo: dimoMap.get(row.id) ?? null }));
    return { ...paged,
      mailOffers:mail?.active ?? [], mailReferencePrices:mail?.references ?? [],
      mailPending:mail ? [...mail.upcoming,...mail.undated] : [],
      weekly: after || groupId ? [] : weeklyLocalOffers(db, { through: through ?? latestWeeklyScan(db, dirs)?.through, limit: 100 }) };
  }
  if (view === 'hotels') {
    const all = listProperties(db, { limit: 1000 }).rows.map(({ id, name, province_city, promotion_count }) => ({
      id, name, province_city, promotion_count,
    }));
    return { ...hotelPage(db, dirs, params, { term, after, limit }), all,
      contractCandidates: listStoredContractCandidates(db, { limit: 60 }) };
  }
  if (view === 'expired') {
    const archived = params.get('archived') === '1';
    return { ...pageOf(queryPromotions(db, { ...scope, archived, status: archived ? undefined : 'expired' }), limit),
      mailExpired: after || groupId || archived ? [] : mailOffersByValidity(db, '').expired };
  }
  if (view === 'messages') {
    const source = z.enum(['all','zalo','mail']).parse(params.get('source') || 'all');
    const range = bounds(from, through);
    if (source === 'mail') {
      return { source, mail: listMailMessages(db, { term, ...range, offset: after, limit }), rows: [], next: null };
    }
    const zalo = pageOf(messages(db, { ...scope, ...range, term }), limit);
    return { source, ...zalo,
      mail: source === 'all' && !after && !groupId ? listMailMessages(db, { term, ...range, limit: 10 }) : null };
  }
  if (view === 'offer-posts') return offerPostsView(db, params, groupId);
  if (view === 'review') return pageOf(reviewItems(db, { after, limit: limit + 1 }), limit);
  if (view === 'message') {
    const message = messageById(db, idSchema.parse(Number(params.get('id'))));
    if (!message) throw new Error('MESSAGE_NOT_AVAILABLE');
    return { group: message.group_name, body: message.body, sent_at: message.sent_at };
  }
  if (view === 'history') return promotionHistory(db, idSchema.parse(Number(params.get('id'))));
  if (view === 'report') return buildReport(db, { from, through, groupId, maxRows: 100 });
  throw new Error('INVALID_ARGUMENTS');
}

const hotelReviewKinds = ['rates', 'contracts', 'maps'];
const hotelDataTests = {
  'has-rates': row => row.rateSheets.length > 0, 'no-rates': row => !row.rateSheets.length,
  'no-contract': row => !row.contract_count, 'no-album': row => !row.gdrive_album_url,
};
const NO_PROVINCE = 'none';

// "Khách sạn": the profiles matching every chosen filter. `review` counts what still waits for a person on each profile;
// each option's count is taken with the other filters applied, so it is the number of hotels that choosing it would show.
function hotelPage(db, dirs, params, { term, after, limit }) {
  const province = z.string().max(200).parse(params.get('province') ?? '');
  const review = z.enum(['any', 'done', ...hotelReviewKinds]).optional().parse(params.get('review') || undefined);
  const has = z.enum(Object.keys(hotelDataTests)).optional().parse(params.get('has') || undefined);
  const rows = listProperties(db, { term, limit: Number.MAX_SAFE_INTEGER }).rows.map(row => {
    const contracts = listPropertyContracts(db, dirs, row.id);
    const rateSheets = listRateSheets(db, { propertyId: row.id, limit: 1000 });
    // A sheet with only combos or surcharges has no confirm button: it is never sent as room rates.
    return { ...row, contracts, rateSheets, review: {
      rates: rateSheets.filter(sheet => sheet.verification === 'needs_review' && !hasNoRoomLines(sheet)).length,
      contracts: contracts.suggested.length, maps: row.maps_status === 'needs_review' ? 1 : 0,
    } };
  });
  const waiting = row => hotelReviewKinds.some(kind => row.review[kind] > 0);
  const provinceKey = row => row.province_city?.trim() || NO_PROVINCE;
  const matchesReview = (row, value) => !value || (value === 'any' ? waiting(row) : value === 'done' ? !waiting(row) : row.review[value] > 0);
  const matches = (row, skip) => (skip === 'province' || !province || provinceKey(row) === province) &&
    (skip === 'review' || matchesReview(row, review)) && (skip === 'has' || !has || hotelDataTests[has](row));
  const provinces = new Map();
  for (const row of rows) {
    const key = provinceKey(row);
    provinces.set(key, (provinces.get(key) ?? 0) + (matches(row, 'province') ? 1 : 0));
  }
  const tally = (skip, values, test) => Object.fromEntries(values.map(value =>
    [value, rows.filter(row => matches(row, skip) && test(row, value)).length]));
  const found = rows.filter(row => matches(row));
  return {
    rows: found.slice(after, after + limit).map(row => ({ ...row, rateSheets: row.rateSheets.slice(0, 10).map(sheet => ({ ...sheet, message: rateSheetMessage(db, sheet) })) })),
    next: found.length > after + limit ? after + limit : null, total: found.length,
    facets: {
      provinces: [...provinces].map(([value, count]) => ({ value, count }))
        .sort((a, b) => (a.value === NO_PROVINCE) - (b.value === NO_PROVINCE) || a.value.localeCompare(b.value, 'vi')),
      review: tally('review', ['any', 'done', ...hotelReviewKinds], matchesReview),
      has: tally('has', Object.keys(hotelDataTests), (row, value) => hotelDataTests[value](row)),
    },
  };
}

const offerStates = ['ready', 'incomplete', 'blocked', 'stopped', 'published', 'retracting', 'retracted'];

// "Bài ưu đãi": the verbatim posts, the conversations whose posts may go up by themselves, and the last DIMO sync.
function offerPostsView(db, params, groupId) {
  if (!hasTable(db, 'offer_posts')) return { available: false, posts: [], conversations: [] };
  refreshOfferPosts(db);
  const state = z.enum(offerStates).optional().parse(params.get('state') || undefined);
  const connection = setting(db, 'dimo_connection', null);
  const conversations = db.prepare("SELECT id,name,metadata,open_approved,state FROM groups WHERE state!='removed' ORDER BY name,id").all()
    .map(row => ({ id: row.id, name: row.name, state: row.state, approved: Boolean(row.open_approved),
      kind: JSON.parse(row.metadata ?? '{}')?.kind === 'contact' ? 'contact' : 'group', publish: offerPublishSetting(db, row.id) }));
  return { ...listOfferPosts(db, { state, groupId, limit: 100 }), conversations, connected: Boolean(connection),
    scopeReady: (connection?.scopes ?? []).includes(OFFER_SCOPE), lastSync: setting(db, 'offer_publish_last', null) };
}

export async function startDashboard(dirs, { port = 0, listCodexModels = scanCodexModels, preflightCheck = checkPreflightStep,
  gmailScanRunner = undefined, workBrowser: injectedWorkBrowser = null, sessionFile = null, installer = null,
  visionSession = null, analysisRunner = null, readQuota = null, onShutdown = null, weatherFetch = null,
  sharedChrome = null, zaloScanOptions = {}, dimoSecretStore = null, dimoClientFactory = createDimoClient,
  driveFactory = null, sharePointFactory = null, driveLogin = null, driveSecretStore = null, imageWorkerFactory = null, roomClassifierFactory = null,
  mapsFetch = null } = {}) {
  const build = codeStamp();
  // Opening a real terminal is reserved for the live store unless a test supplies its own launcher.
  const installTool = installer ?? (dirs.mode === 'live' ? openInstaller : null);
  if (!existsSync(dirs.db)) throw new Error('DASHBOARD_DATABASE_REQUIRED');
  // Use the existing SQLite schema as-is. Opening the dashboard does not run migrations.
  const db = new DatabaseSync(dirs.db, { timeout: 5000 });
  const secretStore = dimoSecretStore ?? createDimoSecretStore(dirs);
  let activeDimoPush = null;
  let activeDimoDryRun = false;
  let dimoPushProgress = null;
  let dimoStartupSynced = false;
  // Room photos: one task at a time (read the Drive album, AI sorting, sending, statuses), followed by the dashboard.
  let photoTask = null;
  let driveConnecting = false;
  const driveAbort = new AbortController();
  const connectDrive = driveLogin ?? (dirs.mode === 'live' ? driveSignIn : null);
  const driveStore = driveSecretStore ?? createDimoSecretStore(dirs, { purpose: 'gdrive' });
  const driveClientId = process.env.DIMO_GDRIVE_CLIENT_ID?.trim();
  const driveClientSecret = process.env.DIMO_GDRIVE_CLIENT_SECRET?.trim();
  const photoFactories = {
    makeDrive: async () => driveFactory ? driveFactory() : createDriveClient({
      token: driveTokenProvider({ secretStore: driveStore }) }),
    makeSharePoint: () => sharePointFactory ? sharePointFactory() : createSharePointClient(),
    makeImages: () => imageWorkerFactory ? imageWorkerFactory() : createImageWorker(),
    makeClient: () => dimoClient(db, secretStore, { clientFactory: dimoClientFactory }),
    makeClassifier: () => roomClassifierFactory ? roomClassifierFactory() : codexRoomClassifier(db),
  };
  const photoTaskView = () => photoTask && { task: photoTask.task, propertyId: photoTask.propertyId, progress: photoTask.progress,
    running: !photoTask.finishedAt, result: photoTask.result ?? null, error: photoTask.error ?? null, message: photoTask.message ?? null,
    finishedAt: photoTask.finishedAt ?? null };
  const workBrowser = injectedWorkBrowser ?? createWorkBrowser(dirs, { sharedChrome });
  const gmailScanner = createGmailScanManager(db, dirs, workBrowser, gmailScanRunner ? { runner: gmailScanRunner } : {});
  const browserStatus = () => workBrowser.status?.() ?? { interactiveOpen: false, activeBackground: 0, queuedBackground: 0 };
  // The "Tiếp tục bằng Codex" pass runs in this process; Codex readiness is the same check as Kiểm tra hệ thống.
  // Codex usage windows and the weather are read only when the caller passes a reader: `dashboard --live` passes the
  // real ones (Codex CLI, Open-Meteo); tests pass their own or none, so they never start Codex or use the network.
  const refreshQuota = readQuota ? options => refreshCodexQuota(db, { ...options, read: readQuota }) : null;
  let quotaRead = null;
  const weather = createWeather(db, { fetchWeather: weatherFetch });
  const visionAbort = new AbortController();
  let visionTask = null;
  const startVision = () => {
    visionTask ??= runVisionJob(db, dirs, {
      checkCodex: (store, paths, options) => preflightCheck(store, paths, 'codex', options),
      ...(visionSession ? { runSession: visionSession } : {}), quota: refreshQuota, signal: visionAbort.signal,
    }).catch(() => {}).finally(() => { visionTask = null; });
  };
  // "Tiếp tục phân tích" analyses the pending backlog in this process, without a new Zalo scan.
  let analysisTask = null;
  // With the shared Chrome (macOS), this process also runs the Zalo scan; it starts once the server listens.
  let zaloScans = null;
  // Verbatim offer posts go up from this process: after each analysis pass, every 5 minutes while the dashboard is open
  // and on request. Nothing is sent without a DIMO connection that has the offers:publish scope.
  let offerTask = null;
  const syncOffers = () => {
    if (offerTask || visionAbort.signal.aborted || !hasTable(db, 'offer_posts') || !setting(db, 'dimo_connection', null)) return offerTask;
    const started = new Date().toISOString();
    offerTask = (async () => {
      const client = await dimoClient(db, secretStore, { clientFactory: dimoClientFactory });
      const outcome = await publishOfferPosts(db, dirs, { client, signal: visionAbort.signal });
      let statuses = null;
      if (outcome.stopped !== 'SCOPE_MISSING') {
        statuses = await refreshOfferPostStatuses(db, { client, signal: visionAbort.signal })
          .catch(error => ({ error: error.code ?? error.message }));
      }
      return { at: started, published: outcome.published?.length ?? 0, retracted: outcome.retracted?.length ?? 0,
        failed: outcome.failed ?? [], stopped: outcome.stopped ?? null, statuses };
    })().catch(error => ({ at: started, error: /^[A-Z][A-Z0-9_]{2,70}$/u.test(error?.code ?? error?.message ?? '')
      ? (error.code ?? error.message) : 'OFFER_SYNC_FAILED' }))
      .then(record => {
        if (!visionAbort.signal.aborted) try { setSetting(db, 'offer_publish_last', record); } catch {}
        return record;
      })
      .finally(() => { offerTask = null; });
    return offerTask;
  };
  const offerTimer = setInterval(() => { if (!analysisTask) void syncOffers(); }, 5 * 60_000);
  offerTimer.unref();
  const offerFirst = setTimeout(() => { void syncOffers(); }, 30_000);
  offerFirst.unref();
  const busy = () => driveConnecting || !!offerTask || !!visionTask || !!analysisTask || !!activeDimoPush || !!(photoTask && !photoTask.finishedAt) || !!gmailScanner.status()?.busy || (!!zaloScans && scanInProgress(db));
  const startAnalysis = () => {
    analysisTask ??= runAnalysisJob(db, dirs, { ...(analysisRunner ? { runAnalyze: analysisRunner } : {}), signal: visionAbort.signal })
      .catch(() => {}).finally(() => { analysisTask = null; void syncOffers(); });
  };
  const token = randomBytes(32).toString('hex');
  const tokenBytes = Buffer.from(token);
  let priceLabelsWarned = false;
  const fileTickets = new Map();
  const pruneFileTickets = (nowMs = Date.now()) => {
    for (const [key, entry] of fileTickets) {
      if (nowMs > entry.expiresAt) fileTickets.delete(key);
    }
    while (fileTickets.size >= MAX_FILE_TICKETS) {
      const oldest = fileTickets.keys().next().value;
      if (oldest === undefined) break;
      fileTickets.delete(oldest);
    }
  };
  let origin;
  const server = createServer(async (request, response) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      response.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      });
      response.end(value);
    };
    const fail = (status, code) => send(status, JSON.stringify({ error: code }));
    if (request.headers.host !== new URL(origin).host || !request.url?.startsWith('/')) return fail(403, 'FORBIDDEN');
    try {
      const url = new URL(request.url, origin);
      if (url.origin !== origin) return fail(403, 'FORBIDDEN');
      const file = request.method === 'GET' && resource(url.pathname);
      if (file) return send(200, readFileSync(file[0]), file[1]);
      // Short-lived, single-file view URL minted by POST /api/source-file/ticket so PDFs and images open directly
      // in a new browser tab without ever placing the dashboard session token in a URL.
      const fileViewMatch = (request.method === 'GET' || request.method === 'HEAD') ? fileViewPattern.exec(url.pathname) : null;
      if (fileViewMatch) {
        const entry = fileTickets.get(fileViewMatch[1]);
        if (!entry || Date.now() > entry.expiresAt) {
          fileTickets.delete(fileViewMatch[1]);
          return fail(404, 'FILE_TICKET_EXPIRED');
        }
        const loaded = readSourceFile(db, dirs, entry);
        const inlineMime = detectSafeInlineMime(loaded.bytes);
        const csp = inlineMime === 'application/pdf'
          ? "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
          : inlineMime
            ? "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
            : "default-src 'none'; sandbox";
        response.writeHead(200, {
          'Content-Type': inlineMime ?? 'application/octet-stream',
          'Content-Disposition': encodeContentDisposition(inlineMime ? 'inline' : 'attachment', loaded.name),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': csp,
        });
        response.end(request.method === 'HEAD' ? undefined : loaded.bytes);
        return;
      }
      const received = Buffer.from(request.headers['x-dimo-session'] ?? '');
      if (received.length !== tokenBytes.length || !timingSafeEqual(received, tokenBytes) ||
        (request.headers.origin && request.headers.origin !== origin)) return fail(403, 'FORBIDDEN');
      if (request.method === 'GET' && url.pathname === '/api/health') {
        return send(200, JSON.stringify({ ok: true, preflight: true, workBrowser: true, mailScan: true,
          sharedChrome: Boolean(sharedChrome), pid: process.pid, build, busy: busy(),
          // macOS: whether DIMO's Chrome is open, and why it last failed to open (a code and a line without paths).
          ...(sharedChrome ? { chromeOpen: sharedChrome.isOpen(), chromeOpening: sharedChrome.isOpening(),
            chromeMode: sharedChrome.mode(), chromeFailure: sharedChrome.lastFailure(), arch: process.arch } : {}) }));
      }
      if (request.method === 'POST' && url.pathname === '/api/dashboard-browser' && sharedChrome) {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        z.strictObject({ confirmed: z.literal(true) }).parse(await body(request));
        await sharedChrome.openTab('dashboard', origin + '/#session=' + token + '&preflight=1', { force: true });
        return send(200, JSON.stringify({ ok: true }));
      }
      // "open" stops an idle dashboard that runs older code, then starts the current one. A dashboard with a scan or
      // an AI pass in progress keeps running.
      if (request.method === 'POST' && url.pathname === '/api/shutdown') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        z.strictObject({ confirmed: z.literal(true) }).parse(await body(request));
        if (!onShutdown) return fail(400, 'SHUTDOWN_UNAVAILABLE');
        if (busy()) return fail(409, 'DASHBOARD_BUSY');
        response.once('finish', () => setImmediate(onShutdown));
        return send(202, JSON.stringify({ ok: true }));
      }
      if (request.method === 'GET' && url.pathname === '/api/mail-scan') {
        return send(200, JSON.stringify({
          account: setting(db, 'mail_expected_account'), lastMark: gmailScanner.lastMark(), job: gmailScanner.status(),
          browser: browserStatus(),
        }));
      }
      if (request.method==='GET' && url.pathname==='/api/mail-file') {
        const file=readSupplierMailFile(db,dirs,idSchema.parse(Number(url.searchParams.get('id'))));
        response.setHeader('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(file.name).replace(/['()*]/gu,char=>
          '%'+char.charCodeAt(0).toString(16).toUpperCase()));
        return send(200,file.data,'application/octet-stream');
      }
      if (request.method === 'POST' && url.pathname === '/api/source-file/ticket') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = sourceFileSchema.parse(await body(request, 2048));
        const loaded = readSourceFile(db, dirs, input);
        const inlineMime = detectSafeInlineMime(loaded.bytes);
        const nowMs = Date.now();
        pruneFileTickets(nowMs);
        const ticketKey = randomBytes(32).toString('hex');
        fileTickets.set(ticketKey, { kind: input.kind, id: input.id, expiresAt: nowMs + FILE_TICKET_TTL_MS });
        const safeName = loaded.name.replace(/[\x00-\x1f\x7f\\/]+/gu, '_').slice(0, 180) || 'file';
        return send(200, JSON.stringify({
          url: '/api/file-view/' + ticketKey + '/' + encodeURIComponent(safeName),
          inline: Boolean(inlineMime),
          name: loaded.name,
        }));
      }
      if (request.method === 'GET' && url.pathname === '/api/data') {
        const view = url.searchParams.get('view');
        const value = data(db, dirs, url.searchParams);
        if (view === 'scan') {
          value.mailScan = gmailScanner.status();
          value.mailLastMark = gmailScanner.lastMark();
          value.mailBrowser = browserStatus();
        }
        if (view === 'groups') value.scanBusy = gmailScanner.status().busy;
        const format = url.searchParams.get('format');
        if (view === 'report' && ['csv','md','json'].includes(format)) {
          response.setHeader('Content-Disposition', 'attachment; filename="dimo-report.' + format + '"');
          return send(200, renderReport(value, format), {
            csv: 'text/csv; charset=utf-8', md: 'text/markdown; charset=utf-8', json: 'application/json; charset=utf-8',
          }[format]);
        }
        return send(200, JSON.stringify(value));
      }
      if (request.method === 'POST' && url.pathname === '/api/action') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const action = actionSchema.parse(await body(request));
        switch (action.action) {
          case 'verify': verifyPromotion(db, action.id, action.version); break;
          case 'archive': archiveExpiredPromotion(db, action.id, action.version); break;
          case 'restore': restoreArchivedPromotion(db, action.id); break;
          case 'pause': changeGroup(db, action.id, 'paused'); break;
          case 'resume': changeGroup(db, action.id, 'active'); break;
          // Bỏ theo dõi: the chat is no longer opened; messages already saved stay in the local store.
          case 'remove': changeGroup(db, action.id, 'removed'); break;
        }
        return send(200, '{"ok":true}');
      }
      if (request.method === 'POST' && url.pathname === '/api/tools/install') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const { tool } = z.strictObject({ tool: installableTool, confirmed: z.literal(true) }).parse(await body(request));
        if (!installTool) return fail(400, 'LIVE_MODE_REQUIRED');
        return send(200, JSON.stringify({ ok: true, ...await installTool(tool) }));
      }
      if (request.method === 'POST' && url.pathname === '/api/tour') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        return send(200, JSON.stringify(recordTour(db, await body(request))));
      }
      if (request.method==='POST' && url.pathname==='/api/rate-source') {
        if (request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        return send(201,JSON.stringify(saveRateSourceLink(dirs,await body(request))));
      }
      if (request.method === 'POST' && url.pathname === '/api/properties/update') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        return send(200, JSON.stringify(updateProperty(db, await body(request, 16384))));
      }
      if (request.method === 'POST' && url.pathname === '/api/properties/maps') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = await body(request, 16384);
        // A short link from the Maps app is opened here so the stored link names the place itself.
        if (typeof input?.google_maps_url === 'string') input.google_maps_url = await expandMapsShortLink(input.google_maps_url.trim(), mapsFetch ? { fetchImpl: mapsFetch } : {});
        return send(200, JSON.stringify(confirmPropertyLocation(db, input)));
      }
      if (request.method === 'POST' && url.pathname === '/api/properties/album') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        return send(200, JSON.stringify(setPropertyAlbum(db, await body(request, 16384))));
      }
      if (request.method === 'GET' && url.pathname === '/api/drive/status') {
        return send(200, JSON.stringify(connectDrive ? { configured: Boolean(driveClientId && driveClientSecret),
          saved: await driveStore.has() } : null));
      }
      if (request.method === 'POST' && url.pathname === '/api/drive/connect') {
        if (request.headers.origin !== origin || !connectDrive) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({ clientId: z.string().trim().max(500).optional(),
          clientSecret: z.string().trim().max(500).optional() }).parse(await body(request, 4096));
        if (driveConnecting) return fail(409, 'DRIVE_SIGNIN_BUSY');
        driveConnecting = true;
        const cancel = new AbortController();
        const abortOnClose = () => { if (!response.writableEnded) cancel.abort(); };
        response.once('close', abortOnClose);
        const signal = AbortSignal.any([driveAbort.signal, cancel.signal]);
        try {
          const override = input.clientId || input.clientSecret;
          const saved = override ? null : await driveStore.read();
          const previous = saved ? JSON.parse(saved) : null;
          const storedConfig = previous?.client_id && previous?.client_secret;
          const clientId = override ? input.clientId : storedConfig ? previous.client_id : driveClientId;
          const clientSecret = override ? input.clientSecret : storedConfig ? previous.client_secret : driveClientSecret;
          if (!clientId || !clientSecret) return fail(400, 'DRIVE_CLIENT_CONFIG_REQUIRED');
          const login = await connectDrive({ clientId, clientSecret, signal, verifyDrive: true });
          signal.throwIfAborted();
          await driveStore.save(login);
          return send(200, JSON.stringify({ connected: true }));
        } catch (error) {
          if (signal.aborted || response.destroyed) return;
          return fail(400, error instanceof DriveError ? error.code : 'DRIVE_SIGNIN_FAILED');
        } finally {
          driveConnecting = false;
          response.off('close', abortOnClose);
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/room-photos') {
        const propertyId = idSchema.parse(Number(url.searchParams.get('propertyId')));
        const scopes = setting(db, 'dimo_connection', null)?.scopes ?? [];
        const task = photoTaskView();
        return send(200, JSON.stringify({ ...roomPhotoState(db, propertyId, { scopes }),
          task: task && task.propertyId === propertyId ? task : null, busyElsewhere: Boolean(task?.running && task.propertyId !== propertyId) }));
      }
      if (request.method === 'GET' && url.pathname === '/api/room-photos/thumb') {
        const bytes = photoThumb(dirs, db, idSchema.parse(Number(url.searchParams.get('id'))));
        return bytes ? send(200, JSON.stringify({ src: 'data:image/jpeg;base64,' + bytes.toString('base64') })) : fail(404, 'NOT_FOUND');
      }
      if (request.method === 'POST' && url.pathname === '/api/room-photos/plan') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        return send(200, JSON.stringify(editRoomPhotoPlan(db, await body(request, 4096))));
      }
      if (request.method === 'POST' && url.pathname === '/api/room-photos/run') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({ propertyId: idSchema, task: z.enum(['scan', 'classify', 'send', 'refresh']),
          ids: z.array(idSchema).min(1).max(500).optional(), confirmed: z.literal(true) }).parse(await body(request, 16384));
        if (photoTask && !photoTask.finishedAt) return fail(409, 'ROOM_PHOTOS_BUSY');
        const current = { task: input.task, propertyId: input.propertyId, progress: null, startedAt: Date.now() };
        photoTask = current;
        runRoomPhotoTask(db, dirs, { ...photoFactories, task: input.task, propertyId: input.propertyId, ids: input.ids ?? null,
          signal: visionAbort.signal, onProgress: info => { current.progress = info; } })
          .then(result => { current.result = result; })
          .catch(error => {
            current.error = error instanceof DimoApiError || /^[A-Z][A-Z0-9_]{2,70}$/u.test(error?.code ?? error?.message ?? '')
              ? (error.code ?? error.message) : 'ROOM_PHOTOS_FAILED';
            current.message = error?.dimoMessage ?? null;
          })
          .finally(() => { current.finishedAt = new Date().toISOString(); });
        return send(202, JSON.stringify(photoTaskView()));
      }
      if (request.method === 'GET' && url.pathname === '/api/offer-posts/part') {
        const post = offerPost(db, idSchema.parse(Number(url.searchParams.get('post'))));
        const seq = idSchema.parse(Number(url.searchParams.get('seq')));
        const part = post?.parts.find(item => item.seq === seq && item.kind !== 'text' && item.attachment_id);
        if (!part) return fail(404, 'NOT_FOUND');
        const { bytes } = loadAttachment(db, dirs, part.attachment_id);
        if (part.kind === 'image') {
          const mime = /^image\/(jpeg|png|webp|gif)$/u.test(part.mime ?? '') ? part.mime : 'application/octet-stream';
          return send(200, JSON.stringify({ src: 'data:' + mime + ';base64,' + bytes.toString('base64'), mime: part.mime }));
        }
        const name = part.name || ('tep-' + part.seq);
        response.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/gu, char =>
          '%' + char.charCodeAt(0).toString(16).toUpperCase()));
        return send(200, bytes, 'application/octet-stream');
      }
      if (request.method === 'POST' && url.pathname === '/api/offer-posts/action') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({ id: idSchema, action: z.enum(['stop', 'publish', 'retract']), confirmed: z.literal(true) })
          .parse(await body(request));
        const post = offerPostAction(db, input);
        if (input.action !== 'stop') void syncOffers();
        return send(200, JSON.stringify(post));
      }
      if (request.method === 'POST' && url.pathname === '/api/offer-posts/settings') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const { confirmed: _confirmed, ...input } = z.object({ confirmed: z.literal(true) }).passthrough().parse(await body(request));
        return send(200, JSON.stringify(setOfferPublish(db, input)));
      }
      if (request.method === 'POST' && url.pathname === '/api/offer-posts/pause') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({ paused: z.boolean(), confirmed: z.literal(true) }).parse(await body(request));
        const result = setOfferPublishingPaused(db, input.paused);
        if (!input.paused) void syncOffers();
        return send(200, JSON.stringify(result));
      }
      if (request.method === 'POST' && url.pathname === '/api/offer-posts/sync') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        z.strictObject({ confirmed: z.literal(true) }).parse(await body(request));
        if (!hasTable(db, 'offer_posts')) return fail(400, 'DATABASE_MIGRATION_REQUIRED');
        if (!setting(db, 'dimo_connection', null)) return fail(400, 'DIMO_NOT_CONNECTED');
        return send(200, JSON.stringify(await syncOffers()));
      }
      if (request.method === 'POST' && url.pathname === '/api/rate-sheets/verify') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        return send(200, JSON.stringify(verifyRateSheet(db, await body(request, 4096))));
      }
      if (request.method === 'POST' && url.pathname === '/api/properties/merge') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const { sourceId, targetId } = propertyMergeSchema.parse(await body(request));
        return send(200, JSON.stringify(mergeProperties(db, sourceId, targetId)));
      }
      if (request.method === 'GET' && url.pathname === '/api/contracts/candidates') {
        const term = z.string().max(120).parse(url.searchParams.get('term') ?? '');
        return send(200, JSON.stringify({ items: listStoredContractCandidates(db, { term }) }));
      }
      if (request.method === 'POST' && url.pathname === '/api/contracts/confirm') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        return send(200, JSON.stringify(confirmPropertyContract(db, dirs, await body(request, 16384))));
      }
      if (request.method === 'POST' && url.pathname === '/api/contracts/reject') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        return send(200, JSON.stringify(rejectPropertyContract(db, await body(request))));
      }
      if (request.method === 'GET' && url.pathname === '/api/dimo/status') {
        let resumed = null;
        if (!dimoStartupSynced && setting(db, 'dimo_connection', null) && await secretStore.has().catch(() => false)) {
          dimoStartupSynced = true;
          try { resumed = await resumeDimoRun(db, secretStore, null, { clientFactory: dimoClientFactory }); } catch {}
          try { await refreshDimoPromotions(db, secretStore, { clientFactory: dimoClientFactory }); } catch {}
          try { await fetchDimoPending(db, secretStore, { clientFactory: dimoClientFactory }); } catch {}
        }
        const status = await getDimoConnection(db, secretStore);
        return send(200, JSON.stringify({ ...status, pushing: Boolean(activeDimoPush), progress: dimoPushProgress, resumed }));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/connect') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({
          baseUrl: z.string().trim().max(500).optional(),
          apiKey: z.string().trim().max(400).nullable().optional(),
          confirmed: z.literal(true),
        }).parse(await body(request, 8192));
        const result = await connectDimo(db, secretStore, {
          baseUrl: input.baseUrl,
          apiKey: input.apiKey || null,
          clientFactory: dimoClientFactory,
        });
        return send(200, JSON.stringify(result));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/disconnect') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        z.strictObject({ confirmed: z.literal(true) }).parse(await body(request));
        return send(200, JSON.stringify(await disconnectDimo(db, secretStore)));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/push') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({
          dryRun: z.boolean().optional(),
          confirmed: z.literal(true),
        }).parse(await body(request));
        const dryRun = Boolean(input.dryRun);
        if (activeDimoPush && activeDimoDryRun === dryRun) {
          const result = await activeDimoPush;
          return send(200, JSON.stringify({ ...result, joined: true }));
        }
        if (activeDimoPush) return fail(409, 'DIMO_PUSH_IN_PROGRESS');
        activeDimoDryRun = dryRun;
        dimoPushProgress = { stage: 'push', done: 0, total: 1, filename: null };
        const runPromise = pushToDimo(db, dirs, secretStore, {
          dryRun,
          clientFactory: dimoClientFactory,
          signal: visionAbort.signal,
          onProgress: info => { dimoPushProgress = info; },
        }).finally(() => {
          activeDimoPush = null;
          dimoPushProgress = null;
        });
        activeDimoPush = runPromise;
        const result = await runPromise;
        return send(200, JSON.stringify(result));
      }
      if (request.method === 'GET' && url.pathname === '/api/dimo/pending') {
        return send(200, JSON.stringify(withPendingFiles(db, await fetchDimoPending(db, secretStore, { clientFactory: dimoClientFactory }))));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/hotel-hold') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({ ref: z.string().min(1).max(200), hotelId: z.string().min(1).max(120).nullable(),
          confirmed: z.literal(true) }).parse(await body(request, 4096));
        if (input.hotelId) await checkTypedDimoHotels(db, secretStore, { chosen: { targetHotelId: input.hotelId } }, { clientFactory: dimoClientFactory });
        return send(200, JSON.stringify(answerHotelHold(db, { ref: input.ref, hotelId: input.hotelId })));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/decide') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({
          pendingId: z.string().min(1).max(120),
          action: z.enum(['OVERWRITE', 'LINK', 'SKIP', 'SELECT_HOTEL', 'CREATE', 'REPLACE', 'KEEP_BOTH', 'LINK_ALSO', 'CONFIRM']),
          seenRowversion: z.number().int().nonnegative().nullable().optional(),
          dimoHotelId: z.string().min(1).max(50).nullable().optional(),
          confirmed: z.literal(true),
        }).parse(await body(request, 8192));
        const payload = { action: input.action };
        if (input.seenRowversion !== undefined && input.seenRowversion !== null) payload.seen_rowversion = input.seenRowversion;
        if (input.dimoHotelId) payload.dimo_hotel_id = input.dimoHotelId;
        const result = await decideDimoPending(db, dirs, secretStore, input.pendingId, payload, { clientFactory: dimoClientFactory });
        return send(result.stale ? 409 : 200, JSON.stringify(pendingReplyWithFiles(db, result)));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/decide-batch') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({
          decisions: z.array(z.strictObject({
            pending_id: z.string().min(1).max(120),
            action: z.enum(['OVERWRITE', 'LINK', 'SKIP', 'SELECT_HOTEL', 'CREATE', 'REPLACE', 'KEEP_BOTH', 'LINK_ALSO', 'CONFIRM']),
            seen_rowversion: z.number().int().nonnegative().optional(),
            dimo_hotel_id: z.string().min(1).max(50).optional(),
          })).min(1).max(100),
          confirmed: z.literal(true),
        }).parse(await body(request, 65536));
        return send(200, JSON.stringify(pendingReplyWithFiles(db, await decideDimoPendingBatch(db, dirs, secretStore, input.decisions, { clientFactory: dimoClientFactory }))));
      }
      if (request.method === 'GET' && url.pathname === '/api/dimo/hotels') {
        const search = z.string().max(120).parse(url.searchParams.get('search') ?? '');
        const province = z.string().max(120).parse(url.searchParams.get('province') ?? '');
        const page = z.coerce.number().int().min(1).max(1000).parse(url.searchParams.get('page') ?? 1);
        return send(200, JSON.stringify(await searchDimoHotels(db, secretStore, { search, province, page, per_page: 20 }, { clientFactory: dimoClientFactory })));
      }
      if (request.method === 'GET' && url.pathname === '/api/dimo/price-labels') {
        const province = z.string().max(120).parse(url.searchParams.get('province') ?? '');
        const labels = await listDimoHotelsNeedingPrices(db, secretStore, { province }, { clientFactory: dimoClientFactory });
        if (labels.supported === false && !priceLabelsWarned) {
          priceLabelsWarned = true;
          console.warn('[dimo] ' + labels.message + ' GET /hotels chưa trả price_status; tắt danh sách cần tìm giá.');
        }
        return send(200, JSON.stringify(labels));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/refresh') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        z.strictObject({ confirmed: z.literal(true) }).parse(await body(request));
        const promo = await refreshDimoPromotions(db, secretStore, { clientFactory: dimoClientFactory });
        const pending = await fetchDimoPending(db, secretStore, { clientFactory: dimoClientFactory });
        return send(200, JSON.stringify({ ...promo, pendingCount: pending.items.length, offline: pending.offline }));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/upload-retry') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const { ref } = z.strictObject({ ref: z.string().min(1).max(200), confirmed: z.literal(true) }).parse(await body(request));
        return send(200, JSON.stringify(await retryContractUpload(db, dirs, secretStore, ref, { clientFactory: dimoClientFactory })));
      }
      if (request.method === 'GET' && url.pathname === '/api/dimo/v3-candidates') {
        return send(200, JSON.stringify({ hotels: listV3ExportCandidates(db) }));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/v3-export') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const input = z.strictObject({
          propertyIds: z.array(idSchema).min(1).max(50),
          targetOverrides: z.record(z.string(), z.strictObject({
            targetHotelId: z.string().trim().min(1).max(120).optional(),
            expectedName: z.string().trim().min(1).max(200).optional(),
          })).optional(),
          includePromotions: z.boolean().optional(),
          includeSupplierUpdates: z.boolean().optional(),
          previousCsv: z.string().max(2 * 1024 * 1024).nullable().optional(),
        }).parse(await body(request, 2 * 1024 * 1024 + 65536));
        await checkTypedDimoHotels(db, secretStore, input.targetOverrides, { clientFactory: dimoClientFactory });
        let previousCsv = input.previousCsv;
        if (previousCsv === undefined) {
          const saved = setting(db, 'dimo_v3_last_exports', {});
          if (saved && typeof saved === 'object') {
            const merged = [V3_HEADER];
            for (const id of input.propertyIds) {
              const prop = getProperty(db, id);
              if (!prop) continue;
              const prevText = saved[makeHotelRef(prop.property_key)];
              if (typeof prevText !== 'string' || !prevText.trim()) continue;
              const rows = parseV3CsvText(prevText);
              if (rows.length > 1) merged.push(...rows.slice(1));
            }
            previousCsv = merged.length > 1 ? serializeV3CsvRows(merged) : null;
          } else {
            previousCsv = null;
          }
        }
        return send(200, JSON.stringify(exportHotelsV3Csv(db, { ...input, previousCsv })));
      }
      if (request.method === 'GET' && url.pathname === '/api/dimo/v3-push') {
        return send(200, JSON.stringify(contractV3PushInfo(db, Number(url.searchParams.get('property')))));
      }
      // One hotel, started by a person: a preview first, then the same file after they confirm.
      if (request.method === 'POST' && url.pathname === '/api/dimo/v3-push') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        if (!setting(db, 'dimo_connection', null)) return fail(400, 'DIMO_NOT_CONNECTED');
        return send(200, JSON.stringify(await pushContractV3(db, secretStore, await body(request, 8192), { clientFactory: dimoClientFactory })));
      }
      if (request.method === 'POST' && url.pathname === '/api/dimo/v3-record-export') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const { csv } = z.strictObject({
          csv: z.string().min(1).max(2 * 1024 * 1024),
        }).parse(await body(request, 2 * 1024 * 1024 + 8192));
        const check = validateForZlDimoExport(csv);
        if (!check.canExport) return fail(400, 'INVALID_ARGUMENTS');
        const rows = parseV3CsvText(csv);
        const byHotel = new Map();
        for (const row of rows.slice(1)) {
          const href = row[3];
          if (!href) continue;
          let list = byHotel.get(href);
          if (!list) { list = [V3_HEADER]; byHotel.set(href, list); }
          list.push(row);
        }
        const saved = { ...(setting(db, 'dimo_v3_last_exports', {}) ?? {}) };
        for (const [href, hotelRows] of byHotel.entries()) {
          saved[href] = serializeV3CsvRows(hotelRows);
        }
        const keys = Object.keys(saved);
        if (keys.length > 100) {
          for (const drop of keys.slice(0, keys.length - 100)) delete saved[drop];
        }
        setSetting(db, 'dimo_v3_last_exports', saved);
        return send(200, JSON.stringify({ ok: true, savedHotels: [...byHotel.keys()] }));
      }
      if (request.method==='POST' && url.pathname==='/api/scan') {
        if(request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        const {kind}=z.strictObject({kind:manualScanKind,confirmed:z.literal(true)}).parse(await body(request));
        return send(202,JSON.stringify(requestManualScan(db,kind,{hosted:!!zaloScans?.running()})));
      }
      if (request.method==='POST' && url.pathname==='/api/scan-enroll') {
        if(request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        const {catalogId,ids}=z.strictObject({catalogId:z.uuid(),ids:z.array(identifier).min(1).max(500),confirmed:z.literal(true)})
          .parse(await body(request,96000));
        return send(200,JSON.stringify(enrollScanGroups(db,catalogId,ids)));
      }
      if (request.method==='POST' && url.pathname==='/api/codex-models/scan') {
        if(request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        z.strictObject({confirmed:z.literal(true)}).parse(await body(request));
        return send(200,JSON.stringify(await listCodexModels(db)));
      }
      if (request.method==='POST' && url.pathname==='/api/codex-models/select') {
        if(request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        const {model,provider}=z.strictObject({
          model:codexModelId.nullable(),
          provider:modelProvider.nullable().optional(),
          confirmed:z.literal(true),
        }).parse(await body(request));
        return send(200,JSON.stringify(selectCodexModel(db,model,provider ?? null)));
      }
      if (request.method==='POST' && url.pathname==='/api/preflight/zalo-login') {
        if(request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        z.strictObject({confirmed:z.literal(true)}).parse(await body(request));
        if (sharedChrome) {
          await sharedChrome.openTab('zalo', zaloUrl, { force: true });
          return send(200, JSON.stringify({ ok: true, pending: true }));
        }
        return send(200,JSON.stringify(await launchZaloLogin(db,dirs)));
      }
      if (request.method === 'POST' && url.pathname === '/api/vision/continue') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        z.strictObject({ confirmed: z.literal(true) }).parse(await body(request));
        // Real AI runs use the live store only, like the analysis after a scan; tests supply their own session.
        if (dirs.mode !== 'live' && !visionSession) return fail(400, 'LIVE_MODE_REQUIRED');
        const { job, started } = requestVisionRun(db);
        if (started) startVision();
        return send(202, JSON.stringify({ job, started }));
      }
      if (request.method === 'POST' && url.pathname === '/api/analysis/continue') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        z.strictObject({ confirmed: z.literal(true) }).parse(await body(request));
        if (dirs.mode !== 'live' && !analysisRunner) return fail(400, 'LIVE_MODE_REQUIRED');
        const { job, started } = requestAnalysisRun(db);
        if (started) startAnalysis();
        return send(202, JSON.stringify({ job, started }));
      }
      // The quota bubble in the corner reads this on every page; reading again starts the Codex CLI, so automatic
      // reads within a minute of the last one reuse it. "Kiểm tra lại" forces a new reading.
      if (request.method === 'GET' && url.pathname === '/api/weather') return send(200, JSON.stringify(await weather()));
      if (request.method === 'POST' && url.pathname === '/api/weather/prefs') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        saveWeatherPrefs(db, weatherPrefsSchema.parse(await body(request)));
        return send(200, JSON.stringify(await weather()));
      }
      if (request.method === 'GET' && url.pathname === '/api/codex-quota') {
        return send(200, JSON.stringify({ ...analysisState(db), readable: !!refreshQuota }));
      }
      if (request.method === 'POST' && url.pathname === '/api/codex-quota/refresh') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const { force = false } = z.strictObject({ force: z.boolean().optional() }).parse(await body(request));
        const last = Date.parse(cachedQuota(db)?.checkedAt ?? '');
        const fresh = Number.isFinite(last) && Date.now() - last < 60000;
        if (refreshQuota && (force || !fresh)) {
          quotaRead ??= refreshQuota({ signal: AbortSignal.timeout(20000) }).finally(() => { quotaRead = null; });
          await quotaRead;
        }
        return send(200, JSON.stringify({ ...analysisState(db), readable: !!refreshQuota, checked: !!refreshQuota }));
      }
      if (request.method === 'POST' && url.pathname === '/api/mail-scan') {
        if (request.headers.origin !== origin) return fail(403, 'FORBIDDEN');
        const parsed = mailScanRequestSchema.parse(await body(request));
        const { confirmed: _confirmed, ...spec } = parsed;
        return send(202, JSON.stringify(gmailScanner.start(spec)));
      }
      if(request.method==='POST' && url.pathname==='/api/work-browser') {
        if(request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        if(dirs.mode!=='live') return fail(400,'LIVE_MODE_REQUIRED');
        const target=z.discriminatedUnion('page',[z.strictObject({page:z.literal('gmail')}),
          z.strictObject({page:z.literal('mail'),id:idSchema})]).parse(await body(request));
        // Opening a specific email uses the stored Gmail link for that record; the browser never supplies a URL.
        await workBrowser.openGmailLogin(target.page==='mail' ? mailSourceUrl(db,target.id) : undefined);
        return send(200,'{"ok":true}');
      }
      if (request.method==='POST' && url.pathname.startsWith('/api/preflight/')) {
        if(request.headers.origin!==origin) return fail(403,'FORBIDDEN');
        const step=preflightStep.parse(url.pathname.slice('/api/preflight/'.length));
        z.strictObject({confirmed:z.literal(true)}).parse(await body(request));
        const controller=new AbortController();
        const cancel=()=>{ if(!response.writableEnded) controller.abort(); };
        response.once('close',cancel);
        try {
          const result=await preflightCheck(db,dirs,step,{signal:controller.signal,workBrowser,sharedChrome,zaloScans});
          if(response.writableEnded || controller.signal.aborted) return;
          return send(200,JSON.stringify(result));
        } catch(error) {
          if(error.message==='PREFLIGHT_ABORTED' || response.writableEnded) return;
          throw error;
        } finally {
          response.off('close',cancel);
        }
      }
      return fail(404, 'NOT_FOUND');
    } catch (error) {
      if (error instanceof DimoApiError) {
        const status = error.status >= 400 && error.status < 600 ? error.status : 502;
        return send(status, JSON.stringify({ error: error.code, message: error.dimoMessage, detail: error.detail }));
      }
      const code = error instanceof z.ZodError ? 'INVALID_ARGUMENTS' : error.message;
      return /^[A-Z][A-Z0-9_]{2,70}$/.test(code) ? fail(400, code) : fail(500, 'DASHBOARD_ERROR');
    }
  });
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
    if (setting(db, 'mode') !== dirs.mode) throw new Error('DATA_DIRECTORY_MODE_MISMATCH');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    origin = 'http://127.0.0.1:' + server.address().port;
    if (sessionFile) {
      writeFileSync(sessionFile, JSON.stringify({
        pid: process.pid, port: server.address().port, origin, token, preflight: true,
      }) + '\n', { mode: 0o600 });
    }
  } catch (error) {
    db.close();
    throw error;
  }
  if (sharedChrome) zaloScans = hostZaloScans(dirs, sharedChrome, zaloScanOptions);
  return {
    url: origin + '/#session=' + token,
    close: () => new Promise((resolve, reject) => {
      fileTickets.clear();
      driveAbort.abort();
      clearInterval(offerTimer);
      clearTimeout(offerFirst);
      server.close(async error => {
        if (sessionFile) {
          try {
            const saved = JSON.parse(readFileSync(sessionFile, 'utf8'));
            if (saved.pid === process.pid && saved.token === token) rmSync(sessionFile, { force: true });
          } catch {}
        }
        await gmailScanner.close().catch(() => {});
        visionAbort.abort();
        await visionTask?.catch(() => {});
        await analysisTask?.catch(() => {});
        await offerTask?.catch(() => {});
        zaloScans?.stop();
        db.close();
        await workBrowser.close().catch(()=>{});
        // Closing Chrome also ends a Zalo read in progress, so the scan loop below finishes promptly.
        await sharedChrome?.close().catch(()=>{});
        await zaloScans?.done.catch(()=>{});
        if (error) reject(error);
        else resolve();
      });
    }),
  };
}
