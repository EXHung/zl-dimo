// Tools DIMO needs on the machine: finding the analysis CLIs, checking the environment at start-up and opening
// a visible terminal with the official install command when something is missing. Windows and macOS.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { setting } from './database.mjs';
import { project } from './runtime.mjs';

const runFile = promisify(execFile);
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';

export const installableTool = z.enum(['codex', 'gemini', 'deps']);

// Official install commands. They run in a terminal window the user can read; DIMO never runs them unseen.
export const installers = {
  codex: {
    label: 'Codex CLI',
    command: { win32: 'npm.cmd install -g @openai/codex', darwin: 'npm install -g @openai/codex' },
    hint: { darwin: 'Nếu báo lỗi quyền (EACCES), chạy lại bằng: sudo npm install -g @openai/codex' },
  },
  gemini: {
    label: 'Gemini (lệnh agy)',
    command: {
      win32: 'irm https://antigravity.google/cli/install.ps1 | iex',
      darwin: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    },
  },
  deps: {
    label: 'thư viện DIMO',
    command: { win32: 'npm.cmd ci --ignore-scripts --no-fund', darwin: 'npm ci --ignore-scripts --no-fund' },
    cwd: project,
  },
};

// The command a terminal would run for `tool` on this system, shown to the user before anything starts.
export const installCommand = (tool, platform = process.platform) => installers[tool]?.command[platform] ?? null;

const executable = path => {
  try { accessSync(path, windows ? constants.F_OK : constants.X_OK); return true; } catch { return false; }
};

function onPath(name, env) {
  const names = windows ? [name + '.exe'] : [name];
  for (const folder of String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const file of names) if (executable(join(folder, file))) return join(folder, file);
  }
  return null;
}

