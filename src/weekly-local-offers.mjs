import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { transaction } from './database.mjs';
import { allowedGroupNames } from './group-exclusions.mjs';
import { dateWindow, localDate } from './runtime.mjs';

const label = z.string().trim().min(1).max(250);
const reportSchema = z.strictObject({
  from: z.iso.date(),
  through: z.iso.date(),
  group_count: z.number().int().nonnegative(),
  messages_in_scope: z.number().int().nonnegative(),
  visually_checked_images: z.number().int().nonnegative(),
  group_results: z.array(z.strictObject({
    name: label,
    status: z.enum(['scanned', 'partial', 'unavailable']),
    messages: z.number().int().nonnegative(),
  })).max(2000).optional(),
  offers: z.array(z.strictObject({
    property: label,
    location: label,
    discount_percent: z.number().positive().max(100),
    basis: label,
    source_group: label,
    source_local_time: z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/),
    observed_status: label,
    expires_on: z.iso.date().nullable(),
    room_type: label.nullable(),
    property_reference: z.url().refine(value => {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    }),
  })).max(200),
});
export function latestWeeklyScan(db, dirs) {
  const allowedName = allowedGroupNames(db);
  const folder = join(dirs.root, 'weekly-results');
  let files;
  try { files = readdirSync(folder, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const reports = files.filter(file => file.isFile() && /^\d{4}-\d\d-\d\d--\d{4}-\d\d-\d\d\.json$/.test(file.name))
    .map(file => file.name).sort((a, b) => b.slice(12).localeCompare(a.slice(12)) || b.localeCompare(a));
  for (const file of reports) {
    try {
      const result = reportSchema.safeParse(JSON.parse(readFileSync(join(folder, file), 'utf8')));
      if (!result.success) continue;
      const { from, through, group_count, messages_in_scope, visually_checked_images, group_results } = result.data;
      if (file !== `${from}--${through}.json` || from > through) continue;
      return { from, through, group_count, messages_in_scope, visually_checked_images,
        group_results: group_results?.filter(group => allowedName(group.name)) };
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

export function importWeeklyLocalOffers(db, input, asOf = localDate()) {
  const report = reportSchema.parse(input);
  const allowedName = allowedGroupNames(db);
  const [start, end] = dateWindow(report.from, report.through).map(Date.parse);
  const insert = db.prepare(`INSERT INTO weekly_local_offers VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(property,basis,source_group,source_local_time) DO UPDATE SET
      location=excluded.location,discount_percent=excluded.discount_percent,observed_status=excluded.observed_status,
      expires_on=excluded.expires_on,room_type=excluded.room_type,property_reference=excluded.property_reference,
      scan_from=excluded.scan_from,scan_through=excluded.scan_through`);
  transaction(db, () => {
    for (const offer of report.offers) {
      const sourceTime = Date.parse(offer.source_local_time.replace(' ', 'T') + '+07:00');
      if (!Number.isFinite(sourceTime) || sourceTime < start || sourceTime >= end ||
        !allowedName(offer.source_group) || (offer.expires_on && offer.expires_on < asOf) ||
        (!offer.expires_on && offer.source_local_time.slice(0, 10) !== report.through)) {
        throw new Error('WEEKLY_OFFER_OUTSIDE_SCOPE');
      }
      insert.run(offer.property, offer.location, offer.basis, offer.discount_percent, offer.source_group,
        offer.source_local_time, offer.observed_status, offer.expires_on, offer.room_type, offer.property_reference,
        report.from, report.through);
    }
  });
  return report.offers.length;
}

export function weeklyLocalOffers(db, { through = localDate(), includeExpired = false, limit = 50 } = {}) {
  return db.prepare(`SELECT * FROM weekly_local_offers WHERE scan_through=?
    AND (? OR expires_on IS NULL OR expires_on>=?) ORDER BY source_local_time DESC LIMIT ?`)
    .all(through, Number(includeExpired), localDate(), limit);
}
