import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mcpToolName, permissionOutcome, removeAppData, runAcpTurn, sweepAppData } from '../src/agy-acp.mjs';
import { addGroup, ingest, openStore, setSetting, setting } from '../src/database.mjs';
import { analysisArgs, analysisSession, geminiPrompt, geminiSession } from '../src/manual-scans.mjs';
import { paths, project } from '../src/runtime.mjs';

const fakeAgent = join(project, 'tests', 'fixtures', 'fake-acp-agent.mjs');
const mcpServer = { name: 'dimo-zalo', command: process.execPath, args: ['cli.mjs', 'mcp'], env: [] };

// One cleanup closes what the test opened (newest first), then removes the folder.
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-acp-test-'));
  const opened = [];
  t.after(() => {
    for (const close of opened.reverse()) close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const logFile = join(root, 'agent.log');
  const entries = () => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { root, logFile, entries, keep: close => opened.push(close) };
}

const turn = (logFile, mode, extra = {}) => runAcpTurn({ command: process.execPath, prefix: [fakeAgent, logFile, mode],
  args: ['--disable-telemetry'], cwd: tmpdir(), mcpServer, model: 'gemini-4-neon-medium', prompt: 'synthetic prompt',
  timeoutMs: 15000, closeGraceMs: 400, ...extra });

test('ACP permissions allow only this MCP server once and never write an always rule', () => {
  assert.equal(mcpToolName('dimo-zalo', { name: 'mcp_dimo-zalo_get_system_status' }), 'get_system_status');
  assert.equal(mcpToolName('dimo-zalo', { name: 'mcp_dimo-zalo_' }), null);
  assert.equal(mcpToolName('dimo-zalo', { name: 'mcp_other_get_system_status' }), null);
  const options = [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'aa', kind: 'allow_always' },
    { optionId: 'r', kind: 'reject_once' }, { optionId: 'rr', kind: 'reject_always' }];
  const decide = (name, list = options) => permissionOutcome({ toolCall: { name }, options: list }, 'dimo-zalo');
  assert.deepEqual(decide('mcp_dimo-zalo_submit_promotions'), { allowed: true, outcome: { outcome: 'selected', optionId: 'a' } });
  assert.deepEqual(decide('run_command'), { allowed: false, outcome: { outcome: 'selected', optionId: 'r' } });
  assert.deepEqual(decide('write_file'), { allowed: false, outcome: { outcome: 'selected', optionId: 'r' } });
  assert.deepEqual(decide('mcp_chrome-devtools_navigate'), { allowed: false, outcome: { outcome: 'selected', optionId: 'r' } });
  assert.deepEqual(decide('mcp_dimo-zalo_get_messages', options.filter(o => o.kind.endsWith('always'))),
    { allowed: false, outcome: { outcome: 'cancelled' } });
  assert.deepEqual(decide('run_command', options.filter(o => o.kind.endsWith('always'))), { allowed: false, outcome: { outcome: 'cancelled' } });
  assert.deepEqual(permissionOutcome(null, 'dimo-zalo'), { allowed: false, outcome: { outcome: 'cancelled' } });
  const roots = [join(tmpdir(), 'dimo-acp-x', 'brain')];
  const readCall = path => ({ toolCall: { name: 'read_file', kind: 'read', locations: [{ path }] }, options });
  assert.equal(permissionOutcome(readCall(join(roots[0], 's', 'media_0.png')), 'dimo-zalo', roots).allowed, true);
  assert.equal(permissionOutcome(readCall(join(roots[0], '..', '..', 'config.json')), 'dimo-zalo', roots).allowed, false);
  assert.equal(permissionOutcome(readCall(join(tmpdir(), 'dimo-acp-xy', 'brain', 'a.png')), 'dimo-zalo', roots).allowed, false);
  assert.equal(permissionOutcome({ toolCall: { name: 'write_file', kind: 'edit', locations: [{ path: join(roots[0], 'a') }] }, options },
    'dimo-zalo', roots).allowed, false);
});

