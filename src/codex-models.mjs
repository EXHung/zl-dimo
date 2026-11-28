import { spawn } from 'node:child_process';
import { geminiLocked, resolveTool } from './tools.mjs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { setting, setSetting, transaction } from './database.mjs';
import { now, project } from './runtime.mjs';

const catalogKey = 'codex_models_catalog';
const selectedKey = 'codex_analysis_model';
export const modelProvider = z.enum(['codex', 'gemini']);
export const codexModelId = z.string().regex(/^[a-zA-Z0-9._:/-]{1,120}$/);
// The Gemini engine is presented to users as "Gemini", whatever product name its CLI reports.
export const userFacingModelText = text => typeof text === 'string' ? text.replace(/antigravity/giu, 'Gemini') : text;

function normalizeCodexModel(item) {
  const id = typeof item?.model === 'string' && item.model ? item.model : item?.id;
  const parsed = codexModelId.safeParse(id);
  if (!parsed.success || item?.hidden) return null;
  const displayName = typeof item.displayName === 'string' && item.displayName.trim()
    ? item.displayName.trim().slice(0, 120) : parsed.data;
  const description = typeof item.description === 'string' && item.description.trim()
    ? item.description.trim().slice(0, 300) : null;
  const reasoningEfforts = Array.isArray(item.supportedReasoningEfforts)
    ? item.supportedReasoningEfforts
      .map(entry => typeof entry === 'string' ? entry : entry?.reasoningEffort)
      .filter(value => typeof value === 'string' && /^[a-z0-9_-]{1,32}$/i.test(value))
      .slice(0, 12)
    : [];
  const defaultReasoningEffort = typeof item.defaultReasoningEffort === 'string' &&
    /^[a-z0-9_-]{1,32}$/i.test(item.defaultReasoningEffort) ? item.defaultReasoningEffort : null;
  return {
    provider: 'codex',
    id: parsed.data,
    displayName,
    description,
    isDefault: !!item.isDefault,
    defaultReasoningEffort,
    reasoningEfforts,
  };
}

export function parseGeminiModelsOutput(stdout) {
  const seen = new Map();
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const id = line.slice(0, tab).trim();
    const parsed = codexModelId.safeParse(id);
    if (!parsed.success || seen.has(parsed.data)) continue;
    const displayName = userFacingModelText(line.slice(tab + 1).trim().slice(0, 120)) || parsed.data;
    seen.set(parsed.data, {
      provider: 'gemini',
      id: parsed.data,
      displayName,
      description: null,
      isDefault: false,
      defaultReasoningEffort: null,
      reasoningEfforts: [],
    });
    if (seen.size >= 200) break;
  }
  return [...seen.values()];
}

export function selectedAnalysisModel(db) {
  const raw = setting(db, selectedKey, null);
  if (typeof raw === 'string' && codexModelId.safeParse(raw).success) {
    return { provider: 'codex', id: raw };
  }
  if (raw && typeof raw === 'object') {
    const prov = modelProvider.safeParse(raw.provider);
    const id = codexModelId.safeParse(raw.id);
    if (prov.success && id.success) return { provider: prov.data, id: id.data };
  }
  return null;
}

export function selectedCodexModel(db) {
  return selectedAnalysisModel(db)?.id ?? null;
}

export function codexModelState(db) {
  const catalog = setting(db, catalogKey, null);
  const models = Array.isArray(catalog?.models)
    ? catalog.models.map(item => ({ provider: 'codex', ...item,
      displayName: userFacingModelText(item.displayName), description: userFacingModelText(item.description) }))
    : [];
  const chosen = selectedAnalysisModel(db);
  return {
    selected: chosen?.id ?? null,
    selectedProvider: chosen?.provider ?? null,
    scannedAt: typeof catalog?.scannedAt === 'string' ? catalog.scannedAt : null,
    geminiLocked: geminiLocked(),
    providers: catalog?.providers ?? null,
    models,
  };
}

