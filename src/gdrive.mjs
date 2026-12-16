// Read-only access to the Google Drive album of a hotel (Drive API v3, scope drive.readonly).
// The access token comes from DIMO_GDRIVE_ACCESS_TOKEN (short-lived, for a one-off run) or from the operator's
// sign-in: client id, client secret and refresh token kept by the system secret store (DPAPI on Windows, Keychain on
// macOS), never in the store, Git or a log. Error codes and messages here never carry a token.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const DRIVE_MAX_DOWNLOAD = 40 * 1024 * 1024;
export const DRIVE_MAX_DEPTH = 3;
const api = 'https://www.googleapis.com/drive/v3';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const folderMime = 'application/vnd.google-apps.folder';

export class DriveError extends Error {
  constructor(code, status = 0) {
    super(code);
    this.name = 'DriveError';
    this.code = code;
    this.status = status;
  }
}

// Access token provider: the environment first, then the saved sign-in (refreshed when it is about to expire).
export function driveTokenProvider({ env = process.env, secretStore = null, fetchImpl = globalThis.fetch } = {}) {
  let cached = null;
  return async ({ signal } = {}) => {
    const direct = String(env.DIMO_GDRIVE_ACCESS_TOKEN ?? '').trim();
    if (direct) return direct;
    if (cached && cached.expires > Date.now() + 60_000) return cached.token;
    const saved = secretStore ? await secretStore.read().catch(() => null) : null;
    if (!saved) throw new DriveError('DRIVE_NOT_CONNECTED');
    let login;
    try { login = JSON.parse(saved); } catch { throw new DriveError('DRIVE_NOT_CONNECTED'); }
    const response = await fetchImpl(tokenUrl, { method: 'POST', signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: login.refresh_token,
        client_id: login.client_id, ...(login.client_secret ? { client_secret: login.client_secret } : {}) }) });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.access_token) throw new DriveError(response.status === 400 ? 'DRIVE_SIGNIN_EXPIRED' : 'DRIVE_AUTH_FAILED', response.status);
    cached = { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
    return cached.token;
  };
}

