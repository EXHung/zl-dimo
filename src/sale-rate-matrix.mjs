import { invalidMealPlanLabel, mealPlanKey, occupancyLabel } from './rate-occupancy.mjs';

const dayMs = 86_400_000;
const validDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/u.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const validRange = range => Array.isArray(range) && range.length === 2
  && validDate(range[0]) && validDate(range[1]) && range[0] <= range[1];

// A shared calendar date only conflicts if both prices apply on its weekday.
// It is enough to inspect the first week of each intersection, inclusive.
export function salePeriodsOverlap(a, b) {
  return a.ranges.some(([aStart, aEnd]) => b.ranges.some(([bStart, bEnd]) => {
    const start = Math.max(Date.parse(aStart), Date.parse(bStart));
    const end = Math.min(Date.parse(aEnd), Date.parse(bEnd), start + 6 * dayMs);
    for (let time = start; time <= end; time += dayMs) {
      const dow = new Date(time).getUTCDay();
      if ((!a.days || a.days.includes(dow)) && (!b.days || b.days.includes(dow))) return true;
    }
    return false;
  }));
}

const labelKey = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

// Input is one already selected property, contract, market and booking window.
// Never merge two room configurations or manufacture a price for an empty cell.
export function buildSaleMatrix({ rates, periods, groups, plans, roomSpecs = [] }) {
  if (!rates?.length || !periods?.length || !groups || !plans?.length) throw Error('SALE_SCOPE_REQUIRED');
  const names = Object.keys(groups);
  if (plans.some(p => typeof p !== 'string' || !p.trim() || occupancyLabel(p) || invalidMealPlanLabel(p))) {
    throw Error('SALE_INVALID_PLAN');
  }
  const planKeys = plans.map(mealPlanKey);
  if (new Set(planKeys).size !== planKeys.length) throw Error('SALE_INVALID_PLAN');
  for (const { ranges, days } of periods) {
    if (!Array.isArray(ranges) || !ranges.length || !ranges.every(validRange) ||
        (days != null && (!Array.isArray(days) || !days.length ||
          !days.every(day => Number.isInteger(day) && day >= 0 && day <= 6)))) {
      throw Error('SALE_INVALID_PERIOD');
    }
  }
  const bands = Object.values(groups).map(([min, max]) => ({ min, max }));
  for (const [i, band] of bands.entries()) {
    if (!Number.isInteger(band.min) || band.min < 1 ||
        (band.max !== null && (!Number.isInteger(band.max) || band.max < band.min)) ||
        bands.slice(0, i).some(b => band.min <= (b.max ?? Infinity) && b.min <= (band.max ?? Infinity))) {
      throw Error('SALE_GROUP_SCOPE');
    }
  }
  const variants = new Map();
  const columns = new Map();
  const usedPeriods = new Map();
  for (const rate of rates) {
    const { room, period, price } = rate;
    const occupancy = occupancyLabel(rate.occupancy) ?? rate.occupancy?.trim() ?? '';
    const plan = rate.plan == null && plans.length === 1 ? 0 : planKeys.indexOf(mealPlanKey(rate.plan));
    const group = names.indexOf(rate.group);
    if (!room?.trim() || !Number.isInteger(period) || !periods[period] ||
        plan < 0 || group < 0 || !Number.isSafeInteger(price) || price <= 0) {
      throw Error('SALE_INVALID_RATE');
    }
    const key = JSON.stringify([labelKey(room), labelKey(occupancy)]);
    if (!variants.has(key)) variants.set(key, { name: room, occupancy });
    const scope = JSON.stringify([group, period, plan]);
    if (!columns.has(scope)) columns.set(scope, { group, period, plan, cells: new Map() });
    const { cells } = columns.get(scope);
    if (cells.has(key)) throw Error('SALE_DUPLICATE_CELL');
    const variant = JSON.stringify([group, plan, key]);
    const previous = usedPeriods.get(variant) ?? [];
    if (previous.some(other => salePeriodsOverlap(other, periods[period]))) throw Error('SALE_OVERLAPPING_PERIODS');
    previous.push(periods[period]);
    usedPeriods.set(variant, previous);
    cells.set(key, price);
  }
  const rooms = [...variants.values()].map(({ name, occupancy }) => {
    // Only copy known public display attributes. A column heading alone does
    // not establish guest entitlement, bedding, or a maximum room capacity.
    const spec = roomSpecs.find(x => x.name === name && (occupancyLabel(x.occupancy) ?? x.occupancy ?? '') === occupancy);
    return { name, occupancy, ...(spec?.adults ? { adults: spec.adults } : {}),
      ...(spec?.people ? { people: spec.people } : {}) };
  });
  const cols = [...columns.values()].map(({ group, period, plan, cells }) => ({
    group, period, plan, ...(periods[period].days ? { days: periods[period].days } : {}),
    prices: [...variants.keys()].map(key => cells.get(key) ?? null),
  }));
  return { rooms, table: { periods, groups: bands, plans: plans.map(name => ({ name })), cols } };
}
