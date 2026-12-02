import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { blobPath, openStore, setSetting, setting, transaction } from './database.mjs';
import { json, maxAttachment, now, parse, privateDirectory, sha256 } from './runtime.mjs';
import { hasMailTables,maxMailFile } from './supplier-mail.mjs';

const marker = 'DIMO SQLite backup v1';

function hashFile(file) {
  const input = openSync(file, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let size;
    while ((size = readSync(input, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally { closeSync(input); }
}

function readBlob(path, hash) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > Math.max(maxAttachment,maxMailFile)) throw new Error('ATTACHMENT_INTEGRITY_ERROR');
  const bytes = readFileSync(path);
  if (sha256(bytes) !== hash) throw new Error('ATTACHMENT_INTEGRITY_ERROR');
  return bytes;
}

function verifySnapshot(db) {
  if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()) throw new Error('BACKUP_INTEGRITY_ERROR');
}

function referencedBlobs(db) {
  const mail=hasMailTables(db) ? ' UNION SELECT sha256 FROM supplier_mail_files' : '';
  return db.prepare("SELECT DISTINCT sha256 FROM attachments WHERE download_status='stored' AND sha256 IS NOT NULL"+mail+' ORDER BY sha256')
    .all().map(row=>row.sha256);
}

export async function createBackup(db, dirs) {
  privateDirectory(dirs.backups);
  const id = now().replace(/[:.]/g, '-') + '-' + randomUUID();
  const target = join(dirs.backups, id);
  const partial = target + '.part';
  mkdirSync(partial, { mode: 0o700 });
  try {
    const snapshot = join(partial, 'dimo.sqlite');
    await backup(db, snapshot);
    const read = new DatabaseSync(snapshot, { readOnly: true });
    let checksums;
    try {
      verifySnapshot(read);
      checksums = referencedBlobs(read);
    } finally {
      read.close();
    }
    privateDirectory(join(partial, 'attachments'));
    for (const hash of checksums) {
      const bytes = readBlob(blobPath(dirs, hash), hash);
      writeFileSync(join(partial, 'attachments', hash), bytes, { mode: 0o600, flag: 'wx' });
    }
    writeFileSync(join(partial, 'manifest.json'), json({
      format: marker, mode: dirs.mode, time: now(), attachments: checksums.length,
      sqlite_sha256: hashFile(snapshot),
    }) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(partial, target);
    return target;
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

export function restoreBackup(directory, dirs) {
  if (!isAbsolute(directory)) throw new Error('ABSOLUTE_BACKUP_PATH_REQUIRED');
  if (existsSync(dirs.root)) throw new Error('RESTORE_REQUIRES_NEW_DIRECTORY');
  const target = realpathSync(directory);
  const snapshot = join(target, 'dimo.sqlite');
  const manifest = parse(readFileSync(join(target, 'manifest.json'), 'utf8'));
  if (manifest.format !== marker || manifest.mode !== dirs.mode ||
      hashFile(snapshot) !== manifest.sqlite_sha256) throw new Error('BACKUP_INTEGRITY_ERROR');
  const read = new DatabaseSync(snapshot, { readOnly: true });
  let checksums;
  try {
    verifySnapshot(read);
    if (setting(read, 'mode') !== dirs.mode) throw new Error('DATA_DIRECTORY_MODE_MISMATCH');
    checksums = referencedBlobs(read);
    if (checksums.length !== manifest.attachments) throw new Error('BACKUP_INTEGRITY_ERROR');
  } finally {
    read.close();
  }
  const partial = dirs.root + '.' + randomUUID() + '.part';
  try {
    privateDirectory(join(partial, 'attachments'));
    copyFileSync(snapshot, join(partial, 'dimo.sqlite'));
    for (const hash of checksums) {
      const bytes = readBlob(blobPath({ attachments: join(target, 'attachments') }, hash), hash);
      writeFileSync(join(partial, 'attachments', hash), bytes, { mode: 0o600, flag: 'wx' });
    }
    const db = openStore({ root: partial, db: join(partial, 'dimo.sqlite'), mode: dirs.mode });
    try {
      transaction(db, () => {
        setSetting(db, 'enabled', false);
        setSetting(db, 'ai_groups', []);
        setSetting(db, 'ai_approve_tracked', false);
        setSetting(db, 'collector_status', 'restored');
        setSetting(db, 'browser_session', 'not_started');
        setSetting(db, 'dimo_connection', null);
        db.prepare("UPDATE processing_runs SET status='invalidated',finished_at=? WHERE status IN ('open','staged')")
          .run(now());
      });
    } finally { db.close(); }
    renameSync(partial, dirs.root);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}