test('runAcpTurn passes the MCP server and model, allows offloaded-file reads, reports usage and stops agy', async t => {
  const { root, logFile, entries, keep } = scratch(t);
  const offload = join(root, 'offload');
  process.env.FAKE_READ_ROOT = offload;
  keep(() => { delete process.env.FAKE_READ_ROOT; });
  const report = await turn(logFile, 'ok', { readRoots: [offload] });
  assert.equal(report.error, null);
  assert.equal(report.stopReason, 'end_turn');
  assert.deepEqual(report.usage, { inputTokens: 1200, outputTokens: 80, totalTokens: 1280 });
  assert.deepEqual([report.toolCalls, report.mcpCalls, report.mediaReads, report.permissionRequests], [2, 1, 1, 1]);
  assert.deepEqual(report.denied, []);
  assert.deepEqual(report.otherTools, []);
  const log = entries();
  assert.deepEqual(log[0].args, ['acp', '--disable-telemetry']);
  const methods = log.filter(entry => entry.event === 'request').map(entry => entry.method);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/set_model', 'session/prompt', 'session/close']);
  const request = method => log.find(entry => entry.method === method).params;
  assert.deepEqual(request('initialize').clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.deepEqual(request('session/new').mcpServers, [mcpServer]);
  assert.equal(request('session/set_model').modelId, 'gemini-4-neon-medium');
  assert.deepEqual(request('session/prompt').prompt, [{ type: 'text', text: 'synthetic prompt' }]);
  const decision = log.find(entry => entry.event === 'decision');
  assert.deepEqual(decision.result.outcome, { outcome: 'selected', optionId: 'allow' });
  assert.ok(log.some(entry => entry.event === 'exit'), 'agy should exit after stdin closes');
});

test('runAcpTurn ends the turn on a shell command or a file read outside the session folder', async t => {
  const { root, logFile, entries } = scratch(t);
  const denied = await turn(logFile, 'deny', { readRoots: [join(root, 'offload')] });
  assert.equal(denied.error, 'AGY_TOOL_BLOCKED');
  assert.equal(denied.stopReason, 'cancelled');
  assert.deepEqual(denied.otherTools, ['run_command']);
  assert.deepEqual(denied.denied, ['run_command']);
  const decisions = entries().filter(entry => entry.event === 'decision').map(entry => [entry.tool, entry.result.outcome.optionId]);
  assert.deepEqual(decisions, [['mcp_dimo-zalo_get_system_status', 'allow'], ['run_command', 'deny']]);
  assert.ok(entries().some(entry => entry.event === 'cancelled'));

  const rogue = await turn(logFile, 'rogue', { readRoots: [join(root, 'offload')] });
  assert.equal(rogue.error, 'AGY_TOOL_BLOCKED');
  assert.equal(rogue.stopReason, 'cancelled');
  assert.deepEqual(rogue.otherTools, ['read_file']);
  assert.equal(rogue.mediaReads, 0);
});

test('runAcpTurn cancels on timeout or abort and kills an agent that ignores shutdown', async t => {
  const { logFile, entries } = scratch(t);
  // Use the normal shutdown window for cooperative agents. Concurrent Chrome tests can delay the fake agent's reply.
  const closeGraceMs = 5000;
  const whenRunning = action => update => { if (update?.sessionUpdate === 'agent_thought_chunk') action(); };
  let started = Date.now();
  const timedOut = await turn(logFile, 'slow', { timeoutMs: 6000, closeGraceMs });
  assert.equal(timedOut.error, 'AGY_TIMEOUT');
  assert.ok(entries().some(entry => entry.method === 'session/prompt'), 'the agent entered the turn before the deadline');
  assert.equal(timedOut.stopReason, 'cancelled');
  assert.ok(entries().some(entry => entry.method === 'session/cancel'));
  assert.ok(Date.now() - started < 15000);

  const controller = new AbortController();
  const aborted = await turn(logFile, 'slow', { signal: controller.signal, closeGraceMs,
    onUpdate: whenRunning(() => controller.abort()) });
  assert.equal(aborted.error, 'AGY_ABORTED');
  assert.equal(aborted.stopReason, 'cancelled');

  started = Date.now();
  const hung = await turn(logFile, 'hang', { timeoutMs: 300 });
  assert.equal(hung.error, 'AGY_TIMEOUT');
  assert.ok(Date.now() - started < 8000, 'a hung agent is killed after the grace period');
});

test('runAcpTurn refuses an unknown model and reports a missing CLI', async t => {
  const { logFile, entries } = scratch(t);
  const report = await turn(logFile, 'ok', { model: 'gemini-unknown' });
  assert.equal(report.error, 'AGY_MODEL_UNAVAILABLE');
  assert.equal(entries().some(entry => entry.method === 'session/prompt'), false);
  const missing = await runAcpTurn({ command: join(tmpdir(), 'dimo-missing-agy-cli'), cwd: tmpdir(), mcpServer, prompt: 'x', timeoutMs: 5000 });
  assert.equal(missing.error, 'AGY_CLI_UNAVAILABLE');
});

test('Gemini analysis session runs agy over ACP with the live MCP store, inline guide and gemini extractor', {
  skip: process.platform === 'darwin' && 'Gemini (agy) is locked on macOS; analysis runs on Codex there',
}, async t => {
  const { root, logFile, entries, keep } = scratch(t);
  const dirs = paths('live', join(root, 'store'));
  const db = openStore(dirs);
  keep(() => db.close());
  setSetting(db, 'codex_analysis_model', { provider: 'gemini', id: 'gemini-4-neon-medium' });
  assert.deepEqual(analysisArgs(db, dirs), ['acp', '--disable-telemetry']);
  const outcome = await analysisSession(db, dirs, undefined, { tool: { command: process.execPath, prefix: [fakeAgent, logFile, 'ok'] } });
  assert.equal(outcome, 'processed');
  const log = entries();
  const server = log.find(entry => entry.method === 'session/new').params.mcpServers[0];
  assert.equal(server.name, 'dimo-zalo');
  assert.deepEqual(server.args.slice(1), ['mcp', '--live', '--data-dir', dirs.root]);
  assert.deepEqual(server.env, [{ name: 'DIMO_EXTRACTOR', value: 'gemini' }]);
  const prompt = log.find(entry => entry.method === 'session/prompt').params.prompt[0].text;
  assert.ok(prompt.includes('# Phân tích khuyến mãi DIMO'), 'the extraction guide is inlined');
  assert.ok(prompt.includes('tối đa 5 lô'));
  assert.equal(existsSync(log[0].cwd), false, 'the temporary workspace is removed');
  const saved = setting(db, 'analysis_last_session');
  assert.equal(saved.provider, 'gemini');
  assert.equal(saved.model, 'gemini-4-neon-medium');
  assert.equal(saved.outcome, 'processed');
  assert.deepEqual(saved.denied, []);
  assert.equal(JSON.stringify(saved).includes('synthetic'), false);
  assert.ok(geminiPrompt('Hướng dẫn').endsWith('Hướng dẫn'));
});

test('MCP batches record the extractor named by DIMO_EXTRACTOR, whatever the model passes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-acp-mcp-'));
  const dirs = paths('mock', root);
  const db = openStore(dirs);
  let client;
  t.after(async () => {
    await client?.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  addGroup(db, { id: 'sample', name: 'Synthetic group' });
  ingest(db, dirs, db.prepare("SELECT * FROM groups WHERE id='sample'").get(), { checkpoint: { tail: '1' },
    events: [{ groupId: 'sample', sourceId: '1', source: 'mock', accountId: 'synthetic', kind: 'text', text: 'Ưu đãi mẫu' }] });
  client = new Client({ name: 'DIMO test', version: '0.1.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(project, 'src', 'cli.mjs'), 'mcp', '--data-dir', root],
    env: { ...process.env, DIMO_EXTRACTOR: 'gemini' }, stderr: 'pipe' }));
  // The runner's name wins even when the model passes its own label.
  const batch = JSON.parse((await client.callTool({ name: 'get_unprocessed_messages', arguments: { extractor: 'gemini-4-neon-medium' } })).content[0].text);
  assert.equal(db.prepare('SELECT extractor FROM processing_runs WHERE id=?').get(batch.id).extractor, 'gemini');
});

