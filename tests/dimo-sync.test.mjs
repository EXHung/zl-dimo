import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { addGroup, blobPath, ingest, openStore, setSetting } from '../src/database.mjs';
import { createBackup, restoreBackup } from '../src/maintenance.mjs';
import { archiveExpiredPromotion, claimBatch, completeBatch, submissionSchema, submitBatch } from '../src/extraction.mjs';
import { createDimoClient, DimoApiError, normalizeDimoBaseUrl } from '../src/dimo-client.mjs';
import { createDimoSecretStore, parseDimoApiKey } from '../src/dimo-secret.mjs';
import { buildPushChunks, collectPushData, connectDimo, decideDimoPending, decideDimoPendingBatch, dimoNamespace,
  disconnectDimo, fetchDimoPending, getDimoConnection, maskForeignPhones, promotionDimoStatuses,
  dimoPendingLog, pushToDimo, refreshDimoPromotions, replacePendingCache, resumeDimoRun, retryContractUpload } from '../src/dimo-sync.mjs';
import { confirmPropertyContract, contractFilename, listPropertyContracts } from '../src/property-contracts.mjs';
import { ensureProperty, propertyRef, savePropertyFacts } from '../src/properties.mjs';
import { saveSupplierUpdate } from '../src/supplier-updates.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { fold, localDate, paths, project, sha256 } from '../src/runtime.mjs';
import { skipAutoTours } from './tour-helper.mjs';
import { withOffer } from './offer-hotel.mjs';

const validApiKey = 'zlk_3f9a1c0d7e2b4a65.secret_test_token_99887766';
const expiredApiKey = 'zlk_1111222233334444.expired_token_123456';
const limitedApiKey = 'zlk_aaaa1111bbbb2222.limited_scope_token';

const samplePdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');
const samplePdf2Bytes = Buffer.from('%PDF-1.4\n% Hoa Sen Contract 2027\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');
const sampleDocBytes = Buffer.from('d0cf11e0a1b11ae10000000000000000', 'hex');

// The tool never sends structured offers any more, but DIMO still holds those it received before 2026-12-11 and their
// status and pending questions must keep working. This client plays that older tool: it adds them to each push.
const storedPromotions = db => db.prepare(`SELECT p.*,x.property_key FROM promotions p JOIN properties x ON x.id=p.property_id
  WHERE p.verification<>'needs_review' AND NOT EXISTS (SELECT 1 FROM promotion_archives a WHERE a.promotion_id=p.id) ORDER BY p.id`).all()
  .map(row => ({ ref: 'zl:' + row.id + ':v' + row.version, external_id: 'zl:' + row.id, version: row.version, hotel_ref: propertyRef(row.property_key),
    title: row.title, promo_type: row.promo_type, booking_to: row.booking_end, discount_percent: JSON.parse(row.conditions).discount_percent,
    status: row.status, sources: [{ excerpt: row.title }] }));
const olderTool = promotions => options => {
  const client = createDimoClient({ ...options, retryDelayMs: 5 });
  return { ...client, pushSync: (payload, extra) => {
    assert.deepEqual(payload.promotions, [], 'the tool itself sends no structured offer');
    return client.pushSync({ ...payload, promotions }, extra);
  } };
};