// Drive files API with pauses when Google reports a rate limit (429, or 403 with a rate-limit reason).
export function createDriveClient({ token, fetchImpl = globalThis.fetch, sleep = (ms, signal) => delay(ms, undefined, { signal }),
  maxWaits = 6 } = {}) {
  if (typeof token !== 'function') throw new Error('DRIVE_TOKEN_REQUIRED');
  async function call(url, { signal, resourceKeys = null, raw = false } = {}) {
    for (let wait = 0; ; wait++) {
      const headers = { Authorization: 'Bearer ' + await token({ signal }) };
      if (resourceKeys) headers['X-Goog-Drive-Resource-Keys'] = resourceKeys;
      let response;
      try { response = await fetchImpl(url, { headers, signal }); }
      catch (error) {
        if (signal?.aborted) throw new DriveError('DRIVE_ABORTED');
        if (wait < 3) { await sleep(1000 * 2 ** wait, signal); continue; }
        throw new DriveError('DRIVE_NETWORK_ERROR');
      }
      if (response.ok) return raw ? response : response.json();
      const body = await response.json().catch(() => null);
      const reasons = (body?.error?.errors ?? []).map(item => item?.reason);
      const limited = response.status === 429 ||
        (response.status === 403 && reasons.some(reason => /rateLimitExceeded|userRateLimitExceeded/u.test(reason ?? '')));
      if ((limited || response.status >= 500) && wait < maxWaits) {
        const after = Number(response.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : Math.min(64_000, 1000 * 2 ** wait), signal);
        continue;
      }
      if (limited) throw new DriveError('DRIVE_RATE_LIMITED', response.status);
      if (response.status === 401) throw new DriveError('DRIVE_AUTH_FAILED', 401);
      if (response.status === 404) throw new DriveError('DRIVE_NOT_FOUND', 404);
      if (response.status === 403) throw new DriveError('DRIVE_ACCESS_DENIED', 403);
      throw new DriveError('DRIVE_HTTP_' + response.status, response.status);
    }
  }

  // The files `keep` accepts under the folder and its subfolders (at most three levels down), with the names of the
  // folders above.
  async function walk(folderId, keep, { resourceKey = null, signal } = {}) {
    // A folder the account cannot see answers the children query with an empty list, not an error: check it first so
    // a lost share is reported instead of looking like an empty album.
    const rootKeys = resourceKey ? folderId + '/' + resourceKey : null;
    const folderInfo = await call(api + '/files/' + encodeURIComponent(folderId) + '?fields=id,mimeType,trashed&supportsAllDrives=true',
      { signal, resourceKeys: rootKeys });
    if (folderInfo?.trashed) throw new DriveError('DRIVE_NOT_FOUND', 404);
    if (folderInfo?.mimeType !== folderMime) throw new DriveError('DRIVE_NOT_FOLDER');
    const images = [];
    const queue = [{ id: folderId, path: [], depth: 0, key: resourceKey }];
    const seen = new Set();
    while (queue.length) {
      const folder = queue.shift();
      if (seen.has(folder.id)) continue;
      seen.add(folder.id);
      let pageToken = null;
      do {
        const params = new URLSearchParams({
          q: "'" + folder.id.replace(/['\\]/gu, '') + "' in parents and trashed = false",
          fields: 'nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime,resourceKey)',
          pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', orderBy: 'folder,name',
        });
        if (pageToken) params.set('pageToken', pageToken);
        const data = await call(api + '/files?' + params, { signal, resourceKeys: folder.key ? folder.id + '/' + folder.key : null });
        for (const file of data.files ?? []) {
          if (file.mimeType === folderMime) {
            if (folder.depth < DRIVE_MAX_DEPTH) queue.push({ id: file.id, path: [...folder.path, file.name], depth: folder.depth + 1, key: file.resourceKey ?? null });
          } else if (keep(file)) {
            images.push({ id: file.id, name: file.name, mimeType: file.mimeType, size: file.size == null ? null : Number(file.size),
              md5Checksum: file.md5Checksum ?? null, modifiedTime: file.modifiedTime ?? null, resourceKey: file.resourceKey ?? null,
              folderPath: folder.path });
          }
        }
        pageToken = data.nextPageToken ?? null;
      } while (pageToken);
    }
    return images;
  }

  // The original bytes of one file; refuses anything over 40 MB without reading it.
  async function download(file, { signal } = {}) {
    if (Number(file.size) > DRIVE_MAX_DOWNLOAD) throw new DriveError('DRIVE_FILE_TOO_LARGE');
    const response = await call(api + '/files/' + encodeURIComponent(file.id) + '?alt=media&supportsAllDrives=true',
      { signal, raw: true, resourceKeys: file.resourceKey ? file.id + '/' + file.resourceKey : null });
    if (Number(response.headers?.get?.('content-length')) > DRIVE_MAX_DOWNLOAD) throw new DriveError('DRIVE_FILE_TOO_LARGE');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > DRIVE_MAX_DOWNLOAD) throw new DriveError('DRIVE_FILE_TOO_LARGE');
    return bytes;
  }

  // Every image of an album.
  const listImages = (folderId, options) => walk(folderId, file => String(file.mimeType ?? '').startsWith('image/'), options);
  // Every file with original bytes (a partner's PDF, Word or Excel rate table); Google Docs and Sheets have none.
  const listFiles = (folderId, options) => walk(folderId, file => !String(file.mimeType ?? '').startsWith('application/vnd.google-apps.'), options);

  // The name, type and size of one shared file, for a link to a single file rather than a folder.
  async function fileInfo(fileId, { resourceKey = null, signal } = {}) {
    const info = await call(api + '/files/' + encodeURIComponent(fileId) +
      '?fields=id,name,mimeType,size,md5Checksum,modifiedTime,resourceKey,trashed&supportsAllDrives=true',
      { signal, resourceKeys: resourceKey ? fileId + '/' + resourceKey : null });
    if (info?.trashed) throw new DriveError('DRIVE_NOT_FOUND', 404);
    if (info?.mimeType === folderMime) throw new DriveError('DRIVE_NOT_FILE');
    return { id: info.id ?? fileId, name: info.name ?? null, mimeType: info.mimeType ?? null, size: info.size == null ? null : Number(info.size),
      md5Checksum: info.md5Checksum ?? null, modifiedTime: info.modifiedTime ?? null, resourceKey: info.resourceKey ?? resourceKey };
  }

  return { listImages, listFiles, fileInfo, download };
}

// Sign-in for a desktop OAuth client (PKCE, loopback redirect on 127.0.0.1 only). Opens the consent page in the default
// browser; the operator signs in there. Returns the JSON string to keep in the secret store.
export async function driveSignIn({ clientId, clientSecret = null, fetchImpl = globalThis.fetch, open = openInBrowser,
  timeoutMs = 300_000, onUrl = null, signal = null, verifyDrive = false } = {}) {
  if (!clientId) throw new DriveError('DRIVE_CLIENT_ID_REQUIRED');
  signal?.throwIfAborted();
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const redirect = 'http://127.0.0.1:' + server.address().port + '/';
  let timer;
  let abort;
  try {
    const code = await new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      abort = () => reject(new DriveError('DRIVE_ABORTED'));
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new DriveError('DRIVE_SIGNIN_TIMEOUT')), timeoutMs);
      server.on('request', (request, response) => {
        const url = new URL(request.url, redirect);
        if (url.pathname !== '/') { response.writeHead(404).end(); return; }
        if (url.searchParams.get('state') !== state) { response.writeHead(400).end(); return; }
        const code = url.searchParams.get('code');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          .end(code ? '<p>Quay lại DIMO để xem kết quả kết nối Google Drive.</p>' : '<p>Chưa kết nối được Google Drive.</p>');
        if (code) resolve(code);
        else reject(new DriveError(url.searchParams.get('error') === 'access_denied' ? 'DRIVE_SIGNIN_DENIED' : 'DRIVE_SIGNIN_FAILED'));
      });
      const consent = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: DRIVE_SCOPE, access_type: 'offline',
        prompt: 'select_account consent', state, code_challenge: challenge, code_challenge_method: 'S256' });
      onUrl?.(consent);
      Promise.resolve(open(consent)).catch(() => reject(new DriveError('DRIVE_BROWSER_FAILED')));
    });
    const requestSignal = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
    const response = await fetchImpl(tokenUrl, { method: 'POST', signal: requestSignal, headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect,
        client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) }) });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.refresh_token) throw new DriveError('DRIVE_SIGNIN_FAILED', response.status);
    if (data.scope && !String(data.scope).split(' ').includes(DRIVE_SCOPE)) throw new DriveError('DRIVE_SCOPE_MISSING');
    if (verifyDrive) {
      if (!data.access_token) throw new DriveError('DRIVE_AUTH_FAILED');
      const check = await fetchImpl(api + '/about?fields=user', { signal: requestSignal,
        headers: { Authorization: 'Bearer ' + data.access_token } });
      if (!check.ok) throw new DriveError('DRIVE_ACCESS_CHECK_FAILED', check.status);
      await check.body?.cancel();
    }
    return JSON.stringify({ client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}), refresh_token: data.refresh_token,
      scope: DRIVE_SCOPE, saved_at: new Date().toISOString() });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    server.close();
    server.closeAllConnections();
  }
}

function openInBrowser(url) {
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
