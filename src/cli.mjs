#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { MockCollector, identifier, lockCollector, messageKind, runCollector, systemStatus } from './collector.mjs';
import { addGroup, changeGroup, groups, messages, openStore, setting, setSetting, transaction } from './database.mjs';
import { archiveExpiredPromotion, bounds, dateSchema, idSchema, promotionHistory, promotionStatus, queryPromotions,
  restoreArchivedPromotion, reviewItems, verifyPromotion, imageQueueSummary } from './extraction.mjs';
import { analyze } from './manual-scans.mjs';
import { createBackup, restoreBackup } from './maintenance.mjs';
import { serve } from './mcp.mjs';
import { runOcr } from './ocr.mjs';
import { importWeeklyLocalOffers, weeklyLocalOffers } from './weekly-local-offers.mjs';
import { startDashboard } from './dashboard.mjs';
import { readCodexRateLimits } from './codex-quota.mjs';
import { fetchOpenMeteo } from './weather.mjs';
import { importSupplierMail,listSupplierMail } from './supplier-mail.mjs';
import { getRateSheet, listRateSheets, queueMailFiles, setMailAi, verifyRateSheet } from './rate-sheets.mjs';
import { answerHotelHold, dimoHotelHolds } from './hotel-names.mjs';
import { runGmailScan } from './gmail-scan.mjs';
import { excludedGroupKey } from './group-exclusions.mjs';
import { createWorkBrowser, dashboardChromeProfile, desktopChromeExecutable, launchVisibleChrome, workChromeProfile } from './work-browser.mjs';
import { createSharedChrome } from './shared-chrome.mjs';
import { buildReport, renderReport, writeReport } from './reporting.mjs';
import { codeStamp, json, localDate, nativeCommand, parse, paths, project } from './runtime.mjs';
import { defaultWebSelectors, identifyGroup, WebCollector, interactiveLogin, loadWebSelectors, webSelectors } from './web.mjs';
import { createDimoSecretStore } from './dimo-secret.mjs';
import { checkTypedDimoHotels, connectDimo, dimoClient, disconnectDimo, dimoPendingLog, fetchDimoPending, getDimoConnection, pushToDimo } from './dimo-sync.mjs';
import { createDriveClient, driveSignIn, driveTokenProvider } from './gdrive.mjs';
import { createSharePointClient } from './sharepoint.mjs';
import { createImageWorker } from './photo-images.mjs';
import { codexRoomClassifier } from './room-photo-ai.mjs';
import { editRoomPhotoPlan, roomPhotoState, runRoomPhotoTask, setPropertyAlbum } from './room-photos.mjs';
import { exportHotelsV3Csv, replacementsFilenameFor } from './dimo-v3-export.mjs';
import { pushContractV3 } from './dimo-v3-push.mjs';
import { listOfferPosts, offerPostAction, publishOfferPosts, refreshOfferPosts, refreshOfferPostStatuses, resendOfferPostsWithPlaces, sharpenOfferImages, setOfferPublish,
  setOfferPublishingPaused } from './offer-posts.mjs';
import { offerPlacesReport, savePlaceLookup } from './offer-places.mjs';

const textOption = {type: 'string'};
const flagOption = {type: 'boolean'};
const { positionals: [command = 'help', action], values: options } = parseArgs({
  allowPositionals: true,
  options: {
    live: flagOption, 'data-dir': textOption, confirmed: flagOption, account: textOption, id: textOption,
    name: textOption, supplier: textOption, metadata: textOption, 'approve-read': flagOption,
    alias: { type: 'string', multiple: true }, 'source-url': textOption,
    fixture: textOption, once: flagOption, interval: textOption, file: textOption, group: textOption,
    from: textOption, through: textOption, type: textOption, term: textOption, limit: textOption,
    after: textOption, format: textOption, property: textOption, location: textOption, price: textOption,
    currency: textOption, version: textOption, status: textOption, archived: flagOption, 'include-expired': flagOption,
    languages: textOption, save: flagOption, hours: textOption, days: textOption, mode: textOption,
    url: textOption, key: textOption, 'dry-run': flagOption, help: flagOption,
    hotel: textOption, ids: textOption, room: textOption, note: textOption, skip: flagOption,
    'target-hotel-id': textOption, 'expected-name': textOption, out: textOption, previous: textOption,
    label: textOption, state: textOption, 'show-sender': flagOption, 'hide-sender': flagOption, ref: textOption, separate: flagOption,
    source: { type: 'string', multiple: true }, unsure: textOption, place: textOption, minutes: textOption,
    sheets: textOption, reviewed: flagOption, sha256: textOption,
  },
});

