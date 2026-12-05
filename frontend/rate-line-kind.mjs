// What a row of a rate sheet is: a room price, a combo/package, or a surcharge/add-on service.
// Shared by the server (sync to DIMO, CSV v3) and the browser (served as /rate-line-kind.mjs), so both decide the same way.
//
// - Combo / package: an all-in price for a bundle (combo, gói dịch vụ, package, 2N1Đ, vé kèm phòng). Not a nightly room
//   price, and DIMO has no place for it yet: it is never sent as a room rate.
// - Surcharge / add-on: extra bed, extra adult, children, meals, gala dinner, holiday surcharges, transfer, parking.
//   DIMO keeps these as contract data: they are sent as text in the room rows' conditions and as CSV v3 CHARGE records.
// Only the start of the row name decides. A room row such as "Deluxe kèm bữa sáng" or a unit like "suất" or "lượt"
// never makes a row a combo or a surcharge on its own.

const fold = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ', 'd').trim();

// Each rule: [keyword name, pattern on the folded row name]. The name is what the scan reports per keyword.
const COMBO_RULES = [
  ['combo', /^combo\b/u],
  ['gói dịch vụ / gói combo / gói trọn gói', /^goi\s+(?:dich\s+vu|combo|tron\s+goi|uu\s+dai)\b/u],
  ['gói nghỉ dưỡng / trải nghiệm / sức khỏe', /^goi\s+(?:nghi\s+duong|trai\s+nghiem|suc\s+khoe|wellness)\b/u],
  ['gói NNNĐ', /^goi\s+\d+\s*n\s*\d+\s*d\b/u],
  ['package', /^package\b/u],
  ['vé tham quan kèm', /^ve\s+(?:vao\s+cua|tham\s+quan|cap\s+treo|thuyen|vinwonders|safari)\b/u],
];
// Unit wording that only a bundle uses: "khách/combo", "gói", "package", "2N1Đ". Not "suất", "lượt" or "bữa".
const COMBO_UNIT_RULES = [
  ['đơn vị combo / gói / package', /(?:^|[\s/])(?:combo|goi|package)\b/u],
  ['đơn vị NNNĐ', /\b\d+\s*n\s*\d+\s*d\b/u],
];

// [keyword name, pattern, conditions field on the room rows]
const SURCHARGE_RULES = [
  ['giường phụ / extra bed', /^(?:phu\s+thu\s+)?(?:giuong\s+phu|extra\s*bed)\b/u, 'extra_bed'],
  ['người lớn thêm', /^(?:phu\s+thu\s+)?(?:nguoi\s+lon\s+(?:thu\s+(?:3|ba)|them)|khach\s+them|nguoi\s+them|extra\s*(?:adult|person))\b/u, 'extra_bed'],
  ['trẻ em', /^(?:phu\s+thu\s+)?(?:tre\s+em|em\s+be|child(?:ren)?)\b/u, 'children'],
  ['gala dinner', /^(?:phu\s+thu\s+)?(?:(?:bua\s+toi\s+|tiec\s+)?gala(?:\s+dinner)?)\b/u, 'surcharge'],
  ['phụ thu', /^phu\s+thu\b/u, 'surcharge'],
  ['bữa ăn thêm', /^(?:bua\s+(?:an|sang|trua|toi)|an\s+(?:sang|trua|toi)|suat\s+an)\b/u, 'other'],
  ['đưa đón', /^(?:dua\s+don|xe\s+dua\s+don|transfer|shuttle)\b/u, 'other'],
  ['đậu xe', /^(?:dau\s+xe|gui\s+xe|bai\s+do\s+xe|parking)\b/u, 'other'],
  ['nhận phòng sớm / trả phòng muộn', /^(?:nhan\s+phong\s+som|tra\s+phong\s+muon|early\s*check|late\s*check)/u, 'other'],
  ['dịch vụ kèm', /^dich\s+vu\s+(?:kem|di\s+kem|bo\s+sung)\b/u, 'other'],
];

const issueList = value => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
};

// { kind: 'combo' | 'surcharge' | 'room', keyword, field } for one row.
export function rateLineKind(line) {
  const room = fold(line?.room);
  const unit = fold(line?.unit);
  for (const [keyword, pattern, field] of SURCHARGE_RULES) if (pattern.test(room)) return { kind: 'surcharge', keyword, field };
  for (const [keyword, pattern] of COMBO_RULES) if (pattern.test(room)) return { kind: 'combo', keyword, field: null };
  for (const [keyword, pattern] of COMBO_UNIT_RULES) if (pattern.test(unit)) return { kind: 'combo', keyword, field: null };
  // Rows saved before the split carry the old flag; without a keyword they are kept apart as combos.
  if (issueList(line?.issues).includes('package_not_room_rate')) return { kind: 'combo', keyword: 'đã gắn cờ trước đây', field: null };
  return { kind: 'room', keyword: null, field: null };
}

export const isComboLine = line => rateLineKind(line).kind === 'combo';
export const isSurchargeLine = line => rateLineKind(line).kind === 'surcharge';

// A sheet with no room row at all (only combos and surcharges) has nothing to send as room rates.
export function hasNoRoomLines(sheet, lines = sheet?.lines ?? []) {
  if (Array.isArray(lines) && lines.length > 0) return lines.every(line => rateLineKind(line).kind !== 'room');
  return issueList(sheet?.issues).includes('package_not_room_rate');
}
