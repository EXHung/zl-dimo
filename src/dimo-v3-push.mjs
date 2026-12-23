// Push one hotel's contract CSV v3 to DIMO through POST /sync/contracts-v3 (DIMO package 82, contract 3.16).
// Two steps, both started by a person: a preview (dry_run) and, after they confirm, the real import of the same file.
import { z } from 'zod';
import { setSetting, setting } from './database.mjs';
import { exportHotelsV3Csv, lookupDimoHotelLink } from './dimo-v3-export.mjs';
import { dimoClient } from './dimo-sync.mjs';
import { idSchema } from './extraction.mjs';
import { getProperty } from './properties.mjs';
import { listRateSheets } from './rate-sheets.mjs';
import { sha256 } from './runtime.mjs';

export const CONTRACT_V3_MAX_BYTES = 2 * 1024 * 1024;
// A confirmation must follow its preview closely; after this the operator previews again.
export const CONTRACT_V3_PREVIEW_TTL_MS = 60 * 60 * 1000;
const PREVIEWS = 'dimo_v3_push_previews';
const HISTORY = 'dimo_v3_push_history';

export const contractV3PushSchema = z.strictObject({
  property_id: idSchema,
  // Only these rate sheets go into the file; without it every rate sheet, offer and supplier update of the hotel does.
  sheet_ids: z.array(idSchema).min(1).max(50).optional(),
  // The operator ticked "I have looked at this contract in the tool".
  reviewed: z.boolean(),
  dry_run: z.boolean(),
  // The real import names the file the operator previewed.
  sha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  confirmed: z.literal(true).optional(),
}).refine(input => input.dry_run || (input.confirmed === true && input.sha256), { message: 'CONTRACT_V3_CONFIRM_REQUIRED' });

// "verified" only when a person says they looked at the contract and every sheet in the file was confirmed in the tool.
export function contractV3Verification(sheets, reviewed) {
  const unconfirmed = sheets.filter(sheet => sheet.verification !== 'verified');
  if (!reviewed) return { verification: 'unverified', reason: 'Người vận hành chưa đánh dấu đã xem hợp đồng này trong tool.' };
  if (!sheets.length) return { verification: 'unverified', reason: 'Tệp không có bảng giá nào đã xác nhận trong tool.' };
  if (unconfirmed.length) {
    return { verification: 'unverified', reason: 'Bảng giá chưa xác nhận trong tool: ' + unconfirmed.map(sheet => '#' + sheet.id).join(', ') + '.' };
  }
  return { verification: 'verified', reason: null };
}

const sheetSummary = sheet => ({ id: sheet.id, title: sheet.title, file_name: sheet.file_name, rate_type: sheet.rate_type,
  stay_start: sheet.stay_start, stay_end: sheet.stay_end, verification: sheet.verification, lines: sheet.lines?.length ?? 0 });

function buildFile(db, input) {
  const property = getProperty(db, input.property_id);
  if (!property) throw new Error('PROPERTY_NOT_FOUND');
  const all = listRateSheets(db, { propertyId: property.id, limit: 200 });
  if (input.sheet_ids?.some(id => !all.some(sheet => sheet.id === id))) throw new Error('RATE_SHEET_NOT_FOUND');
  const sheets = input.sheet_ids ? all.filter(sheet => input.sheet_ids.includes(sheet.id)) : all;
  const exported = exportHotelsV3Csv(db, {
    propertyIds: [property.id],
    rateSheetIds: input.sheet_ids ?? null,
    includePromotions: !input.sheet_ids,
    includeSupplierUpdates: !input.sheet_ids,
  });
  const sheetInfo = sheets.map(sheetSummary);
  if (!exported.ok) return { property, sheets: sheetInfo, exported, csv: null };
  const bytes = Buffer.byteLength(exported.csv, 'utf8');
  if (bytes > CONTRACT_V3_MAX_BYTES) throw new Error('CONTRACT_V3_TOO_LARGE');
  return { property, sheets: sheetInfo, exported, csv: exported.csv, bytes, sha: sha256(Buffer.from(exported.csv, 'utf8')) };
}

