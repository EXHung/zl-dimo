import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const project = fileURLToPath(new URL('../', import.meta.url));
export const timeZone = 'Asia/Ho_Chi_Minh';
export const now = () => new Date().toISOString();
export const json = JSON.stringify;
export const parse = JSON.parse;
export const sha256 = value => createHash('sha256').update(value).digest('hex');

// A tracked conversation is a Zalo group unless its metadata marks it as a 1–1 chat with a person (kind "contact").
// Rows saved before 1–1 chats existed have no kind and stay groups.
export function isContact(group) {
  try { return (typeof group?.metadata === 'string' ? JSON.parse(group.metadata) : group?.metadata)?.kind === 'contact'; }
  catch { return false; }
}

// Fingerprint of the code a process runs (names, sizes and change times under src/, frontend/ and prompts/).
// "open" compares it with a running dashboard so an update is not hidden behind an older server.
export function codeStamp(root = project) {
  const rows = [];
  for (const folder of ['src', 'frontend', 'prompts']) {
    let names = [];
    try { names = readdirSync(join(root, folder)).sort(); } catch { continue; }
    for (const name of names) {
      try {
        const info = statSync(join(root, folder, name));
        if (info.isFile()) rows.push(folder + '/' + name + ':' + info.size + ':' + Math.trunc(info.mtimeMs));
      } catch {}
    }
  }
  return sha256(rows.join('\n')).slice(0, 16);
}
export const maxAttachment = 8 * 1024 * 1024;

function canonicalPath(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (path === parent) return path;
  return join(canonicalPath(parent), basename(path));
}

export function paths(mode, override) {
  if (!['mock', 'live'].includes(mode)) throw new Error('INVALID_MODE');
  const base = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'DIMO Zalo Intelligence')
    : join(homedir(), 'Library', 'Application Support', 'DIMO Zalo Intelligence');
  if (override && !isAbsolute(override)) throw new Error('ABSOLUTE_DATA_DIRECTORY_REQUIRED');
  const root = canonicalPath(resolve(override || join(base, mode)));
  const fromRepo = relative(realpathSync(project), root);
  if (!fromRepo || (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith('..' + sep))) {
    throw new Error('RUNTIME_MUST_BE_OUTSIDE_PROJECT');
  }
  return {
    mode, root, db: join(root, 'dimo.sqlite'), lock: join(root, 'collector.sqlite'),
    attachments: join(root, 'attachments'), profile: join(root, 'browser-profile'),
    reports: join(root, 'reports'), backups: join(root, 'backups'),
    logs: join(root, 'logs'), config: join(root, 'web-selectors.json'),
  };
}

export function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

export function dateWindow(from, through = from) {
  const localMidnight = date => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('INVALID_DATE');
    const utc = new Date(date + 'T00:00:00.000Z');
    if (!Number.isFinite(+utc) || utc.toISOString().slice(0, 10) !== date) throw new Error('INVALID_DATE');
    return +utc - 7 * 3600000;
  };
  const start = localMidnight(from);
  const last = localMidnight(through);
  if (last < start || last - start > 366 * 86400000) throw new Error('INVALID_DATE_RANGE');
  return [new Date(start).toISOString(), new Date(last + 86400000).toISOString()];
}

export function localDate(timestamp = new Date()) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(timestamp);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return [values.year, values.month, values.day].join('-');
}

export function fold(value) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ', 'd');
}

// Apple silicon, also when this process runs under Rosetta.
export function appleSilicon() {
  if (process.platform !== 'darwin') return false;
  return spawnSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], { encoding: 'utf8' }).stdout?.trim() === '1';
}

// The command that runs a program natively. macOS can start an app whose executable is a script (the Dimo Travel
// shortcut) under Rosetta, and the Intel choice then carries on to what it starts: the dashboard, and the dashboard's
// Chrome, which took minutes to load translated. On Apple silicon the program runs as arm64, or as x86_64 only when it
// has no arm64 build.
export function nativeCommand(command, args, { platform = process.platform, arm = appleSilicon } = {}) {
  return platform === 'darwin' && arm() ? ['/usr/bin/arch', ['-arm64', '-x86_64', command, ...args]] : [command, args];
}