// Global npm module folders, including the default ones a fresh install uses (the running process may have an old PATH).
// The Codex desktop app ships the Codex CLI inside the app. On Windows it is a Store package: its folder under
// WindowsApps cannot be listed but its files can be run, so the package names come from the user's registry.
// On macOS, apps started from Finder or a LaunchAgent do not get Terminal's PATH, so Homebrew folders and the app
// bundle are checked by path.
export function codexAppCandidates(env = process.env, platform = process.platform, { listPackages = storePackages } = {}) {
  // Only a real user environment (ProgramFiles on Windows, HOME on macOS) is searched this way.
  if (platform === 'win32') {
    if (!env.ProgramFiles) return [];
    const root = join(env.ProgramFiles, 'WindowsApps');
    const version = name => (name.match(/^OpenAI\.Codex_([\d.]+)_/u)?.[1] ?? '0').split('.').map(Number);
    const newer = (a, b) => {
      const x = version(a);
      const y = version(b);
      for (let i = 0; i < 4; i++) if ((y[i] ?? 0) !== (x[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
      return 0;
    };
    return listPackages('OpenAI.Codex_').filter(name => /^OpenAI\.Codex_\d[\w.~-]*$/u.test(name)).sort(newer)
      .map(name => join(root, name, 'app', 'resources', 'codex.exe'));
  }
  if (!env.HOME) return [];
  return ['/opt/homebrew/bin/codex', '/usr/local/bin/codex', '/Applications/Codex.app/Contents/Resources/codex',
    join(env.HOME, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex')];
}

function storePackages(prefix) {
  const key = String.raw`HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`;
  try {
    const output = execFileSync('reg.exe', ['query', key, '/f', prefix, '/k'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return output.split(/\r?\n/u).map(line => line.trim().split(String.fromCharCode(92)).at(-1)).filter(name => name.startsWith(prefix));
  } catch { return []; }
}

// Gemini (agy) is locked on macOS for now: there, analysis and the image pass run on Codex only.
export const geminiLocked = (platform = process.platform) => platform === 'darwin';
export const geminiLockedMessage = 'Gemini (lệnh agy) tạm khóa trên macOS. Phân tích trên máy này dùng Codex.';

function npmModuleFolders(env) {
  const folders = [];
  if (env.npm_config_prefix) folders.push(windows ? join(env.npm_config_prefix, 'node_modules') : join(env.npm_config_prefix, 'lib', 'node_modules'));
  if (windows) {
    if (env.APPDATA) folders.push(join(env.APPDATA, 'npm', 'node_modules'));
    folders.push(join(dirname(process.execPath), 'node_modules'));
  } else {
    folders.push(join(dirname(dirname(process.execPath)), 'lib', 'node_modules'), '/opt/homebrew/lib/node_modules',
      '/usr/local/lib/node_modules', join(homedir(), '.npm-global', 'lib', 'node_modules'));
  }
  return [...new Set(folders)];
}

// Returns how to start a CLI as { command, prefix } (prefix = arguments placed before the tool's own), or null.
// Order: path saved in settings, PATH, then the default install location of the official installer.
export function resolveTool(db, tool, { env = process.env } = {}) {
  const saved = setting(db, tool === 'codex' ? 'manual_codex_command' : 'manual_gemini_command', null);
  if (typeof saved === 'string' && saved) {
    if (isAbsolute(saved)) { if (executable(saved)) return { command: saved, prefix: [] }; }
    else {
      const found = onPath(saved, env);
      if (found) return { command: found, prefix: [] };
    }
  }
  const name = tool === 'codex' ? 'codex' : 'agy';
  const found = onPath(name, env);
  if (found) return { command: found, prefix: [] };
  if (tool === 'codex') {
    // npm installs a JavaScript launcher (codex.cmd on Windows cannot be started without a shell); run it with Node.
    for (const folder of npmModuleFolders(env)) {
      const launcher = join(folder, '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(launcher)) return { command: process.execPath, prefix: [launcher] };
    }
    const bundled = codexAppCandidates(env).find(executable);
    return bundled ? { command: bundled, prefix: [] } : null;
  }
  const defaults = windows ? [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')]
    : [join(homedir(), '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  const installed = defaults.filter(Boolean).find(executable);
  return installed ? { command: installed, prefix: [] } : null;
}

const requiredPackages = ['playwright', 'zod', '@modelcontextprotocol/sdk', 'tesseract.js', '@tesseract.js-data/vie',
  '@tesseract.js-data/eng', '@fontsource/ibm-plex-mono'];

function missingPackages() {
  const require = createRequire(join(project, 'package.json'));
  return requiredPackages.filter(name => { try { require.resolve(name + '/package.json'); return false; } catch { return true; } });
}

function nodeVersionOk(range) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const low = /^>=(\d+)\.(\d+)/u.exec(range ?? '');
  const high = /<(\d+)\s*$/u.exec(range ?? '');
  if (low && (major < Number(low[1]) || (major === Number(low[1]) && minor < Number(low[2])))) return false;
  return !(high && major >= Number(high[1]));
}

async function serviceInstalled(mode, run) {
  if (windows) return run('schtasks.exe', ['/Query', '/TN', 'DIMO Zalo Intelligence (' + mode + ')'], { timeout: 10000, windowsHide: true })
    .then(() => true, () => false);
  if (mac) return existsSync(join(homedir(), 'Library', 'LaunchAgents', 'com.dimo.zalo-intelligence.' + mode + '.plist'));
  return false;
}

// Everything the machine needs before scanning. Each item: { id, label, ok, required, detail, install? }.
export async function checkEnvironment(db, dirs, { chrome, selectors, requireCollector = true,
  env = process.env, run = runFile, platform = process.platform } = {}) {
  const items = [];
  const add = (id, label, ok, required, detail, install) => items.push({ id, label, ok, required, detail,
    ...(install && installCommand(install) ? { install, command: installCommand(install) } : {}) });
  const engines = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).engines?.node;
  add('node', 'Node.js', nodeVersionOk(engines), true,
    nodeVersionOk(engines) ? 'Phiên bản ' + process.versions.node : 'Đang dùng ' + process.versions.node + ', cần ' + engines + '.');
  const missing = missingPackages();
  add('deps', 'Thư viện DIMO', !missing.length, true,
    missing.length ? 'Thiếu ' + missing.join(', ') + '.' : 'Đủ ' + requiredPackages.length + ' gói cần thiết.', missing.length ? 'deps' : null);
  // Optional: without pdf.js the analysis sees PDF names but cannot read or quote their content.
  const pdfReader = (() => { try { createRequire(join(project, 'package.json')).resolve('pdfjs-dist/package.json'); return true; } catch { return false; } })();
  add('pdf', 'Trình đọc PDF', pdfReader, false, pdfReader ? 'Đã có, phân tích đọc được tệp PDF.'
    : 'Chưa cài gói pdfjs-dist; phân tích mới thấy tên tệp PDF, chưa đọc được nội dung.');
  add('chrome', 'Google Chrome', Boolean(chrome), true,
    chrome ? 'Đã cài trên máy.' : 'Chưa cài. Tải Google Chrome tại google.com/chrome rồi bấm Thử lại.');
  const codex = resolveTool(db, 'codex', { env });
  const locked = geminiLocked(platform);
  const gemini = locked ? null : resolveTool(db, 'gemini', { env });
  const anyAi = Boolean(codex || gemini);
  add('codex', 'Codex CLI', Boolean(codex), !anyAi, codex ? 'Đã cài.' : 'Chưa cài.', codex ? null : 'codex');
  if (locked) add('gemini', 'Gemini (lệnh agy)', false, false, 'Tạm khóa trên macOS.', null);
  else add('gemini', 'Gemini (lệnh agy)', Boolean(gemini), !anyAi, gemini ? 'Đã cài.' : 'Chưa cài.', gemini ? null : 'gemini');
  let writable = true;
  try { accessSync(dirs.root, constants.W_OK); } catch { writable = false; }
  let freeGb = null;
  try { const stats = statfsSync(dirs.root); freeGb = stats.bavail * stats.bsize / 1024 ** 3; } catch {}
  const roomy = freeGb === null || freeGb >= 1;
  add('storage', 'Thư mục dữ liệu', writable && roomy, true, !writable ? 'Không ghi được vào thư mục dữ liệu.'
    : freeGb === null ? 'Ghi được.' : 'Còn trống ' + freeGb.toFixed(1).replace('.', ',') + ' GB' + (roomy ? '.' : ', cần ít nhất 1 GB.'));
  if (dirs.mode === 'live' && !requireCollector) {
    // macOS with the shared Chrome: the dashboard runs the Zalo scan in its own tab, no background task is used.
    add('service', 'Quét Zalo', true, false, 'Chạy trong dashboard, trên tab Zalo của Chrome DIMO, khi dashboard đang mở. ' +
      'Không cần tác vụ quét nền.');
  } else if (dirs.mode === 'live') {
    const service = await serviceInstalled(dirs.mode, run);
    const script = windows ? 'deploy\\windows\\install.ps1 -Live' : 'DIMO_LIVE=1 deploy/macos/install.sh';
    add('service', 'Tác vụ quét nền Zalo', service, true, service ? 'Đã cài, tự chạy khi đăng nhập máy.'
      : 'Chưa cài. Trong thư mục DIMO, chạy ' + script + '.');
  }
  if (dirs.mode === 'live') {
    add('selectors', 'Cấu hình Zalo Web', Boolean(selectors), true, selectors ? 'Đã có.' : 'Thiếu tệp cấu hình nhận diện Zalo Web.');
  }
  return items;
}

const powershellScript = (title, command, hint) => [
  "$Host.UI.RawUI.WindowTitle = 'DIMO Travel - " + title + "'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  "Write-Host 'DIMO Travel · Cài " + title + "' -ForegroundColor Cyan",
  "Write-Host 'Lệnh: " + command.replaceAll("'", "''") + "'",
  "Write-Host ''",
  '$global:LASTEXITCODE = 0',
  command,
  "if ($? -and $LASTEXITCODE -eq 0) { Write-Host ''; Write-Host 'Đã cài xong. Quay lại DIMO Travel và bấm Thử lại.' -ForegroundColor Green }",
  "else { Write-Host ''; Write-Host 'Cài chưa thành công. Xem thông báo phía trên rồi thử lại.' -ForegroundColor Yellow" +
    (hint ? "; Write-Host '" + hint.replaceAll("'", "''") + "'" : '') + ' }',
].join('\n');

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const bashScript = (title, command, hint, cwd) => [
  '#!/bin/bash',
  'rm -f -- "$0"; rmdir -- "$(dirname -- "$0")" 2>/dev/null',
  "printf '\\033]0;DIMO Travel - %s\\007' " + shellQuote(title),
  'echo ' + shellQuote('DIMO Travel · Cài ' + title),
  'echo ' + shellQuote('Lệnh: ' + command),
  'echo',
  ...(cwd ? ['cd -- ' + shellQuote(cwd) + ' || exit 1'] : []),
  'if ' + command + '; then echo; echo ' + shellQuote('Đã cài xong. Quay lại DIMO Travel và bấm Thử lại.') + ';',
  'else echo; echo ' + shellQuote('Cài chưa thành công. Xem thông báo phía trên rồi thử lại.') + ';' +
    (hint ? ' echo ' + shellQuote(hint) + ';' : '') + ' fi',
  'echo; read -n 1 -s -r -p ' + shellQuote('Nhấn phím bất kỳ để đóng cửa sổ này.'),
].join('\n') + '\n';

// Opens a visible terminal that runs the install command for `tool`. Returns the command shown to the user.
export function openInstaller(tool, { platform = process.platform, launch = spawn } = {}) {
  const spec = installers[installableTool.parse(tool)];
  const command = spec.command[platform];
  if (!command) throw new Error('INSTALLER_UNSUPPORTED');
  const title = spec.label;
  const hint = spec.hint?.[platform] ?? null;
  if (platform === 'win32') {
    const encoded = Buffer.from(powershellScript(title, command, hint), 'utf16le').toString('base64');
    // `start` gives the installer its own visible console window even though the dashboard runs hidden.
    const child = launch('cmd.exe', ['/d', '/s', '/c', 'start "DIMO Travel" powershell.exe -NoExit -NoProfile -EncodedCommand ' + encoded],
      { cwd: spec.cwd ?? homedir(), detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
    child.unref?.();
    return { command };
  }
  if (platform === 'darwin') {
    // A .command file opens in Terminal without extra permissions; it deletes itself when it starts.
    const folder = mkdtempSync(join(tmpdir(), 'dimo-install-'));
    const file = join(folder, 'dimo-install-' + tool + '.command');
    writeFileSync(file, bashScript(title, command, hint, spec.cwd), { mode: 0o700 });
    chmodSync(file, 0o700);
    const child = launch('open', ['-a', 'Terminal', file], { detached: true, stdio: 'ignore' });
    child.unref?.();
    return { command };
  }
  throw new Error('INSTALLER_UNSUPPORTED');
}
