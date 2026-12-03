import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateDirectory, sha256 } from './runtime.mjs';

const keychainService = 'com.dimo.zalo-intelligence.api-key';
const keyPattern = /^(zlk_[0-9a-f]{16})\.([^\s]{4,256})$/u;

export function parseDimoApiKey(value) {
  const trimmed = String(value ?? '').trim();
  const match = keyPattern.exec(trimmed);
  if (!match) return null;
  return { raw: trimmed, keyId: match[1] };
}

export function defaultSecretDirectory(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'DIMO Zalo Intelligence', '.secrets');
  }
  return join(homedir(), 'Library', 'Application Support', 'DIMO Zalo Intelligence', '.secrets');
}

// purpose 'dimo' is the DIMO API key; 'gdrive' is the read-only Google Drive sign-in (client id, secret and refresh
// token as one JSON string). Each store keeps its own secrets.
const purposes = {
  dimo: { file: 'dimo-key-', service: keychainService, check: value => parseDimoApiKey(value)?.raw ?? null },
  gdrive: { file: 'gdrive-token-', service: 'com.dimo.zalo-intelligence.gdrive', check: value => {
    const text = String(value ?? '').trim();
    try { return text.length <= 8192 && JSON.parse(text)?.refresh_token ? text : null; } catch { return null; }
  } },
};

export function secretFilePath(dirs, { secretDir = null, platform = process.platform, env = process.env, purpose = 'dimo' } = {}) {
  const folder = secretDir ?? defaultSecretDirectory(platform, env);
  return join(folder, purposes[purpose].file + sha256(dirs.root).slice(0, 24) + '.dpapi');
}

export function keychainAccount(dirs) {
  return dirs.mode + ':' + sha256(dirs.root).slice(0, 24);
}

function runWithStdin(command, args, stdinText = '', { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('SECRET_STORAGE_TIMEOUT'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function writeAtomic(file, content) {
  privateDirectory(dirname(file));
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Load Windows PowerShell's own module even when Node inherits the PowerShell 7 module path.
const psSecurityModule = 'Import-Module (Join-Path $PSHOME "Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1")';

const psEncryptScript = [
  '$ErrorActionPreference = "Stop"',
  psSecurityModule,
  '$raw = [Console]::In.ReadToEnd().TrimEnd("`r", "`n")',
  'if (-not $raw) { exit 2 }',
  '$sec = ConvertTo-SecureString -String $raw -AsPlainText -Force',
  '[Console]::Out.Write((ConvertFrom-SecureString -SecureString $sec))',
].join('; ');

const psDecryptScript = [
  '$ErrorActionPreference = "Stop"',
  psSecurityModule,
  '$enc = [Console]::In.ReadToEnd().Trim()',
  'if (-not $enc) { exit 2 }',
  '$sec = ConvertTo-SecureString -String $enc',
  '[Console]::Out.Write([System.Net.NetworkCredential]::new("", $sec).Password)',
].join('; ');

// Escape one token for `security -i` interactive stdin so the secret never appears in process argv.
function keychainQuote(value) {
  return '"' + String(value).replace(/\\/gu, '\\\\').replace(/"/gu, '\\"') + '"';
}

export function createDimoSecretStore(dirs, {
  platform = process.platform,
  secretDir = null,
  env = process.env,
  run = runWithStdin,
  purpose = 'dimo',
} = {}) {
  const kind = purposes[purpose];
  if (!kind) throw new Error('SECRET_PURPOSE_INVALID');
  const file = secretFilePath(dirs, { secretDir, platform, env, purpose });
  const account = keychainAccount(dirs);
  const service = kind.service;

  async function save(apiKey) {
    const raw = kind.check(apiKey);
    if (!raw) throw new Error(purpose === 'dimo' ? 'DIMO_KEY_FORMAT_INVALID' : 'SECRET_FORMAT_INVALID');
    const parsed = { raw, keyId: purpose === 'dimo' ? parseDimoApiKey(raw).keyId : null };
    if (platform === 'win32') {
      const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psEncryptScript], parsed.raw);
      const encrypted = result.stdout.trim();
      if (result.code !== 0 || !encrypted) throw new Error('SECRET_STORAGE_FAILED');
      writeAtomic(file, encrypted + '\n');
      return { keyId: parsed.keyId };
    }
    if (platform === 'darwin') {
      const line = ['add-generic-password', '-U', '-s', keychainQuote(service),
        '-a', keychainQuote(account), '-w', keychainQuote(parsed.raw)].join(' ') + '\n';
      const result = await run('/usr/bin/security', ['-i'], line);
      if (result.code !== 0) throw new Error('SECRET_STORAGE_FAILED');
      return { keyId: parsed.keyId };
    }
    throw new Error('SECRET_STORAGE_UNSUPPORTED');
  }

  async function read() {
    if (platform === 'win32') {
      if (!existsSync(file)) return null;
      const encrypted = readFileSync(file, 'utf8').trim();
      if (!encrypted) return null;
      const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psDecryptScript], encrypted);
      if (result.code !== 0) throw new Error('SECRET_STORAGE_READ_FAILED');
      const secret = result.stdout.trim();
      return secret || null;
    }
    if (platform === 'darwin') {
      const result = await run('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], '');
      if (result.code === 44) return null;
      if (result.code !== 0) throw new Error('SECRET_STORAGE_READ_FAILED');
      const secret = result.stdout.trim();
      return secret || null;
    }
    throw new Error('SECRET_STORAGE_UNSUPPORTED');
  }

  async function remove() {
    if (platform === 'win32') {
      rmSync(file, { force: true });
      return;
    }
    if (platform === 'darwin') {
      const result = await run('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], '');
      if (result.code !== 0 && result.code !== 44) throw new Error('SECRET_STORAGE_FAILED');
      return;
    }
    throw new Error('SECRET_STORAGE_UNSUPPORTED');
  }

  async function has() {
    if (platform === 'win32') return existsSync(file);
    if (platform === 'darwin') {
      const result = await run('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account], '');
      return result.code === 0;
    }
    return false;
  }

  return { save, read, remove, has, path: platform === 'win32' ? file : null };
}
