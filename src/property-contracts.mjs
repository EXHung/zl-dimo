import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { z } from 'zod';
import { blobPath, groups, transaction } from './database.mjs';
import { MAX_CONTRACT_BYTES } from './dimo-client.mjs';
import { dateSchema, idSchema } from './extraction.mjs';
import { hasTable } from './properties.mjs';
import { fold, now, parse, sha256 } from './runtime.mjs';
import { listSupplierUpdates } from './supplier-updates.mjs';

export const ALLOWED_CONTRACT_MIME = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};
export const LEGACY_BLOCKED_EXTS = new Set(['.doc', '.xls']);

// A Zalo picture often has no file name, so its name was "attachment-3967": DIMO judges the type by the extension and
// refused it. A name with no extension gets the one its stored type gives (image/jpeg → .jpg); any other name is kept.
const MIME_EXTENSION = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx' };
export function contractFilename(filename, mediaType) {
  const name = String(filename ?? '');
  if (extname(name)) return name;
  return name + (MIME_EXTENSION[String(mediaType ?? '').split(';')[0].trim().toLowerCase()] ?? '');
}

export const contractRef = hash => 'file:' + String(hash).slice(0, 8);

function magicMatches(ext, bytes) {
  if (ext === '.pdf') return bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'));
  if (ext === '.png') return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (ext === '.jpg' || ext === '.jpeg') return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  if (ext === '.docx' || ext === '.xlsx') return bytes.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'));
  return false;
}

export function checkContractFormat(filename, sizeBytes = null) {
  const ext = extname(String(filename ?? '')).toLowerCase();
  if (LEGACY_BLOCKED_EXTS.has(ext)) {
    return {
      ok: false,
      code: 'LEGACY_FORMAT_BLOCKED',
      message: 'DIMO chưa nhận định dạng ' + ext + ', hãy lưu lại thành PDF, .docx hoặc .xlsx.',
    };
  }
  if (!Object.hasOwn(ALLOWED_CONTRACT_MIME, ext)) {
    return {
      ok: false,
      code: 'FILE_TYPE_NOT_ALLOWED',
      message: 'DIMO chỉ nhận hợp đồng dạng PDF, .docx, .xlsx hoặc ảnh (.png, .jpg).',
    };
  }
  if (sizeBytes !== null && (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_CONTRACT_BYTES)) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      message: 'Tệp hợp đồng vượt quá giới hạn 25 MB của DIMO.',
    };
  }
  return { ok: true, ext, media_type: ALLOWED_CONTRACT_MIME[ext] };
}

export function validateContractFile(dirs, { filename, sha256: expectedHash, size_bytes: sizeBytes }) {
  const format = checkContractFormat(filename, sizeBytes);
  if (!format.ok) return format;
  let path;
  try { path = blobPath(dirs, expectedHash); }
  catch { return { ok: false, code: 'CHECKSUM_MISMATCH', message: 'Mã SHA-256 của tệp không hợp lệ.' }; }
  if (!existsSync(path)) {
    return { ok: false, code: 'CONTRACT_FILE_MISSING', message: 'Không tìm thấy tệp gốc trong kho cục bộ.' };
  }
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_CONTRACT_BYTES) {
    return { ok: false, code: 'FILE_TOO_LARGE', message: 'Tệp trong kho vượt quá giới hạn 25 MB.' };
  }
  const bytes = readFileSync(path);
  if (bytes.length !== sizeBytes || sha256(bytes) !== expectedHash) {
    return { ok: false, code: 'CHECKSUM_MISMATCH', message: 'Nội dung tệp trong kho đã thay đổi so với SHA-256 đã lưu.' };
  }
  if (!magicMatches(format.ext, bytes)) {
    return { ok: false, code: 'FILE_CONTENT_MISMATCH', message: 'Nội dung tệp không khớp với phần mở rộng ' + format.ext + '.' };
  }
  return { ok: true, bytes, media_type: format.media_type, size_bytes: bytes.length };
}

