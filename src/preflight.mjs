import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { lockCollector, systemStatus } from './collector.mjs';
import { queryCodexModels, queryGeminiModels, saveProviderModels, selectedAnalysisModel } from './codex-models.mjs';
import { setSetting, setting } from './database.mjs';
import { checkEnvironment, geminiLocked, geminiLockedMessage, installCommand, resolveTool } from './tools.mjs';
import { interactiveLogin, loadWebSelectors, WebCollector } from './web.mjs';
import { desktopChromeExecutable } from './work-browser.mjs';

export const preflightStep = z.enum(['system', 'chrome', 'zalo', 'gmail', 'codex', 'gemini']);

const zaloSessionFaults = {
  LOGIN_REQUIRED: 'Phiên Zalo chưa đăng nhập hoặc đã hết hạn. Hãy bấm Mở đăng nhập Zalo, quét mã QR rồi đóng cửa sổ đó. DIMO sẽ kiểm tra lại và bật lại quét nền.',
  ACCOUNT_RESTRICTED: 'Tài khoản Zalo đang bị giới hạn truy cập trên phiên trình duyệt này.',
  ACCOUNT_MISMATCH: 'Tài khoản Zalo đang mở không khớp với tài khoản đã cấu hình trong hệ thống.',
  OFFLINE: 'Máy tính hoặc Zalo Web đang mất kết nối mạng.',
  WEB_APP_NOT_READY: 'Zalo Web đang tải dở và chưa sẵn sàng. Hãy thử kiểm tra lại sau vài giây.',
  WEB_LAYOUT_CHANGED: 'Giao diện Zalo Web vừa thay đổi nên chưa đọc được phiên đăng nhập.',
  WEB_ORIGIN_UNEXPECTED: 'Trình duyệt nền đang ở trang khác, không phải Zalo Web.',
};

const chromeConnectedSessions = new Set(['connected', ...Object.keys(zaloSessionFaults)]);
const demoDetails = {
  chrome: 'Kho mẫu không kết nối Chrome để quét Zalo.',
  zalo: 'Kho mẫu chưa xác minh tài khoản Zalo thật.',
  gmail: 'Kho mẫu chưa xác minh tài khoản Gmail thật.',
};

async function checkChrome(db, dirs, signal) {
  let status = systemStatus(db);
  if (!desktopChromeExecutable()) {
    return {
      ok: false, step: 'chrome', code: 'BROWSER_UNAVAILABLE',
      message: 'Không tìm thấy Google Chrome trên máy. Hãy cài đặt Google Chrome rồi thử kiểm tra lại.',
    };
  }
  // While the background scan is switched on but has not sent a fresh heartbeat (it may be starting), wait up to 10 s.
  for (let attempt = 0; attempt < 25; attempt++) {
    if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
    status = systemStatus(db);
    if (status.enabled && !status.heartbeat_stale && chromeConnectedSessions.has(status.browser_session)) {
      return { ok: true, step: 'chrome', detail: 'Đã kết nối trình duyệt Chrome riêng của hệ thống.' };
    }
    if (!status.enabled || (!status.heartbeat_stale && status.collector !== 'connecting')) break;
    await delay(400, undefined, { signal }).catch(() => { throw new Error('PREFLIGHT_ABORTED'); });
  }
  // The background scan paused itself because Zalo needs the user (for example an expired login), so Chrome did reach
  // Zalo Web. Let the Zalo step report the fault and offer the login window instead of asking to start the scan.
  if (!status.enabled && status.collector === 'action_required' && Object.hasOwn(zaloSessionFaults, status.browser_session)) {
    return { ok: true, step: 'chrome', detail: 'Chrome riêng của hệ thống sẵn sàng. Quét nền Zalo đang tạm dừng chờ xử lý phiên Zalo.' };
  }
  if (status.browser_session === 'BROWSER_UNAVAILABLE' || status.browser_session === 'BROWSER_CLOSED') {
    return {
      ok: false, step: 'chrome', code: status.browser_session,
      message: 'Không mở hoặc kết nối được phiên Chrome riêng của hệ thống. Hãy đóng cửa sổ Chrome bị kẹt rồi bật lại quét nền Zalo.',
    };
  }
  return {
    ok: false, step: 'chrome', code: 'COLLECTOR_NOT_RUNNING',
    message: 'Đã tìm thấy Google Chrome nhưng quét nền Zalo đang tắt hoặc mất tín hiệu. Hãy bật lại quét nền Zalo rồi bấm Thử lại.',
  };
}

