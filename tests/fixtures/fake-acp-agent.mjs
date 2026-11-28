// Fake `agy acp` for tests: node fake-acp-agent.mjs LOG_FILE MODE acp [flags]
// MODE: ok (one MCP call, one read of an offloaded file when a folder is known, then ends the turn),
// deny (asks to run a shell command), rogue (reads a file outside the session folder without asking),
// slow (waits for session/cancel), hang (also ignores shutdown).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [logFile, mode = 'ok', ...rest] = process.argv.slice(2);
const log = entry => appendFileSync(logFile, JSON.stringify(entry) + '\n');
log({ event: 'start', args: rest, cwd: process.cwd() });
// Like agy, keep conversation files and offloaded media under <gemini home>/<--app-data-dir>/brain.
const appData = rest.includes('--app-data-dir') ? rest[rest.indexOf('--app-data-dir') + 1] : null;
let offloaded = process.env.FAKE_READ_ROOT ? join(process.env.FAKE_READ_ROOT, 'media_0.png') : null;
if (process.env.FAKE_GEMINI_HOME && appData) {
  const folder = join(process.env.FAKE_GEMINI_HOME, appData, 'brain', 's-1', '.system_generated', 'steps', '2');
  mkdirSync(folder, { recursive: true });
  offloaded = join(folder, 'media_0.png');
  writeFileSync(offloaded, 'png');
}
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const waiting = new Map();
let serial = 1000;
let promptId = null;
const ask = params => new Promise(resolve => { const id = ++serial; waiting.set(id, resolve); send({ id, method: 'session/request_permission', params }); });
const update = sessionUpdate => send({ method: 'session/update', params: { sessionId: 's-1', update: sessionUpdate } });
const permission = (name, kind) => ({ sessionId: 's-1', toolCall: { toolCallId: 'call-' + name, name, kind, status: 'pending' },
  options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] });
const read = (id, path) => update({ sessionUpdate: 'tool_call', toolCallId: id, name: 'read_file', kind: 'read', status: 'in_progress',
  locations: [{ path }], rawInput: { Path: path } });

if (mode === 'hang') { process.stdin.on('end', () => {}); setInterval(() => {}, 60000); }
createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method === undefined) { waiting.get(message.id)?.(message.result); waiting.delete(message.id); return; }
  log({ event: 'request', method: message.method, params: message.params });
  switch (message.method) {
    case 'initialize':
      return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    case 'session/new':
      return send({ id: message.id, result: { sessionId: 's-1', models: { currentModelId: 'gemini-4-neon-high',
        availableModels: [{ modelId: 'gemini-4-neon-high' }, { modelId: 'gemini-4-neon-medium' }] } } });
    case 'session/set_model':
      return send({ id: message.id, result: {} });
    case 'session/prompt': {
      promptId = message.id;
      if (!['ok', 'deny', 'rogue'].includes(mode)) return update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '...' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-a', name: 'mcp_dimo-zalo_get_system_status', kind: 'other', status: 'pending' });
      log({ event: 'decision', tool: 'mcp_dimo-zalo_get_system_status', result: await ask(permission('mcp_dimo-zalo_get_system_status', 'other')) });
      if (mode === 'deny') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-b', name: 'run_command', kind: 'execute', status: 'pending' });
        log({ event: 'decision', tool: 'run_command', result: await ask(permission('run_command', 'execute')) });
        return;
      }
      if (mode === 'rogue') return read('call-r', join(process.cwd(), '..', 'secret.txt'));
      if (offloaded) read('call-c', offloaded);
      return send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 80, totalTokens: 1280, note: 'x' } } });
    }
    case 'session/cancel':
      log({ event: 'cancelled' });
      if (promptId !== null) send({ id: promptId, result: { stopReason: 'cancelled' } });
      return;
    case 'session/close':
      if (mode === 'hang') return;
      return send({ id: message.id, result: {} });
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'unknown' } });
  }
});
process.stdin.on('end', () => { if (mode !== 'hang') { log({ event: 'exit' }); process.exit(0); } });