function readSourceFile(db, sourceKind, fileId) {
  if (sourceKind === 'attachment') {
    const row = db.prepare(`SELECT a.id,a.name,a.mime,a.bytes,a.sha256,a.download_status,g.supplier,g.name AS group_name,m.sent_at
      FROM attachments a JOIN messages m ON m.id=a.message_id JOIN groups g ON g.id=m.group_id
      WHERE a.id=?`).get(fileId);
    if (!row || row.download_status !== 'stored' || !row.sha256 || !row.bytes) throw new Error('CONTRACT_FILE_NOT_AVAILABLE');
    return {
      source_kind: 'attachment',
      attachment_id: row.id,
      mail_file_id: null,
      sha256: row.sha256,
      filename: contractFilename(row.name || ('attachment-' + row.id), row.mime),
      media_type: row.mime ?? null,
      size_bytes: row.bytes,
      supplier: row.supplier ?? null,
      origin_label: row.group_name,
      origin_at: row.sent_at ?? null,
    };
  }
  const row = db.prepare(`SELECT f.id,f.name,f.mime,f.bytes,f.sha256,m.sender,m.subject,m.received_at
    FROM supplier_mail_files f JOIN supplier_mail m ON m.id=f.mail_id WHERE f.id=?`).get(fileId);
  if (!row || !row.sha256 || !row.bytes) throw new Error('CONTRACT_FILE_NOT_AVAILABLE');
  return {
    source_kind: 'mail_file',
    attachment_id: null,
    mail_file_id: row.id,
    sha256: row.sha256,
    filename: row.name,
    media_type: row.mime ?? null,
    size_bytes: row.bytes,
    supplier: row.sender ?? null,
    origin_label: row.subject,
    origin_at: row.received_at ?? null,
  };
}

export const contractConfirmSchema = z.strictObject({
  propertyId: idSchema,
  sourceKind: z.enum(['attachment', 'mail_file']),
  fileId: idSchema,
  contractNumber: z.string().trim().max(100).nullable().optional(),
  validFrom: z.union([dateSchema, z.literal('')]).nullable().optional(),
  validTo: z.union([dateSchema, z.literal('')]).nullable().optional(),
  supplier: z.string().trim().max(200).nullable().optional(),
  confirmed: z.literal(true),
});

export function confirmPropertyContract(db, dirs, input) {
  if (!hasTable(db, 'property_contracts')) throw new Error('CONTRACTS_NOT_AVAILABLE');
  const data = contractConfirmSchema.parse(input);
  const prop = db.prepare('SELECT id,name FROM properties WHERE id=?').get(data.propertyId);
  if (!prop) throw new Error('PROPERTY_NOT_FOUND');
  const file = readSourceFile(db, data.sourceKind, data.fileId);
  const validFrom = data.validFrom || null;
  const validTo = data.validTo || null;
  if (validFrom && validTo && validTo < validFrom) throw new Error('INVALID_DATE_RANGE');
  const format = checkContractFormat(file.filename, file.size_bytes);
  const cleanText = value => (value && String(value).trim()) ? String(value).trim() : null;
  return transaction(db, () => {
    const existing = data.sourceKind === 'attachment'
      ? db.prepare('SELECT id FROM property_contracts WHERE property_id=? AND attachment_id=?').get(data.propertyId, data.fileId)
      : db.prepare('SELECT id FROM property_contracts WHERE property_id=? AND mail_file_id=?').get(data.propertyId, data.fileId);
    const time = now();
    if (existing) {
      db.prepare(`UPDATE property_contracts SET sha256=?,filename=?,media_type=?,size_bytes=?,
        contract_number=?,valid_from=?,valid_to=?,supplier=?,status='confirmed',confirmed_by='operator',confirmed_at=? WHERE id=?`)
        .run(file.sha256, file.filename, file.media_type, file.size_bytes,
          cleanText(data.contractNumber), validFrom, validTo, cleanText(data.supplier) ?? file.supplier, time, existing.id);
      return {
        ...db.prepare('SELECT * FROM property_contracts WHERE id=?').get(existing.id),
        ref: contractRef(file.sha256),
        formatCheck: format,
      };
    }
    const id = Number(db.prepare(`INSERT INTO property_contracts
      (property_id,source_kind,attachment_id,mail_file_id,sha256,filename,media_type,size_bytes,
       contract_number,valid_from,valid_to,supplier,status,confirmed_by,confirmed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'confirmed','operator',?)`).run(
      data.propertyId, file.source_kind, file.attachment_id, file.mail_file_id,
      file.sha256, file.filename, file.media_type, file.size_bytes,
      cleanText(data.contractNumber), validFrom, validTo, cleanText(data.supplier) ?? file.supplier, time).lastInsertRowid);
    return {
      ...db.prepare('SELECT * FROM property_contracts WHERE id=?').get(id),
      ref: contractRef(file.sha256),
      formatCheck: format,
    };
  });
}