async function checkZalo(db, dirs, { sharedChrome, zaloScans, signal }) {
  const status = systemStatus(db);
  const accountId = setting(db, 'account_id', null);
  if (!accountId) {
    return {
      ok: false, step: 'zalo', code: 'LOGIN_REQUIRED', canLogin: true,
      message: 'Chưa thiết lập tài khoản Zalo trên máy này. Hãy đăng nhập Zalo rồi kiểm tra lại.',
    };
  }
  // macOS: the dashboard's Chrome holds the Zalo profile and the dashboard runs the scan. The session is read in
  // DIMO's one Zalo tab, between two reads of the scan, unless the scan has just confirmed it.
  if (sharedChrome && zaloScans) {
    const ready = { ok: true, step: 'zalo', detail: 'Đã xác minh phiên Zalo trong Chrome DIMO. Các nút quét chạy khi dashboard đang mở.' };
    if (status.browser_session === 'connected' && !status.heartbeat_stale && zaloScans.running()) return ready;
    if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
    let code = null;
    try {
      await zaloScans.verify(accountId);
    } catch (error) {
      code = Object.hasOwn(zaloSessionFaults, error.message) ? error.message : 'WEB_APP_NOT_READY';
    }
    if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
    setSetting(db, 'browser_session', code ?? 'connected');
    if (code) {
      const canLogin = code === 'LOGIN_REQUIRED' || code === 'ACCOUNT_MISMATCH';
      return { ok: false, step: 'zalo', code, canLogin, message: canLogin
        ? 'Mở tab Zalo trong Chrome DIMO và đăng nhập tài khoản đã cấu hình, rồi bấm Thử lại.'
        : zaloSessionFaults[code] };
    }
    // A background scan that stopped itself for a sign-in resumes now, as after Mở đăng nhập Zalo on Windows.
    const paused = !setting(db, 'enabled', false) && setting(db, 'collector_status') === 'action_required';
    if (paused && db.prepare("SELECT 1 FROM groups WHERE state='active' AND open_approved=1").get()) {
      setSetting(db, 'enabled', true);
      setSetting(db, 'collector_status', 'connecting');
    }
    return ready;
  }
  if (Object.hasOwn(zaloSessionFaults, status.browser_session)) {
    // The scan stopped because its window had left Zalo Web (a link or a redirect). The login window opens Zalo Web
    // again in the same profile; after it closes the session is checked and the paused scan is switched back on.
    const offPage = status.browser_session === 'WEB_ORIGIN_UNEXPECTED';
    return {
      ok: false, step: 'zalo', code: status.browser_session,
      canLogin: status.browser_session === 'LOGIN_REQUIRED' || offPage,
      message: offPage
        ? 'Trình duyệt nền đã rời khỏi Zalo Web nên quét nền tạm dừng. Hãy bấm Mở đăng nhập Zalo: cửa sổ sẽ mở lại Zalo Web. Kiểm tra đúng tài khoản rồi đóng cửa sổ, DIMO sẽ kiểm tra lại và bật lại quét nền.'
        : zaloSessionFaults[status.browser_session],
    };
  }
  if (status.enabled && !status.heartbeat_stale && status.browser_session === 'connected') {
    const activeCount = db.prepare("SELECT COUNT(*) AS c FROM groups WHERE state='active' AND open_approved=1").get().c;
    return {
      ok: true, step: 'zalo',
      detail: activeCount ? 'Đã đăng nhập Zalo · đang theo dõi ' + activeCount + ' nhóm.' : 'Đã đăng nhập Zalo và sẵn sàng theo dõi nhóm.',
    };
  }
  return {
    ok: false, step: 'zalo', code: 'SCAN_COLLECTOR_REQUIRED', canLogin: !status.enabled,
    message: 'Chưa xác minh được trạng thái đăng nhập Zalo vì quét nền chưa kết nối. Hãy bật lại quét nền Zalo hoặc đăng nhập lại Zalo.',
  };
}