const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const DIMO_KEYS = ['kind', 'ref', 'sha256', 'dry_run', 'result', 'message', 'new_rows', 'already_on_dimo', 'corrections', 'blocked_rows',
  'blocked_reasons', 'review_items', 'hotels', 'batch_id', 'approved_rows', 'left_waiting', 'price_status', 'issues', 'error_code'];

export async function pushContractV3(db, secretStore, rawInput, { clientFactory, at = Date.now() } = {}) {
  const input = contractV3PushSchema.parse(rawInput);
  const built = buildFile(db, input);
  const local = {
    property: { id: built.property.id, name: built.property.name },
    sheets: built.sheets,
    filename: built.exported.filename,
    hotels: built.exported.hotels ?? [],
    summary: built.exported.summary,
    issues: built.exported.validation?.issues ?? [],
  };
  // A file the tool itself refuses never goes to DIMO.
  if (!built.csv) return { ok: false, stage: 'export', ...local };
  const { verification, reason } = contractV3Verification(built.sheets, input.reviewed);
  const key = String(input.property_id);
  const previews = { ...(setting(db, PREVIEWS, {}) ?? {}) };
  if (!input.dry_run) {
    const preview = previews[key];
    if (!preview || preview.sha256 !== input.sha256 || at - Date.parse(preview.at) > CONTRACT_V3_PREVIEW_TTL_MS) {
      throw new Error('CONTRACT_V3_PREVIEW_REQUIRED');
    }
    // The data changed after the preview, or the operator changed the verification: preview again.
    if (built.sha !== input.sha256 || preview.verification !== verification) throw new Error('CONTRACT_V3_FILE_CHANGED');
    if (preview.result !== 'WOULD_IMPORT') throw new Error('CONTRACT_V3_PREVIEW_NOT_IMPORTABLE');
  }
  const client = await dimoClient(db, secretStore, clientFactory ? { clientFactory } : {});
  const reply = await client.pushContractV3({ filename: built.exported.filename, csv: built.csv, verification, dry_run: input.dry_run });
  const dimo = pick(reply, DIMO_KEYS);
  const stamp = new Date(at).toISOString();
  if (input.dry_run) {
    previews[key] = { sha256: built.sha, verification, result: dimo.result ?? null, at: stamp };
  } else {
    delete previews[key];
    const history = [...(setting(db, HISTORY, []) ?? []), { property_id: input.property_id, filename: built.exported.filename,
      sha256: built.sha, verification, result: dimo.result ?? null, message: typeof dimo.message === 'string' ? dimo.message.slice(0, 500) : null,
      new_rows: dimo.new_rows ?? null, blocked_rows: dimo.blocked_rows ?? null, batch_id: dimo.batch_id ?? null,
      approved_rows: dimo.approved_rows ?? null, at: stamp }].slice(-200);
    setSetting(db, HISTORY, history);
  }
  setSetting(db, PREVIEWS, previews);
  return { ok: true, stage: input.dry_run ? 'preview' : 'import', ...local, sha256: built.sha, bytes: built.bytes,
    verification, verification_reason: reason, dimo };
}

export function contractV3PushHistory(db, propertyId) {
  return (setting(db, HISTORY, []) ?? []).filter(item => item.property_id === propertyId).slice(-10).reverse();
}

// What the push dialog shows before the preview: the DIMO hotel the file will name, the rate sheets to choose from, past imports.
export function contractV3PushInfo(db, propertyId) {
  const property = getProperty(db, idSchema.parse(propertyId));
  if (!property) throw new Error('PROPERTY_NOT_FOUND');
  const link = lookupDimoHotelLink(db, property);
  const sheets = listRateSheets(db, { propertyId: property.id, limit: 200 }).map(sheetSummary);
  return { property: { id: property.id, name: property.name, province_city: property.province_city ?? null },
    dimo_hotel_id: link?.target_hotel_id ?? null, sheets, history: contractV3PushHistory(db, property.id) };
}
