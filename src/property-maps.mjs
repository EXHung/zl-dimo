// The Google Maps place of a hotel, found by the analysis on the web and checked against the hotel's own website.
// Only a link that opens one place is kept, and only when the hotel name and address on the official site and on that
// place agree with the hotel profile. Several branches with the same name, a short link or missing proof leave the
// link empty and the hotel in review; a link a person confirmed is never replaced by the model.
import { z } from 'zod';
import { idSchema } from './extraction.mjs';
import { hasColumn, hasTable } from './properties.mjs';
import { fold, json, now, parse } from './runtime.mjs';
import { transaction } from './database.mjs';

const text = z.string().trim().min(1).max(500);
const httpsUrl = z.url().max(1000).refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}, 'https URL required');

const candidate = z.strictObject({ name: text, address: text.nullable().optional(), url: httpsUrl.nullable().optional() });
export const propertyLocationInput = z.strictObject({
  propertyId: idSchema,
  status: z.enum(['matched', 'ambiguous', 'not_found']),
  google_maps_url: httpsUrl.nullable(),
  evidence: z.strictObject({
    official_url: httpsUrl,
    official_name: text,
    official_address: text,
    maps_name: text.nullable(),
    maps_address: text.nullable(),
    checked_at: z.iso.datetime({ offset: true }),
    queries: z.array(text).min(1).max(6),
  }).nullable(),
  candidates: z.array(candidate).max(6).default([]),
  note: text.nullable().optional(),
});

const googleHosts = new Set(['www.google.com', 'google.com', 'maps.google.com', 'www.google.com.vn', 'google.com.vn']);

// A link that opens exactly one place: /maps/place/<name>/… (with its place data or coordinates), ?cid=<number>,
// or the Maps URL API with query_place_id. Short links (maps.app.goo.gl) and searches are not a place.
export function placeUrlIssue(value) {
  let url;
  try { url = new URL(value); } catch { return 'maps_url_invalid'; }
  if (url.protocol !== 'https:') return 'maps_url_invalid';
  if (/(^|\.)goo\.gl$/u.test(url.hostname)) return 'maps_short_link';
  if (!googleHosts.has(url.hostname)) return 'maps_url_not_google';
  if (url.hostname === 'maps.google.com' || url.pathname === '/maps') {
    return /^\d{5,25}$/u.test(url.searchParams.get('cid') ?? '') ? null : 'maps_url_not_place';
  }
  if (/^\/maps\/place\/[^/]+\/(?:@-?\d|data=)/u.test(url.pathname) || /^\/maps\/place\/[^/]+\/?$/u.test(url.pathname) && /!1s0x/u.test(url.href)) return null;
  if (url.pathname === '/maps/search/' && url.searchParams.get('api') === '1' && url.searchParams.get('query_place_id')) return null;
  return 'maps_url_not_place';
}

const shortHosts = new Set(['maps.app.goo.gl', 'goo.gl']);
const trackingParams = ['entry', 'g_ep', 'skid', 'g_st', 'shorturl'];