// First step: everything the machine needs, with an install button for what can be installed from a terminal.
async function checkSystem(db, dirs, { environment = checkEnvironment, sharedChrome } = {}) {
  let selectors = false;
  if (dirs.mode === 'live') { try { loadWebSelectors(dirs); selectors = true; } catch {} }
  const items = await environment(db, dirs, {
    chrome: Boolean(desktopChromeExecutable()), selectors, requireCollector: !sharedChrome,
  });
  const blocking = items.filter(item => item.required && !item.ok);
  const optional = items.filter(item => !item.required && !item.ok);
  if (blocking.length) {
    return { ok: false, step: 'system', code: 'SYSTEM_REQUIREMENTS_MISSING', items,
      message: 'Máy còn thiếu: ' + blocking.map(item => item.label).join(', ') + '.' };
  }
  return { ok: true, step: 'system', items,
    detail: optional.length ? 'Đủ để chạy. Chưa cài: ' + optional.map(item => item.label).join(', ') + '.'
      : 'Đủ Node.js, thư viện, Chrome, Codex CLI, Gemini và thư mục dữ liệu.' };
}

const missingTool = tool => ({
  ...(tool === 'codex'
    ? { ok: false, step: 'codex', code: 'CODEX_CLI_UNAVAILABLE',
      message: 'Chưa cài Codex CLI trên máy này. Bấm Cài Codex CLI để mở cửa sổ cài đặt, cài xong bấm Thử lại.' }
    : { ok: false, step: 'gemini', code: 'GEMINI_CLI_UNAVAILABLE',
      message: 'Chưa cài Gemini (lệnh agy) trên máy này. Bấm Cài Gemini để mở cửa sổ cài đặt, cài xong bấm Thử lại.' }),
  ...(installCommand(tool) ? { install: tool, command: installCommand(tool) } : {}),
});

async function checkCodex(db, { signal, queryCodex = queryCodexModels } = {}) {
  const tool = resolveTool(db, 'codex');
  if (!tool) return missingTool('codex');
  try {
    const models = await queryCodex({ command: tool.command, args: [...tool.prefix, 'app-server', '--stdio'], signal });
    saveProviderModels(db, 'codex', models);
    const chosen = selectedAnalysisModel(db);
    const defaultModel = models.find(item => item.isDefault) ?? models[0] ?? null;
    if (!models.length) {
      return {
        ok: false, step: 'codex', code: 'CODEX_MODEL_SCAN_FAILED',
        message: 'Codex CLI phản hồi nhưng chưa có model nào khả dụng cho tài khoản này.',
      };
    }
    const isUsingCodex = !chosen || chosen.provider === 'codex' || geminiLocked();
    const current = chosen?.provider === 'codex'
      ? (models.find(item => item.id === chosen.id) ?? { id: chosen.id, displayName: chosen.id })
      : defaultModel;
    return {
      ok: true, step: 'codex',
      count: models.length,
      isSelectedEngine: isUsingCodex,
      activeModel: current?.displayName ?? null,
      detail: isUsingCodex
        ? 'Đang dùng để phân tích · ' + (current?.displayName ?? 'Mặc định')
        : 'Sẵn sàng (' + models.length + ' model · mặc định: ' + (defaultModel?.displayName ?? '—') + ')',
    };
  } catch (error) {
    if (error.message === 'PREFLIGHT_ABORTED') throw error;
    if (error.message === 'CODEX_CLI_UNAVAILABLE') return missingTool('codex');
    const message = 'Codex CLI không phản hồi hoặc chưa đăng nhập. Kiểm tra lại phiên Codex rồi thử lại.';
    return { ok: false, step: 'codex', code: error.message || 'CODEX_MODEL_SCAN_FAILED', message };
  }
}

