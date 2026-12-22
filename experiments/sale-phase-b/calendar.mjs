// Structural test of a projection against the recorded stay bounds. An exact
// partition is not proof that the bounds or prices match the contract.
const week = ['SUN','MON','TUE','WED','THU','FRI','SAT'];
const day = 86400000;
const iso = t => new Date(t).toISOString().slice(0,10);
const valid = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) && iso(Date.parse(s)) === s;
const inside = (s, [a,b]) => a <= s && s <= b;

export function checkCalendar(rates) {
  const groups = new Map(), unresolved = [];
  for (const r of rates) {
    const key = JSON.stringify([r.sheet,r.room,r.occupancy,r.planRef ?? r.plan,r.bookingWindow,
      r.market,r.segment,r.segmentRule,r.minNights]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const checks = [];
  for (const rows of groups.values()) {
    const regular = rows.filter(r=>r.holiday !== 'HOLIDAYS_ONLY');
    if (!regular.length) continue;
    const bad = rows.filter(r=>!r.originalRange?.every(valid) || !r.ranges?.length ||
      [...r.ranges,r.originalRange].some(([a,b])=>!valid(a)||!valid(b)||b<a||Date.parse(b)-Date.parse(a)>3660*day)
      || (r.day !== 'ALL_DAYS' && !r.weekdays) || (r.weekdays && r.weekdays.split(',').some(x=>!week.includes(x))));
    if (bad.length) {
      unresolved.push({ ids:bad.map(r=>r.id), reason:'CHECK_DATE_OR_WEEKDAYS' });
      continue;
    }
    const runs = [];
    const record = (date, state) => {
      const last = runs.at(-1);
      if (last && last.state===state && iso(Date.parse(last.end)+day)===date) last.end=date;
      else runs.push({start:date,end:date,state});
    };
    const dates = new Set();
    for (const r of regular) {
      for (const [a,b] of [r.originalRange,...r.ranges]) {
        for (let t=Date.parse(a); t<=Date.parse(b); t+=day) dates.add(t);
      }
    }
    const holidays = rows.filter(r=>r.holiday === 'HOLIDAYS_ONLY');
    const boundaryRows = regular.filter(r=>r.issues.includes('CHECK_BOUNDARIES')).length;
    for (const t of [...dates].sort((a,b)=>a-b)) {
      const date=iso(t), weekday=week[new Date(t).getUTCDay()];
      const matches = r=>!r.weekdays || r.weekdays.split(',').includes(weekday);
      const expected = regular.filter(r=>inside(date,r.originalRange) && matches(r));
      const live = r=>matches(r) && r.ranges.some(pair=>inside(date,pair));
      const actual = regular.filter(live), special = holidays.filter(live);
      const permitted = special.filter(r=>r.state==='CANDIDATE');
      if (actual.some(r=>!inside(date,r.originalRange))) record(date,'OUTSIDE');
      else if (!expected.length) continue;
      else if (actual.length>1 || permitted.length>1) record(date,'OVERLAP');
      else if (actual.length && actual[0].state!=='CANDIDATE') record(date,'HELD');
      else if (!actual.length) record(date,permitted.length?'HOLIDAY_ONLY':special.length?'HELD_HOLIDAY':'CHECK_GAP');
      else if (special.length && !permitted.length) record(date,'CHECK_HOLIDAY');
      else if (permitted.length && actual[0].holiday!=='EXCLUDES_HOLIDAYS') record(date,'CHECK_PRIORITY');
    }
    if (runs.length || boundaryRows || regular.some(r=>r.ranges.length>1)) {
      checks.push({ids:regular.map(r=>r.id),boundaryRows,runs});
    }
  }
  return {checks,unresolved};
}
