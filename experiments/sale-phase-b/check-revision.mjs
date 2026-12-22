// Compare two offline projections of the same frozen inventory. No connection
// to the live database or the destination is necessary for this step.
import { readFileSync } from 'node:fs';

function indexRows(report) {
  const rows = new Map();
  for (const source of report.reports) {
    for (const kind of ['rates', 'charges']) for (const row of source[kind]) {
      const key = JSON.stringify([source.hash, source.property, kind, row.id]);
      if (!source.hash || !row.id || rows.has(key)) throw Error('AUDIT_KEY_NOT_UNIQUE');
      rows.set(key, { source: source.key, property: source.property, kind, row });
    }
  }
  return rows;
}

// New mail can add a file to the register between two runs. That is harmless only when every earlier entry is
// identical and no added file takes part in a projection. Anything else is a different inventory.
function addedFiles(before, after) {
  if (before.ledgerDigest === after.ledgerDigest) return [];
  if (!Array.isArray(before.ledger) || !Array.isArray(after.ledger)) throw Error('AUDIT_DIFFERENT_SOURCES');
  const next = new Map(after.ledger.map(e => [e.key, JSON.stringify(e)]));
  const known = new Set(before.ledger.map(e => e.key));
  const used = new Set(after.reports.map(r => r.hash));
  const added = after.ledger.filter(e => !known.has(e.key));
  if (next.size !== after.ledger.length || before.ledger.some(e => next.get(e.key) !== JSON.stringify(e)) ||
      !added.length || added.some(e => !e.hash || e.refs?.length || used.has(e.hash))) throw Error('AUDIT_DIFFERENT_SOURCES');
  return added.map(e => ({ key: e.key, scope: e.scope }));
}

export function compareRevision(before, after) {
  if (!before.sourceDigest || !before.ledgerDigest || !after.ledgerDigest ||
      before.sourceDigest !== after.sourceDigest) throw Error('AUDIT_DIFFERENT_SOURCES');
  const added = addedFiles(before, after);
  if (!after.reports.length || after.reports.some(x => !x.valid)) throw Error('AUDIT_INVALID_EXPORT');
  const old = indexRows(before), next = indexRows(after);
  const alerts = [], held = [];
  const projectionKeys = r => new Set(r.reports.map(x => JSON.stringify([x.hash, x.property])));
  const oldKeys = projectionKeys(before), newKeys = projectionKeys(after);
  if (oldKeys.size !== newKeys.size || [...oldKeys].some(k => !newKeys.has(k))) alerts.push({ reason: 'PROJECTION_CHANGED' });
  for (const [key, entry] of old) {
    const { source, property, kind, row } = entry;
    const now = next.get(key)?.row;
    const ref = { source, property, kind, id: row.id };
    if (!now) { alerts.push({ ...ref, reason: 'MISSING' }); continue; }
    if (row.state !== now.state) {
      if (now.state === 'BLOCKED') held.push({ ...ref, row: now.row, reason: now.blockedReason });
      else alerts.push({ ...ref, reason: 'RELEASED' });
    }
    for (const field of ['amount', 'percent', 'unit', 'room', 'plan', 'market', 'segment', 'segmentRule',
      'minNights', 'ranges', 'ageMin', 'ageMax', 'inclusive', 'kind', 'rooms', 'maxQuantity',
      'day', 'weekdays', 'occupancy', 'holiday', 'period', 'ref', 'planRef', 'bookingWindow', 'termsHash']) {
      // A new audit can record dimensions not present in older snapshots.
      if (Object.hasOwn(row, field) && JSON.stringify(row[field]) !== JSON.stringify(now[field])) {
        alerts.push({ ...ref, reason: 'FIELD_CHANGED', field });
      }
    }
  }
  for (const [key, { source, property, kind, row }] of next) {
    if (!old.has(key)) alerts.push({ source, property, kind, id: row.id, reason: 'ADDED' });
  }
  return { compared: old.size, addedFiles: added, alerts, held, heldSources: new Set(held.map(x => x.source)).size };
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  if (files.length !== 2) throw Error('USE_BEFORE_AND_AFTER_JSON');
  const result = compareRevision(...files.map(file => JSON.parse(readFileSync(file, 'utf8'))));
  const counts = items => Object.fromEntries(Object.entries(Object.groupBy(items, x => x.kind)).map(([k,v]) => [k,v.length]));
  if (result.addedFiles.length) console.log('Tệp mới ngoài phạm vi so sánh:', result.addedFiles);
  console.log({ compared: result.compared, held: counts(result.held), sources: result.heldSources, alerts: result.alerts.length });
  if (result.alerts.length) {
    console.log(result.alerts.slice(0, 30));
    process.exitCode = 1;
  }
}