async function checkGemini(db, { signal, queryGemini = queryGeminiModels, platform = process.platform } = {}) {
  if (geminiLocked(platform)) return { ok: false, step: 'gemini', code: 'GEMINI_LOCKED_ON_MACOS', locked: true, message: geminiLockedMessage };
  const tool = resolveTool(db, 'gemini');
  if (!tool) return missingTool('gemini');
  try {
    const models = await queryGemini({ command: tool.command, args: [...tool.prefix, 'models'], signal });
    saveProviderModels(db, 'gemini', models);
    const chosen = selectedAnalysisModel(db);
    const featured = models[0] ?? null;
    if (!models.length) {
      return {
        ok: false, step: 'gemini', code: 'GEMINI_MODEL_SCAN_FAILED',
        message: 'Gemini phản hồi nhưng chưa có model nào khả dụng cho tài khoản này.',
      };
    }
    const isUsingGemini = chosen?.provider === 'gemini';
    const current = isUsingGemini
      ? (models.find(item => item.id === chosen.id) ?? { id: chosen.id, displayName: chosen.id })
      : featured;
    return {
      ok: true, step: 'gemini',
      count: models.length,
      isSelectedEngine: isUsingGemini,
      activeModel: current?.displayName ?? null,
      detail: isUsingGemini
        ? 'Đang dùng để phân tích · ' + (current?.displayName ?? 'Gemini')
        : 'Sẵn sàng (' + models.length + ' model · tiêu biểu: ' + (featured?.displayName ?? '—') + ')',
    };
  } catch (error) {
    if (error.message === 'PREFLIGHT_ABORTED') throw error;
    if (error.message === 'GEMINI_CLI_UNAVAILABLE') return missingTool('gemini');
    const message = 'Không kết nối được Gemini hoặc chưa đăng nhập. Kiểm tra lại phiên Gemini rồi thử lại.';
    return { ok: false, step: 'gemini', code: error.message || 'GEMINI_MODEL_SCAN_FAILED', message };
  }
}

export async function checkPreflightStep(db, dirs, step, options = {}) {
  const parsed = preflightStep.parse(step);
  if (dirs.mode === 'mock' && Object.hasOwn(demoDetails, parsed)) {
    return { ok: false, step: parsed, demo: true, message: demoDetails[parsed] };
  }
  if (parsed === 'system') return checkSystem(db, dirs, options);
  if (parsed === 'chrome') {
    if (options.sharedChrome) {
      try {
        await options.sharedChrome.ready();
        return { ok: true, step: 'chrome', detail: 'Dashboard, Zalo và Gmail dùng chung hồ sơ Chrome của DIMO.' };
      } catch (error) {
        const code = ['BROWSER_PROFILE_IN_USE', 'BROWSER_LAUNCH_TIMEOUT'].includes(error.message) ? error.message : 'BROWSER_UNAVAILABLE';
        return { ok: false, step: 'chrome', code, message: {
          BROWSER_PROFILE_IN_USE: 'Một cửa sổ Chrome DIMO cũ vẫn đang giữ hồ sơ này. Thoát hẳn Chrome đó (Cmd+Q) rồi bấm lại shortcut Dimo Travel.',
          BROWSER_LAUNCH_TIMEOUT: 'Chrome DIMO khởi động quá lâu. Đợi máy rảnh hơn rồi bấm lại shortcut Dimo Travel.',
        }[code] ?? 'Không mở được hồ sơ Chrome của DIMO. Kiểm tra Google Chrome đã cài, rồi bấm Thử lại.' };
      }
    }
    return checkChrome(db, dirs, options.signal);
  }
  if (parsed === 'zalo') return checkZalo(db, dirs, options);
  if(parsed==='gmail') {
    const expected=setting(db,'mail_expected_account');
    if(!expected) return {ok:false,step:'gmail',code:'MAIL_ACCOUNT_REQUIRED',message:'DIMO chưa cấu hình hộp thư cần kiểm tra.'};
    try {
      const state=await options.workBrowser.checkMail(expected,options.signal);
      if(state==='ready') return {ok:true,step:'gmail',detail:'Đã xác minh Gmail trong Chrome DIMO · '+expected};
      return {ok:false,step:'gmail',code:state==='mismatch'?'MAIL_ACCOUNT_MISMATCH':'MAIL_LOGIN_REQUIRED',canLogin:true,
        message:state==='mismatch'?'Đang mở sai hộp thư. Hãy chọn '+expected+'.':'Hãy đăng nhập '+expected+' trong Chrome DIMO.'};
    } catch(error) {
      if(error.message==='PREFLIGHT_ABORTED') throw error;
      if(error.message==='WORK_BROWSER_BUSY') {
        return {
          ok:false,step:'gmail',code:'WORK_BROWSER_BUSY',canLogin:false,
          message:'Chrome Gmail DIMO đang mở hoặc đang bận quét nền. Nếu bạn đang đăng nhập Gmail DIMO, hãy đóng cửa sổ đó sau khi xong rồi bấm Thử lại.',
        };
      }
      return {ok:false,step:'gmail',code:error.message==='WORK_CHROME_UNAVAILABLE'?'WORK_CHROME_UNAVAILABLE':'MAIL_IDENTITY_UNVERIFIED',
        canLogin:true,message:error.message==='WORK_CHROME_UNAVAILABLE'?'Không khởi chạy được Chrome nền cho Gmail DIMO. Hãy kiểm tra Google Chrome trên máy rồi thử lại.':
          'Chưa xác minh được tài khoản trong giao diện Gmail. Hãy bấm Mở Gmail DIMO để kiểm tra phiên đăng nhập.'};
    }
  }
  if (parsed === 'codex') return checkCodex(db, options);
  return checkGemini(db, options);
}

