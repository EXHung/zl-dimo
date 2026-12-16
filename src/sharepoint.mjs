// Read-only access to public shared SharePoint / OneDrive folder links for hotel room photos.
// Follows the anonymous share redirect to capture its guest cookie jar, lists nested folders via
// SharePoint's RenderListDataAsStream API (up to three levels deep), and downloads individual images.
import { extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const SHAREPOINT_MAX_DOWNLOAD = 40 * 1024 * 1024;
export const SHAREPOINT_MAX_DEPTH = 3;

const imageMimeByExt = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
  ['.bmp', 'image/bmp'],
  ['.tif', 'image/tiff'],
  ['.tiff', 'image/tiff'],
]);

export class SharePointError extends Error {
  constructor(code, status = 0) {
    super(code);
    this.name = 'SharePointError';
    this.code = code;
    this.status = status;
  }
}

function collectCookies(headers, jar) {
  const rawList = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers?.get?.('set-cookie')].filter(Boolean);
  for (const header of rawList) {
    const pair = String(header).split(';', 1)[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
  }
}

const formatCookies = jar => [...jar.entries()].map(([name, val]) => `${name}=${val}`).join('; ');

function parseShareLocation(finalUrl) {
  const loc = new URL(finalUrl);
  const idx = loc.pathname.toLowerCase().indexOf('/_layouts/');
  const sitePrefix = idx >= 0 ? loc.pathname.slice(0, idx) : '';
  const rootFolder = loc.searchParams.get('id');
  if (!rootFolder || !rootFolder.startsWith('/')) throw new SharePointError('SHAREPOINT_NOT_FOLDER');
  const afterSite = sitePrefix && rootFolder.startsWith(sitePrefix)
    ? rootFolder.slice(sitePrefix.length) : rootFolder;
  const lib = afterSite.split('/').filter(Boolean)[0];
  if (!lib) throw new SharePointError('SHAREPOINT_NOT_FOLDER');
  const listPath = (sitePrefix ? sitePrefix : '') + '/' + lib;
  return { origin: loc.origin, sitePrefix, rootFolder, listPath };
}

function buildPageUrl(base, folderPath, nextHref) {
  if (!nextHref) {
    return `${base.origin}${base.sitePrefix}/_api/web/GetListUsingPath(DecodedUrl=@a1)/RenderListDataAsStream` +
      `?@a1='${encodeURIComponent(base.listPath)}'&RootFolder=${encodeURIComponent(folderPath)}&TryNewExperienceSingle=TRUE`;
  }
  const parsed = new URL(nextHref, base.origin);
  const params = parsed.searchParams;
  if (!params.has('@a1')) params.set('@a1', `'${base.listPath}'`);
  if (!params.has('RootFolder')) params.set('RootFolder', folderPath);
  if (!params.has('TryNewExperienceSingle')) params.set('TryNewExperienceSingle', 'TRUE');
  return `${base.origin}${base.sitePrefix}/_api/web/GetListUsingPath(DecodedUrl=@a1)/RenderListDataAsStream?${params.toString()}`;
}

function imageMime(row) {
  const fromType = row.File_x0020_Type ? '.' + String(row.File_x0020_Type).toLowerCase().replace(/^\./u, '') : '';
  const fromName = extname(String(row.FileLeafRef ?? '')).toLowerCase();
  return imageMimeByExt.get(fromType) ?? imageMimeByExt.get(fromName) ?? null;
}

/**
 * Create a SharePoint public folder client compatible with `scanAlbum`'s drive interface (`listImages`, `download`).
 */