const help = `DIMO Zalo Intelligence
  setup [--live --account ID --confirmed]
  doctor | paths | status
  dashboard [--live] | open [--live]
  login --live --confirmed | forget-login --live --confirmed
  web-config --live --file PATH --confirmed
  groups list [--term TEXT] | groups catalog --live --confirmed
  groups enroll --live --name NAME --confirmed --approve-read [--supplier NAME]
  groups add --id ID --name NAME [--supplier NAME --metadata JSON] --confirmed [--approve-read]
  groups set-property --id ID --property NAME --source-url HTTPS_URL [--location NAME --alias NAME] --confirmed
  groups pause|resume|remove --id ID --confirmed
  groups exclude|unexclude --name NAME --confirmed
  privacy approve-ai|revoke-ai --live --group ID --confirmed
  privacy approve-tracked-ai|revoke-tracked-ai --live --confirmed
  privacy approve-mail-ai|revoke-mail-ai --live --confirmed   (AI đọc tệp email đối tác)
  enable | stop | collect [--once --fixture PATH --interval SECONDS]
  messages list [--group ID --from YYYY-MM-DD --through YYYY-MM-DD --term TEXT --type TYPE]
  mail import --file ABSOLUTE_MANIFEST --confirmed | mail list [--type rate_sheet|policy|promotion --term TEXT]
  mail queue --id MAIL_FILE_ID --confirmed   (đưa tệp email đã lưu vào hàng đợi phân tích)
  rates list [--status needs_review|unverified|verified] | rates show --id ID | rates verify --id ID --version N --confirmed
  mail open --live
  mail check --live
  mail scan --live [--mode today|next|custom] [--hours 1-720 | --days 1-30]
  mail account --live --account ADDRESS --confirmed
  promotions list [--group ID --property NAME --location NAME --price MAX --currency VND]
                  [--status STATUS | --include-expired | --archived]
  promotions archive-expired --id ID --version N --confirmed
  promotions restore-archived --id ID --confirmed
  promotions import-weekly --file ABSOLUTE_PATH --confirmed
  promotions weekly [--through YYYY-MM-DD] [--include-expired]
  promotions history --id ID | promotions review | promotions verify --id ID --version N --confirmed
  analyze --live [--data-dir PATH]   (phân tích hàng đợi bằng model đã chọn, như sau một lượt quét)
  report [--from YYYY-MM-DD --through YYYY-MM-DD --group ID --property NAME --location NAME --format md|json|csv --save]
  ocr --id ID [--languages vie+eng]
  dimo status|connect|disconnect|push|pending|holds [--live] [--url URL] [--dry-run] [--confirmed]
  dimo pending-log [--days 7] [--live]   (các mục DIMO hỏi xác nhận trong N ngày, kèm quyết định đã có trong tool)
  dimo hold --ref HOTEL_REF --hotel DIMO_HOTEL_ID|--separate --confirmed   (trả lời khách sạn bị giữ vì giống khách sạn đã có trên DIMO)
  drive login|status|logout   (Google Drive chỉ đọc; login cần DIMO_GDRIVE_CLIENT_ID và DIMO_GDRIVE_CLIENT_SECRET)
  photos album --property ID --url DRIVE_FOLDER_URL | photos list --property ID
  photos scan|classify|refresh --property ID [--hotel DIMO_HOTEL_ID] | photos send --property ID [--ids 1,2] --confirmed
  photos plan --id PHOTO_ID --room "TÊN HẠNG PHÒNG DIMO" [--note LÝ_DO] | photos plan --id PHOTO_ID --skip
  offers list [--state ready|incomplete|blocked|stopped|published|retracting|retracted --group ID --limit N]
  offers enable|disable --group ID [--label "TÊN NGUỒN"] [--show-sender|--hide-sender] --confirmed
  offers stop|publish|retract --id POST_ID --confirmed   (bài ưu đãi nguyên văn)
  offers pause|resume --confirmed | offers sync --confirmed   (đăng/thu hồi trên DIMO bằng khóa đã lưu)
  offers sharpen-images [--dry-run] [--minutes N] --confirmed   (một lần: lấy ảnh lớn từ trình xem Zalo cho bài còn hạn, gửi lại bài có ảnh lớn hơn)
  offers resend-places [--dry-run] --confirmed   (gửi lại bài đã đăng còn hạn, version+1, nội dung giữ nguyên, kèm places)
  offers places [--limit N]   (địa điểm tool sẽ gắn cho các bài còn hạn mới nhất; chỉ xem, không gửi)
  offers place-lookup --hotel "TÊN" (--place "Phú Quốc" --source URL [--source URL] [--ref prop:...] | --unsure "LÝ DO") --confirmed
  dimo export-v3 --id PROPERTY_ID [--target-hotel-id ID --expected-name NAME] [--previous FILE] [--out FILE]
  dimo push-v3 --id PROPERTY_ID [--sheets 57,58] [--reviewed] (--dry-run | --sha256 SHA256_CỦA_LẦN_XEM_THỬ --confirmed)   (hợp đồng CSV v3 qua API; --reviewed chỉ khi người vận hành đã xem hợp đồng)
  backup | restore --file BACKUP_DIRECTORY --data-dir NEW_DIRECTORY --confirmed
  mcp
Tùy chọn chung: --live, --data-dir ABSOLUTE_PATH. Mặc định dùng kho synthetic riêng.
Khởi động tiến trình nền qua deploy/windows hoặc deploy/macos.`;

