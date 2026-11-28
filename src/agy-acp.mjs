import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

// Agent Client Protocol bridge for the Gemini engine (agy CLI). DIMO acts as the ACP client: it hands agy the MCP
// server for this session only, picks the model, and answers every permission request itself. Only tools of that MCP
// server are allowed; shell commands, file edits, browser and web tools are rejected, which also ends agy's turn.
export const acpProtocolVersion = 1;

// agy keeps each conversation, its transcript and offloaded tool media under ~/.gemini/<app data dir>.
// DIMO gives every session its own app data dir (agy accepts only a name relative to ~/.gemini) and removes it
// afterwards, so partner data does not stay in agy's own history.
const appDataName = /^dimo-acp-[0-9a-f-]{36}$/;
export const geminiHome = () => join(homedir(), '.gemini');
export const newAppDataName = () => 'dimo-acp-' + randomUUID();

export function removeAppData(name, home = geminiHome()) {
  if (!appDataName.test(name)) return false;
  rmSync(join(home, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  return true;
}

// Removes app data dirs left by sessions that were killed before their own cleanup ran.
export function sweepAppData({ home = geminiHome(), olderThanMs = 6 * 3600000, now = Date.now() } = {}) {
  let removed = 0;
  let entries = [];
  try { entries = readdirSync(home, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !appDataName.test(entry.name)) continue;
    try {
      if (now - statSync(join(home, entry.name)).mtimeMs < olderThanMs) continue;
      if (removeAppData(entry.name, home)) removed++;
    } catch {}
  }
  return removed;
}

const tokenFields = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'thoughtTokens', 'totalTokens'];
const nameText = value => typeof value === 'string' ? value.slice(0, 120) : null;

// agy names MCP tools `mcp_<server>_<tool>`. Returns the tool name for the given server, otherwise null.
export function mcpToolName(server, toolCall) {
  const name = nameText(toolCall?.name);
  const prefix = 'mcp_' + server + '_';
  return name && name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : null;
}

// Paths a file tool call touches, from its ACP locations and raw input (`/C:/x` and `C:\x` both become `C:\x`).
export function toolPaths(toolCall) {
  const raw = toolCall?.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {};
  const values = [...(Array.isArray(toolCall?.locations) ? toolCall.locations.map(item => item?.path) : []),
    raw.Path, raw.path, raw.AbsolutePath, raw.absolutePath, raw.file_path, raw.FilePath];
  return [...new Set(values.filter(value => typeof value === 'string' && value)
    .map(value => resolve(value.replace(/^file:\/\//u, '').replace(/^\/([A-Za-z]:)/u, '$1'))))];
}

const within = (path, root) => {
  const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const base = fold(resolve(root));
  return fold(path) === base || fold(path).startsWith(base.endsWith(sep) ? base : base + sep);
};

// A read or listing whose every path lies inside one of the given roots. agy saves MCP images, and tool results over
// about 10 KB, as files in the session's folder and tells the model to open them; nothing else may be read.
export function allowedRead(toolCall, readRoots = []) {
  if (!['read', 'search'].includes(toolCall?.kind) || !readRoots.length) return false;
  const paths = toolPaths(toolCall);
  return paths.length > 0 && paths.every(path => readRoots.some(root => within(path, root)));
}

// Allow once for the session's MCP tools (and reads inside `readRoots`), reject once for everything else.
// Never picks an "always" option, so no permission rule is written into the user's agy settings.
export function permissionOutcome(params, server, readRoots = []) {
  const allowed = mcpToolName(server, params?.toolCall) !== null || allowedRead(params?.toolCall, readRoots);
  const options = Array.isArray(params?.options) ? params.options : [];
  const choice = options.find(option => option?.kind === (allowed ? 'allow_once' : 'reject_once') && typeof option.optionId === 'string');
  return { allowed: allowed && !!choice,
    outcome: choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' } };
}

function usageOf(value) {
  if (!value || typeof value !== 'object') return null;
  const usage = {};
  for (const field of tokenFields) if (Number.isFinite(value[field])) usage[field] = value[field];
  return Object.keys(usage).length ? usage : null;
}

// Runs one prompt turn through `agy acp` and always stops the process before returning.
// Resolves to a report with no message contents: stop reason, token usage and tool names.
// `onUpdate` receives every raw `session/update` (tests and diagnostics); DIMO does not store it.
export async function runAcpTurn({ command, prefix = [], args = [], cwd, mcpServer, model = null, prompt, signal,
  timeoutMs = 600000, closeGraceMs = 5000, requestTimeoutMs = 90000, spawnProcess = spawn, onUpdate = null, readRoots = [] }) {
  const report = { stopReason: null, usage: null, model, toolCalls: 0, mcpCalls: 0, mediaReads: 0, permissionRequests: 0, denied: [], otherTools: [], error: null };
  if (signal?.aborted) return { ...report, error: 'AGY_ABORTED' };
  let child;
  try {
    child = spawnProcess(command, [...prefix, 'acp', ...args], { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return { ...report, error: 'AGY_CLI_UNAVAILABLE' };
  }
  const pending = new Map();
  const seenCalls = new Set();
  let serial = 0;
  let exited = false;
  let sessionId = null;
  let cancelled = false;
  const exitPromise = new Promise(resolve => {
    child.once('close', () => { exited = true; resolve(); });
    child.once('error', error => {
      exited = true;
      report.error ??= error?.code === 'ENOENT' ? 'AGY_CLI_UNAVAILABLE' : 'AGY_ACP_FAILED';
      resolve();
    });
  });
  const failPending = code => {
    for (const { reject } of pending.values()) reject(new Error(code));
    pending.clear();
  };
  exitPromise.then(() => failPending(report.error ?? 'AGY_ACP_EXITED'));
  child.stdin.on('error', () => {});
  const send = message => {
    if (exited || child.stdin.destroyed) return;
    try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); } catch {}
  };
  const rpc = (method, params, ms = requestTimeoutMs) => new Promise((resolve, reject) => {
    if (exited) return reject(new Error(report.error ?? 'AGY_ACP_EXITED'));
    const id = ++serial;
    const timer = ms ? setTimeout(() => { pending.delete(id); reject(new Error('AGY_ACP_TIMEOUT')); }, ms) : null;
    pending.set(id, {
      resolve: value => { if (timer) clearTimeout(timer); resolve(value); },
      reject: error => { if (timer) clearTimeout(timer); reject(error); },
    });
    send({ id, method, params });
  });
  const track = update => {
    if (update?.sessionUpdate !== 'tool_call' || typeof update.toolCallId !== 'string' || seenCalls.has(update.toolCallId)) return;
    seenCalls.add(update.toolCallId);
    report.toolCalls++;
    if (mcpToolName(mcpServer.name, update) !== null) report.mcpCalls++;
    else if (allowedRead(update, readRoots)) report.mediaReads++;
    else {
      const name = nameText(update.name) ?? nameText(update.kind) ?? 'unknown';
      if (!report.otherTools.includes(name) && report.otherTools.length < 20) report.otherTools.push(name);
      // agy runs some tools, such as file reads, without asking. Any tool outside the allowed set ends the turn.
      cancel('AGY_TOOL_BLOCKED');
    }
  };
  const stream = createInterface({ input: child.stdout });
  stream.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && message.method === undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(Object.assign(new Error('AGY_ACP_ERROR'), { detail: message.error }));
      else entry.resolve(message.result ?? {});
      return;
    }
    if (message.method === 'session/update') {
      track(message.params?.update);
      try { onUpdate?.(message.params?.update); } catch {}
      return;
    }
    if (message.method === 'session/request_permission' && message.id !== undefined) {
      report.permissionRequests++;
      const decision = permissionOutcome(message.params, mcpServer.name, readRoots);
      if (!decision.allowed) {
        const name = nameText(message.params?.toolCall?.name) ?? nameText(message.params?.toolCall?.kind) ?? 'unknown';
        if (!report.denied.includes(name) && report.denied.length < 20) report.denied.push(name);
      }
      return send({ id: message.id, result: { outcome: decision.outcome } });
    }
    // DIMO offers no client file system or terminal; answer any other agent request with "method not found".
    if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'Method not supported by DIMO' } });
  });
  let deadline = null;
  let killTimer = null;
  const cancel = code => {
    if (cancelled) return;
    cancelled = true;
    report.error ??= code;
    if (sessionId) send({ method: 'session/cancel', params: { sessionId } });
    killTimer = setTimeout(() => { try { child.kill(); } catch {} }, closeGraceMs);
    killTimer.unref?.();
    if (!sessionId) try { child.kill(); } catch {}
  };
  const onAbort = () => cancel('AGY_ABORTED');
  signal?.addEventListener('abort', onAbort, { once: true });
  deadline = setTimeout(() => cancel('AGY_TIMEOUT'), timeoutMs);
  deadline.unref?.();
  try {
    const init = await rpc('initialize', { protocolVersion: acpProtocolVersion,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dimo-travel', version: '0.1.0' } });
    if (init?.protocolVersion !== acpProtocolVersion) throw new Error('AGY_ACP_UNSUPPORTED');
    const session = await rpc('session/new', { cwd, mcpServers: [mcpServer] });
    if (typeof session?.sessionId !== 'string') throw new Error('AGY_ACP_FAILED');
    sessionId = session.sessionId;
    if (cancelled) throw new Error(report.error);
    if (model) {
      const available = session.models?.availableModels;
      if (Array.isArray(available) && !available.some(item => item?.modelId === model)) throw new Error('AGY_MODEL_UNAVAILABLE');
      if (session.models?.currentModelId !== model) await rpc('session/set_model', { sessionId, modelId: model });
    }
    const result = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, 0);
    report.stopReason = typeof result?.stopReason === 'string' ? result.stopReason.slice(0, 40) : null;
    report.usage = usageOf(result?.usage);
  } catch (error) {
    report.error ??= /^AGY_[A-Z_]+$/.test(error.message) ? error.message : 'AGY_ACP_FAILED';
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', onAbort);
    if (sessionId && !exited) await rpc('session/close', { sessionId }, Math.min(3000, closeGraceMs)).catch(() => {});
    try { child.stdin.end(); } catch {}
    const settle = ms => Promise.race([exitPromise, new Promise(resolve => setTimeout(resolve, ms).unref?.())]);
    await settle(closeGraceMs);
    if (!exited) { try { child.kill(); } catch {} await settle(2000); }
    if (killTimer) clearTimeout(killTimer);
    stream.close();
  }
  return report;
}

// One turn with agy's data in a fresh app data dir: the model may open only the files agy saves there for this
// session (offloaded images and long tool results), and the dir is removed afterwards.
export async function runIsolatedTurn({ home = geminiHome(), args = [], ...options }) {
  const appData = newAppDataName();
  try {
    sweepAppData({ home });
    return await runAcpTurn({ ...options, args: [...args, '--app-data-dir', appData], readRoots: [join(home, appData, 'brain')] });
  } finally {
    try { removeAppData(appData, home); } catch {}
  }
}