function createFakeDimoServer(initial = {}) {
  const state = {
    disabled: false,
    failNext500: 0,
    failNext429: 0,
    pushDelayMs: 0,
    daysLeft: initial.daysLeft ?? 5,
    hotels: new Map([
      // DIMO lists these under names the tool's own name check does not match, so DIMO's questions are what gets tested.
      ['214', { hotel_id: '214', name: 'Lotus Resort Phú Quốc', province_city: 'Phú Quốc', star_rating: 5, phone: null, rowversion: 7 }],
      ['310', { hotel_id: '310', name: 'Ocean Blue Đà Nẵng Hotel', province_city: 'Đà Nẵng', star_rating: 4, phone: '0000 000 0001', rowversion: 3 }],
    ]),
    existingContractHashes: new Set(initial.existingContractHashes ?? []),
    runs: new Map(),
    pending: new Map(),
    uploads: new Map(),
    promotions: new Map(),
    staleOnce: new Set(initial.staleOnce ?? []),
    uploadResultByRef: new Map(Object.entries(initial.uploadResultByRef ?? {})),
    requests: [],
    pushCount: 0,
    uploadCount: 0,
  };

  const keys = new Map([
    [validApiKey, {
      key_id: 'zlk_3f9a1c0d7e2b4a65',
      name: 'zl-dimo – máy test',
      owner: { id: 2, name: 'Nguyễn Văn A', role: 'MANAGER' },
      scopes: ['hotels:read', 'hotels:create', 'hotels:overwrite', 'promotions:write', 'promotions:overwrite', 'contracts:write', 'contracts:overwrite'],
      scope_labels: {
        'hotels:read': 'Đọc khách sạn',
        'hotels:create': 'Tạo khách sạn mới',
        'hotels:overwrite': 'Ghi đè khách sạn',
        'promotions:write': 'Đẩy ưu đãi',
        'promotions:overwrite': 'Ghi đè ưu đãi',
        'contracts:write': 'Đẩy hợp đồng',
        'contracts:overwrite': 'Thay hợp đồng',
      },
    }],
    [limitedApiKey, {
      key_id: 'zlk_aaaa1111bbbb2222',
      name: 'zl-dimo – chỉ đọc và đẩy mới',
      owner: { id: 3, name: 'Trần Thị B', role: 'MANAGER' },
      scopes: ['hotels:read', 'hotels:create', 'promotions:write'],
      scope_labels: {
        'hotels:read': 'Đọc khách sạn',
        'hotels:create': 'Tạo khách sạn mới',
        'promotions:write': 'Đẩy ưu đãi',
      },
    }],
  ]);

  let seq = 1;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });

    const reply = (status, data, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(data));
    };
    const err = (status, code, message, extra = {}) => reply(status, { detail: { error: code, message, ...extra } });

    if (state.disabled) return err(503, 'INTEGRATIONS_DISABLED', 'DIMO đang tạm tắt kết nối công cụ cục bộ.');
    if (state.failNext500 > 0) { state.failNext500--; return err(502, 'BAD_GATEWAY', 'Máy chủ DIMO tạm bận.'); }
    if (state.failNext429 > 0) { state.failNext429--; return reply(429, { detail: { error: 'RATE_LIMITED', message: 'Quá giới hạn tốc độ.' } }, { 'Retry-After': '1' }); }

    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('DimoKey ')) return err(401, 'KEY_INVALID', 'Thiếu hoặc sai định dạng header DimoKey.');
    const token = auth.slice('DimoKey '.length);
    if (token === expiredApiKey) return err(401, 'KEY_EXPIRED', 'Khóa API đã hết hạn.');
    const keyInfo = keys.get(token);
    if (!keyInfo) return err(401, 'KEY_INVALID', 'Khóa API không hợp lệ.');

    const base = '/api/integrations/v1';
    if (!url.pathname.startsWith(base)) return err(404, 'NOT_FOUND', 'Không tìm thấy endpoint.');
    const path = url.pathname.slice(base.length);

    if (req.method === 'GET' && path === '/me') {
      return reply(200, {
        ...keyInfo,
        expires_at: new Date(Date.now() + state.daysLeft * 86_400_000).toISOString(),
        days_left: state.daysLeft,
      });
    }

    if (req.method === 'GET' && path === '/hotels') {
      const q = fold(url.searchParams.get('search') ?? '');
      const items = [...state.hotels.values()].filter(h => !q || fold(h.name).includes(q) || fold(h.province_city ?? '').includes(q));
      return reply(200, { items, total: items.length, page: 1, per_page: 20 });
    }

    if (req.method === 'POST' && path === '/sync/push') {
      if (state.pushDelayMs > 0) await new Promise(r => setTimeout(r, state.pushDelayMs));
      state.pushCount++;
      const body = JSON.parse(raw.toString('utf8'));
      const runKey = body.client_run_id;
      const run = state.runs.get(runKey) ?? { run_id: 'run_' + (seq++), counts: {}, items: [] };
      const bump = (kind, result) => {
        const k = kind + 's_' + result.toLowerCase();
        run.counts[k] = (run.counts[k] ?? 0) + 1;
      };
      const items = [];
      const hotelStatusByRef = new Map();

      for (const h of body.hotels ?? []) {
        if (fold(h.name).includes('hoa sen') && !h.dimo_hotel_id) {
          const existing = state.hotels.get('214');
          const pendingId = 'pd_hotel_' + (seq++);
          const actions = [...(keyInfo.scopes.includes('hotels:overwrite') ? ['OVERWRITE'] : []), 'LINK', 'SKIP'];
          const pd = {
            pending_id: pendingId, kind: 'hotel', ref: h.ref, hotel_ref: h.ref, reason: 'DUPLICATE',
            incoming: h, actions,
            message: 'Khách sạn này đã có trên DIMO. Ghi đè thông tin?',
            seen_rowversion: existing.rowversion,
            dimo: existing,
            diff: [
              { field: 'star_rating', label: 'Hạng sao', dimo: '5★', incoming: (h.star_rating ?? '—') + '★' },
              { field: 'phone', label: 'Điện thoại', dimo: existing.phone, incoming: h.phone ?? null },
            ],
            waiting_items: (body.promotions ?? []).filter(p => p.hotel_ref === h.ref).length +
              (body.contracts ?? []).filter(c => c.hotel_ref === h.ref).length,
            updated_at: new Date().toISOString(),
          };
          if (!body.dry_run) state.pending.set(pendingId, pd);
          const item = { ref: h.ref, kind: 'hotel', result: 'PENDING', pending_id: pendingId, message: 'Khách sạn trùng trên DIMO, đang chờ xác nhận.' };
          items.push(item); bump('hotel', 'PENDING'); hotelStatusByRef.set(h.ref, { status: 'PENDING', pendingId });
        } else if (fold(h.name).includes('bien xanh') && !h.dimo_hotel_id) {
          const pendingId = 'pd_amb_' + (seq++);
          const actions = ['SELECT_HOTEL', ...(keyInfo.scopes.includes('hotels:create') ? ['CREATE'] : []), 'SKIP'];
          const pd = {
            pending_id: pendingId, kind: 'hotel', ref: h.ref, hotel_ref: h.ref, reason: 'AMBIGUOUS',
            incoming: h, actions,
            message: 'Tìm thấy khách sạn gần giống trên DIMO. Chọn khách sạn hay tạo mới?',
            seen_rowversion: 1,
            candidates: [state.hotels.get('310')],
            waiting_items: 0,
            updated_at: new Date().toISOString(),
          };
          if (!body.dry_run) state.pending.set(pendingId, pd);
          items.push({ ref: h.ref, kind: 'hotel', result: 'PENDING', pending_id: pendingId, message: 'Có thể trùng khách sạn trên DIMO.' });
          bump('hotel', 'PENDING'); hotelStatusByRef.set(h.ref, { status: 'PENDING', pendingId });
        } else {
          const dimoId = h.dimo_hotel_id || String(500 + seq++);
          if (!body.dry_run) state.hotels.set(dimoId, { hotel_id: dimoId, name: h.name, province_city: h.province_city ?? null, star_rating: h.star_rating ?? null, rowversion: 1 });
          const resType = h.dimo_hotel_id ? 'LINKED' : 'CREATED';
          items.push({ ref: h.ref, kind: 'hotel', result: resType, dimo_id: dimoId, message: resType === 'LINKED' ? 'Đã liên kết khách sạn.' : 'Đã tạo khách sạn mới.' });
          bump('hotel', resType); hotelStatusByRef.set(h.ref, { status: resType, dimoId });
        }
      }

      for (const p of body.promotions ?? []) {
        const hState = hotelStatusByRef.get(p.hotel_ref);
        if (!p.sources?.length) {
          items.push({ ref: p.ref, kind: 'promotion', result: 'INVALID', error_code: 'NO_SOURCE', message: 'Ưu đãi chưa có nguồn bằng chứng' });
          bump('promotion', 'INVALID');
          continue;
        }
        if (p.status === 'expired' || (p.booking_to && p.booking_to < '2026-11-30')) {
          items.push({ ref: p.ref, kind: 'promotion', result: 'SKIPPED_EXPIRED_INCOMING', message: 'Ưu đãi đã hết hạn, DIMO không ghi.' });
          bump('promotion', 'SKIPPED_EXPIRED_INCOMING');
          continue;
        }
        if (hState?.status === 'PENDING') {
          const pendingId = 'pd_wait_' + (seq++);
          if (!body.dry_run) {
            state.pending.set(pendingId, {
              pending_id: pendingId, kind: 'promotion', ref: p.ref, hotel_ref: p.hotel_ref, reason: 'WAIT_FOR_HOTEL',
              incoming: p, actions: [], message: 'Đang chờ xác nhận khách sạn trước khi xử lý ưu đãi.',
              seen_rowversion: 1, updated_at: new Date().toISOString(),
            });
          }
          items.push({ ref: p.ref, kind: 'promotion', result: 'PENDING', pending_id: pendingId, message: 'Đang chờ xác nhận khách sạn.' });
          bump('promotion', 'PENDING');
          continue;
        }
        if (/thay het han/i.test(p.title ?? '')) {
          const dimoId = 'prm_' + (seq++);
          const finalType = p.discount_percent ? 'PERCENT_OFF' : (p.promo_type || 'SPECIAL_RATE');
          const typeNote = p.promo_type && p.promo_type !== finalType
            ? 'Đã đổi loại từ "Giá phòng ưu đãi" sang "Giảm theo %" vì có mức giảm theo %.' : null;
          if (!body.dry_run) {
            state.promotions.set(p.external_id, {
              dimo_id: dimoId, external_id: p.external_id, external_version: p.version, namespace: body.namespace,
              hotel_id: hState?.dimoId ?? '501', review_status: 'APPROVED', review_label: 'Đã duyệt',
              state: 'ACTIVE', state_label: 'Đang áp dụng', superseded_by: null, promo_type: finalType,
            });
          }
          items.push({ ref: p.ref, kind: 'promotion', result: 'REPLACED_EXPIRED', dimo_id: dimoId, promo_type: finalType,
            ...(typeNote ? { type_note: typeNote } : {}), message: 'Đã tự thay ưu đãi đã hết hạn trên DIMO.' });
          bump('promotion', 'REPLACED_EXPIRED');
          continue;
        }
        if (/trung hieu luc/i.test(p.title ?? '')) {
          const pendingId = 'pd_promo_' + (seq++);
          const actions = [...(keyInfo.scopes.includes('promotions:overwrite') ? ['OVERWRITE'] : []), 'SKIP'];
          if (!body.dry_run) {
            state.pending.set(pendingId, {
              pending_id: pendingId, kind: 'promotion', ref: p.ref, hotel_ref: p.hotel_ref, reason: 'ACTIVE_DUPLICATE',
              incoming: p, actions, message: 'Ưu đãi này trùng với bản còn hiệu lực trên DIMO. Ghi đè?',
              seen_rowversion: 4,
              dimo: { title: p.title, promo_type: 'SPECIAL_RATE', booking_from: '2026-12-01', booking_to: '2026-12-31',
                stay_from: '2027-01-01', stay_to: '2027-03-31', lowest_price: 2100000, currency: 'VND', review_label: 'Đã duyệt' },
              updated_at: new Date().toISOString(),
            });
          }
          items.push({ ref: p.ref, kind: 'promotion', result: 'PENDING', pending_id: pendingId, message: 'Trùng ưu đãi còn hiệu lực trên DIMO.' });
          bump('promotion', 'PENDING');
          continue;
        }
        const existingPromo = state.promotions.get(p.external_id);
        if (existingPromo && existingPromo.external_version === p.version) {
          items.push({ ref: p.ref, kind: 'promotion', result: 'UNCHANGED', dimo_id: existingPromo.dimo_id, promo_type: existingPromo.promo_type,
            message: 'DIMO đã có đúng phiên bản ưu đãi này.' });
          bump('promotion', 'UNCHANGED');
          continue;
        }
        const dimoId = existingPromo?.dimo_id ?? ('prm_' + (seq++));
        const finalType = p.discount_percent ? 'PERCENT_OFF' : (p.promo_type || 'SPECIAL_RATE');
        const typeNote = p.promo_type && p.promo_type !== finalType
          ? 'Đã đổi loại từ "' + p.promo_type + '" sang "' + finalType + '".' : null;
        if (!body.dry_run) {
          state.promotions.set(p.external_id, {
            dimo_id: dimoId, external_id: p.external_id, external_version: p.version, namespace: body.namespace,
            hotel_id: hState?.dimoId ?? '501', review_status: 'CANDIDATE', review_label: 'Chờ duyệt',
            state: 'ACTIVE', state_label: 'Đang áp dụng', superseded_by: null, promo_type: finalType,
          });
        }
        items.push({ ref: p.ref, kind: 'promotion', result: 'CREATED', dimo_id: dimoId, promo_type: finalType,
          ...(typeNote ? { type_note: typeNote } : {}), message: 'Đã tạo ưu đãi mới ở trạng thái Chờ duyệt.' });
        bump('promotion', 'CREATED');
      }

      for (const c of body.contracts ?? []) {
        if (!keyInfo.scopes.includes('contracts:write')) {
          items.push({ ref: c.ref, kind: 'contract', result: 'INVALID', error_code: 'SCOPE_DENIED', message: 'Khóa API không có quyền Đẩy hợp đồng.' });
          bump('contract', 'INVALID');
          continue;
        }
        if (state.existingContractHashes.has(c.sha256)) {
          items.push({ ref: c.ref, kind: 'contract', result: 'UNCHANGED', dimo_id: hotelStatusByRef.get(c.hotel_ref)?.dimoId ?? '214',
            scan_status: 'CLEAN', message: 'DIMO đã có tệp này, đã gắn vào khách sạn.' });
          bump('contract', 'UNCHANGED');
          continue;
        }
        const uploadId = body.dry_run ? null : ('upl_' + (seq++));
        if (!body.dry_run) {
          state.uploads.set(uploadId, { upload_id: uploadId, contract: c, completedResult: null });
        }
        items.push({
          ref: c.ref, kind: 'contract', result: 'UPLOAD_NEEDED',
          ...(uploadId ? { upload_id: uploadId } : {}),
          message: 'Cần gửi tệp hợp đồng gốc lên DIMO.',
        });
        bump('contract', 'UPLOAD_NEEDED');
      }

      if (!body.dry_run) {
        run.items.push(...items);
        state.runs.set(runKey, run);
      }
      return reply(200, {
        run_id: body.dry_run ? null : run.run_id,
        dry_run: Boolean(body.dry_run),
        finished_at: new Date().toISOString(),
        counts: { ...run.counts },
        items,
        pending: [...state.pending.values()],
      });
    }

    if (req.method === 'GET' && path.startsWith('/sync/runs/')) {
      const targetId = decodeURIComponent(path.slice('/sync/runs/'.length));
      const found = [...state.runs.values()].find(r => r.run_id === targetId);
      if (!found) return err(404, 'RUN_NOT_FOUND', 'Không tìm thấy lượt đẩy.');
      return reply(200, found);
    }

    if (req.method === 'GET' && path === '/sync/pending') {
      return reply(200, { items: [...state.pending.values()] });
    }

    const decideOne = (pendingId, payload) => {
      const pd = state.pending.get(pendingId);
      if (!pd) return { error: { status: 404, code: 'PENDING_NOT_FOUND', message: 'Mục chờ không tồn tại hoặc đã xử lý.' } };
      if (!pd.actions.includes(payload.action)) return { error: { status: 403, code: 'SCOPE_DENIED', message: 'Thao tác không nằm trong quyền cho phép.' } };
      if (state.staleOnce.has(pendingId)) {
        state.staleOnce.delete(pendingId);
        pd.seen_rowversion = (pd.seen_rowversion ?? 1) + 1;
        pd.message = 'Bản trên DIMO vừa được cập nhật mới hơn. Hãy xem lại rồi xác nhận.';
        return { error: { status: 409, code: 'STALE', message: 'Dữ liệu trên DIMO đã thay đổi.', pending: pd } };
      }
      state.pending.delete(pendingId);
      const results = [];
      if (payload.action === 'SKIP') {
        results.push({ ref: pd.ref, kind: pd.kind, result: 'SKIPPED', message: 'Đã bỏ qua mục này.' });
        return { results };
      }
      if (pd.kind === 'hotel') {
        const chosenId = payload.action === 'SELECT_HOTEL' ? payload.dimo_hotel_id
          : payload.action === 'CREATE' ? String(600 + seq++) : (pd.dimo?.hotel_id ?? '214');
        const resKind = payload.action === 'OVERWRITE' ? 'OVERWRITTEN'
          : payload.action === 'CREATE' ? 'CREATED' : 'LINKED';
        results.push({ ref: pd.ref, kind: 'hotel', result: resKind, dimo_id: chosenId,
          message: resKind === 'OVERWRITTEN' ? 'Đã ghi đè thông tin khách sạn trên DIMO.' : 'Đã liên kết khách sạn trên DIMO.' });
        // Resolve waiting items for this hotel_ref.
        for (const [wid, waiting] of [...state.pending.entries()]) {
          if (waiting.hotel_ref === pd.hotel_ref && waiting.reason === 'WAIT_FOR_HOTEL') {
            state.pending.delete(wid);
            const dimoId = 'prm_' + (seq++);
            state.promotions.set(waiting.incoming.external_id, {
              dimo_id: dimoId, external_id: waiting.incoming.external_id, external_version: waiting.incoming.version,
              namespace: 'ns', hotel_id: chosenId, review_status: 'CANDIDATE', review_label: 'Chờ duyệt',
              state: 'ACTIVE', state_label: 'Đang áp dụng', superseded_by: null, promo_type: waiting.incoming.promo_type || 'SPECIAL_RATE',
            });
            results.push({ ref: waiting.ref, kind: 'promotion', result: 'CREATED', dimo_id: dimoId,
              message: 'Đã tạo ưu đãi kèm theo sau khi liên kết khách sạn.' });
          }
        }
        return { results };
      }
      if (pd.kind === 'promotion') {
        const dimoId = 'prm_' + (seq++);
        state.promotions.set(pd.incoming.external_id, {
          dimo_id: dimoId, external_id: pd.incoming.external_id, external_version: pd.incoming.version,
          namespace: 'ns', hotel_id: '501', review_status: 'CANDIDATE', review_label: 'Chờ duyệt',
          state: 'ACTIVE', state_label: 'Đang áp dụng', superseded_by: null, promo_type: pd.incoming.promo_type || 'SPECIAL_RATE',
        });
        results.push({ ref: pd.ref, kind: 'promotion', result: 'REPLACED', dimo_id: dimoId, message: 'Đã thay ưu đãi trên DIMO.' });
        return { results };
      }
      results.push({ ref: pd.ref, kind: 'contract', result: payload.action === 'REPLACE' ? 'REPLACED' : 'LINKED',
        dimo_id: pd.hotel?.hotel_id ?? '214', scan_status: 'CLEAN', message: 'Đã gắn hợp đồng vào khách sạn trên DIMO.' });
      return { results };
    };

    if (req.method === 'POST' && path.startsWith('/sync/pending/') && path.endsWith('/decision')) {
      const pendingId = decodeURIComponent(path.slice('/sync/pending/'.length, -'/decision'.length));
      const payload = JSON.parse(raw.toString('utf8'));
      const out = decideOne(pendingId, payload);
      if (out.error) return err(out.error.status, out.error.code, out.error.message, out.error.pending ? { pending: out.error.pending } : {});
      return reply(200, { results: out.results });
    }

    if (req.method === 'POST' && path === '/sync/pending/decisions') {
      const payload = JSON.parse(raw.toString('utf8'));
      const out = [];
      for (const item of payload.decisions ?? []) {
        const resItem = decideOne(item.pending_id, item);
        if (resItem.error) {
          out.push({ pending_id: item.pending_id, error: { error: resItem.error.code, message: resItem.error.message, ...(resItem.error.pending ? { pending: resItem.error.pending } : {}) } });
        } else {
          out.push({ pending_id: item.pending_id, results: resItem.results });
        }
      }
      return reply(200, { items: out });
    }

    if (req.method === 'PUT' && path.startsWith('/sync/contracts/')) {
      state.uploadCount++;
      const uploadId = decodeURIComponent(path.slice('/sync/contracts/'.length));
      const slot = state.uploads.get(uploadId);
      if (!slot) return err(404, 'UPLOAD_NOT_FOUND', 'Không tìm thấy lượt gửi tệp hợp đồng.');
      if (slot.completedResult) return reply(200, { result: slot.completedResult });
      const actualHash = sha256(raw);
      if (raw.length !== slot.contract.size_bytes || actualHash !== slot.contract.sha256) {
        return err(422, 'CHECKSUM_MISMATCH', 'Tệp gửi lên không khớp SHA-256 đã khai báo.');
      }
      state.existingContractHashes.add(actualHash);
      const override = state.uploadResultByRef.get(slot.contract.ref);
      if (override === 'PENDING_NAME') {
        const pendingId = 'pd_contract_' + (seq++);
        state.pending.set(pendingId, {
          pending_id: pendingId, kind: 'contract', ref: slot.contract.ref, hotel_ref: slot.contract.hotel_ref,
          reason: 'CONTRACT_NAME_NOT_FOUND', incoming: slot.contract, actions: ['CONFIRM', 'SKIP'],
          message: 'Không thấy tên khách sạn trong hợp đồng. Xác nhận đúng khách sạn này?',
          seen_rowversion: 1, hotel: { hotel_id: '214', name: 'Hoa Sen Resort Phú Quốc' },
          existing_contracts: [{ filename: 'HD-2026.pdf', valid_from: '2026-01-01', valid_to: '2026-12-31', status: 'ACTIVE' }],
          updated_at: new Date().toISOString(),
        });
        const result = { ref: slot.contract.ref, kind: 'contract', result: 'PENDING', pending_id: pendingId,
          scan_status: 'NOT_SCANNED', message: 'Hợp đồng cần xác nhận đúng khách sạn.' };
        slot.completedResult = result;
        return reply(200, { result });
      }
      const result = { ref: slot.contract.ref, kind: 'contract', result: 'LINKED', dimo_id: '214',
        scan_status: 'CLEAN', message: 'Đã gắn hợp đồng vào khách sạn trên DIMO.' };
      slot.completedResult = result;
      return reply(200, { result });
    }

    if (req.method === 'GET' && path === '/promotions') {
      return reply(200, {
        items: [...state.promotions.values()],
        server_time: new Date().toISOString(),
      });
    }

    return err(404, 'NOT_FOUND', 'Không tìm thấy đường dẫn.');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const baseUrl = 'http://127.0.0.1:' + server.address().port + '/api/integrations/v1';
      resolve({
        baseUrl,
        state,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

function makeMemorySecretStore() {
  let stored = null;
  return {
    async save(key) { stored = key; return { keyId: parseDimoApiKey(key)?.keyId }; },
    async read() { return stored; },
    async remove() { stored = null; },
    async has() { return Boolean(stored); },
  };
}

test('L2 API key stays outside SQLite, backups, logs and MCP env, and works with Windows DPAPI and macOS Keychain commands', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-secret-'));
  const dataDir = join(root, 'data');
  const secretDir = join(root, 'secrets');
  const backupRestoreDir = join(root, 'restored');
  const dirs = paths('mock', dataDir);
  let db = openStore(dirs);
  let client;
  t.after(async () => {
    try { await client?.close(); }
    finally {
      try { db?.close(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
    }
  });

  // Real Windows DPAPI roundtrip (strictly outside dirs.root) when running on Windows.
  if (process.platform === 'win32') {
    const winStore = createDimoSecretStore(dirs, { secretDir });
    assert.equal(await winStore.has(), false);
    assert.equal(await winStore.read(), null);
    const saved = await winStore.save(validApiKey);
    assert.equal(saved.keyId, 'zlk_3f9a1c0d7e2b4a65');
    assert.equal(await winStore.has(), true);
    assert.equal(await winStore.read(), validApiKey);
    // Stored DPAPI file must be outside dirs.root and NOT contain plaintext secret.
    assert.equal(winStore.path.startsWith(dirs.root), false);
    const rawDpapi = readFileSync(winStore.path, 'utf8');
    assert.equal(rawDpapi.includes('secret_test_token_99887766'), false);
    await winStore.remove();
    assert.equal(await winStore.has(), false);
  }

  // macOS Keychain command shape (secret passed via stdin to `security -i`, never argv).
  const macCalls = [];
  const macStore = createDimoSecretStore(dirs, {
    platform: 'darwin',
    run: async (cmd, args, stdin) => {
      macCalls.push({ cmd, args, stdin });
      if (args.includes('find-generic-password')) return { code: 0, stdout: validApiKey + '\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await macStore.save(validApiKey);
  assert.equal(macCalls[0].cmd, '/usr/bin/security');
  assert.deepEqual(macCalls[0].args, ['-i']);
  assert.match(macCalls[0].stdin, /add-generic-password -U -s "com\.dimo\.zalo-intelligence\.api-key"/u);
  assert.equal(macCalls[0].args.join(' ').includes(validApiKey), false);
  assert.equal(await macStore.read(), validApiKey);
  await macStore.remove();
  assert.ok(macCalls.at(-1).args.includes('delete-generic-password'));

  // Connect to fake DIMO server, then verify SQLite, backup, restore and MCP never see the secret.
  const fake = await createFakeDimoServer();
  t.after(() => fake.close());
  const store = process.platform === 'win32' ? createDimoSecretStore(dirs, { secretDir }) : makeMemorySecretStore();
  await connectDimo(db, store, { baseUrl: fake.baseUrl, apiKey: validApiKey });

  // Checkpoint WAL and verify SQLite files never contain the secret part (only public key_id).
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const sqliteText = readFileSync(dirs.db).toString('latin1') +
    (existsSync(dirs.db + '-wal') ? readFileSync(dirs.db + '-wal').toString('latin1') : '');
  assert.equal(sqliteText.includes('secret_test_token_99887766'), false);
  assert.equal(sqliteText.includes('zlk_3f9a1c0d7e2b4a65'), true);

  // Backup must not contain the secret, and restored store resets dimo_connection.
  const backupDir = await createBackup(db, dirs);
  const backupFiles = readdirSync(backupDir);
  for (const name of backupFiles) {
    const full = join(backupDir, name);
    if (name === 'dimo.sqlite' || name === 'manifest.json') {
      assert.equal(readFileSync(full).toString('latin1').includes('secret_test_token_99887766'), false);
    }
  }
  const restoredDirs = paths('mock', backupRestoreDir);
  restoreBackup(backupDir, restoredDirs);
  const restoredDb = openStore(restoredDirs);
  try {
    const conn = await getDimoConnection(restoredDb, makeMemorySecretStore());
    assert.equal(conn.connected, false);
  } finally { restoredDb.close(); }

  // MCP stdio server works without ever receiving the DIMO secret.
  db.close();
  db = null;
  client = new Client({ name: 'DIMO secret isolation test', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(project, 'src', 'cli.mjs'), 'mcp', '--data-dir', dataDir],
    stderr: 'pipe',
  });
  await client.connect(transport);
  const status = JSON.parse((await client.callTool({ name: 'get_system_status', arguments: {} })).content[0].text);
  assert.equal(JSON.stringify(status).includes('secret_test_token_99887766'), false);
});

test('L2-L3 client retries 5xx/429, never retries 4xx/INTEGRATIONS_DISABLED, masks foreign phones and chunks large pushes', async t => {
  const fake = await createFakeDimoServer();
  t.after(() => fake.close());

  assert.equal(normalizeDimoBaseUrl('https://chat.dimotravel.vn'), 'https://chat.dimotravel.vn/api/integrations/v1');
  assert.throws(() => normalizeDimoBaseUrl('http://example.com'), /DIMO_URL_HTTPS_REQUIRED/u);

  const client = createDimoClient({ baseUrl: fake.baseUrl, apiKey: validApiKey, retryDelayMs: 10 });
  // Recover after 502 then 429.
  fake.state.failNext500 = 1;
  fake.state.failNext429 = 1;
  const me = await client.getMe();
  assert.equal(me.key_id, 'zlk_3f9a1c0d7e2b4a65');
  assert.equal(fake.state.requests.filter(r => r.path.endsWith('/me')).length, 3);
  assert.equal(fake.state.requests[0].auth, 'DimoKey ' + validApiKey);

  // Never retries 401 expired key.
  const expiredClient = createDimoClient({ baseUrl: fake.baseUrl, apiKey: expiredApiKey, retryDelayMs: 10 });
  const before = fake.state.requests.length;
  await assert.rejects(() => expiredClient.getMe(), err => err instanceof DimoApiError && err.code === 'KEY_EXPIRED' && err.dimoMessage === 'Khóa API đã hết hạn.');
  assert.equal(fake.state.requests.length - before, 1);

  // Never retries 503 INTEGRATIONS_DISABLED.
  fake.state.disabled = true;
  const beforeDisabled = fake.state.requests.length;
  await assert.rejects(() => client.getMe(), err => err instanceof DimoApiError && err.code === 'INTEGRATIONS_DISABLED');
  assert.equal(fake.state.requests.length - beforeDisabled, 1);
  fake.state.disabled = false;

  // Phone masking keeps hotel phone, prices and dates intact, masks other phones.
  const masked = maskForeignPhones('Liên hệ sale 0000 000 002 hoặc lễ tân 0000 000 0003. Giá 1.850.000 VND ngày 01/12/2026.', '0000-000-0003');
  assert.equal(masked.includes('0000 000 002'), false);
  assert.equal(masked.includes('[SĐT đã ẩn]'), true);
  assert.equal(masked.includes('0000 000 0003'), true);
  assert.equal(masked.includes('1.850.000 VND'), true);
  assert.equal(masked.includes('01/12/2026'), true);

  // Batching splits >300 hotels while keeping client_run_id shared and every chunk's hotel_ref self-contained.
  const manyHotels = Array.from({ length: 305 }, (_, i) => ({ ref: 'prop:h-' + i, name: 'Hotel ' + i }));
  const contracts = [0, 304].map(n => ({ ref: 'file:' + n, hotel_ref: 'prop:h-' + n, filename: n + '.pdf', sha256: String(n % 10).repeat(64), size_bytes: 10 }));
  const chunks = buildPushChunks({ client_run_id: 'run-chunk-1', namespace: 'ns-uuid', dry_run: false, hotels: manyHotels, contracts });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].client_run_id, 'run-chunk-1');
  assert.equal(chunks[1].client_run_id, 'run-chunk-1');
  for (const chunk of chunks) {
    assert.ok(chunk.hotels.length <= 300);
    const refs = new Set(chunk.hotels.map(h => h.ref));
    for (const c of chunk.contracts) assert.ok(refs.has(c.hotel_ref));
    assert.deepEqual(chunk.promotions, []);
  }
});

test('L3-L4b sync handles every DIMO outcome, contracts upload/dedupe/checksum/retry, STALE, resume and holds back unfinished local items', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-sync-full-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  const fake = await createFakeDimoServer({ staleOnce: ['pd_hotel_1'], uploadResultByRef: {} });
  t.after(async () => {
    await fake.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const secretStore = makeMemorySecretStore();
  await connectDimo(db, secretStore, { baseUrl: fake.baseUrl, apiKey: validApiKey });
  const ns1 = dimoNamespace(db);
  assert.equal(dimoNamespace(db), ns1);

  addGroup(db, { id: 'g1', name: 'Nhóm đối tác Hoa Sen', supplier: 'Nhà cung cấp A' });
  const group = db.prepare("SELECT * FROM groups WHERE id='g1'").get();
  const nextDate = days => localDate(new Date(Date.now() + days * 86400000));
  const mTexts = [
    ['m1', 'Hoa Sen Resort Phú Quốc khuyến mãi Deluxe 1.800.000 VND/phòng/đêm, gọi sale 0000 000 004.', [
      { kind: 'document', name: 'HopDong-HoaSen-2027.pdf', mime: 'application/pdf', bytes: samplePdfBytes },
      { kind: 'document', name: 'HopDong-Cu.doc', mime: 'application/msword', bytes: sampleDocBytes },
    ]],
    ['m2', 'Khách sạn Bờ Sông ưu đãi giảm 15% giá phòng thay het han, đặt trước 31/12/2026.', [
      { kind: 'document', name: 'HD-BoSong-2027.pdf', mime: 'application/pdf', bytes: samplePdf2Bytes },
    ]],
    ['m3', 'Khách sạn Bờ Sông khuyến mãi trung hieu luc Superior 1.900.000 VND/phòng/đêm.', []],
    ['m4', 'Khách sạn Bờ Sông khuyến mãi cũ Superior 1.500.000 VND/phòng/đêm.', []],
    ['m5', 'Khách sạn Bờ Sông khuyến mãi cần duyệt Suite 2.500.000 VND/phòng/đêm.', []],
    ['m6', 'Khách sạn Bờ Sông khuyến mãi đã lưu trữ Suite 2.200.000 VND/phòng/đêm.', []],
  ];
  ingest(db, dirs, group, {
    checkpoint: { tail: 'm6' },
    events: mTexts.map(([sourceId, text, attachments]) => ({
      source: 'mock', accountId: 'synthetic', groupId: 'g1', sourceId, kind: attachments.length ? 'mixed' : 'text',
      sentAt: '2026-11-28T03:00:00.000Z', text, attachments,
    })),
  });
  const batch = claimBatch(db);
  const bySource = Object.fromEntries(batch.messages.map((m, i) => ['m' + (i + 1), m]));

  savePropertyFacts(db, {
    groupId: 'g1', name: 'Hoa Sen Resort Phú Quốc', province_city: 'Phú Quốc', phone: '0000 000 0003', star_rating: 4,
    sources: [{ message_id: bySource.m1.id, fields: ['name'], excerpt: 'Hoa Sen Resort Phú Quốc' }],
  });

  submitBatch(db, submissionSchema.parse({
    batch_id: batch.id,
    results: batch.messages.map(m => ({ message_id: m.id, disposition: 'relevant' })),
    promotions: [
      {
        fields: { property: 'Hoa Sen Resort Phú Quốc', location: 'Phú Quốc', title: 'Giá Deluxe Hoa Sen', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: nextDate(15),
          rates: [{ room: 'Deluxe', price: 1800000, currency: 'VND', unit: 'phòng/đêm', stay_start: nextDate(2), stay_end: nextDate(20) }] },
        sources: [{ message_id: bySource.m1.id, excerpt: mTexts[0][1] }],
      },
      {
        fields: { property: 'Khách sạn Bờ Sông', location: 'Huế', title: 'Ưu đãi thay het han', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: nextDate(20), conditions: { discount_percent: 15 } },
        sources: [{ message_id: bySource.m2.id, excerpt: mTexts[1][1] }],
      },
      {
        fields: { property: 'Khách sạn Bờ Sông', location: 'Huế', title: 'Ưu đãi trung hieu luc', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: nextDate(20),
          rates: [{ room: 'Superior', price: 1900000, currency: 'VND', unit: 'phòng/đêm', stay_start: nextDate(2), stay_end: nextDate(25) }] },
        sources: [{ message_id: bySource.m3.id, excerpt: mTexts[2][1] }],
      },
      {
        fields: { property: 'Khách sạn Bờ Sông', location: 'Huế', title: 'Ưu đãi hết hạn', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: '2026-11-10',
          rates: [{ room: 'Superior', price: 1500000, currency: 'VND', unit: 'phòng/đêm', stay_start: '2026-11-01', stay_end: '2026-11-10' }] },
        sources: [{ message_id: bySource.m4.id, excerpt: mTexts[3][1] }],
      },
      {
        fields: { property: 'Khách sạn Bờ Sông', location: 'Huế', title: 'Ưu đãi cần duyệt', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'needs_review', booking_end: nextDate(20),
          rates: [{ room: 'Suite', price: 2500000, currency: 'VND', unit: 'phòng/đêm', stay_start: nextDate(2), stay_end: nextDate(25) }] },
        sources: [{ message_id: bySource.m5.id, excerpt: mTexts[4][1] }],
      },
      {
        fields: { property: 'Khách sạn Bờ Sông', location: 'Huế', title: 'Ưu đãi đã lưu trữ', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: '2026-11-05',
          rates: [{ room: 'Suite', price: 2200000, currency: 'VND', unit: 'phòng/đêm', stay_start: '2026-11-01', stay_end: '2026-11-05' }] },
        sources: [{ message_id: bySource.m6.id, excerpt: mTexts[5][1] }],
      },
    ],
  }));
  completeBatch(db, batch.id);

  // Archive promo #6 locally so it must NOT be sent.
  const archivedPromo = db.prepare("SELECT id,version FROM promotions WHERE title='Ưu đãi đã lưu trữ'").get();
  archiveExpiredPromotion(db, archivedPromo.id, archivedPromo.version);

  // Record supplier update so HopDong-HoaSen-2027.pdf and HopDong-Cu.doc appear as AI suggestions!
  saveSupplierUpdate(db, dirs, {
    groupId: 'g1', sourceDate: '2026-11-28',
    classifications: [{ source: { messageId: bySource.m1.id }, categories: ['contract_announcement'] }],
    rateSheets: [], policies: [],
  });

  const hoaSenProp = db.prepare("SELECT * FROM properties WHERE name='Hoa Sen Resort Phú Quốc'").get();
  const boSongProp = db.prepare("SELECT * FROM properties WHERE name='Khách sạn Bờ Sông'").get();
  const suggestions = listPropertyContracts(db, dirs, hoaSenProp.id).suggested;
  assert.equal(suggestions.length, 2);
  const docSuggestion = suggestions.find(s => s.filename === 'HopDong-Cu.doc');
  assert.equal(docSuggestion.formatCheck.ok, false);
  assert.equal(docSuggestion.formatCheck.code, 'LEGACY_FORMAT_BLOCKED');

  // Confirm PDF contracts and also confirm .doc to verify early local warning blocks sending .doc!
  confirmPropertyContract(db, dirs, { propertyId: hoaSenProp.id, sourceKind: 'attachment', fileId: bySource.m1.attachments[0].id, confirmed: true });
  confirmPropertyContract(db, dirs, { propertyId: hoaSenProp.id, sourceKind: 'attachment', fileId: bySource.m1.attachments[1].id, confirmed: true });
  confirmPropertyContract(db, dirs, { propertyId: boSongProp.id, sourceKind: 'attachment', fileId: bySource.m2.attachments[0].id, confirmed: true });

  // Dry run first: writes nothing on DIMO, returns run_id: null, no uploads performed.
  const dry = await pushToDimo(db, dirs, secretStore, { dryRun: true });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.run_id, null);
  assert.equal(fake.state.uploadCount, 0);
  assert.equal(dry.localWarnings.some(w => w.code === 'LEGACY_FORMAT_BLOCKED'), true);
  // Offers go to DIMO only word for word through offer-posts: the six stored structured ones are not in the push.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM promotions').get().n, 6);
  assert.equal(dry.items.filter(i => i.kind === 'promotion').length, 0);
  assert.ok(dry.items.some(i => i.kind === 'hotel') && dry.items.some(i => i.kind === 'contract'), 'hotels and contracts still go');

  // Real push: uploads both PDFs once, saves results, pulls APPROVED status + type_note.
  const pushed = await pushToDimo(db, dirs, secretStore, { clientFactory: olderTool(storedPromotions(db)) });
  assert.ok(pushed.run_id);
  assert.equal(fake.state.uploadCount, 2);
  assert.equal(pushed.uploads.every(u => u.ok && u.result.result === 'LINKED'), true);
  assert.equal(pushed.items.find(i => i.result === 'REPLACED_EXPIRED')?.promo_type, 'PERCENT_OFF');
  assert.ok(pushed.items.find(i => i.result === 'REPLACED_EXPIRED')?.type_note);

  // Pushing again does NOT re-upload the already-existing PDFs (DIMO returns UNCHANGED).
  const uploadCountBefore = fake.state.uploadCount;
  const second = await pushToDimo(db, dirs, secretStore);
  assert.equal(fake.state.uploadCount, uploadCountBefore);
  assert.ok(second.items.some(i => i.kind === 'contract' && i.result === 'UNCHANGED'));

  // Test GET /sync/runs/{run_id} resume (dashboard shutdown mid-run).
  setSetting(db, 'dimo_active_run_id', pushed.run_id);
  const resumed = await resumeDimoRun(db, secretStore);
  assert.equal(resumed.run_id, pushed.run_id);

  // Test 409 STALE on first decision -> returns stale without auto-retry -> second click succeeds and resolves waiting promo!
  const pendingList = await fetchDimoPending(db, secretStore);
  const hotelPd = pendingList.items.find(item => item.kind === 'hotel' && item.reason === 'DUPLICATE');
  fake.state.staleOnce.add(hotelPd.pending_id);
  const staleRes = await decideDimoPending(db, dirs, secretStore, hotelPd.pending_id, { action: 'OVERWRITE', seen_rowversion: hotelPd.seen_rowversion });
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.pending.seen_rowversion, hotelPd.seen_rowversion + 1);

  const okRes = await decideDimoPending(db, dirs, secretStore, hotelPd.pending_id, { action: 'OVERWRITE', seen_rowversion: staleRes.pending.seen_rowversion });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.results.some(r => r.kind === 'hotel' && r.result === 'OVERWRITTEN'), true);
  assert.equal(okRes.results.some(r => r.kind === 'promotion' && r.result === 'CREATED'), true);

  // Test batch decision on remaining pending promotion.
  const promoPd = okRes.pending.find(item => item.kind === 'promotion' && item.reason === 'ACTIVE_DUPLICATE');
  const batchRes = await decideDimoPendingBatch(db, dirs, secretStore, [{ pending_id: promoPd.pending_id, action: 'OVERWRITE', seen_rowversion: promoPd.seen_rowversion }]);
  assert.equal(batchRes.items[0].results[0].result, 'REPLACED');

  // Verify promotionDimoStatuses reflects APPROVED, CANDIDATE and SKIPPED_EXPIRED_INCOMING.
  await refreshDimoPromotions(db, secretStore);
  const statuses = promotionDimoStatuses(db);
  const replacedPromo = db.prepare("SELECT id FROM promotions WHERE title='Ưu đãi thay het han'").get();
  const expiredPromo = db.prepare("SELECT id FROM promotions WHERE title='Ưu đãi hết hạn'").get();
  assert.equal(statuses.get(replacedPromo.id)?.label, 'Đã duyệt');
  assert.equal(statuses.get(expiredPromo.id)?.label, 'DIMO không ghi');

  // Test CHECKSUM_MISMATCH when local blob altered, then restore blob and retry with SAME upload_id!
  const fake2 = await createFakeDimoServer();
  t.after(() => fake2.close());
  await connectDimo(db, secretStore, { baseUrl: fake2.baseUrl, apiKey: validApiKey });
  const blobFile = blobPath(dirs, sha256(samplePdfBytes));
  // First push fails upload because fake2 returns 500 during upload? No, test CHECKSUM_MISMATCH directly:
  // Push once while fake2 issues upload_id, fail network during upload, then retry with same upload_id!
  fake2.state.failNext500 = 0;
  // Tamper after push? Let's test validateContractFile catches altered blob AND keeps upload_id on retryable failure.
  const pushFailNet = await pushToDimo(db, dirs, secretStore, {
    clientFactory: opts => {
      const inner = createDimoClient({ ...opts, retryDelayMs: 5, maxAttempts: 1 });
      return {
        ...inner,
        uploadContract: async () => { throw new DimoApiError('DIMO_NETWORK_ERROR', { dimoMessage: 'Mất mạng giữa chừng.' }); },
      };
    },
  });
  assert.equal(pushFailNet.uploads[0].ok, false);
  const savedUpload = db.prepare("SELECT upload_id,ref FROM dimo_item_results WHERE kind='contract' AND upload_id IS NOT NULL").get();
  assert.ok(savedUpload.upload_id);
  // Corrupt blob -> retryContractUpload reports CHECKSUM_MISMATCH before sending!
  writeFileSync(blobFile, Buffer.from('corrupted'));
  try {
    await assert.rejects(() => retryContractUpload(db, dirs, secretStore, savedUpload.ref),
      err => err instanceof DimoApiError && err.code === 'CHECKSUM_MISMATCH');
  } finally {
    writeFileSync(blobFile, samplePdfBytes);
  }
  // Restore blob -> retry with SAME upload_id succeeds!
  const retried = await retryContractUpload(db, dirs, secretStore, savedUpload.ref);
  assert.equal(retried.result, 'LINKED');

  await disconnectDimo(db, secretStore);
  assert.equal((await getDimoConnection(db, secretStore)).connected, false);
});

test('L2-L4b full Chrome flow: connect key, expiring warning, contracts, push, pending decisions, STALE, scope-restricted buttons and DIMO column', {
  skip: process.env.DIMO_TEST_BROWSER !== '1',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-ui-sync-'));
  const dirs = paths('mock', root);
  let db = openStore(dirs);
  const fake = await createFakeDimoServer({
    daysLeft: 5,
    uploadResultByRef: { ['file:' + sha256(samplePdfBytes).slice(0, 8)]: 'PENDING_NAME' },
  });
  let dashboard, browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try { await dashboard?.close(); }
      finally {
        try { await fake.close(); }
        finally {
          try { db?.close(); }
          finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
        }
      }
    }
  });

  addGroup(db, { id: 'g1', name: 'Nhóm đối tác Hoa Sen', supplier: 'Hoa Sen Sales' });
  const group = db.prepare("SELECT * FROM groups WHERE id='g1'").get();
  const nextDate = days => localDate(new Date(Date.now() + days * 86400000));
  ingest(db, dirs, group, {
    checkpoint: { tail: 'm3' },
    events: [
      { source: 'mock', accountId: 'synthetic', groupId: 'g1', sourceId: 'm1', kind: 'mixed', sentAt: '2026-11-28T03:00:00.000Z',
        text: 'Hoa Sen Resort Phú Quốc khuyến mãi phòng Deluxe 1.800.000 VND/phòng/đêm.',
        attachments: [{ kind: 'document', name: 'HopDong-HoaSen.pdf', mime: 'application/pdf', bytes: samplePdfBytes }] },
      { source: 'mock', accountId: 'synthetic', groupId: 'g1', sourceId: 'm2', kind: 'text', sentAt: '2026-11-28T03:05:00.000Z',
        text: 'Biển Xanh Đà Nẵng ưu đãi giảm 10% giá phòng cuối tuần.', attachments: [] },
      { source: 'mock', accountId: 'synthetic', groupId: 'g1', sourceId: 'm3', kind: 'text', sentAt: '2026-11-28T03:10:00.000Z',
        text: 'Khách sạn Bờ Sông khuyến mãi thay het han giảm 15% giá phòng.', attachments: [] },
    ],
  });
  const batch = claimBatch(db);
  const [m1, m2, m3] = batch.messages;
  savePropertyFacts(db, {
    groupId: 'g1', name: 'Hoa Sen Resort Phú Quốc', province_city: 'Phú Quốc', phone: '0000 000 0005', star_rating: 4,
    sources: [{ message_id: m1.id, fields: ['name'], excerpt: 'Hoa Sen Resort Phú Quốc' }],
  });
  submitBatch(db, submissionSchema.parse({
    batch_id: batch.id,
    results: batch.messages.map(m => ({ message_id: m.id, disposition: 'relevant' })),
    promotions: [
      {
        fields: { property: 'Hoa Sen Resort Phú Quốc', location: 'Phú Quốc', title: 'Ưu đãi Hoa Sen', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: nextDate(15),
          rates: [{ room: 'Deluxe', price: 1800000, currency: 'VND', unit: 'phòng/đêm', stay_start: nextDate(2), stay_end: nextDate(20) }] },
        sources: [{ message_id: m1.id, excerpt: m1.body }],
      },
      {
        fields: { property: 'Biển Xanh Đà Nẵng', location: 'Đà Nẵng', title: 'Ưu đãi Biển Xanh', promo_type: 'PERCENT_OFF',
          status: 'active', verification: 'unverified', booking_end: nextDate(15), conditions: { discount_percent: 10 } },
        sources: [{ message_id: m2.id, excerpt: m2.body }],
      },
      {
        fields: { property: 'Khách sạn Bờ Sông', location: 'Huế', title: 'Ưu đãi thay het han', promo_type: 'SPECIAL_RATE',
          status: 'active', verification: 'unverified', booking_end: nextDate(15), conditions: { discount_percent: 15 } },
        sources: [{ message_id: m3.id, excerpt: m3.body }],
      },
    ],
  }));
  completeBatch(db, batch.id);
  saveSupplierUpdate(db, dirs, {
    groupId: 'g1', sourceDate: '2026-11-28',
    classifications: [{ source: { messageId: m1.id }, categories: ['contract_announcement'] }],
    rateSheets: [], policies: [],
  });
  skipAutoTours(db);
  // These mock hotels need eligible content before the first pending-card check.
  // The historical structured promotions below do not qualify a new hotel.
  for (const { property_id } of db.prepare('SELECT DISTINCT property_id FROM promotions WHERE property_id IS NOT NULL').all()) {
    withOffer(db, property_id);
  }
  const promotions = storedPromotions(db);
  db.close();
  db = null;

  const secretStore = makeMemorySecretStore();
  dashboard = await startDashboard(dirs, {
    dimoSecretStore: secretStore,
    dimoClientFactory: olderTool(promotions),
  });

  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(dashboard.url);

  // 1. Connect limited-scope key first via Thao tác inline connect, check expiring-soon yellow notice & restricted actions!
  const dimoPanel = page.locator('[data-tour="dimo-sync"]');
  await dimoPanel.locator('input[name="baseUrl"]').fill(fake.baseUrl);
  await dimoPanel.locator('input[name="apiKey"]').fill(limitedApiKey);
  await dimoPanel.getByRole('button', { name: 'Kiểm tra' }).click();
  await dimoPanel.getByText('Khóa sắp hết hạn, nhờ quản lý tạo khóa mới.').waitFor();
  await page.locator('#dimo-push').click();
  await page.getByText(/Đã đẩy lên DIMO lúc/).waitFor();
  await page.locator('[data-view="dimo-pending"]').click();
  const limitedCard = page.locator('.pending-card', { hasText: 'Hoa Sen Resort Phú Quốc' });
  await limitedCard.waitFor();
  // Without hotels:overwrite scope, DIMO omits OVERWRITE from actions -> tool must NOT show "Ghi đè"!
  assert.equal(await limitedCard.getByRole('button', { name: 'Ghi đè' }).count(), 0);
  assert.equal(await limitedCard.getByRole('button', { name: 'Chỉ liên kết' }).count(), 1);
  // Clear fake pending before testing full-scope flow cleanly.
  fake.state.pending.clear();

  // Switch to full-scope key via Kiểm tra hệ thống connect box!
  await page.locator('#open-preflight').click();
  const pfDimo = page.locator('#preflight-dimo');
  await pfDimo.locator('input[name="baseUrl"]').fill(fake.baseUrl);
  await pfDimo.locator('input[name="apiKey"]').fill(validApiKey);
  await pfDimo.getByRole('button', { name: /Kiểm tra/ }).click();
  await pfDimo.getByText(/zl-dimo – máy test/).waitFor();
  await page.locator('#preflight-readonly').waitFor({ state: 'visible' });
  await page.locator('#preflight-readonly').click();

  // 2. Confirm AI-suggested PDF contract on Khách sạn screen.
  await page.locator('[data-view="hotels"]').click();
  await page.getByText('HopDong-HoaSen.pdf', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Đây là hợp đồng của khách sạn này' }).click();
  await page.getByText('Đã xác nhận tệp hợp đồng.').waitFor();

  // 3. Push from Thao tác (Preview then Real Push).
  await page.locator('[data-view="operations"]').click();
  await page.locator('#dimo-push-dry').waitFor();
  await page.locator('#dimo-push-dry').click();
  await page.getByText(/Xem trước kết quả đẩy lên DIMO lúc/).waitFor();

  await page.locator('#dimo-push').click();
  await page.getByText(/Đã đẩy lên DIMO lúc/).waitFor();
  await page.locator('#dimo-pending-badge:not([hidden])').waitFor();

  // 4. Open Chờ xác nhận, resolve hotel DUPLICATE (with STALE on first click!), AMBIGUOUS (via search), and Contract tab!
  await page.locator('[data-view="dimo-pending"]').click();
  await page.getByText('Khách sạn này đã có trên DIMO. Ghi đè thông tin?').waitFor();

  const dupCard = page.locator('.pending-card', { hasText: 'Hoa Sen Resort Phú Quốc' });
  const dupId = await dupCard.getAttribute('data-pending-id');
  fake.state.staleOnce.add(dupId);
  await dupCard.getByRole('button', { name: 'Ghi đè' }).click();
  await page.getByText('Vừa cập nhật bản mới từ DIMO').waitFor();
  // User clicks Ghi đè again after seeing refreshed diff.
  await dupCard.getByRole('button', { name: 'Ghi đè' }).click();
  await page.getByText(/Đã ghi đè thông tin khách sạn trên DIMO/).waitFor();

  // Ambiguous hotel: search DIMO and click Chọn khách sạn này.
  const ambCard = page.locator('.pending-card', { hasText: 'Biển Xanh Đà Nẵng' });
  await ambCard.locator('[data-hotel-search-input]').fill('Biển Xanh');
  await ambCard.getByRole('button', { name: 'Tìm trên DIMO' }).click();
  await ambCard.getByRole('button', { name: 'Chọn khách sạn này' }).click();
  await page.getByText(/Đã liên kết khách sạn trên DIMO/).waitFor();

  // Contract tab: confirm hotel match.
  await page.locator('[data-dimo-tab="contract"]').click();
  await page.getByText('Không thấy tên khách sạn trong hợp đồng. Xác nhận đúng khách sạn này?').waitFor();
  await page.getByRole('button', { name: 'Xác nhận đúng khách sạn' }).click();
  await page.getByText(/Đã gắn hợp đồng vào khách sạn trên DIMO/).waitFor();

  // 5. Verify DIMO column in Ưu đãi phòng reflects Approved & Candidate statuses + type_note!
  await page.locator('[data-view="offers"]').click();
  await page.getByText('Đã duyệt').waitFor();
  await page.getByText('Chờ duyệt').first().waitFor();

  // 6. Verify zero horizontal overflow across desktop & mobile on new views.
  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    for (const view of ['operations', 'offers', 'hotels', 'dimo-pending']) {
      await page.locator('[data-view="' + view + '"]').click();
      await page.locator('#content[aria-busy="false"]').waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), view + ' overflow at ' + width);
    }
  }
  assert.deepEqual(errors, []);
});

