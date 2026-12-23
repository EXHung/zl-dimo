// Offline comparison only. This module has no dependency on the expected results or on an API.
const isoDay = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const next = d => new Date(Date.parse(d) + 86400000).toISOString().slice(0,10);

function ageOn(child, day) {
  if (Number.isInteger(child)) return child;
  if (!isoDay(child?.birth)) return null;
  return Number(day.slice(0,4)) - Number(child.birth.slice(0,4)) - Number(day.slice(5) < child.birth.slice(5));
}

export function unsupported(q) {
  if (!isoDay(q.in) || !isoDay(q.out) || q.in >= q.out) return 'INVALID_STAY';
  if (q.rooms?.length) return 'ROOM_GROUPS_NEED_SEPARATE_RULES';
  if (q.heightRule || q.children?.some(c => c?.height != null)) return 'HEIGHT_BOUNDARY_UNKNOWN';
  if (q.formula?.percent != null && !q.formula.basis) return 'PERCENT_BASIS_MISSING';
  if (q.formula?.nights && !q.formula.nightDate) return 'NIGHT_BASIS_MISSING';
  if (q.formula) return 'FORMULA_NOT_SUPPORTED';
  if (q.amendment && (!q.amendment.scope || !q.amendment.priority)) return 'PARTIAL_REPLACEMENT_UNRESOLVED';
  if (q.amendment) return 'REPLACEMENT_NEEDS_APPROVAL';
  if (q.channel !== 'TA') return 'CHANNEL_UNSUPPORTED';
  if (q.adults !== 2 || q.room !== 'Deluxe Garden') return 'OCCUPANCY_OR_ROOM_UNKNOWN';
  if (q.children.length > 1) return 'CHILD_LIMIT';
  if (q.children.length && q.bed !== 'SHARED') return 'BED_UNKNOWN';
  if (q.timeBands) {
    const overlap = q.timeBands.some(([a,b],i) => q.timeBands.slice(i+1).some(([c,d]) => a < d && c < b));
    return overlap ? 'TIME_OVERLAP' : 'TIME_RULE_NOT_SUPPORTED';
  }
  if (q.extraBreakfast) return 'EXTRA_BREAKFAST_SCOPE';
  return null;
}

function stop(code, evidence = []) {
  return { action: 'REQUEST_CHECK_ONLY', reasons: [code], total: null, evidence };
}

const proof = c => ({ source: c.source, loc: c.loc, role: c.role, record: c.target[0]?.id, state: c.status });

