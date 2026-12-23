import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dimoPendingPageMarkup, dimoPushResultMarkup, dimoV3HotelsMarkup, dimoV3ResultMarkup, priceLabelsMarkup } from '../frontend/dimo-ui.mjs';
import { looksLikeCode } from '../frontend/friendly-text.mjs';

// What a person sees: tags and attributes dropped, entities decoded.
const visible = html => html.replace(/<[^>]*>/gu, ' ')
  .replace(/&(amp|lt|gt|quot|#39);/gu, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[name])
  .replace(/\s+/gu, ' ').trim();

test('hotel list needing new prices shows DIMO labels verbatim and no status codes, ids or true/false/null', () => {
  const html = priceLabelsMarkup({
    supported: true, fetched_at: '2026-12-05T03:00:00Z', awaiting_approval: 1, unlabeled: 0, truncated: false,
    counts: { EXPIRED: 1, NO_DATA: 1, UNKNOWN: 1 },
    items: [
      { hotel_id: 'h_thu_han_gia_1', name: 'Khách sạn Hết Giá', province_city: 'Lâm Đồng', price_status: 'EXPIRED',
        price_label: 'Hết giá', price_detail: 'Giá hết hạn từ 30/11/2026', known_status: true, local: { zalo_groups: ['Nhóm Đà Lạt'], mail_senders: [] } },
      { hotel_id: 'h_thu_han_gia_2', name: 'Khách sạn Chưa Có Giá', price_status: 'NO_DATA', price_label: 'Chưa có giá',
        price_detail: null, known_status: true, local: null },
      { hotel_id: 'h_thu_han_gia_3', name: 'Khách sạn Nhãn Mới', price_status: 'BRAND_NEW', price_label: null,
        price_detail: null, known_status: false, local: null },
    ],
  });
  const text = visible(html);
  assert.match(text, /Hết giá: 1 khách sạn/u);
  assert.match(text, /Chưa có giá/u);
  assert.match(text, /Giá hết hạn từ 30\/11\/2026/u);
  assert.match(text, /DIMO chưa ghi nhãn/u);
  assert.doesNotMatch(text, /\b(?:NO_DATA|UNKNOWN|EXPIRED|BRAND_NEW|true|false|null|undefined)\b|DIMO #|h_thu_han_gia|Trạng thái lạ/u);
  assert.equal(looksLikeCode(text), false, text);
});

test('pending queue, push result and CSV v3 screens read without codes, ids or internal refs', () => {
  const pending = dimoPendingPageMarkup({ offline: true, message: 'HTTP 503 UPSTREAM_DOWN', items: [
    { kind: 'hotel', pending_id: 'p1', ref: 'prop:thu-1', actions: ['SELECT_HOTEL', 'SKIP'],
      incoming: { name: 'Khách sạn Thử' }, dimo: { hotel_id: 'h_trung_1', name: 'Khách sạn Thử DIMO' },
      diff: [{ field: 'province_city', dimo: 'Lâm Đồng', incoming: 'Đà Lạt' }],
      candidates: [{ hotel_id: 'h_ung_vien_1', name: 'Khách sạn Ứng Viên', province_city: 'Lâm Đồng', star_rating: 3 }] },
    { kind: 'hotel', pending_id: 'p2', ref: 'prop:thu-2', actions: ['NEW_ACTION_CODE'], incoming: {} },
  ] }, { tab: 'hotel' });
  const push = dimoPushResultMarkup({ dry_run: true, finished_at: '2026-12-05T03:00:00Z', counts: {}, items: [
    { result: 'CREATED', message: 'Đã tạo khách sạn mới.' }, { result: 'SOMETHING_ELSE', message: 'Đã ghi nhận.' },
  ] });
  const v3 = dimoV3ResultMarkup({ ok: false, validation: { issues: [
    { row_number: 12, record_id: 'rr_abc_123', message: 'start_date is required', message_vi: 'Thiếu ngày bắt đầu.' },
  ], warnings: [] } });
  const hotels = dimoV3HotelsMarkup([{ id: 1, name: 'Khách sạn Đã Nối', linked: true, dimo_hotel_id: 'h_da_noi_1', rate_sheet_count: 1, rate_line_count: 4 }]);
  for (const [name, html] of [['pending', pending], ['push', push], ['v3', v3], ['hotels', hotels]]) {
    const text = visible(html);
    assert.doesNotMatch(text, /\b(?:true|false|null|undefined)\b|DIMO #|\(#|prop:|h_trung_1|h_ung_vien_1|h_da_noi_1|rr_abc_123|HTTP|503/u, name + ': ' + text);
    assert.equal(looksLikeCode(text), false, name + ': ' + text);
  }
  assert.match(visible(pending), /trùng với khách sạn "Khách sạn Thử DIMO" trên DIMO/u);
  assert.match(visible(v3), /Dòng 12: Thiếu ngày bắt đầu\./u);
  assert.match(visible(push), /đã tạo mới/u);
});

test('a preview says which items DIMO will ask about and does not send the operator to an empty "Chờ xác nhận" page', () => {
  const items = [
    { ref: 'file:1', kind: 'contract', result: 'PENDING', pending_id: 'pd_1', message: 'Hợp đồng này đang gắn với khách sạn "Thử". Gắn thêm?' },
    { ref: 'prop:x', kind: 'hotel', result: 'LINKED', message: 'Đã gắn' },
  ];
  const preview = dimoPushResultMarkup({ dry_run: true, finished_at: '2026-12-17T02:00:00Z', counts: { contracts_pending: 1 }, items });
  assert.match(preview, /Khi đẩy thật, DIMO sẽ hỏi xác nhận 1 mục/u);
  assert.match(preview, /Hợp đồng: Hợp đồng này đang gắn với khách sạn &quot;Thử&quot;\. Gắn thêm\?/u);
  assert.doesNotMatch(preview, /open-pending/u, 'a preview creates nothing to open');
  const real = dimoPushResultMarkup({ dry_run: false, finished_at: '2026-12-17T02:00:00Z', counts: { contracts_pending: 1 }, items });
  assert.match(real, /1 mục chờ bạn xác nhận ghi đè[\s\S]*data-dimo-action="open-pending"/u);
});