test('L3-L4 double-click push joins single-flight run, restart resumes active run, and CLI dimo status works', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-flight-'));
  const dirs = paths('mock', root);
  let db = openStore(dirs);
  const fake = await createFakeDimoServer();
  let dashboard;
  t.after(async () => {
    try { await dashboard?.close(); }
    finally {
      try { await fake.close(); }
      finally {
        try { db?.close(); }
        finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
      }
    }
  });
  addGroup(db, { id: 'g1', name: 'Nhóm mẫu', supplier: 'NCC A' });
  const secretStore = makeMemorySecretStore();
  await connectDimo(db, secretStore, { baseUrl: fake.baseUrl, apiKey: validApiKey });
  fake.state.pushDelayMs = 180;
  db.close();
  db = null;

  dashboard = await startDashboard(dirs, { dimoSecretStore: secretStore });
  const url = new URL(dashboard.url);
  const token = new URLSearchParams(url.hash.slice(1)).get('session');
  const headers = { origin: url.origin, 'x-dimo-session': token, 'content-type': 'application/json' };

  // Two concurrent pushes execute only ONE upstream POST /sync/push; second call joins.
  const [r1, r2] = await Promise.all([
    fetch(url.origin + '/api/dimo/push', { method: 'POST', headers, body: JSON.stringify({ confirmed: true }) }).then(r => r.json()),
    fetch(url.origin + '/api/dimo/push', { method: 'POST', headers, body: JSON.stringify({ confirmed: true }) }).then(r => r.json()),
  ]);
  assert.equal(fake.state.pushCount, 1);
  assert.equal(r1.run_id, r2.run_id);
  assert.equal(Boolean(r1.joined || r2.joined), true);

  // Simulate dashboard stopping while dimo_active_run_id was still open -> restart recovers via GET /sync/runs/{run_id}.
  await dashboard.close();
  dashboard = null;
  db = openStore(dirs);
  setSetting(db, 'dimo_active_run_id', r1.run_id);
  db.close();
  db = null;

  dashboard = await startDashboard(dirs, { dimoSecretStore: secretStore });
  const url2 = new URL(dashboard.url);
  const token2 = new URLSearchParams(url2.hash.slice(1)).get('session');
  const status = await fetch(url2.origin + '/api/dimo/status', { headers: { 'x-dimo-session': token2 } }).then(r => r.json());
  assert.equal(status.resumed?.run_id, r1.run_id);
  assert.equal(status.connected, true);

  await dashboard.close();
  dashboard = null;

  // CLI `dimo status` outputs valid JSON and never exposes any API key secret.
  const runFile = promisify(execFile);
  const { stdout } = await runFile(process.execPath, [join(project, 'src', 'cli.mjs'), 'dimo', 'status', '--data-dir', root]);
  const cliStatus = JSON.parse(stdout);
  assert.equal(cliStatus.keyId, 'zlk_3f9a1c0d7e2b4a65');
  assert.equal(stdout.includes('secret_test_token_99887766'), false);
});