const runFile = promisify(execFile);

// Checks the saved Zalo Web session headlessly, with the same rules the background scan uses.
export async function verifyZaloSession(dirs, accountId) {
  const web = new WebCollector(dirs, loadWebSelectors(dirs), accountId);
  try { await web.ensureSession(); } finally { await web.close().catch(() => {}); }
}

// Starts the background scan service installed by deploy/ (Task Scheduler on Windows, launchd on macOS).
// It only runs the existing service; it never registers a new one.
export async function startCollectorService(dirs, run = runFile) {
  const options = { timeout: 15000, windowsHide: true };
  try {
    if (process.platform === 'win32') {
      await run('schtasks.exe', ['/Run', '/TN', 'DIMO Zalo Intelligence (' + dirs.mode + ')'], options);
      return;
    }
    if (process.platform === 'darwin') {
      const label = 'com.dimo.zalo-intelligence.' + dirs.mode;
      const domain = 'gui/' + process.getuid();
      await run('launchctl', ['kickstart', domain + '/' + label], options).catch(async () => {
        await run('launchctl', ['bootstrap', domain, join(homedir(), 'Library', 'LaunchAgents', label + '.plist')], options);
        await run('launchctl', ['kickstart', domain + '/' + label], options);
      });
      return;
    }
  } catch {
    throw new Error('COLLECTOR_SERVICE_UNAVAILABLE');
  }
  throw new Error('COLLECTOR_SERVICE_UNAVAILABLE');
}

// Opens the visible login window of the background scan profile. After the user closes it, the session is checked and,
// when the background scan had paused itself for this reason, it is switched back on.
export async function launchZaloLogin(db, dirs, { login = interactiveLogin, verify = verifyZaloSession,
  startService = startCollectorService, lock = lockCollector } = {}) {
  if (dirs.mode !== 'live') throw new Error('LIVE_MODE_REQUIRED');
  const accountId = setting(db, 'account_id');
  const release = lock(dirs, accountId);
  let code = null;
  try {
    await login(dirs);
    if (accountId) {
      code = await verify(dirs, accountId).then(() => null,
        error => /^[A-Z][A-Z0-9_]{2,70}$/u.test(error?.message ?? '') ? error.message : 'WEB_APP_NOT_READY');
    }
  } finally {
    release();
  }
  if (!accountId) return { ok: true, resumed: false };
  if (code) {
    setSetting(db, 'browser_session', code);
    return { ok: false, code, resumed: false };
  }
  setSetting(db, 'browser_session', 'connected');
  // Resume only a scan that stopped itself for the user; a scan someone switched off stays off.
  const paused = !setting(db, 'enabled', false) && setting(db, 'collector_status') === 'action_required';
  const eligible = db.prepare("SELECT 1 FROM groups WHERE state='active' AND open_approved=1").get();
  if (!paused || !eligible) return { ok: true, resumed: false };
  setSetting(db, 'enabled', true);
  setSetting(db, 'collector_status', 'connecting');
  try {
    await startService(dirs);
    return { ok: true, resumed: true };
  } catch {
    return { ok: true, resumed: false, code: 'COLLECTOR_SERVICE_UNAVAILABLE' };
  }
}
