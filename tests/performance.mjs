import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { addGroup, ingest, openStore } from '../src/database.mjs';
import { buildReport } from '../src/reporting.mjs';
import { paths } from '../src/runtime.mjs';

const root = mkdtempSync(join(tmpdir(), 'dimo-perf-'));
const dirs = paths('mock', root);
const db = openStore(dirs);
const groupId = 'bench';
const count = 10000;
try {
  addGroup(db, { id: groupId, name: 'Synthetic benchmark' });
  const cpuStart = process.cpuUsage();
  const started = performance.now();
  for (let offset = 0; offset < count; offset += 100) {
    const events = Array.from({ length: 100 }, (_, index) => ({
      source: 'mock', accountId: 'synthetic', groupId, sourceId: String(offset + index + 1), kind: 'text',
      text: 'Synthetic rate for a room, room type Deluxe, net rate, dates printed in test text. ' + index,
    }));
    const group = db.prepare('SELECT * FROM groups WHERE id=?').get(groupId);
    ingest(db, dirs, group, { events, checkpoint: { tail: events.at(-1).sourceId } });
  }
  const written = performance.now();
  const report = buildReport(db);
  const reported = performance.now();
  const cpu = process.cpuUsage(cpuStart);
  const disk = readdirSync(root).reduce((bytes, file) => bytes + statSync(join(root, file)).size, 0);
  console.log(JSON.stringify({
    platform: process.platform, synthetic_messages: report.counts.collected,
    ingest_ms: Math.round(written - started), report_ms: Math.round(reported - written),
    process_cpu_ms: Math.round((cpu.user + cpu.system) / 1000),
    process_rss_mib: Math.round(process.memoryUsage.rss() / 1048576 * 10) / 10,
    sqlite_and_wal_mib: Math.round(disk / 1048576 * 10) / 10,
  }, null, 2));
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