export async function queryCodexModels({ command = 'codex', args = ['app-server', '--stdio'], timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
  let child;
  try {
    child = spawn(command, args, { cwd: project, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    throw new Error('CODEX_CLI_UNAVAILABLE');
  }
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const stream = createInterface({ input: child.stdout });
  const pending = new Map();
  let serial = 0;
  let spawnError = null;

  const failPending = code => {
    for (const reject of pending.values()) reject(new Error(code));
    pending.clear();
  };

  const onAbort = () => {
    failPending('PREFLIGHT_ABORTED');
    try { child.kill(); } catch {}
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  child.once('error', error => {
    spawnError = error;
    failPending(error?.code === 'ENOENT' ? 'CODEX_CLI_UNAVAILABLE' : 'CODEX_MODEL_SCAN_FAILED');
  });
  child.once('close', () => {
    failPending(signal?.aborted ? 'PREFLIGHT_ABORTED' : 'CODEX_MODEL_SCAN_FAILED');
  });
  stream.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    const handler = pending.get(reply.id);
    if (!handler) return;
    pending.delete(reply.id);
    handler(reply);
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('PREFLIGHT_ABORTED'));
    if (spawnError) return reject(new Error(spawnError?.code === 'ENOENT' ? 'CODEX_CLI_UNAVAILABLE' : 'CODEX_MODEL_SCAN_FAILED'));
    const id = ++serial;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('CODEX_MODEL_SCAN_FAILED'));
    }, timeoutMs);
    pending.set(id, reply => {
      clearTimeout(timer);
      if (reply instanceof Error) return reject(reply);
      if (reply.error) return reject(new Error('CODEX_MODEL_SCAN_FAILED'));
      resolve(reply.result);
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
      if (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(signal?.aborted ? 'PREFLIGHT_ABORTED' : 'CODEX_MODEL_SCAN_FAILED'));
      }
    });
  });

  try {
    await rpc('initialize', { clientInfo: { name: 'dimo-zalo', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    const seen = new Map();
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const result = await rpc('model/list', cursor ? { cursor } : {});
      if (!Array.isArray(result?.data)) throw new Error('CODEX_MODEL_SCAN_FAILED');
      for (const raw of result.data) {
        const model = normalizeCodexModel(raw);
        if (model && !seen.has(model.id)) seen.set(model.id, model);
        if (seen.size >= 200) break;
      }
      if (!result.nextCursor || seen.size >= 200) break;
      cursor = result.nextCursor;
    }
    return [...seen.values()];
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stream.close();
    if (child && child.exitCode === null && child.signalCode === null && !spawnError) {
      const closed = once(child, 'close');
      try { child.stdin.end(); } catch {}
      const killer = setTimeout(() => { try { child.kill(); } catch {} }, signal?.aborted ? 100 : 2000);
      killer.unref();
      await closed.catch(() => {});
      clearTimeout(killer);
    }
  }
}

export async function queryGeminiModels({ command = 'agy', args = ['models'], timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
  let child;
  try {
    child = spawn(command, args, { cwd: project, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    throw new Error('GEMINI_CLI_UNAVAILABLE');
  }
  let stdout = '';
  child.stdout.on('data', chunk => { if (stdout.length < 256 * 1024) stdout += chunk; });
  child.stderr.resume();
  const exitCode = await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try { child.kill(); } catch {}
      reject(new Error('PREFLIGHT_ABORTED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch {}
      reject(new Error('GEMINI_MODEL_SCAN_FAILED'));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', error => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(error?.code === 'ENOENT' ? 'GEMINI_CLI_UNAVAILABLE' : 'GEMINI_MODEL_SCAN_FAILED'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(code);
    });
  });
  if (signal?.aborted) throw new Error('PREFLIGHT_ABORTED');
  if (exitCode !== 0) throw new Error('GEMINI_MODEL_SCAN_FAILED');
  return parseGeminiModelsOutput(stdout);
}

export function saveProviderModels(db, provider, models) {
  const validProvider = modelProvider.parse(provider);
  return transaction(db, () => {
    const existing = setting(db, catalogKey, null);
    const prevModels = Array.isArray(existing?.models)
      ? existing.models.map(item => ({ provider: 'codex', ...item }))
      : [];
    const others = prevModels.filter(item => item.provider !== validProvider);
    const merged = validProvider === 'gemini' ? [...models, ...others] : [...others, ...models];
    const providers = {
      gemini: existing?.providers?.gemini ?? { ok: others.some(item => item.provider === 'gemini'), count: others.filter(item => item.provider === 'gemini').length },
      codex: existing?.providers?.codex ?? { ok: others.some(item => item.provider === 'codex'), count: others.filter(item => item.provider === 'codex').length },
      [validProvider]: { ok: true, count: models.length },
    };
    setSetting(db, catalogKey, { scannedAt: now(), providers, models: merged });
    return codexModelState(db);
  });
}

export async function scanCodexModels(db, options = {}) {
  // An explicit command (tests, diagnostics) wins; otherwise find the installed CLI, including fresh default installs.
  const codex = options.command ? { command: options.command, prefix: [] } : resolveTool(db, 'codex') ?? { command: 'codex', prefix: [] };
  const gemini = options.geminiCommand ? { command: options.geminiCommand, prefix: [] }
    : resolveTool(db, 'gemini') ?? { command: 'agy', prefix: [] };
  const includeGemini = options.includeGemini !== false;
  const tasks = [
    queryCodexModels({ command: codex.command, args: [...codex.prefix, ...(options.args ?? ['app-server', '--stdio'])],
      timeoutMs: options.timeoutMs }),
    includeGemini
      ? queryGeminiModels({ command: gemini.command, args: [...gemini.prefix, ...(options.geminiArgs ?? ['models'])],
        timeoutMs: options.timeoutMs })
      : Promise.resolve(null),
  ];
  const [codexRes, geminiRes] = await Promise.allSettled(tasks);
  const codexOk = codexRes.status === 'fulfilled';
  const geminiOk = includeGemini && geminiRes.status === 'fulfilled';
  if (!codexOk && !geminiOk) {
    throw codexRes.reason instanceof Error ? codexRes.reason : new Error('CODEX_MODEL_SCAN_FAILED');
  }
  const models = [
    ...(geminiOk ? geminiRes.value : []),
    ...(codexOk ? codexRes.value : []),
  ];
  const providers = {
    gemini: { ok: geminiOk, count: geminiOk ? geminiRes.value.length : 0 },
    codex: { ok: codexOk, count: codexOk ? codexRes.value.length : 0 },
  };
  transaction(db, () => {
    setSetting(db, catalogKey, { scannedAt: now(), providers, models });
  });
  return codexModelState(db);
}

export function selectCodexModel(db, modelId, provider = null, { platform = process.platform } = {}) {
  const value = modelId === null ? null : codexModelId.parse(modelId);
  const explicitProvider = provider ? modelProvider.parse(provider) : null;
  return transaction(db, () => {
    if (value === null) {
      setSetting(db, selectedKey, null);
      return codexModelState(db);
    }
    const catalog = setting(db, catalogKey, null);
    const models = Array.isArray(catalog?.models)
      ? catalog.models.map(item => ({ provider: 'codex', ...item }))
      : [];
    const matched = models.find(item => item.id === value && (!explicitProvider || item.provider === explicitProvider));
    if (!matched) throw new Error('CODEX_MODEL_NOT_IN_CATALOG');
    if (matched.provider === 'gemini' && geminiLocked(platform)) throw new Error('GEMINI_LOCKED_ON_MACOS');
    setSetting(db, selectedKey, { provider: matched.provider, id: matched.id });
    return codexModelState(db);
  });
}