test('DIMO pending items are logged for the weekly report with the decision the tool already holds (DIMO, 15/12/2026)', t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-pending-log-'));
  const db = openStore(paths('mock', root));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.prepare('INSERT INTO properties(property_key,name,created_at,updated_at) VALUES (?,?,?,?)')
    .run('doi-mau--ninh-binh', 'Khách sạn Đồi Mẫu', '2026-12-15T09:00:00Z', '2026-12-15T09:00:00Z');
  const ref = propertyRef('doi-mau--ninh-binh');
  db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?,?,?,?,?)").run(ref, 'hotel', 'LINKED', '701', '2026-12-15T09:00:00Z');
  setSetting(db, 'dimo_hotel_choices', { 'prop:khac--ha-noi': { same: '702' } });
  replacePendingCache(db, [
    { pending_id: 'pd_1', kind: 'contract', ref: 'file:aa', hotel_ref: ref, reason: 'CONTRACT_NO_TEXT',
      message: 'Không đọc được chữ trong hợp đồng.', hotel: { hotel_id: '701', name: 'Đồi Mẫu' }, updated_at: '2026-12-15T09:00:00Z' },
    { pending_id: 'pd_2', kind: 'hotel', ref: 'prop:khac--ha-noi', reason: 'DUPLICATE', message: 'Ghi đè thông tin?' },
    { pending_id: 'pd_3', kind: 'hotel_maps', ref, reason: 'MAPS_CHANGED', message: 'Ghi đè link?' },
  ]);
  replacePendingCache(db, [{ pending_id: 'pd_1', kind: 'contract', ref: 'file:aa', hotel_ref: ref, reason: 'CONTRACT_NO_TEXT',
    hotel: { hotel_id: '701', name: 'Đồi Mẫu' } }]);
  const log = dimoPendingLog(db, { days: 7 });
  const by = id => log.find(entry => entry.pending_id === id);
  assert.equal(log.length, 3);
  assert.deepEqual([by('pd_1').hotel, by('pd_1').decided_in_tool, by('pd_1').gone_at], ['Khách sạn Đồi Mẫu', true, null]);
  assert.match(by('pd_1').note, /mã 701/u);
  assert.equal(by('pd_1').message, 'Không đọc được chữ trong hợp đồng.', 'the first reason DIMO gave is kept');
  assert.deepEqual([by('pd_2').decided_in_tool, by('pd_2').reason], [true, 'DUPLICATE']);
  assert.ok(by('pd_2').gone_at, 'an item that left DIMO list is marked gone');
  assert.deepEqual([by('pd_3').hotel, by('pd_3').decided_in_tool], ['Khách sạn Đồi Mẫu', false]);
  assert.deepEqual(dimoPendingLog(db, { days: 7, at: '2027-02-01T00:00:00Z' }), []);
});