const out = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
const cleanText = z.string().trim().min(1).max(250);
const id = () => identifier.parse(options.id);
const number = (key, schema = idSchema) => options[key] === undefined ? undefined : schema.parse(Number(options[key]));
const date = key => options[key] === undefined ? undefined : dateSchema.parse(options[key]);
const groupId = () => options.group === undefined ? undefined : identifier.parse(options.group);
const limited = () => number('limit', z.number().int().min(1).max(100)) ?? 50;
const after = () => number('after', z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));
const confirmed = () => { if (!options.confirmed) throw new Error('LOCAL_CONFIRMATION_REQUIRED'); };
const live = () => { if (!options.live) throw new Error('LIVE_MODE_REQUIRED'); };
const requireId = key => idSchema.parse(number(key));

function openDefaultBrowser(url, dirs) {
  if (desktopChromeExecutable() && dirs) {
    launchVisibleChrome(dashboardChromeProfile(dirs), url);
    return;
  }
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
  child.unref();
}

async function readHealthySession(sessionFile, needsWorkBrowser=false) {
  if (!existsSync(sessionFile)) return null;
  try {
    const info = parse(readFileSync(sessionFile, 'utf8'));
    if (!info?.origin || !info?.token || !/^http:\/\/127\.0\.0\.1:\d+$/.test(info.origin)) return null;
    const response = await fetch(info.origin + '/api/health', {
      headers: { 'x-dimo-session': info.token },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const health = await response.json();
    return health?.ok && health?.preflight && (!needsWorkBrowser || health.workBrowser) ? { ...info, health } : null;
  } catch {
    return null;
  }
}

async function run() {
  if (options.help || command === 'help') {
    process.stdout.write(help + '\n');
    return;
  }
  const dirs = paths(options.live ? 'live' : 'mock', options['data-dir']);
  const sharedChrome = options.live && process.platform === 'darwin';
  const openMail=command==='mail' && action==='open';
  const checkMail=command==='mail' && action==='check';
  const openZalo=command==='login' && sharedChrome;
  if(openMail || checkMail) live();
  if(openZalo) confirmed();
  if (command === 'paths') { out(dirs); return; }
  if (command === 'dashboard') {
    const sessionFile = join(dirs.root, 'dashboard-session.json');
    let close = () => {};
    // A previous dashboard can still be closing Chrome after its HTTP listener
    // stops. Wait for it to release the profile before serving the new session.
    const lock = sharedChrome ? new DatabaseSync(join(dirs.root, 'dashboard-lock.sqlite'), { timeout: 8000 }) : null;
    let dashboard;
    try {
      lock?.exec('BEGIN EXCLUSIVE');
      dashboard = await startDashboard(dirs, { sessionFile, onShutdown: () => close(),
        sharedChrome: sharedChrome ? createSharedChrome(dirs) : null,
        ...(options.live ? { readQuota: readCodexRateLimits, weatherFetch: fetchOpenMeteo } : {}) });
    } catch (error) {
      lock?.close();
      if (sharedChrome && [5, 6].includes(error.errcode)) throw new Error('DASHBOARD_BUSY');
      throw error;
    }
    if (sharedChrome && process.connected) process.disconnect();
    process.stdout.write('DIMO local dashboard · ' + dashboard.url + '\n');
    close = () => {
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
      void dashboard.close().finally(() => lock?.close());
    };
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    return;
  }
  if (command === 'open' || openMail || checkMail || openZalo) {
    if (!existsSync(dirs.db)) throw new Error('DASHBOARD_DATABASE_REQUIRED');
    const sessionFile = join(dirs.root, 'dashboard-session.json');
    let session = await readHealthySession(sessionFile,options.live);
    // A dashboard left running from before an update keeps serving old data to the new page; replace it when idle.
    const outdated = session && (session.health.build !== codeStamp() || (sharedChrome && !session.health.sharedChrome));
    if (outdated && !session.health.busy) {
      const stopped = await fetch(session.origin + '/api/shutdown', { method: 'POST',
        headers: { Origin: session.origin, 'x-dimo-session': session.token, 'content-type': 'application/json' },
        body: JSON.stringify({ confirmed: true }), signal: AbortSignal.timeout(3000) }).then(reply => reply.ok).catch(() => false);
      for (let attempt = 0; stopped && attempt < 40 && await readHealthySession(sessionFile,options.live); attempt++) await delay(250);
      if (stopped) session = null;
    }
    if (!session) {
      const cliArgs = [join(project, 'src', 'cli.mjs'), 'dashboard', ...(options.live ? ['--live'] : []),
        ...(options['data-dir'] ? ['--data-dir', options['data-dir']] : [])];
      // Native on Apple silicon even when the shortcut itself was started under Rosetta (see nativeCommand).
      const [command, commandArgs] = nativeCommand(process.execPath, cliArgs);
      const child = spawn(command, commandArgs, { detached: true,
        stdio: sharedChrome ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore', windowsHide: true });
      let startupError = null;
      child.once('error', () => { startupError = 'DASHBOARD_START_FAILED'; });
      child.once('message', message => {
        if (/^[A-Z][A-Z0-9_]{2,70}$/.test(message?.dashboardError ?? '')) startupError = message.dashboardError;
      });
      child.channel?.unref();
      child.unref();
      for (let attempt = 0; attempt < 40; attempt++) {
        await delay(250);
        session = await readHealthySession(sessionFile,options.live);
        if (session || startupError) break;
      }
      if (!session) throw new Error(startupError ?? 'DASHBOARD_START_FAILED');
    }
    const target = session.origin + '/#session=' + session.token + '&preflight=1';
    if (sharedChrome && !session.health.sharedChrome) throw new Error('DASHBOARD_BUSY');
    if (openMail || checkMail || openZalo || sharedChrome) {
      const route = checkMail ? '/api/preflight/gmail' : openMail ? '/api/work-browser'
        : openZalo ? '/api/preflight/zalo-login' : '/api/dashboard-browser';
      const response = await fetch(session.origin + route, {
        method: 'POST',
        headers: { Origin: session.origin, 'x-dimo-session': session.token, 'content-type': 'application/json' },
        body: JSON.stringify(openMail ? { page: 'gmail' } : { confirmed: true }),
        signal: AbortSignal.timeout(sharedChrome && !checkMail ? 150000 : 50000),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'WORK_CHROME_UNAVAILABLE');
      if (checkMail) { out(result); if (!result.ok) process.exitCode = 1; return; }
      if (openMail || openZalo) out({ profile: sharedChrome ? dirs.profile : workChromeProfile(dirs) });
      else out({ opened: session.origin });
      return;
    }
    openDefaultBrowser(target, dirs);
    out({ opened: session.origin });
    return;
  }
  if (command === 'restore') {
    confirmed();
    if (!options['data-dir']) throw new Error('RESTORE_REQUIRES_NEW_DIRECTORY');
    restoreBackup(options.file, dirs);
    out({ restored: dirs.root });
    return;
  }
  const db = openStore(dirs);
  try {
    switch (command) {
      case 'setup': {
        if (options.live) {
          confirmed();
          const account = identifier.parse(options.account ?? setting(db, 'account_id'));
          transaction(db, () => {
            if (setting(db, 'account_id') && setting(db, 'account_id') !== account) throw new Error('DATA_DIRECTORY_ACCOUNT_MISMATCH');
            setSetting(db, 'account_id', account);
          });
        }
        out({ data: dirs.root, ...systemStatus(db) });
        break;
      }
      case 'doctor': {
        out({ node: process.version, platform: process.platform, arch: process.arch,
          sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
          integrity: db.prepare('PRAGMA quick_check').get().quick_check, web_config: existsSync(dirs.config),
          ocr_languages: ['vie','eng'], ...systemStatus(db) });
        break;
      }
      case 'status': out(systemStatus(db)); break;
      case 'disable':
      case 'stop': {
        setSetting(db, 'enabled', false);
        out(systemStatus(db));
        break;
      }
      case 'enable': {
        if (options.live) {
          if (!setting(db, 'account_id')) throw new Error('LIVE_SETUP_REQUIRED');
          loadWebSelectors(dirs);
          const eligible = db.prepare("SELECT 1 FROM groups WHERE state='active' AND open_approved=1").get();
          if (!eligible) throw new Error('READ_APPROVAL_REQUIRED');
        }
        setSetting(db, 'enabled', true);
        out(systemStatus(db));
        break;
      }
      case 'collect': {
        if (options.live && options.fixture) throw new Error('FIXTURE_REQUIRES_MOCK');
        // macOS: the dashboard's Chrome holds the Zalo profile and the dashboard runs the scan (src/hosted-collector.mjs).
        // A background task left from an earlier install ends here instead of starting a second Chrome on that profile.
        if (sharedChrome && !options.once) { out({ collector: 'dashboard' }); break; }
        if (options.live && !options.once && !setting(db, 'enabled', false)) break;
        const seconds = number('interval', z.number().int().min(90).max(1800)) ?? 120;
        const adapter = options.live
          ? new WebCollector(dirs, loadWebSelectors(dirs), setting(db, 'account_id'))
          : new MockCollector(options.fixture);
        const signals = new AbortController();
        const cancel = () => signals.abort();
        process.once('SIGINT', cancel);
        process.once('SIGTERM', cancel);
        try {
          const result = await runCollector(db, dirs, adapter, { once: options.once, intervalMs: seconds * 1000, signal: signals.signal });
          if (options.once) {
            out(result);
            if (result.failed) process.exitCode = 1;
          }
        } finally {
          process.off('SIGINT', cancel);
          process.off('SIGTERM', cancel);
        }
        break;
      }
      case 'login':
      case 'forget-login': {
        live();
        confirmed();
        const release = lockCollector(dirs, setting(db, 'account_id'));
        try {
          if (command === 'login') await interactiveLogin(dirs);
          else {
            rmSync(dirs.profile, { recursive: true, force: true });
            out({ profile: 'removed' });
          }
        } finally { release(); }
        break;
      }
      case 'web-config': {
        live();
        confirmed();
        if (!isAbsolute(options.file ?? '')) throw new Error('ABSOLUTE_CONFIG_PATH_REQUIRED');
        const config = webSelectors.parse(parse(readFileSync(options.file, 'utf8')));
        const release = lockCollector(dirs);
        try { writeFileSync(dirs.config, json(config) + '\n', { mode: 0o600 }); }
        finally { release(); }
        out({ web_config: 'updated' });
        break;
      }
      case 'groups': {
        if (action === 'exclude' || action === 'unexclude') {
          confirmed();
          const name = cleanText.parse(options.name);
          const key = excludedGroupKey(name);
          if (!key) throw new Error('INVALID_GROUP_NAME');
          transaction(db, () => {
            const names = setting(db, 'excluded_group_names', []).filter(item => excludedGroupKey(item) !== key);
            if (action === 'exclude') names.push(name);
            setSetting(db, 'excluded_group_names', names);
          });
          out({ excluded: action === 'exclude' });
        } else if (action === 'list') {
          const term = options.term?.toLowerCase();
          out(groups(db).filter(group => !term || group.name.toLowerCase().includes(term)));
        } else if (action === 'catalog') {
          live();
          confirmed();
          const adapter = new WebCollector(dirs, loadWebSelectors(dirs), setting(db, 'account_id'));
          const release = lockCollector(dirs, setting(db, 'account_id'));
          try {
            const term = options.term?.toLowerCase();
            out((await adapter.catalog()).filter(group => !term || group.name.toLowerCase().includes(term)));
          } finally { try { await adapter.close(); } finally { release(); } }
        } else if (action === 'enroll') {
          live();
          confirmed();
          if (!options['approve-read']) throw new Error('READ_APPROVAL_REQUIRED');
          const name = cleanText.parse(options.name);
          const supplier = options.supplier ? cleanText.parse(options.supplier) : null;
          const config = existsSync(dirs.config) ? loadWebSelectors(dirs) : defaultWebSelectors();
          const release = lockCollector(dirs, setting(db, 'account_id'));
          try {
            const { groupId, accountId } = await identifyGroup(dirs, config, name);
            if (!existsSync(dirs.config)) writeFileSync(dirs.config, json(config) + '\n', { mode: 0o600, flag: 'wx' });
            transaction(db, () => {
              if (setting(db, 'account_id') && setting(db, 'account_id') !== accountId) throw new Error('ACCOUNT_MISMATCH');
              setSetting(db, 'account_id', accountId);
              addGroup(db, { id: groupId, name, supplier, openApproved: true });
            });
            out({ group: name, enrolled: true });
          } finally { release(); }
        } else if (action === 'add') {
          confirmed();
          if (options.live && (!options['approve-read'] || !setting(db, 'account_id'))) throw new Error('READ_APPROVAL_REQUIRED');
          const metadata = options.metadata ? parse(options.metadata) : {};
          if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || json(metadata).length > 4000) {
            throw new Error('INVALID_GROUP_METADATA');
          }
          addGroup(db, { id: id(), name: cleanText.parse(options.name),
            supplier: options.supplier ? cleanText.parse(options.supplier) : null,
            metadata, openApproved: !!options['approve-read'] });
          out(groups(db).find(group => group.id === options.id));
        } else if (action === 'set-property') {
          confirmed();
          const group = id();
          const source = new URL(z.url().parse(options['source-url']));
          if (source.protocol !== 'https:' || source.username || source.password) throw new Error('INVALID_PROPERTY_SOURCE');
          const property = {
            name: cleanText.parse(options.property),
            aliases: [...new Set(z.array(cleanText).max(12).parse(options.alias ?? []))],
            location: options.location ? cleanText.parse(options.location) : null,
            source_url: source.href,
          };
          transaction(db, () => {
            const row = db.prepare("SELECT metadata FROM groups WHERE id=? AND state!='removed'").get(group);
            if (!row) throw new Error('GROUP_NOT_AVAILABLE');
            db.prepare('UPDATE groups SET metadata=?,updated_at=? WHERE id=?')
              .run(json({ ...parse(row.metadata), property }), new Date().toISOString(), group);
          });
          out({ property });
        } else if (['pause','resume','remove'].includes(action)) {
          confirmed();
          const group = id();
          changeGroup(db, group, { pause: 'paused', resume: 'active', remove: 'removed' }[action]);
          if (action === 'remove') {
            transaction(db, () => setSetting(db, 'ai_groups', setting(db, 'ai_groups', []).filter(value => value !== group)));
          }
          out({ group, action });
        } else throw new Error('UNKNOWN_GROUP_COMMAND');
        break;
      }
      case 'privacy': {
        live();
        confirmed();
        if (['approve-mail-ai','revoke-mail-ai'].includes(action)) {
          // Email files from partners are read by AI only after the user approves it for this store.
          out({ ai_mail_approved: setMailAi(db, action === 'approve-mail-ai').allowed });
          break;
        }
        if (['approve-tracked-ai','revoke-tracked-ai'].includes(action)) {
          if (options.group) throw new Error('INVALID_ARGUMENTS');
          const approved=action==='approve-tracked-ai';
          setSetting(db,'ai_approve_tracked',approved);
          out({ai_approve_tracked:approved});
          break;
        }
        if (!['approve-ai','revoke-ai'].includes(action)) throw new Error('UNKNOWN_PRIVACY_COMMAND');
        const group = identifier.parse(options.group);
        transaction(db, () => {
          if (!groups(db).some(item => item.id === group)) throw new Error('GROUP_NOT_AVAILABLE');
          const ids = new Set(setting(db, 'ai_groups', []));
          const denied = new Set(setting(db, 'ai_denied_groups', []));
          if (action === 'approve-ai') { ids.add(group); denied.delete(group); }
          else { ids.delete(group); denied.add(group); }
          setSetting(db, 'ai_groups', [...ids]);
          setSetting(db, 'ai_denied_groups', [...denied]);
        });
        out({ group, action });
        break;
      }
      case 'rates': {
        if (action === 'list') {
          const verification = z.enum(['needs_review','unverified','verified']).optional().parse(options.status);
          out(listRateSheets(db, { verification: verification ?? null, limit: limited() }));
        } else if (action === 'show') out(getRateSheet(db, idSchema.parse(Number(options.id))));
        else if (action === 'verify') {
          confirmed();
          out(verifyRateSheet(db, { id: Number(options.id), version: Number(options.version), confirmed: true }));
        } else throw new Error('UNKNOWN_RATES_COMMAND');
        break;
      }
      case 'mail': {
        if(action==='account') {
          live();
          confirmed();
          setSetting(db,'mail_expected_account',z.email().parse(options.account).toLowerCase());
          out({mail_account_configured:true});
        } else if(action==='import') {
          confirmed();
          if(!options.file || !isAbsolute(options.file)) throw new Error('ABSOLUTE_MAIL_MANIFEST_REQUIRED');
          out(importSupplierMail(db,dirs,parse(readFileSync(options.file,'utf8').replace(/^\uFEFF/u,''))));
        } else if(action==='queue') {
          confirmed();
          out(queueMailFiles(db,[idSchema.parse(Number(options.id))]));
        } else if(action==='list') {
          const kind=z.enum(['rate_sheet','policy','promotion']).optional().parse(options.type);
          out(listSupplierMail(db,{kind,term:options.term,limit:limited()}));
        } else if(action==='scan') {
          live();
          const mode=options.mode ? z.enum(['today','next','custom']).parse(options.mode) : undefined;
          const hours=number('hours',z.number().int().min(1).max(720));
          const days=number('days',z.number().int().min(1).max(30));
          const workBrowser=createWorkBrowser(dirs);
          try {
            out(await runGmailScan(db,dirs,workBrowser,{mode,hours,days}));
          } finally {
            await workBrowser.close().catch(()=>{});
          }
        } else throw new Error('UNKNOWN_MAIL_COMMAND');
        break;
      }
      case 'messages': {
        if (action !== 'list') throw new Error('UNKNOWN_MESSAGE_COMMAND');
        out(messages(db, {
          ...bounds(date('from'), date('through')), groupId: groupId(),
          term: options.term ? cleanText.parse(options.term) : undefined,
          kind: options.type ? messageKind.parse(options.type) : undefined, after: after(), limit: limited(),
        }));
        break;
      }
      case 'promotions': {
        if (action === 'list') {
          out(queryPromotions(db, { groupId: groupId(), property: options.property, location: options.location,
            maxPrice: number('price', z.number().int().min(0).max(1e12)), currency: options.currency,
            status: promotionStatus.optional().parse(options.status), archived: options.archived,
            includeExpired: options['include-expired'],
            after: after(), limit: limited() }));
        } else if (action === 'import-weekly') {
          confirmed();
          if (!isAbsolute(options.file ?? '')) throw new Error('ABSOLUTE_REPORT_PATH_REQUIRED');
          const input = readFileSync(options.file, 'utf8');
          if (Buffer.byteLength(input) > 256 * 1024) throw new Error('REPORT_TOO_LARGE');
          out({ saved: importWeeklyLocalOffers(db, parse(input)) });
        } else if (action === 'weekly') {
          out(weeklyLocalOffers(db, { through: date('through'), includeExpired: options['include-expired'], limit: limited() }));
        } else if (action === 'history') out(promotionHistory(db, requireId('id')));
        else if (action === 'review') out(reviewItems(db, { after: after(), limit: limited() }));
        else if (action === 'archive-expired') {
          confirmed();
          const promotionId = requireId('id');
          archiveExpiredPromotion(db, promotionId, requireId('version'));
          out({ archived: promotionId });
        } else if (action === 'restore-archived') {
          confirmed();
          const promotionId = requireId('id');
          restoreArchivedPromotion(db, promotionId);
          out({ restored: promotionId });
        }
        else if (action === 'verify') {
          confirmed();
          verifyPromotion(db, requireId('id'), requireId('version'));
          out({ verified: requireId('id') });
        } else throw new Error('UNKNOWN_PROMOTION_COMMAND');
        break;
      }
      case 'analyze': {
        // The same analysis a scan runs afterwards, with the model chosen in the dashboard.
        const signals = new AbortController();
        const cancel = () => signals.abort();
        process.once('SIGINT', cancel);
        try {
          const outcome = await analyze(db, dirs, signals.signal);
          out({ outcome, pending: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE processing_status='pending'").get().n,
            image: imageQueueSummary(db) });
        } finally { process.off('SIGINT', cancel); }
        break;
      }
      case 'report': {
        const format = z.enum(['md','json','csv']).parse(options.format ?? 'md');
        const from = date('from') ?? localDate();
        const report = buildReport(db, { from, through: date('through'), groupId: groupId(),
          property: options.property, location: options.location, maxRows: limited() });
        if (options.save) out({ file: writeReport(dirs, report, format), coverage: report.coverage });
        else process.stdout.write(renderReport(report, format));
        break;
      }
      case 'ocr': out(await runOcr(db, dirs, requireId('id'), options.languages)); break;
      case 'dimo': {
        const secretStore = createDimoSecretStore(dirs);
        if (action === 'status') {
          out(await getDimoConnection(db, secretStore));
        } else if (action === 'connect') {
          confirmed();
          let apiKey = options.key ?? process.env.DIMO_API_KEY ?? null;
          if (!apiKey && !process.stdin.isTTY) {
            const chunks = [];
            for await (const chunk of process.stdin) chunks.push(chunk);
            apiKey = Buffer.concat(chunks).toString('utf8').trim() || null;
          }
          out(await connectDimo(db, secretStore, { baseUrl: options.url, apiKey }));
        } else if (action === 'disconnect') {
          confirmed();
          out(await disconnectDimo(db, secretStore));
        } else if (action === 'push') {
          confirmed();
          out(await pushToDimo(db, dirs, secretStore, { dryRun: Boolean(options['dry-run']) }));
        } else if (action === 'pending') {
          out(await fetchDimoPending(db, secretStore));
        } else if (action === 'pending-log') {
          out(dimoPendingLog(db, { days: z.coerce.number().int().min(1).max(30).parse(options.days ?? 7) }));
        } else if (action === 'holds') {
          out(dimoHotelHolds(db));
        } else if (action === 'hold') {
          confirmed();
          // Exactly one answer: the DIMO hotel it is, or --separate for a hotel different from every one shown.
          if (!options.ref || Boolean(options.hotel) === Boolean(options.separate)) throw new Error('HOLD_ANSWER_REQUIRED');
          out(answerHotelHold(db, { ref: String(options.ref), hotelId: options.separate ? null : String(options.hotel) }));
        } else if (action === 'export-v3') {
          const propId = requireId('id');
          const overrides = options['target-hotel-id'] || options['expected-name']
            ? { [propId]: { targetHotelId: options['target-hotel-id'], expectedName: options['expected-name'] } }
            : {};
          await checkTypedDimoHotels(db, secretStore, overrides);
          const previousCsv = options.previous ? readFileSync(options.previous, 'utf8') : null;
          const res = exportHotelsV3Csv(db, { propertyIds: [propId], targetOverrides: overrides, previousCsv });
          if (res.ok && options.out) {
            writeFileSync(options.out, res.csv, 'utf8');
            let replacementsFile = null;
            if (res.replacementsMarkdown) {
              replacementsFile = replacementsFilenameFor(options.out);
              writeFileSync(replacementsFile, res.replacementsMarkdown, 'utf8');
            }
            out({
              ok: true,
              file: options.out,
              filename: res.filename,
              replacementsFile,
              replacements: res.replacements,
              summary: res.summary,
              gaps: res.gaps,
            });
          } else {
            out(res);
            if (!res.ok) process.exitCode = 1;
          }
        } else if (action === 'push-v3') {
          const dryRun = Boolean(options['dry-run']);
          if (!dryRun) confirmed();
          out(await pushContractV3(db, secretStore, {
            property_id: requireId('id'),
            ...(options.sheets ? { sheet_ids: String(options.sheets).split(',').map(Number) } : {}),
            reviewed: Boolean(options.reviewed),
            dry_run: dryRun,
            ...(dryRun ? {} : { sha256: String(options.sha256 ?? ''), confirmed: true }),
          }));
        } else throw new Error('UNKNOWN_DIMO_COMMAND');
        break;
      }
      case 'drive': {
        const store = createDimoSecretStore(dirs, { purpose: 'gdrive' });
        if (action === 'login') {
          const login = await driveSignIn({ clientId: process.env.DIMO_GDRIVE_CLIENT_ID, clientSecret: process.env.DIMO_GDRIVE_CLIENT_SECRET,
            onUrl: () => process.stderr.write('Mở trang đăng nhập Google (quyền chỉ đọc Drive) trong trình duyệt mặc định…\n') });
          await store.save(login);
          out({ connected: true, scope: 'drive.readonly' });
        } else if (action === 'status') {
          out({ connected: await store.has(), env_token: Boolean(process.env.DIMO_GDRIVE_ACCESS_TOKEN) });
        } else if (action === 'logout') {
          await store.remove();
          out({ connected: false });
        } else throw new Error('UNKNOWN_DRIVE_COMMAND');
        break;
      }
      case 'photos': {
        const secretStore = createDimoSecretStore(dirs);
        if (action === 'album') {
          out(setPropertyAlbum(db, { id: requireId('property'), gdrive_album_url: options.url ? String(options.url) : null, confirmed: true }));
        } else if (action === 'list') {
          out(roomPhotoState(db, requireId('property'), { scopes: setting(db, 'dimo_connection', null)?.scopes ?? [] }));
        } else if (action === 'plan') {
          out(editRoomPhotoPlan(db, { id: requireId('id'), room_name: options.skip ? null : String(options.room ?? ''),
            ...(options.note !== undefined ? { note: String(options.note) } : {}) }));
        } else if (['scan', 'classify', 'send', 'refresh'].includes(action)) {
          if (action === 'send') confirmed();
          const ids = options.ids ? String(options.ids).split(',').map(value => idSchema.parse(Number(value))) : null;
          out(await runRoomPhotoTask(db, dirs, { task: action, propertyId: requireId('property'), ids,
            hotelId: options.hotel ? z.string().min(1).max(100).parse(String(options.hotel)) : null,
            makeDrive: async () => createDriveClient({ token: driveTokenProvider({ secretStore: createDimoSecretStore(dirs, { purpose: 'gdrive' }) }) }),
            makeSharePoint: () => createSharePointClient(),
            makeImages: () => createImageWorker(),
            makeClient: () => dimoClient(db, secretStore),
            makeClassifier: () => codexRoomClassifier(db),
            onProgress: info => process.stderr.write(info.stage + ' ' + info.done + '/' + info.total + '\n') }));
        } else throw new Error('UNKNOWN_PHOTOS_COMMAND');
        break;
      }
      case 'offers': {
        if (action === 'list') {
          refreshOfferPosts(db);
          const state = options.state === undefined ? null
            : z.enum(['ready', 'incomplete', 'blocked', 'stopped', 'published', 'retracting', 'retracted']).parse(options.state);
          out(listOfferPosts(db, { state, groupId: groupId() ?? null, limit: limited() }));
        } else if (action === 'enable' || action === 'disable') {
          confirmed();
          if (options['show-sender'] && options['hide-sender']) throw new Error('INVALID_ARGUMENTS');
          out(setOfferPublish(db, { groupId: identifier.parse(options.group), enabled: action === 'enable',
            ...(options.label !== undefined ? { label: options.label.trim() || null } : {}),
            ...(options['show-sender'] ? { show_sender: true } : options['hide-sender'] ? { show_sender: false } : {}) }));
        } else if (['stop', 'publish', 'retract'].includes(action)) {
          confirmed();
          out(offerPostAction(db, { id: requireId('id'), action }));
        } else if (action === 'pause' || action === 'resume') {
          confirmed();
          out(setOfferPublishingPaused(db, action === 'pause'));
        } else if (action === 'places') {
          out(offerPlacesReport(db, { limit: options.limit === undefined ? 30 : limited() }));
        } else if (action === 'place-lookup') {
          confirmed();
          out(savePlaceLookup(db, { hotel: options.hotel, place: options.place ?? null, sources: options.source ?? [],
            ref: options.ref ?? null, unsure: options.unsure ?? null }));
        } else if (action === 'sharpen-images') {
          const dryRun = Boolean(options['dry-run']);
          if (!dryRun) confirmed();
          const minutes = options.minutes === undefined ? 10 : z.coerce.number().int().min(1).max(120).parse(options.minutes);
          const client = dryRun ? {} : await dimoClient(db, createDimoSecretStore(dirs));
          const web = new WebCollector(dirs, loadWebSelectors(dirs), setting(db, 'account_id'));
          const message = db.prepare('SELECT source_key,group_id FROM messages WHERE id=?');
          const approved = db.prepare("SELECT * FROM groups WHERE id=? AND state='active' AND open_approved=1");
          const fetchImage = async ({ attachment }) => {
            const row = message.get(attachment.message_id);
            const group = row && approved.get(row.group_id);
            if (!group || !row.source_key.startsWith('id:')) return { reason: 'GROUP_NOT_APPROVED' };
            try { return await web.saveImage(group, row.source_key.slice(3), attachment.slot); }
            catch (error) {
              web.openGroupId = null;
              return { reason: /^[A-Z][A-Z0-9_]{2,70}$/u.test(error.message) ? error.message : 'VIEWER_ERROR' };
            }
          };
          try {
            out(await sharpenOfferImages(db, dirs, { client, fetchImage, dryRun, deadline: Date.now() + minutes * 60_000 }));
          } finally { await web.close().catch(() => {}); }
        } else if (action === 'resend-places') {
          const dryRun = Boolean(options['dry-run']);
          if (!dryRun) confirmed();
          const client = dryRun ? {} : await dimoClient(db, createDimoSecretStore(dirs));
          out(await resendOfferPostsWithPlaces(db, dirs, { client, dryRun }));
        } else if (action === 'sync') {
          confirmed();
          const client = await dimoClient(db, createDimoSecretStore(dirs));
          const outcome = await publishOfferPosts(db, dirs, { client });
          const statuses = outcome.stopped === 'SCOPE_MISSING' ? null : await refreshOfferPostStatuses(db, { client });
          out({ ...outcome, statuses });
        } else throw new Error('UNKNOWN_OFFERS_COMMAND');
        break;
      }
      case 'backup': out({ backup: await createBackup(db, dirs) }); break;
      case 'mcp': await serve(db, dirs); break;
      default: throw new Error('UNKNOWN_COMMAND');
    }
  } finally {
    db.close();
  }
}

run().catch(error => {
  const publicCode = /^[A-Z][A-Z0-9_]{2,70}$/.test(error.message) ? error.message :
    error instanceof z.ZodError ? 'INVALID_ARGUMENTS' : (error.code ?? 'DIMO_ERROR');
  process.stderr.write(publicCode + '\n');
  if (process.connected) process.send({ dashboardError: publicCode }, () => { if (process.connected) process.disconnect(); });
  process.exitCode = 1;
});
