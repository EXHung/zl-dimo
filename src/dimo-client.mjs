import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_DIMO_BASE_URL = 'https://chat.dimotravel.vn/api/integrations/v1';
export const MAX_PUSH_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_CONTRACT_BYTES = 25 * 1024 * 1024;
// DIMO scans PDF, DOCX, PPTX and HEIC for viruses before it answers (about 30 s on D5, up to 180 s): wait at least 200 s.
export const OFFER_MEDIA_TIMEOUT_MS = 210_000;

export class DimoApiError extends Error {
  constructor(code, { status = 0, dimoMessage = null, detail = null, retryAfter = null } = {}) {
    super(code);
    this.name = 'DimoApiError';
    this.code = code;
    this.status = status;
    this.dimoMessage = dimoMessage;
    this.detail = detail;
    this.retryAfter = retryAfter;
  }
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function normalizeDimoBaseUrl(raw) {
  const input = String(raw ?? '').trim() || DEFAULT_DIMO_BASE_URL;
  let parsed;
  try { parsed = new URL(input); }
  catch { throw new Error('DIMO_URL_INVALID'); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('DIMO_URL_INVALID');
  const isLoopback = loopbackHosts.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('DIMO_URL_HTTPS_REQUIRED');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  const path = cleanPath === '' ? '/api/integrations/v1' : cleanPath;
  return parsed.origin + path;
}

export function createDimoClient({
  baseUrl = DEFAULT_DIMO_BASE_URL,
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
  maxAttempts = 3,
  retryDelayMs = 500,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
  makeTimeout = ms => AbortSignal.timeout(ms),
} = {}) {
  const root = normalizeDimoBaseUrl(baseUrl);
  if (!apiKey || typeof apiKey !== 'string') throw new Error('DIMO_KEY_REQUIRED');

  // form: a FormData body (the photo upload). photo: retry only a network failure (up to 3 more times, waiting longer
  // each time) and 429 after exactly the Retry-After seconds; every answer DIMO gives is final, 5xx included.
  async function request(method, path, { body = undefined, binary = false, signal = undefined, query = null, form = null,
    photo = false, timeout = null } = {}) {
    let url = root + path;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
      }
      const qs = params.toString();
      if (qs) url += '?' + qs;
    }
    const headers = { Authorization: 'DimoKey ' + apiKey };
    let payload;
    if (form) payload = form;
    else if (body !== undefined) {
      if (binary) {
        headers['Content-Type'] = 'application/octet-stream';
        payload = body;
      } else {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }

    let lastError;
    const attempts = photo ? 4 : maxAttempts;
    let rateLimited = 0;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const waitMs = Math.max(timeoutMs, photo ? 120_000 : 0, timeout ?? 0);
      const timeoutSignal = makeTimeout(waitMs);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      try {
        const response = await fetchImpl(url, { method, headers, body: payload, signal: combinedSignal });
        const rawText = await response.text();
        let data = null;
        if (rawText) {
          try { data = JSON.parse(rawText); } catch { data = null; }
        }
        if (response.ok) return data;

        const detail = data?.detail;
        const retryHeader = Number(response.headers?.get?.('retry-after'));
        const retryAfter = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null;
        let code = 'DIMO_HTTP_' + response.status;
        let dimoMessage = null;
        if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
          if (typeof detail.error === 'string' && detail.error) code = detail.error;
          if (typeof detail.message === 'string' && detail.message) dimoMessage = detail.message;
        } else if (typeof detail === 'string' && detail.trim()) {
          // Older DIMO decision errors gave a plain sentence as "detail" (409 "Document version đã được gắn với entity").
          dimoMessage = detail.trim().slice(0, 500);
        } else if (response.status === 422 && Array.isArray(detail)) {
          code = 'INVALID_REQUEST';
          dimoMessage = 'Dữ liệu gửi lên DIMO chưa đúng định dạng kỹ thuật.';
        }
        const error = new DimoApiError(code, { status: response.status, dimoMessage, detail, retryAfter });
        if (photo) {
          if (response.status === 429 && rateLimited < 5) {
            rateLimited++;
            attempt--;
            await sleep((retryAfter ?? 1) * 1000, signal);
            continue;
          }
          throw error;
        }

        // Retry 429 and transient 5xx (never retry 4xx, never retry 503 INTEGRATIONS_DISABLED).
        const retryable = response.status === 429 ||
          (response.status >= 500 && code !== 'INTEGRATIONS_DISABLED');
        if (retryable && attempt < maxAttempts) {
          lastError = error;
          const waitMs = response.status === 429 && retryAfter
            ? Math.min(retryAfter * 1000, retryDelayMs * 10)
            : retryDelayMs * (2 ** (attempt - 1));
          await sleep(waitMs, signal);
          continue;
        }
        throw error;
      } catch (error) {
        if (error instanceof DimoApiError) throw error;
        if (signal?.aborted) throw new Error('DIMO_REQUEST_ABORTED');
        const isTimeout = error?.name === 'TimeoutError';
        const wrapped = new DimoApiError(isTimeout ? 'DIMO_TIMEOUT' : 'DIMO_NETWORK_ERROR', {
          dimoMessage: isTimeout
            ? 'Kết nối tới DIMO quá thời gian chờ (' + Math.round(Math.max(timeoutMs, photo ? 120_000 : 0, timeout ?? 0) / 1000) + ' giây). Hãy thử lại sau.'
            : 'Không kết nối được tới máy chủ DIMO. Kiểm tra mạng rồi thử lại.',
        });
        if (attempt < attempts) {
          lastError = wrapped;
          await sleep(retryDelayMs * (2 ** (attempt - 1)), signal);
          continue;
        }
        throw wrapped;
      }
    }
    throw lastError;
  }

  return {
    baseUrl: root,
    getMe: options => request('GET', '/me', options),
    // price_status: comma-separated DIMO statuses; next_year_ready: true/false. Both are optional additive filters.
    searchHotels: ({ search = '', province = '', page = 1, per_page = 20, price_status = null, next_year_ready = null } = {}, options) =>
      request('GET', '/hotels', { ...options, query: {
        search, province, page, per_page, price_status,
        next_year_ready: typeof next_year_ready === 'boolean' ? String(next_year_ready) : null,
      } }),
    pushSync: (payload, options) => {
      const size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (size > MAX_PUSH_PAYLOAD_BYTES) {
        throw new DimoApiError('PAYLOAD_TOO_LARGE', {
          status: 413,
          dimoMessage: 'Gói dữ liệu vượt quá giới hạn 4 MB của DIMO.',
        });
      }
      return request('POST', '/sync/push', { ...options, body: payload });
    },
    getRun: (runId, options) => request('GET', '/sync/runs/' + encodeURIComponent(runId), options),
    getPending: options => request('GET', '/sync/pending', options),
    decidePending: (pendingId, payload, options) =>
      request('POST', '/sync/pending/' + encodeURIComponent(pendingId) + '/decision', { ...options, body: payload }),
    decidePendingBatch: (decisions, options) =>
      request('POST', '/sync/pending/decisions', { ...options, body: { decisions } }),
    // Contract CSV v3 (contract 3.16): { filename, csv, verification: 'verified'|'unverified', dry_run }.
    pushContractV3: (payload, options) => request('POST', '/sync/contracts-v3', { ...options, body: payload }),
    uploadContract: (uploadId, bytes, options) =>
      request('PUT', '/sync/contracts/' + encodeURIComponent(uploadId), { ...options, body: bytes, binary: true }),
    listPromotions: ({ updated_since = null, namespace = null } = {}, options) =>
      request('GET', '/promotions', { ...options, query: { updated_since, namespace } }),
    // Contract v3: the room types a photo may go to, with free slots and the photos this key already sent.
    getHotelRooms: (hotelId, options) => request('GET', '/hotels/' + encodeURIComponent(hotelId) + '/rooms', options),
    // One photo per request, multipart with file, room_name, ref, source_sha256, source_url and note only.
    uploadRoomPhoto: (hotelId, fields, options) => {
      const form = new FormData();
      form.append('file', new Blob([fields.bytes], { type: fields.mime }), fields.filename);
      for (const key of ['room_name', 'ref', 'source_sha256', 'source_url', 'note', 'verification']) {
        if (fields[key] !== undefined && fields[key] !== null && fields[key] !== '') form.append(key, String(fields[key]));
      }
      return request('POST', '/hotels/' + encodeURIComponent(hotelId) + '/room-photos', { ...options, form, photo: true });
    },
    // Verbatim offer posts. Same retry rules as photos: a network failure is retried with the same body, 429 waits for
    // exactly Retry-After, every other answer is final.
    uploadOfferMedia: ({ bytes, mime, filename, sha256 }, options) => {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mime || 'application/octet-stream' }), filename);
      form.append('sha256', sha256);
      form.append('filename', filename);
      return request('POST', '/offer-posts/media', { ...options, form, photo: true, timeout: OFFER_MEDIA_TIMEOUT_MS });
    },
    putOfferPost: (externalId, body, options) =>
      request('PUT', '/offer-posts/' + encodeURIComponent(externalId), { ...options, body, photo: true }),
    deleteOfferPost: (externalId, reason, options) =>
      request('DELETE', '/offer-posts/' + encodeURIComponent(externalId), { ...options, query: { reason }, photo: true }),
    listOfferPosts: ({ updated_since = null, cursor = null, limit = null } = {}, options) =>
      request('GET', '/offer-posts', { ...options, query: { updated_since, cursor, limit } }),
  };
}