// The Maps app shares short links (maps.app.goo.gl). DIMO wants the place link itself, so follow the short link's
// redirects (at most 3, only through goo.gl to a Google Maps host) and keep the place URL without share tracking.
// Any other link is returned as it is.
export async function expandMapsShortLink(value, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  let current;
  try { current = new URL(value); } catch { return value; }
  if (current.protocol !== 'https:' || !shortHosts.has(current.hostname)) return value;
  for (let hop = 0; hop < 3; hop++) {
    let response;
    try {
      response = await fetchImpl(current.href, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch { throw new Error('MAPS_SHORT_LINK_UNRESOLVED'); }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!location) throw new Error('MAPS_SHORT_LINK_UNRESOLVED');
    const next = new URL(location, current);
    if (next.protocol !== 'https:') throw new Error('MAPS_SHORT_LINK_UNRESOLVED');
    if (googleHosts.has(next.hostname)) {
      for (const key of trackingParams) next.searchParams.delete(key);
      return next.href;
    }
    if (!shortHosts.has(next.hostname)) throw new Error('MAPS_SHORT_LINK_UNRESOLVED');
    current = next;
  }
  throw new Error('MAPS_SHORT_LINK_UNRESOLVED');
}

const words = value => fold(String(value ?? '')).replace(/[^a-z0-9]+/gu, ' ').trim().split(' ').filter(Boolean);
const generic = new Set(['khach', 'san', 'hotel', 'resort', 'spa', 'and', 'the', 'homestay', 'villa', 'boutique', 'tp', 'thanh', 'pho',
  'tinh', 'quan', 'huyen', 'phuong', 'xa', 'duong', 'so', 'viet', 'nam', 'vietnam', 'city', 'province', 'street', 'road', 'ward']);
const core = value => words(value).filter(word => !generic.has(word) && word.length > 1);
const contains = (haystack, needle) => {
  const set = new Set(words(haystack));
  const wanted = core(needle);
  return wanted.length > 0 && wanted.every(word => set.has(word));
};
// Two addresses name the same place when the house number (if any) and most of the distinctive words agree.
function sameAddress(a, b) {
  const left = core(a);
  const right = new Set(core(b));
  if (!left.length || !right.size) return false;
  const numbers = left.filter(word => /^\d/u.test(word));
  if (numbers.length && !numbers.some(word => right.has(word))) return false;
  return left.filter(word => right.has(word)).length / left.length >= 0.6;
}

const hasMaps = db => hasTable(db, 'properties') && hasColumn(db, 'properties', 'google_maps_url');

// Checks the model's finding and stores it: a verified place link (status matched), or no link and status needs_review.
export function savePropertyLocation(db, input, { engine = null } = {}) {
  if (!hasMaps(db)) throw new Error('MAPS_NOT_AVAILABLE');
  const value = propertyLocationInput.parse(input);
  return transaction(db, () => {
    const property = db.prepare('SELECT * FROM properties WHERE id=?').get(value.propertyId);
    if (!property) throw new Error('PROPERTY_NOT_FOUND');
    if (property.maps_status === 'confirmed') return { property_id: property.id, status: 'confirmed', google_maps_url: property.google_maps_url, unchanged: true };
    const issues = [];
    if (value.status !== 'matched') issues.push(value.status === 'ambiguous' ? 'maps_ambiguous' : 'maps_not_found');
    if (value.status === 'matched') {
      if (!value.google_maps_url || !value.evidence) issues.push('maps_evidence_missing');
      else {
        const urlIssue = placeUrlIssue(value.google_maps_url);
        if (urlIssue) issues.push(urlIssue);
        const official = new URL(value.evidence.official_url).hostname;
        if (official.endsWith('google.com') || official.endsWith('goo.gl')) issues.push('official_site_missing');
        if (!contains(value.evidence.official_name, property.name) && !contains(property.name, value.evidence.official_name)) {
          issues.push('official_name_mismatch');
        }
        if (!value.evidence.maps_name || !(contains(value.evidence.maps_name, property.name) || contains(property.name, value.evidence.maps_name))) {
          issues.push('maps_name_mismatch');
        }
        if (!value.evidence.maps_address || !sameAddress(value.evidence.official_address, value.evidence.maps_address)) {
          issues.push('maps_address_mismatch');
        }
        if (property.province_city && !contains(value.evidence.official_address, property.province_city)) issues.push('province_mismatch');
        if (property.address && !sameAddress(property.address, value.evidence.official_address)) issues.push('profile_address_mismatch');
        // Other places with the hotel's name in the same area: when the partner's contract/profile already pins
        // the exact address (agreeing with both the official site and Maps), another branch at a different address
        // is already ruled out and does not block matching.
        const disambiguatedByProfile = Boolean(
          property.address &&
          sameAddress(property.address, value.evidence.official_address) &&
          value.evidence.maps_address &&
          sameAddress(property.address, value.evidence.maps_address),
        );
        const branches = value.candidates.filter(item => contains(item.name, property.name) &&
          (!item.url || item.url !== value.google_maps_url) &&
          (!item.address || !sameAddress(item.address, value.evidence.maps_address ?? '')) &&
          !(disambiguatedByProfile && item.address && !sameAddress(item.address, property.address)));
        if (branches.length) issues.push('maps_other_branches');
      }
    }
    const status = issues.length ? 'needs_review' : 'matched';
    const evidence = { ...value.evidence, candidates: value.candidates, note: value.note ?? null, issues,
      proposed_url: value.google_maps_url, engine, saved_at: now() };
    db.prepare('UPDATE properties SET google_maps_url=?,maps_status=?,maps_evidence=?,updated_at=? WHERE id=?')
      .run(status === 'matched' ? value.google_maps_url : null, status, json(evidence), now(), property.id);
    return { property_id: property.id, status, google_maps_url: status === 'matched' ? value.google_maps_url : null, issues };
  });
}

export const propertyLocationReview = z.strictObject({
  id: idSchema,
  google_maps_url: httpsUrl.nullable(),
  confirmed: z.literal(true),
});

// A person sets or clears the link; a confirmed link is the one DIMO receives and the model leaves alone.
export function confirmPropertyLocation(db, input, { by = 'operator' } = {}) {
  if (!hasMaps(db)) throw new Error('MAPS_NOT_AVAILABLE');
  const value = propertyLocationReview.parse(input);
  if (value.google_maps_url && placeUrlIssue(value.google_maps_url)) throw new Error('MAPS_URL_NOT_PLACE');
  const property = db.prepare('SELECT * FROM properties WHERE id=?').get(value.id);
  if (!property) throw new Error('PROPERTY_NOT_FOUND');
  const evidence = { ...(property.maps_evidence ? parse(property.maps_evidence) : {}), confirmed_by: by, confirmed_at: now() };
  db.prepare('UPDATE properties SET google_maps_url=?,maps_status=?,maps_evidence=?,updated_at=? WHERE id=?')
    .run(value.google_maps_url, value.google_maps_url ? 'confirmed' : 'needs_review', json(evidence), now(), value.id);
  return { id: value.id, google_maps_url: value.google_maps_url, maps_status: value.google_maps_url ? 'confirmed' : 'needs_review' };
}

// Hotels the analysis still has to locate: no checked link yet and not already waiting for a person.
export function propertiesWithoutMaps(db, { limit = 10 } = {}) {
  if (!hasMaps(db)) return [];
  return db.prepare(`SELECT id,name,province_city,address,website_url,phone FROM properties
    WHERE maps_status IS NULL ORDER BY id LIMIT ?`).all(limit);
}

export function mapsForSync(row) {
  if (!row.google_maps_url || !['matched', 'confirmed'].includes(row.maps_status)) return null;
  const evidence = row.maps_evidence ? parse(row.maps_evidence) : {};
  return {
    google_maps_url: row.google_maps_url,
    google_maps_source: Object.fromEntries(Object.entries({
      method: row.maps_status === 'confirmed' ? 'operator' : 'web_verified',
      official_url: evidence.official_url, checked_at: evidence.confirmed_at ?? evidence.checked_at,
    }).filter(([, item]) => item)),
  };
}