export function simulate(review, request) {
  const q = { channel: 'TA', adults: 2, children: [], bed: 'SHARED', room: 'Deluxe Garden', ...request };
  const unsupportedCode = unsupported(q);
  if (unsupportedCode) return stop(unsupportedCode);
  const affected = review.findings.filter(f => !f.hotel || f.hotel === q.hotel);
  const unknown = affected.filter(f => !['V3_UNIT_LIMIT', 'UNKNOWN_UNIT', 'PAGE_COUNT', 'MISSING_PAGE',
    'UNREADABLE', 'DOWNLOAD_FAILED'].includes(f.code));
  if (unknown.length) return stop(unknown[0].code, unknown);
  const facts = review.links.filter(c => c.hotel === q.hotel && c.channel === q.channel && (!c.room || c.room === q.room));
  const gaps = affected.filter(f => ['PAGE_COUNT','MISSING_PAGE','UNREADABLE','DOWNLOAD_FAILED'].includes(f.code));
  const reasons = new Set(gaps.map(f => f.code));
  const days = [], notes = new Set();
  let room = 0, child = 0, event = 0, late = 0;
  for (let d = q.in; d < q.out; d = next(d)) {
    const applicable = facts.filter(c => (!c.start || (c.start <= d && d <= c.end)) && (!c.event || c.event === d));
    const get = role => applicable.find(c => c.role === role && (!c.plan || c.plan === q.plan));
    const rates = applicable.filter(c => c.role === 'ROOM' && c.plan === 'BB');
    if (rates.length !== 1) return stop(rates.length ? 'RATE_CONFLICT' : 'NO_RATE', rates.map(proof));
    const [rate] = rates, tax = get('TAX');
    if (!tax || rate.status !== 'MAPPED_FOR_TEST') return stop('BASE_UNCONFIRMED');
    const day = { date: d, room: rate.amount, child: 0, event: gaps.length ? null : 0, included: tax.includes,
      evidence: [proof(rate), proof(tax)] };
    if (q.plan !== 'BB') {
      const add = get('UPGRADE'), plans = get('PLANS');
      if (!add || add.base !== rate.plan || !plans?.plans.includes(q.plan)) return stop('PLAN_UNKNOWN');
      day.room += add.amount;
      day.evidence.push(proof(add), proof(plans));
    }
    const age = q.children.length ? ageOn(q.children[0],d) : null;
    if (q.children.length) {
      const free = get('FREE_CHILD'), paid = get('CHILD');
      if (age === null || age < 0 || !free || !paid) return stop('CHILD_SCOPE_UNKNOWN');
      if (age < free.age[1] && free.free) {
        day.evidence.push(proof(free));
        notes.add('FREE_CHILD');
      } else if (age >= paid.age[0] && age < paid.age[1] && paid.ageBounds === '[)') {
        day.child = paid.amount;
        day.evidence.push(proof(paid));
        if (paid.includes.includes('BREAKFAST')) notes.add('BREAKFAST_INCLUDED');
      } else return stop('AGE_OUTSIDE_SOURCE', [proof(paid)]);
    }
    const dinner = get('DINNER_ADULT'), kid = get('DINNER_CHILD'), exception = get('DINNER_EXCEPTION');
    if (dinner || kid || exception) {
      if (!dinner || !kid || !exception || dinner.cycle !== 'EVENT' || kid.cycle !== 'EVENT')
        return stop('DINNER_RULE_INCOMPLETE');
      day.evidence.push(proof(dinner), proof(kid), proof(exception));
      if (exception.plans.includes(q.plan)) notes.add('DINNER_INCLUDED');
      else {
        // Explicit per-person event in the synthetic original. Not executable from V3 alone.
        day.event = dinner.amount * q.adults;
        if (age !== null && age >= kid.age[0] && age < kid.age[1]) day.event += kid.amount;
        if (age !== null && age < exception.freeBelow) notes.add('DINNER_FREE_CHILD');
        notes.add('DINNER_ONCE');
      }
    }
    if (get('EVE')) {
      day.event = null;
      day.evidence.push(proof(get('EVE')));
      reasons.add('UNKNOWN_UNIT');
    }
    if (day.event !== null) event += day.event;
    room += day.room;
    child += day.child;
    days.push(day);
  }
  const checkout = [];
  if (q.late) {
    const fee = facts.find(c => c.role === 'LATE'), waiver = facts.find(c => c.role === fee?.unless);
    if (!fee || !waiver || q.out < fee.start || q.out > fee.end || q.late.at < fee.time[0] ||
      q.late.at >= fee.time[1] || !/^\d\d:00$/.test(q.late.at)) return stop('CHECKOUT_SCOPE');
    if (q.late.notice == null) return stop('NOTICE_UNKNOWN', [proof(waiver)]);
    checkout.push(proof(fee),proof(waiver));
    if (q.late.notice && q.late.confirmed) notes.add('LATE_WAIVED');
    else if (q.late.notice && q.late.confirmed == null) return stop('CONFIRMATION_MISSING',checkout);
    else late = fee.amount * (Number(q.late.at.slice(0,2)) - Number(fee.time[0].slice(0,2)));
  }
  return { room, child, event: reasons.size ? null : event, late, total: room + child + event + late,
    days, notes: [...notes], reasons: [...reasons], gaps, checkout,
    action: reasons.size ? 'REQUEST_CHECK_ONLY' : 'SIMULATION_ONLY' };
}