test('Gemini sessions keep agy conversation data in their own app data dir and remove it afterwards', async t => {
  const { root, logFile, entries, keep } = scratch(t);
  const home = join(root, 'gemini-home');
  mkdirSync(home);
  const stale = join(home, 'dimo-acp-00000000-0000-4000-8000-000000000000');
  const fresh = join(home, 'dimo-acp-11111111-1111-4111-8111-111111111111');
  for (const dir of [stale, fresh, join(home, 'antigravity-cli')]) mkdirSync(dir);
  const old = new Date(Date.now() - 7 * 3600000);
  utimesSync(stale, old, old);
  const dirs = paths('live', join(root, 'store'));
  const db = openStore(dirs);
  keep(() => db.close());
  setSetting(db, 'codex_analysis_model', { provider: 'gemini', id: 'gemini-4-neon-medium' });
  process.env.FAKE_GEMINI_HOME = home;
  keep(() => { delete process.env.FAKE_GEMINI_HOME; });
  const outcome = await geminiSession(db, dirs, undefined, { home, tool: { command: process.execPath, prefix: [fakeAgent, logFile, 'ok'] } });
  assert.equal(outcome, 'processed');
  assert.equal(setting(db, 'analysis_last_session').mediaReads, 1, 'the offloaded file inside the session folder may be read');
  const args = entries()[0].args;
  const name = args[args.indexOf('--app-data-dir') + 1];
  assert.match(name, /^dimo-acp-[0-9a-f-]{36}$/);
  assert.deepEqual(readdirSync(home).sort(), ['antigravity-cli', 'dimo-acp-11111111-1111-4111-8111-111111111111'],
    'the session dir and the stale one are removed; the user agy data and recent dirs stay');
  assert.equal(removeAppData('../antigravity-cli', home), false);
  assert.equal(removeAppData('antigravity-cli', home), false);
  assert.equal(sweepAppData({ home, olderThanMs: 0 }), 1);
  assert.deepEqual(readdirSync(home), ['antigravity-cli']);
});
