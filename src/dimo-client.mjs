import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_DIMO_BASE_URL = 'https://chat.dimotravel.vn/api/integrations/v1';
export const MAX_PUSH_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_CONTRACT_BYTES = 25 * 1024 * 1024;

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
} = {}) {
  const root = normalizeDimoBaseUrl(baseUrl);
  if (!apiKey || typeof apiKey !== 'string') throw new Error('DIMO_KEY_REQUIRED');

  async function request(method, path, { body = undefined, binary = false, signal = undefined, query = null } = {}) {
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
    if (body !== undefined) {
      if (binary) {
        headers['Content-Type'] = 'application/octet-stream';
        payload = body;
      } else {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }

    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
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
        } else if (response.status === 422 && Array.isArray(detail)) {
          code = 'INVALID_REQUEST';
          dimoMessage = 'Dữ liệu gửi lên DIMO chưa đúng định dạng kỹ thuật.';
        }
        const error = new DimoApiError(code, { status: response.status, dimoMessage, detail, retryAfter });

        // Retry 429 and transient 5xx (never retry 4xx, never retry 503 INTEGRATIONS_DISABLED).
        const retryable = response.status === 429 ||
          (response.status >= 500 && code !== 'INTEGRATIONS_DISABLED');
        if (retryable && attempt < maxAttempts) {
          lastError = error;
          const waitMs = response.status === 429 && retryAfter
            ? Math.min(retryAfter * 1000, retryDelayMs * 10)
            : retryDelayMs * (2 ** (attempt - 1));
          await delay(waitMs, undefined, { signal });
          continue;
        }
        throw error;
      } catch (error) {
        if (error instanceof DimoApiError) throw error;
        if (signal?.aborted) throw new Error('DIMO_REQUEST_ABORTED');
        const isTimeout = error?.name === 'TimeoutError';
        const wrapped = new DimoApiError(isTimeout ? 'DIMO_TIMEOUT' : 'DIMO_NETWORK_ERROR', {
          dimoMessage: isTimeout
            ? 'Kết nối tới DIMO quá thời gian chờ (20 giây). Hãy thử lại sau.'
            : 'Không kết nối được tới máy chủ DIMO. Kiểm tra mạng rồi thử lại.',
        });
        if (attempt < maxAttempts) {
          lastError = wrapped;
          await delay(retryDelayMs * (2 ** (attempt - 1)), undefined, { signal });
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
    searchHotels: ({ search = '', province = '', page = 1, per_page = 20 } = {}, options) =>
      request('GET', '/hotels', { ...options, query: { search, province, page, per_page } }),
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
    uploadContract: (uploadId, bytes, options) =>
      request('PUT', '/sync/contracts/' + encodeURIComponent(uploadId), { ...options, body: bytes, binary: true }),
    listPromotions: ({ updated_since = null, namespace = null } = {}, options) =>
      request('GET', '/promotions', { ...options, query: { updated_since, namespace } }),
  };
}