export const contractRejectSchema = z.strictObject({
  propertyId: idSchema,
  sourceKind: z.enum(['attachment', 'mail_file']),
  fileId: idSchema,
  confirmed: z.literal(true),
});

export function rejectPropertyContract(db, input) {
  if (!hasTable(db, 'property_contracts')) throw new Error('CONTRACTS_NOT_AVAILABLE');
  const data = contractRejectSchema.parse(input);
  const prop = db.prepare('SELECT id FROM properties WHERE id=?').get(data.propertyId);
  if (!prop) throw new Error('PROPERTY_NOT_FOUND');
  const file = readSourceFile(db, data.sourceKind, data.fileId);
  return transaction(db, () => {
    const existing = data.sourceKind === 'attachment'
      ? db.prepare('SELECT id FROM property_contracts WHERE property_id=? AND attachment_id=?').get(data.propertyId, data.fileId)
      : db.prepare('SELECT id FROM property_contracts WHERE property_id=? AND mail_file_id=?').get(data.propertyId, data.fileId);
    const time = now();
    if (existing) {
      db.prepare("UPDATE property_contracts SET status='rejected',confirmed_by='operator',confirmed_at=? WHERE id=?").run(time, existing.id);
      return { id: existing.id, status: 'rejected' };
    }
    const id = Number(db.prepare(`INSERT INTO property_contracts
      (property_id,source_kind,attachment_id,mail_file_id,sha256,filename,media_type,size_bytes,
       status,confirmed_by,confirmed_at)
      VALUES (?,?,?,?,?,?,?,?,'rejected','operator',?)`).run(
      data.propertyId, file.source_kind, file.attachment_id, file.mail_file_id,
      file.sha256, file.filename, file.media_type, file.size_bytes, time).lastInsertRowid);
    return { id, status: 'rejected' };
  });
}

const samePropertyName = (a, b) => {
  const left = fold(String(a ?? '').trim());
  const right = fold(String(b ?? '').trim());
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
};

