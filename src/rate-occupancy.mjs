// A complete column heading can be a room configuration. Never classify a
// fragment of a package, a room name, or an inclusion by keyword alone.
const headings = new Map([
  ['single', 'Single'], ['sgl', 'Single'], ['double', 'Double'], ['dbl', 'Double'],
  ['twin', 'Twin'], ['twn', 'Twin'], ['triple', 'Triple'], ['tpl', 'Triple'], ['trp', 'Triple'],
  ['quad', 'Quad'], ['quadruple', 'Quadruple'],
]);

export function occupancyLabel(value) {
  if (typeof value !== 'string') return null;
  const key = value.normalize('NFKC').trim().toLowerCase();
  if (headings.has(key)) return headings.get(key);
  const parts = key.split(/\s*\/\s*|\s+(?:or|hoặc)\s+/u).map(part => headings.get(part));
  return parts.length === 2 && parts.includes('Double') && parts.includes('Twin') ? 'Double/Twin' : null;
}

// These headings identify who or when, not what the meal includes. Match an
// entire, unambiguous label only. A genuine offer can mention any of them.
export function invalidMealPlanLabel(value) {
  if (typeof value !== 'string') return null;
  const key = value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ', 'd')
    .replace(/[():]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (key === 'le') return 'phạm vi giá';
  // Bed columns run together ("Double/TwinTriple") hold more than one price column, so neither a meal nor one bed setup.
  const beds = [...headings.keys()].sort((a, b) => b.length - a.length).join('|');
  if (new RegExp(`^(?:(?:${beds})[\\s/,&+-]*){2,}$`, 'u').test(key) && !occupancyLabel(value)) return 'nhiều cột giường dính nhau';
  if (/^(?:gia )?(?:fit|git|fit\s*\/\s*git|git\s*\/\s*fit|khach le(?: fit)?|khach doan(?: git)?|doan|group rate)(?: (?:tu |duoi |tren |from |under |over |[<>]=? *|[≥≤] *)?\d{1,3}(?: *(?:[-–]|den|to) *\d{1,3})? *(?:phong|rooms?)(?: tro len)?)?$/u.test(key)) {
    return 'nhóm đặt phòng';
  }
  if (/^(?:(?:mua )?(?:thap diem|cao diem|dinh diem|trung diem|thuong)|(?:low|high|peak|off[- ]peak|shoulder|normal) season)$/u.test(key)) {
    return 'mùa giá';
  }
  if (/^(?:ngay thuong|trong tuan|cuoi tuan|ngay le|le tet|tet|weekdays?|weekends?|(?:public )?holidays?|thu [2-7]|chu nhat|(?:t[2-7]|cn)(?: *[-–,/] *(?:t[2-7]|cn))*)$/u.test(key)) {
    return 'loại ngày';
  }
  return null;
}

// Comparison only. Do not change a named offer or infer a meal from a blank.
export function mealPlanKey(value) {
  if (!value) return null;
  const key = value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ', 'd')
    .trim().replace(/\s+/gu, ' ');
  if (/^(?:bb|(?:da )?(?:bao gom |gom |kem )?an sang|breakfast|bed (?:and|&) breakfast)$/u.test(key)) return 'bb';
  if (/^(?:ro|chi phong|khong (?:bao gom )?an sang|room only)$/u.test(key)) return 'ro';
  if (/^(?:hb|half[ -]?board)$/u.test(key)) return 'hb';
  if (/^(?:fb|full[ -]?board)$/u.test(key)) return 'fb';
  if (/^(?:ai|all[ -]?inclusive)$/u.test(key)) return 'ai';
  return key;
}

// Keep conflicts intact in local storage for review. Callers must withhold
// them from sync, even if a legacy sheet was previously marked as verified.
export function normalizeRateOccupancy({ occupancy = null, meal_plan = null }) {
  const fromPlan = occupancyLabel(meal_plan);
  const label = occupancyLabel(occupancy);
  if (fromPlan && occupancy?.trim() && label !== fromPlan) return { occupancy, meal_plan, conflict: true };
  return { occupancy: fromPlan ?? label ?? occupancy, meal_plan: fromPlan ? null : meal_plan, conflict: false };
}

// V3 has a single occupancy field. A count cannot replace a named variant
// (Double vs Twin), and a variant alone does not establish a guest allowance.
export function v3Occupancy({ occupancy, guests }) {
  const text = occupancy?.trim() || null;
  if (!Number.isInteger(guests) || guests < 1) return text;
  const count = guests + ' khách';
  if (!text) return count;
  const stated = /^0*(\d+)\s*(?:khách|người|guests?|pax)?$/iu.exec(text);
  if (stated && Number(stated[1]) === guests) return count;
  if ([...text.matchAll(/(?<!\d)(\d+)\s+khách(?!\p{L})/giu)].some(m => Number(m[1]) === guests)) return text;
  return text + ' · ' + count;
}