test('a contract picture saved without a file name goes to DIMO with the extension of its stored type (A89, 17/12/2026)', t => {
  assert.equal(contractFilename('attachment-3967', 'image/jpeg'), 'attachment-3967.jpg');
  assert.equal(contractFilename('attachment-1', 'application/pdf'), 'attachment-1.pdf');
  assert.equal(contractFilename('Hop dong.xlsx', 'image/jpeg'), 'Hop dong.xlsx', 'a name with an extension is kept');
  assert.equal(contractFilename('attachment-2', 'application/zip'), 'attachment-2', 'an unknown type adds nothing');

  const root = mkdtempSync(join(tmpdir(), 'dimo-ctname-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const propertyId = ensureProperty(db, { name: 'Khách sạn Hồ Tây Thử', province_city: 'Hà Nội' }).id;
  // A tiny JPEG: SOI, APP0 marker, EOI.
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const hash = sha256(bytes);
  const path = blobPath(dirs, hash);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  db.exec('PRAGMA foreign_keys=OFF');
  db.prepare(`INSERT INTO property_contracts(property_id,source_kind,attachment_id,sha256,filename,media_type,size_bytes,status,confirmed_by,confirmed_at)
    VALUES (?,'attachment',3967,?,'attachment-3967','image/jpeg',?,'confirmed','operator','2026-12-17T02:12:38.902Z')`).run(propertyId, hash, bytes.length);
  db.exec('PRAGMA foreign_keys=ON');
  const data = collectPushData(db, dirs);
  assert.equal(data.localWarnings.some(item => item.code === 'FILE_TYPE_NOT_ALLOWED'), false);
  assert.deepEqual(data.contracts.map(item => [item.filename, item.media_type]), [['attachment-3967.jpg', 'image/jpeg']]);
});