export function listSuggestedContracts(db, dirs, propertyId) {
  if (!hasTable(db, 'properties')) return [];
  const prop = db.prepare('SELECT id,name,province_city FROM properties WHERE id=?').get(propertyId);
  if (!prop) return [];
  const decidedAttachments = new Set();
  const decidedMailFiles = new Set();
  if (hasTable(db, 'property_contracts')) {
    for (const row of db.prepare('SELECT attachment_id,mail_file_id FROM property_contracts WHERE property_id=?').all(propertyId)) {
      if (row.attachment_id) decidedAttachments.add(row.attachment_id);
      if (row.mail_file_id) decidedMailFiles.add(row.mail_file_id);
    }
  }

  const suggestions = [];
  const seen = new Set();

  // 1. Zalo attachments classified as contract_announcement or room_rate_sheet in supplier-updates.
  for (const group of groups(db, true)) {
    const updates = listSupplierUpdates(dirs, group.id, 30);
    const groupPropName = group.metadata?.property?.name ?? null;
    for (const update of updates) {
      const sheetProperties = [...new Set([
        ...update.rateSheets.map(item => item.property),
        ...update.policies.map(item => item.property),
        ...(groupPropName ? [groupPropName] : []),
      ])];
      const matchesUpdate = sheetProperties.some(name => samePropertyName(name, prop.name));
      for (const item of update.classifications) {
        const relevant = item.categories.includes('contract_announcement') || item.categories.includes('room_rate_sheet');
        if (!relevant) continue;
        const msgId = item.source.messageId;
        const attRows = item.source.attachmentId
          ? db.prepare(`SELECT a.*,m.body,m.sent_at FROM attachments a JOIN messages m ON m.id=a.message_id
              WHERE a.id=? AND a.download_status='stored' AND a.sha256 IS NOT NULL`).all(item.source.attachmentId)
          : db.prepare(`SELECT a.*,m.body,m.sent_at FROM attachments a JOIN messages m ON m.id=a.message_id
              WHERE a.message_id=? AND a.revision=m.revision AND a.download_status='stored' AND a.sha256 IS NOT NULL`).all(msgId);
        for (const att of attRows) {
          if (decidedAttachments.has(att.id) || seen.has('att:' + att.id)) continue;
          const filename = contractFilename(att.name || ('attachment-' + att.id), att.mime);
          if (!matchesUpdate && !samePropertyName(filename, prop.name) && !samePropertyName(att.body, prop.name)) continue;
          seen.add('att:' + att.id);
          const format = checkContractFormat(filename, att.bytes);
          suggestions.push({
            sourceKind: 'attachment',
            fileId: att.id,
            filename,
            sha256: att.sha256,
            size_bytes: att.bytes,
            media_type: att.mime,
            supplier: group.supplier ?? null,
            originLabel: group.name,
            originAt: att.sent_at ?? null,
            reason: item.categories.includes('contract_announcement') ? 'Thông báo hợp đồng' : 'Bảng giá hợp tác',
            formatCheck: format,
          });
        }
      }
    }
  }

  // 2. Email attachments linked to rate_sheet records matching this hotel.
  if (hasTable(db, 'supplier_mail_records') && hasTable(db, 'supplier_mail_files')) {
    const records = db.prepare(`SELECT r.mail_id,r.payload,m.sender,m.subject,m.received_at
      FROM supplier_mail_records r JOIN supplier_mail m ON m.id=r.mail_id
      WHERE r.kind='rate_sheet' ORDER BY m.received_at DESC LIMIT 200`).all();
    for (const row of records) {
      let payload;
      try { payload = parse(row.payload); } catch { continue; }
      if (!samePropertyName(payload.property, prop.name)) continue;
      const files = payload.sourceFile
        ? db.prepare('SELECT * FROM supplier_mail_files WHERE mail_id=? AND attachment_key=?').all(row.mail_id, payload.sourceFile)
        : db.prepare('SELECT * FROM supplier_mail_files WHERE mail_id=?').all(row.mail_id);
      for (const file of files) {
        if (decidedMailFiles.has(file.id) || seen.has('mail:' + file.id)) continue;
        seen.add('mail:' + file.id);
        const format = checkContractFormat(file.name, file.bytes);
        suggestions.push({
          sourceKind: 'mail_file',
          fileId: file.id,
          filename: file.name,
          sha256: file.sha256,
          size_bytes: file.bytes,
          media_type: file.mime,
          supplier: row.sender,
          originLabel: 'Email · ' + row.subject,
          originAt: row.received_at,
          reason: 'Bảng giá email',
          formatCheck: format,
        });
      }
    }
  }

  return suggestions;
}

export function listPropertyContracts(db, dirs, propertyId) {
  const confirmed = [];
  if (hasTable(db, 'property_contracts')) {
    const resultsMap = hasTable(db, 'dimo_item_results')
      ? new Map(db.prepare("SELECT * FROM dimo_item_results WHERE kind='contract'").all().map(row => [row.ref, row]))
      : new Map();
    const rows = db.prepare("SELECT * FROM property_contracts WHERE property_id=? AND status='confirmed' ORDER BY id DESC").all(propertyId);
    for (const row of rows) {
      const ref = contractRef(row.sha256);
      const format = checkContractFormat(row.filename, row.size_bytes);
      confirmed.push({
        ...row,
        ref,
        formatCheck: format,
        dimo: resultsMap.get(ref) ?? null,
      });
    }
  }
  const suggested = listSuggestedContracts(db, dirs, propertyId);
  return { confirmed, suggested };
}

