import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { addGroup, ingest, openStore } from '../src/database.mjs';
import { paths, project } from '../src/runtime.mjs';
import { resolveTool } from '../src/tools.mjs';

const root = mkdtempSync(join(tmpdir(), 'dimo-codex-smoke-'));
const dirs = paths('mock', root);
const db = openStore(dirs);
const fixtureBody = 'Khách sạn Mẫu Phú Quốc, ưu đãi Mẫu tháng 12. Deluxe 950K VND/phòng/đêm, đặt đến hết 30/11/2026, lưu trú 01–15/12/2026.';
addGroup(db, { id: 'sample', name: 'Synthetic group' });
ingest(db, dirs, db.prepare("SELECT * FROM groups WHERE id='sample'").get(), {
  checkpoint: { tail: '1' }, events: [{ groupId: 'sample', sourceId: '1', source: 'mock', accountId: 'synthetic',
    kind: 'text', text: fixtureBody }],
});
// Find Codex the way the dashboard does (PATH, then the npm install), unless a path is given.
const tool = process.argv[2] ? { command: process.argv[2], prefix: [] } : resolveTool(db, 'codex') ?? { command: 'codex', prefix: [] };
db.close();
let child;
try {
  child = spawn(tool.command, [...tool.prefix,
    'app-server', '--stdio',
    '-c', 'mcp_servers.dimo-zalo.command=' + JSON.stringify(process.execPath),
    '-c', 'mcp_servers.dimo-zalo.args=' + JSON.stringify([join(project,'src','cli.mjs'),'mcp','--data-dir',root]),
    '-c', 'mcp_servers.dimo-zalo.startup_timeout_sec=20',
    // Same runner identity as codexArgs() in src/manual-scans.mjs.
    '-c', 'mcp_servers.dimo-zalo.env.DIMO_EXTRACTOR="codex"',
  ], { cwd: root, stdio: ['pipe','pipe','pipe'], windowsHide: true });
  child.stderr.resume();
  const stream = createInterface({ input: child.stdout });
  const pending = new Map();
  let serial = 0;
  // A Codex CLI that cannot start fails the run instead of crashing it, so the temporary store is still removed.
  const started = new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.stdin.on('error', () => {});
  await started;
  stream.on('line', line => {
    const reply = JSON.parse(line);
    const callback = pending.get(reply.id);
    if (!callback) return;
    pending.delete(reply.id);
    callback(reply);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timeout = setTimeout(() => reject(new Error(method + ' timeout')), 25000);
    pending.set(id, reply => {
      clearTimeout(timeout);
      if (reply.error) reject(new Error(method + ' ' + JSON.stringify(reply.error)));
      else resolve(reply.result);
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  await rpc('initialize', { clientInfo: { name: 'dimo-smoke', version: '0.1.0' }, capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized"}\n');
  const summary = await rpc('mcpServerStatus/list', { serverName: 'dimo-zalo' });
  const server = summary.data.find(item => item.name === 'dimo-zalo');
  assert.ok(server.tools.get_messages);
  const { thread } = await rpc('thread/start', { cwd: root, ephemeral: true });
  const call = async (tool, args = {}) => {
    const response = await rpc('mcpServer/tool/call', { threadId: thread.id, server: 'dimo-zalo', tool, arguments: args });
    const body = JSON.parse(response.content[0].text);
    assert.ok(!response.isError, body.error);
    return body;
  };
  const status = await call('get_system_status');
  assert.deepEqual(status.runner, { engine: 'codex', queue: 'pending', can_read_images: true });
  const { rows } = await call('get_messages');
  assert.equal(rows[0].body, fixtureBody);
  const batch = await call('get_unprocessed_messages');
  const message_id = batch.messages[0].id;
  assert.equal(batch.extractor, 'codex');
  const staged = await call('submit_promotions', {
    batch_id: batch.id, results: [{ message_id, disposition: 'relevant' }],
    promotions: [{
      fields: { property: 'Khách sạn Mẫu Phú Quốc', location: 'Phú Quốc', title: 'Mẫu tháng 12',
        status: 'active', verification: 'unverified', booking_end: '2026-11-30',
        rates: [{ room: 'Deluxe', price: 950000, currency: 'VND', unit: 'phòng/đêm',
          stay_start: '2026-12-01', stay_end: '2026-12-15' }],
      },
      sources: [{ message_id, excerpt: fixtureBody }],
    }],
  });
  assert.equal(staged.status, 'staged');
  assert.equal((await call('complete_processing_batch', { batchId: batch.id })).new, 1);
  const report = await call('generate_daily_report');
  assert.equal(report.counts.new, 1);
  assert.equal(report.promotions[0].rates[0].price, 950000);
  process.stdout.write('Codex app-server discovered DIMO MCP, read a synthetic message, stored its structured promotion and generated a report.\n');
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close');
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 3000);
    await closed;
    clearTimeout(kill);
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
