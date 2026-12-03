import { z } from 'zod';
import { attachmentText, attachmentsFor, messageById, transaction } from './database.mjs';
import { fold, json, now, parse, sha256 } from './runtime.mjs';

const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const fieldName = z.enum(['name', 'province_city', 'address', 'phone', 'email', 'star_rating', 'website_url']);
const httpUrl = z.url().max(500).refine(value => {
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
});

const slug = value => fold(String(value ?? '').normalize('NFKC'))
  .replace(/[^a-z0-9]+/gu, '-')
  .replace(/^-+|-+$/gu, '');

export function propertyKey(name, provinceCity = null) {
  const base = slug(name);
  if (!base) throw new Error('PROPERTY_NAME_REQUIRED');
  const province = provinceCity ? slug(provinceCity) : '';
  const combined = province ? base + '--' + province : base;
  if (combined.length <= 180) return combined;
  return combined.slice(0, 171).replace(/-+$/gu, '') + '-' + sha256(combined).slice(0, 8);
}

export const propertyRef = key => 'prop:' + key;

export function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

export function hasColumn(db, table, column) {
  if (!hasTable(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some(col => col.name === column);
}

export const hasPropertiesTable = db => hasTable(db, 'properties');

function mergeEvidence(existing, incoming) {
  const seen = new Set();
  const merged = [];
  for (const item of [...existing, ...incoming]) {
    if (!item || typeof item !== 'object') continue;
    const identity = json([
      item.message_id ?? null, item.attachment_id ?? null,
      item.excerpt ?? '', item.fields ?? [],
    ]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    merged.push(item);
    if (merged.length >= 20) break;
  }
  return merged;
}

function hydrate(row) {
  if (!row) return null;
  let evidence = [];
  try {
    const parsed = parse(row.evidence ?? '[]');
    if (Array.isArray(parsed)) evidence = parsed;
  } catch {}
  return {
    id: row.id,
    property_key: row.property_key,
    ref: propertyRef(row.property_key),
    name: row.name,
    province_city: row.province_city ?? null,
    address: row.address ?? null,
    phone: row.phone ?? null,
    email: row.email ?? null,
    star_rating: row.star_rating ?? null,
    website_url: row.website_url ?? null,
    google_maps_url: row.google_maps_url ?? null,
    maps_status: row.maps_status ?? null,
    maps_evidence: (() => { try { return row.maps_evidence ? parse(row.maps_evidence) : null; } catch { return null; } })(),
    gdrive_album_url: row.gdrive_album_url ?? null,
    evidence,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function ensureProperty(db, input) {
  if (!hasPropertiesTable(db)) return null;
  const name = String(input?.name ?? '').trim();
  if (!name) return null;
  const provinceCity = input.province_city?.trim() || null;
  const key = propertyKey(name, provinceCity);
  const time = now();
  let existing = db.prepare('SELECT * FROM properties WHERE property_key=?').get(key);
  if (!existing && provinceCity) {
    // If a profile for the same hotel name already exists without province, enrich it rather than splitting.
    const bareKey = propertyKey(name, null);
    const bare = db.prepare('SELECT * FROM properties WHERE property_key=?').get(bareKey);
    if (bare && !bare.province_city) existing = bare;
  } else if (!existing && !provinceCity) {
    // If exactly one profile already exists for this hotel name (with a province), reuse it.
    const barePrefix = propertyKey(name, null) + '--';
    const matches = db.prepare("SELECT * FROM properties WHERE property_key LIKE ? ESCAPE '\\' ORDER BY id LIMIT 2")
      .all(barePrefix.replace(/[\\%_]/g, '\\$&') + '%');
    if (matches.length === 1) existing = matches[0];
  }
  const incomingEvidence = Array.isArray(input.evidence) ? input.evidence : [];
  if (existing) {
    const nextProvince = existing.province_city ?? provinceCity;
    let nextKey = existing.property_key;
    if (!existing.province_city && provinceCity) {
      const candidateKey = propertyKey(existing.name, provinceCity);
      const clash = db.prepare('SELECT id FROM properties WHERE property_key=? AND id!=?').get(candidateKey, existing.id);
      if (!clash) nextKey = candidateKey;
    }
    const next = {
      property_key: nextKey,
      name: input.overwriteName ? name : existing.name,
      province_city: input.province_city !== undefined && input.province_city !== null ? provinceCity : existing.province_city,
      address: input.address !== undefined && input.address !== null ? input.address.trim() : existing.address,
      phone: input.phone !== undefined && input.phone !== null ? input.phone.trim() : existing.phone,
      email: input.email !== undefined && input.email !== null ? input.email.trim() : existing.email,
      star_rating: input.star_rating !== undefined && input.star_rating !== null ? input.star_rating : existing.star_rating,
      website_url: input.website_url !== undefined && input.website_url !== null ? input.website_url.trim() : existing.website_url,
      evidence: mergeEvidence(hydrate(existing).evidence, incomingEvidence),
    };
    const changed = next.property_key !== existing.property_key || next.name !== existing.name ||
      next.province_city !== existing.province_city || next.address !== existing.address ||
      next.phone !== existing.phone || next.email !== existing.email ||
      next.star_rating !== existing.star_rating || next.website_url !== existing.website_url ||
      json(next.evidence) !== existing.evidence;
    if (changed) {
      db.prepare(`UPDATE properties SET property_key=?,name=?,province_city=?,address=?,phone=?,email=?,
        star_rating=?,website_url=?,evidence=?,updated_at=? WHERE id=?`)
        .run(next.property_key, next.name, next.province_city ?? nextProvince, next.address, next.phone, next.email,
          next.star_rating, next.website_url, json(next.evidence), time, existing.id);
    }
    return hydrate(db.prepare('SELECT * FROM properties WHERE id=?').get(existing.id));
  }
  const evidence = mergeEvidence([], incomingEvidence);
  const id = Number(db.prepare(`INSERT INTO properties
    (property_key,name,province_city,address,phone,email,star_rating,website_url,evidence,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    key, name, provinceCity, input.address?.trim() ?? null, input.phone?.trim() ?? null,
    input.email?.trim() ?? null, input.star_rating ?? null, input.website_url?.trim() ?? null,
    json(evidence), time, time).lastInsertRowid);
  return hydrate(db.prepare('SELECT * FROM properties WHERE id=?').get(id));
}

export function backfillProperties(db) {
  if (!hasPropertiesTable(db) || !hasColumn(db, 'promotions', 'property_id')) return 0;
  const rows = db.prepare('SELECT id,property,location FROM promotions WHERE property IS NOT NULL AND property_id IS NULL ORDER BY id').all();
  if (!rows.length) return 0;
  return transaction(db, () => {
    let linked = 0;
    const update = db.prepare('UPDATE promotions SET property_id=? WHERE id=?');
    for (const row of rows) {
      const prop = ensureProperty(db, { name: row.property, province_city: row.location });
      if (prop) {
        update.run(prop.id, row.id);
        linked++;
      }
    }
    return linked;
  });
}

export const propertyFactsInput = z.strictObject({
  groupId: identifier,
  name: z.string().trim().min(1).max(200),
  province_city: z.string().trim().min(1).max(200).nullable().optional(),
  address: z.string().trim().min(1).max(500).nullable().optional(),
  phone: z.string().trim().min(1).max(100).nullable().optional(),
  email: z.email().max(200).nullable().optional(),
  star_rating: z.number().int().min(1).max(5).nullable().optional(),
  website_url: httpUrl.nullable().optional(),
  sources: z.array(z.strictObject({
    message_id: idSchema,
    attachment_id: idSchema.optional(),
    fields: z.array(fieldName).min(1).max(7).optional(),
    excerpt: z.string().trim().min(1).max(380),
  })).min(1).max(12),
});

export function savePropertyFacts(db, input, { vision = true } = {}) {
  const data = propertyFactsInput.parse(input);
  const flat = text => (text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
  const verifiedSources = data.sources.map(source => {
    const message = messageById(db, source.message_id);
    if (!message || message.recalled || message.group_id !== data.groupId) {
      throw new Error('EVIDENCE_SCOPE_MISMATCH');
    }
    const attachment = source.attachment_id
      ? attachmentsFor(db, message.id).find(file => file.id === source.attachment_id)
      : null;
    if (source.attachment_id && !attachment) throw new Error('EVIDENCE_ATTACHMENT_MISMATCH');
    const body = attachment ? attachmentText(db, attachment.id) : message.body;
    const unverifiedImage = !!attachment && attachment.kind === 'image' && attachment.download_status === 'stored' &&
      attachment.ocr_status !== 'complete';
    if (unverifiedImage && !vision) throw new Error('IMAGE_REQUIRES_VISION_ENGINE');
    if (attachment && !body && !unverifiedImage) throw new Error('EVIDENCE_NOT_AVAILABLE');
    if (!unverifiedImage && (body ? !flat(body).includes(flat(source.excerpt)) : !attachment)) {
      throw new Error('EVIDENCE_EXCERPT_MISMATCH');
    }
    return {
      fields: source.fields ?? null,
      message_id: message.id,
      revision: message.revision,
      attachment_id: attachment?.id ?? null,
      group_id: message.group_id,
      group_name: message.group_name,
      sent_at: message.sent_at ?? message.collected_at,
      excerpt: source.excerpt,
      ...(unverifiedImage ? { unverified_image: true } : {}),
    };
  });
  return transaction(db, () => {
    const saved = ensureProperty(db, {
      name: data.name,
      province_city: data.province_city ?? null,
      address: data.address ?? null,
      phone: data.phone ?? null,
      email: data.email ?? null,
      star_rating: data.star_rating ?? null,
      website_url: data.website_url ?? null,
      evidence: verifiedSources,
    });
    if (hasColumn(db, 'promotions', 'property_id')) {
      const unlinked = db.prepare('SELECT id,property,location FROM promotions WHERE property_id IS NULL AND property IS NOT NULL').all();
      const targetName = fold(saved.name);
      const link = db.prepare('UPDATE promotions SET property_id=? WHERE id=?');
      for (const row of unlinked) {
        if (fold(row.property) === targetName && (!row.location || !saved.province_city || fold(row.location) === fold(saved.province_city))) {
          link.run(saved.id, row.id);
        }
      }
    }
    return saved;
  });
}

export const propertyUpdateSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(200),
  province_city: z.string().trim().max(200).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  phone: z.string().trim().max(100).nullable().optional(),
  email: z.union([z.email().max(200), z.literal('')]).nullable().optional(),
  star_rating: z.union([z.number().int().min(1).max(5), z.literal('')]).nullable().optional(),
  website_url: z.union([httpUrl, z.literal('')]).nullable().optional(),
  confirmed: z.literal(true),
});

export function updateProperty(db, input) {
  if (!hasPropertiesTable(db)) throw new Error('PROPERTIES_NOT_AVAILABLE');
  const data = propertyUpdateSchema.parse(input);
  const clean = value => {
    if (value === undefined || value === null) return null;
    const trimmed = String(value).trim();
    return trimmed ? trimmed : null;
  };
  return transaction(db, () => {
    const existing = db.prepare('SELECT * FROM properties WHERE id=?').get(data.id);
    if (!existing) throw new Error('PROPERTY_NOT_FOUND');
    const name = data.name.trim();
    const provinceCity = clean(data.province_city);
    const nextKey = propertyKey(name, provinceCity);
    const conflict = db.prepare('SELECT id FROM properties WHERE property_key=? AND id!=?').get(nextKey, data.id);
    if (conflict) throw new Error('PROPERTY_KEY_CONFLICT');
    const star = data.star_rating === '' || data.star_rating === null || data.star_rating === undefined
      ? null : Number(data.star_rating);
    db.prepare(`UPDATE properties SET property_key=?,name=?,province_city=?,address=?,phone=?,email=?,
      star_rating=?,website_url=?,updated_at=? WHERE id=?`).run(
      nextKey, name, provinceCity, clean(data.address), clean(data.phone), clean(data.email),
      star, clean(data.website_url), now(), data.id);
    return hydrate(db.prepare('SELECT * FROM properties WHERE id=?').get(data.id));
  });
}

export const propertyMergeSchema = z.strictObject({
  sourceId: idSchema,
  targetId: idSchema,
  confirmed: z.literal(true),
});

export function mergeProperties(db, sourceId, targetId) {
  if (!hasPropertiesTable(db)) throw new Error('PROPERTIES_NOT_AVAILABLE');
  if (sourceId === targetId) throw new Error('INVALID_ARGUMENTS');
  return transaction(db, () => {
    const source = db.prepare('SELECT * FROM properties WHERE id=?').get(sourceId);
    const target = db.prepare('SELECT * FROM properties WHERE id=?').get(targetId);
    if (!source || !target) throw new Error('PROPERTY_NOT_FOUND');
    const sourceObj = hydrate(source);
    const targetObj = hydrate(target);
    const mergedEvidence = mergeEvidence(targetObj.evidence, sourceObj.evidence);
    const nextProvince = target.province_city ?? source.province_city;
    let nextKey = target.property_key;
    if (!target.province_city && nextProvince) {
      const candidateKey = propertyKey(target.name, nextProvince);
      const clash = db.prepare('SELECT id FROM properties WHERE property_key=? AND id NOT IN (?,?)').get(candidateKey, targetId, sourceId);
      if (!clash) nextKey = candidateKey;
    }
    const time = now();
    let movedPromotions = 0;
    if (hasColumn(db, 'promotions', 'property_id')) {
      movedPromotions = db.prepare('UPDATE promotions SET property_id=? WHERE property_id=?').run(targetId, sourceId).changes;
    }
    let movedContracts = 0;
    if (hasTable(db, 'property_contracts')) {
      const rows = db.prepare('SELECT * FROM property_contracts WHERE property_id=?').all(sourceId);
      for (const row of rows) {
        const duplicate = row.attachment_id
          ? db.prepare('SELECT id,status FROM property_contracts WHERE property_id=? AND attachment_id=?').get(targetId, row.attachment_id)
          : db.prepare('SELECT id,status FROM property_contracts WHERE property_id=? AND mail_file_id=?').get(targetId, row.mail_file_id);
        if (duplicate) {
          if (duplicate.status !== 'confirmed' && row.status === 'confirmed') {
            db.prepare('DELETE FROM property_contracts WHERE id=?').run(duplicate.id);
            db.prepare('UPDATE property_contracts SET property_id=? WHERE id=?').run(targetId, row.id);
            movedContracts++;
          } else {
            db.prepare('DELETE FROM property_contracts WHERE id=?').run(row.id);
          }
        } else {
          db.prepare('UPDATE property_contracts SET property_id=? WHERE id=?').run(targetId, row.id);
          movedContracts++;
        }
      }
    }
    if (hasTable(db, 'room_photos')) {
      // Photos of the same Drive file stay once, on the profile that is kept.
      db.prepare(`DELETE FROM room_photos WHERE property_id=? AND file_id IN (SELECT file_id FROM room_photos WHERE property_id=?)`)
        .run(sourceId, targetId);
      db.prepare('UPDATE room_photos SET property_id=? WHERE property_id=?').run(targetId, sourceId);
    }
    if (hasColumn(db, 'properties', 'gdrive_album_url') && !target.gdrive_album_url && source.gdrive_album_url) {
      db.prepare('UPDATE properties SET gdrive_album_url=? WHERE id=?').run(source.gdrive_album_url, targetId);
    }
    db.prepare('DELETE FROM properties WHERE id=?').run(sourceId);
    db.prepare(`UPDATE properties SET property_key=?,province_city=?,address=?,phone=?,email=?,
      star_rating=?,website_url=?,evidence=?,updated_at=? WHERE id=?`).run(
      nextKey,
      nextProvince,
      target.address ?? source.address,
      target.phone ?? source.phone,
      target.email ?? source.email,
      target.star_rating ?? source.star_rating,
      target.website_url ?? source.website_url,
      json(mergedEvidence),
      time,
      targetId,
    );
    return {
      property: hydrate(db.prepare('SELECT * FROM properties WHERE id=?').get(targetId)),
      mergedFrom: sourceId,
      movedPromotions,
      movedContracts,
    };
  });
}

export function listProperties(db, { term = '', offset = 0, limit = 50 } = {}) {
  if (!hasPropertiesTable(db)) return { rows: [], next: null, total: 0 };
  const hasPropCol = hasColumn(db, 'promotions', 'property_id');
  const hasContracts = hasTable(db, 'property_contracts');
  const hasResults = hasTable(db, 'dimo_item_results');
  const rows = db.prepare('SELECT * FROM properties ORDER BY name COLLATE NOCASE, id').all();
  const query = term ? fold(term.trim()) : '';
  const filtered = query ? rows.filter(row =>
    fold([row.name, row.province_city, row.address, row.phone].filter(Boolean).join(' ')).includes(query)) : rows;
  const page = filtered.slice(offset, offset + limit);
  const next = filtered.length > offset + limit ? offset + limit : null;
  const promoCounts = hasPropCol
    ? db.prepare(`SELECT property_id, COUNT(*) AS total,
        SUM(CASE WHEN status='active' AND NOT EXISTS(SELECT 1 FROM promotion_archives a WHERE a.promotion_id=promotions.id) THEN 1 ELSE 0 END) AS active
        FROM promotions WHERE property_id IS NOT NULL GROUP BY property_id`).all()
    : [];
  const countMap = new Map(promoCounts.map(row => [row.property_id, { total: row.total, active: row.active ?? 0 }]));
  const contractCounts = hasContracts
    ? db.prepare("SELECT property_id, COUNT(*) AS confirmed FROM property_contracts WHERE status='confirmed' GROUP BY property_id").all()
    : [];
  const contractMap = new Map(contractCounts.map(row => [row.property_id, row.confirmed]));
  const dimoMap = hasResults
    ? new Map(db.prepare(`SELECT ref,result,dimo_id,message,updated_at${hasColumn(db, 'dimo_item_results', 'album_result')
      ? ',maps_result,album_result,album_pending_id,warnings' : ''} FROM dimo_item_results WHERE kind='hotel'`).all().map(row => [row.ref, row]))
    : new Map();
  return {
    rows: page.map(row => {
      const item = hydrate(row);
      const counts = countMap.get(item.id) ?? { total: 0, active: 0 };
      return {
        ...item,
        promotion_count: counts.total,
        active_promotion_count: counts.active,
        contract_count: contractMap.get(item.id) ?? 0,
        dimo: dimoMap.get(item.ref) ?? null,
      };
    }),
    next,
    total: filtered.length,
  };
}

export function getProperty(db, id) {
  if (!hasPropertiesTable(db)) return null;
  const row = db.prepare('SELECT * FROM properties WHERE id=?').get(id);
  return hydrate(row);
}