export function listStoredContractCandidates(db, { term = '', limit = 60 } = {}) {
  const items = [];
  const query = term ? fold(term.trim()) : '';
  const matches = value => !query || fold(value).includes(query);
  const zalo = db.prepare(`SELECT a.id,a.name,a.mime,a.bytes,a.sha256,g.name AS group_name,m.sent_at
    FROM attachments a JOIN messages m ON m.id=a.message_id JOIN groups g ON g.id=m.group_id
    WHERE g.state='active' AND a.download_status='stored' AND a.sha256 IS NOT NULL AND a.name IS NOT NULL
    ORDER BY a.id DESC LIMIT 200`).all();
  for (const row of zalo) {
    if (!matches(row.name + ' ' + row.group_name)) continue;
    items.push({
      sourceKind: 'attachment',
      fileId: row.id,
      filename: row.name,
      size_bytes: row.bytes,
      originLabel: 'Zalo · ' + row.group_name,
      originAt: row.sent_at,
      formatCheck: checkContractFormat(row.name, row.bytes),
    });
  }
  if (hasTable(db, 'supplier_mail_files')) {
    const mail = db.prepare(`SELECT f.id,f.name,f.mime,f.bytes,f.sha256,m.subject,m.received_at
      FROM supplier_mail_files f JOIN supplier_mail m ON m.id=f.mail_id
      ORDER BY f.id DESC LIMIT 200`).all();
    for (const row of mail) {
      if (!matches(row.name + ' ' + row.subject)) continue;
      items.push({
        sourceKind: 'mail_file',
        fileId: row.id,
        filename: row.name,
        size_bytes: row.bytes,
        originLabel: 'Email · ' + row.subject,
        originAt: row.received_at,
        formatCheck: checkContractFormat(row.name, row.bytes),
      });
    }
  }
  return items.slice(0, limit);
}

// The stored copy of a file DIMO asks about (a pending contract or rate sheet names it only by SHA-256), as a source the
// dashboard's "open file" ticket accepts: a Zalo attachment of a group still followed, a supplier mail file, or a rate
// sheet file. Null when no stored copy has that hash.
export function storedFileBySha256(db, hash) {
  const value = String(hash ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/u.test(value)) return null;
  const attachment = db.prepare(`SELECT a.id,a.name FROM attachments a JOIN messages m ON m.id=a.message_id JOIN groups g ON g.id=m.group_id
    WHERE a.sha256=? AND a.download_status='stored' AND g.state!='removed' ORDER BY a.id DESC LIMIT 1`).get(value);
  if (attachment) return { kind: 'attachment', id: attachment.id, name: attachment.name || null };
  if (hasTable(db, 'supplier_mail_files')) {
    const mail = db.prepare('SELECT id,name FROM supplier_mail_files WHERE sha256=? ORDER BY id DESC LIMIT 1').get(value);
    if (mail) return { kind: 'mail_file', id: mail.id, name: mail.name || null };
  }
  if (hasTable(db, 'rate_sheets')) {
    const sheet = db.prepare('SELECT id,file_name FROM rate_sheets WHERE file_sha256=? ORDER BY id DESC LIMIT 1').get(value);
    if (sheet) return { kind: 'rate_sheet', id: sheet.id, name: sheet.file_name || null };
  }
  return null;
}

// Pending DIMO items with the stored file each one is about, so the operator can open it before deciding.
export function withPendingFiles(db, pending) {
  if (!Array.isArray(pending?.items)) return pending;
  return {
    ...pending,
    items: pending.items.map(item => {
      const hash = item?.kind === 'contract' ? item.incoming?.sha256 : item?.kind === 'rate_sheet' ? item.incoming?.file?.sha256 : null;
      const file = hash ? storedFileBySha256(db, hash) : null;
      return file ? { ...item, local_file: file } : item;
    }),
  };
}

// A decide reply carries DIMO's refreshed pending list (or, when stale, DIMO's new copy of one item); give it the stored
// files too, or the file names on the cards that stay on screen stop being links after every decision.
export function pendingReplyWithFiles(db, reply) {
  const pending = reply?.pending;
  if (Array.isArray(pending)) return { ...reply, pending: withPendingFiles(db, { items: pending }).items };
  if (pending && typeof pending === 'object') return { ...reply, pending: withPendingFiles(db, { items: [pending] }).items[0] };
  return reply;
}