export function createSharePointClient({
  fetchImpl = globalThis.fetch,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
  maxWaits = 6,
} = {}) {
  const filesById = new Map();

  async function requestWithRetry(url, init, { signal, raw = false } = {}) {
    for (let wait = 0; ; wait++) {
      let response;
      try {
        response = await fetchImpl(url, { ...init, signal });
      } catch {
        if (signal?.aborted) throw new SharePointError('SHAREPOINT_ABORTED');
        if (wait < 3) { await sleep(1000 * 2 ** wait, signal); continue; }
        throw new SharePointError('SHAREPOINT_NETWORK_ERROR');
      }
      if (response.ok) return raw ? response : response.json();
      if ((response.status === 429 || response.status >= 500) && wait < maxWaits) {
        const after = Number(response.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : Math.min(64_000, 1000 * 2 ** wait), signal);
        continue;
      }
      if (response.status === 429) throw new SharePointError('SHAREPOINT_RATE_LIMITED', 429);
      if (response.status === 404) throw new SharePointError('SHAREPOINT_NOT_FOUND', 404);
      if (response.status === 401 || response.status === 403) throw new SharePointError('SHAREPOINT_ACCESS_DENIED', response.status);
      throw new SharePointError('SHAREPOINT_HTTP_' + response.status, response.status);
    }
  }

  async function resolveShare(shareUrl, { signal } = {}) {
    const jar = new Map();
    let current = shareUrl;
    for (let step = 0; step <= 5; step++) {
      let response;
      try {
        const cookie = formatCookies(jar);
        response = await fetchImpl(current, {
          redirect: 'manual',
          signal,
          headers: cookie ? { Cookie: cookie } : undefined,
        });
      } catch {
        if (signal?.aborted) throw new SharePointError('SHAREPOINT_ABORTED');
        throw new SharePointError('SHAREPOINT_NETWORK_ERROR');
      }
      collectCookies(response.headers, jar);
      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers?.get?.('location');
        if (!loc) throw new SharePointError('SHAREPOINT_NOT_FOLDER', response.status);
        const nextUrl = new URL(loc, current);
        if (/(^|\.)login\.microsoftonline\.com$/iu.test(nextUrl.hostname) || /\/authenticate\b/iu.test(nextUrl.pathname)) {
          throw new SharePointError('SHAREPOINT_ACCESS_DENIED', 401);
        }
        current = nextUrl.toString();
        continue;
      }
      if (response.status === 404) throw new SharePointError('SHAREPOINT_NOT_FOUND', 404);
      if (response.status === 401 || response.status === 403) {
        // Anonymous SharePoint sharing links often return 403 on the final HTML view while keeping a valid FedAuth
        // cookie for REST calls on the folder URL in `current`.
        if (!jar.size || !current.toLowerCase().includes('/_layouts/')) {
          throw new SharePointError('SHAREPOINT_ACCESS_DENIED', response.status);
        }
        return { ...parseShareLocation(current), cookieHeader: formatCookies(jar) };
      }
      if (!response.ok) throw new SharePointError('SHAREPOINT_HTTP_' + response.status, response.status);
      return { ...parseShareLocation(current), cookieHeader: formatCookies(jar) };
    }
    throw new SharePointError('SHAREPOINT_TOO_MANY_REDIRECTS');
  }

  async function listImages(shareUrl, { signal } = {}) {
    const base = await resolveShare(shareUrl, { signal });
    const images = [];
    const queue = [{ path: base.rootFolder, folderPath: [], depth: 0 }];
    const seenFolders = new Set();

    while (queue.length) {
      const folder = queue.shift();
      if (seenFolders.has(folder.path)) continue;
      seenFolders.add(folder.path);

      let nextHref = null;
      const seenPages = new Set();
      do {
        const apiUrl = buildPageUrl(base, folder.path, nextHref);
        if (seenPages.has(apiUrl)) break;
        seenPages.add(apiUrl);
        const headers = {
          Accept: 'application/json;odata=verbose',
          'Content-Type': 'application/json;odata=verbose',
          ...(base.cookieHeader ? { Cookie: base.cookieHeader } : {}),
        };
        const data = await requestWithRetry(apiUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            parameters: { RenderOptions: 5707527, AllowMultipleValueFilterForTaxonomyFields: true, AddRequiredFields: true },
          }),
        }, { signal });

        const rows = data?.ListData?.Row ?? [];
        for (const row of rows) {
          if (String(row.FSObjType) === '1') {
            if (folder.depth < SHAREPOINT_MAX_DEPTH && row.FileRef && row.FileLeafRef) {
              queue.push({ path: row.FileRef, folderPath: [...folder.folderPath, row.FileLeafRef], depth: folder.depth + 1 });
            }
            continue;
          }
          if (String(row.FSObjType) !== '0') continue;
          const mimeType = imageMime(row);
          if (!mimeType) continue;
          const uniqueId = String(row.UniqueId ?? '').replace(/[{}]/gu, '').toLowerCase();
          if (!uniqueId) continue;
          const id = 'sp:' + uniqueId;
          const size = row.File_x0020_Size !== undefined && row.File_x0020_Size !== '' && Number.isFinite(Number(row.File_x0020_Size))
            ? Number(row.File_x0020_Size) : null;
          const viewerUrl = row.FileRef
            ? `${base.origin}${base.sitePrefix}/_layouts/15/onedrive.aspx?id=${encodeURIComponent(row.FileRef)}&parent=${encodeURIComponent(folder.path)}`
            : null;
          filesById.set(id, {
            uniqueId,
            fileRef: row.FileRef ?? null,
            origin: base.origin,
            sitePrefix: base.sitePrefix,
            cookieHeader: base.cookieHeader,
          });
          images.push({
            id,
            name: row.FileLeafRef || uniqueId,
            mimeType,
            size,
            md5Checksum: null,
            modifiedTime: row.Modified ?? null,
            resourceKey: viewerUrl,
            folderPath: folder.folderPath,
          });
        }
        nextHref = data?.ListData?.NextHref ?? null;
      } while (nextHref);
    }
    return images;
  }

  async function download(file, { signal } = {}) {
    if (Number(file.size) > SHAREPOINT_MAX_DOWNLOAD) throw new SharePointError('SHAREPOINT_FILE_TOO_LARGE');
    const meta = filesById.get(file.id);
    if (!meta) throw new SharePointError('SHAREPOINT_NOT_FOUND', 404);
    const dlUrl = `${meta.origin}${meta.sitePrefix}/_layouts/15/download.aspx?UniqueId=${encodeURIComponent('{' + meta.uniqueId + '}')}`;
    const response = await requestWithRetry(dlUrl, {
      method: 'GET',
      headers: meta.cookieHeader ? { Cookie: meta.cookieHeader } : undefined,
    }, { signal, raw: true });
    if (Number(response.headers?.get?.('content-length')) > SHAREPOINT_MAX_DOWNLOAD) {
      throw new SharePointError('SHAREPOINT_FILE_TOO_LARGE');
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > SHAREPOINT_MAX_DOWNLOAD) throw new SharePointError('SHAREPOINT_FILE_TOO_LARGE');
    return bytes;
  }

  return { listImages, download };
}
