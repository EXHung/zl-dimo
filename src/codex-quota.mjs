import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setting, setSetting } from './database.mjs';
import { now, project } from './runtime.mjs';
import { resolveTool } from './tools.mjs';

// Codex usage windows (5 hours and 1 week) as the signed-in Codex CLI reports them through App Server
// `account/rateLimits/read`. Reading them does not call a model, so it costs no quota. Only percentages and reset
// times are kept; account details, credits and reset-credit ids are not stored.
export const quotaKey = 'codex_quota';
const samplesKey = 'codex_quota_samples';
const maxSamples = 20;

const windowKind = minutes => minutes === 300 ? '5h' : minutes === 10080 ? '1w' : minutes ? minutes + 'm' : 'other';

export function normalizeRateLimits(result, checkedAt = now()) {
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!limits || typeof limits !== 'object') return null;
  const windows = ['primary', 'secondary'].map(name => limits[name])
    .filter(item => item && Number.isFinite(item.usedPercent))
    .map(item => ({
      kind: windowKind(item.windowDurationMins),
      minutes: Number.isFinite(item.windowDurationMins) ? item.windowDurationMins : null,
      usedPercent: Math.max(0, Math.min(100, Math.round(item.usedPercent))),
      resetsAt: Number.isFinite(item.resetsAt) ? new Date(item.resetsAt * 1000).toISOString() : null,
    }));
  return { checkedAt, allowed: result.ordinaryUsageAllowed !== false, windows };
}

// The window that blocks Codex right now, or null. A full window whose reset time has passed no longer blocks,
// so the dashboard can offer Tiếp tục phân tích at the reset time without another check.
export function quotaBlock(quota, nowMs = Date.now()) {
  if (!quota?.windows) return null;
  const full = quota.windows.filter(item => item.usedPercent >= 100);
  const live = full.filter(item => !item.resetsAt || Date.parse(item.resetsAt) > nowMs);
  if (live.length) {
    const last = live.reduce((a, b) => (Date.parse(b.resetsAt ?? 0) > Date.parse(a.resetsAt ?? 0) ? b : a));
    return { window: last.kind, resetsAt: last.resetsAt ?? null };
  }
  // A signed-in plan with usage windows that still says "not allowed" is blocked too. An API-key login reports no
  // windows at all; it is billed per use, so it is never treated as out of quota here.
  if (!quota.allowed && !full.length && quota.windows.length) return { window: null, resetsAt: null };
  return null;
}

export const quotaMessage = text => /usage.?limit|rate.?limit|quota|credits?|too many requests|\b429\b/iu.test(String(text ?? ''));

export async function readCodexRateLimits({ command = 'codex', args = ['app-server', '--stdio'], timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) throw new Error('CODEX_QUOTA_UNAVAILABLE');
  let child;
  try {
    child = spawn(command, args, { cwd: project, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    throw new Error('CODEX_QUOTA_UNAVAILABLE');
  }
  child.stdin.on('error', () => {});
  const stream = createInterface({ input: child.stdout });
  const pending = new Map();
  let serial = 0;
  const failAll = () => { for (const reject of pending.values()) reject(null); pending.clear(); };
  child.once('error', failAll);
  child.once('close', failAll);
  const onAbort = () => { failAll(); try { child.kill(); } catch {} };
  signal?.addEventListener('abort', onAbort, { once: true });
  stream.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    const handler = pending.get(reply?.id);
    if (!handler) return;
    pending.delete(reply.id);
    handler(reply);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CODEX_QUOTA_UNAVAILABLE')); }, timeoutMs);
    pending.set(id, reply => {
      clearTimeout(timer);
      if (!reply || reply.error) return reject(new Error('CODEX_QUOTA_UNAVAILABLE'));
      resolve(reply.result);
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  try {
    await rpc('initialize', { clientInfo: { name: 'dimo-zalo', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    return await rpc('account/rateLimits/read', {});
  } catch {
    throw new Error('CODEX_QUOTA_UNAVAILABLE');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stream.close();
    try { child.kill(); } catch {}
  }
}

// Reads the current windows with the Codex CLI DIMO uses and keeps the snapshot. Returns null when Codex cannot answer;
// the previous snapshot stays.
export async function refreshCodexQuota(db, { read = readCodexRateLimits, signal } = {}) {
  const tool = resolveTool(db, 'codex') ?? { command: 'codex', prefix: [] };
  try {
    const snapshot = normalizeRateLimits(await read({ command: tool.command, args: [...(tool.prefix ?? []), 'app-server', '--stdio'], signal }));
    if (snapshot) setSetting(db, quotaKey, snapshot);
    return snapshot;
  } catch {
    return null;
  }
}

export const cachedQuota = db => setting(db, quotaKey, null);

// One sample per analysis run: messages it settled and how many percent of each window moved meanwhile. A window that
// reset during the run is skipped. Other Codex work on the same account also moves the windows, so it is an estimate.
export function recordQuotaSample(db, before, after, processed, at = now()) {
  if (!before?.windows || !after?.windows || !(processed > 0)) return null;
  const deltas = {};
  for (const item of after.windows) {
    const prior = before.windows.find(row => row.kind === item.kind);
    if (!prior || prior.resetsAt !== item.resetsAt) continue;
    const delta = item.usedPercent - prior.usedPercent;
    if (delta >= 0) deltas[item.kind] = delta;
  }
  if (!Object.keys(deltas).length) return null;
  const sample = { at, processed, deltas };
  const samples = [...(setting(db, samplesKey, []) ?? []), sample].slice(-maxSamples);
  setSetting(db, samplesKey, samples);
  return sample;
}

// How many more messages the remaining quota of each window covers, from the recorded samples. Null until a run moved
// a window by at least one percent.
export function quotaForecast(db, pending, quota = cachedQuota(db)) {
  const samples = setting(db, samplesKey, []) ?? [];
  if (!quota?.windows?.length || !samples.length) return null;
  const windows = [];
  for (const item of quota.windows) {
    const rows = samples.filter(sample => Number.isFinite(sample.deltas?.[item.kind]));
    const used = rows.reduce((sum, sample) => sum + sample.deltas[item.kind], 0);
    const messages = rows.reduce((sum, sample) => sum + sample.processed, 0);
    if (used < 1 || !messages) continue;
    const perMessage = used / messages;
    windows.push({ kind: item.kind, perMessage: Math.round(perMessage * 10000) / 10000,
      capacity: Math.max(0, Math.floor((100 - item.usedPercent) / perMessage)) });
  }
  if (!windows.length) return null;
  const capacity = Math.min(...windows.map(item => item.capacity));
  return { windows, capacity, pending, enough: capacity >= pending, samples: samples.length };
}
