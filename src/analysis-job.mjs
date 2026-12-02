import { randomUUID } from 'node:crypto';
import { setting, setSetting, transaction } from './database.mjs';
import { aiAllowed } from './extraction.mjs';
import { cachedQuota, quotaBlock, quotaForecast } from './codex-quota.mjs';
import { analysisEngine, analyze, pendingCount, scanStatus } from './manual-scans.mjs';
import { now } from './runtime.mjs';
import { mailAiAllowed } from './rate-sheets.mjs';

// "Tiếp tục phân tích": analyses the pending backlog without scanning Zalo again, for example after Codex ran out of
// its 5-hour or weekly quota in the middle of a run. The job record lives in the store like the image pass, so a second
// click joins the running job and a dead dashboard shows the job as interrupted; Codex leases left open are resumed.
const jobKey = 'analysis_job';
const busy = new Set(['queued', 'running']);

function ownerAlive(pid) {
  if (!Number.isInteger(pid)) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export function analysisJob(db) {
  const job = setting(db, jobKey, null);
  if (busy.has(job?.status) && (Date.now() - Date.parse(job.updatedAt) >= 240000 || !ownerAlive(job.ownerPid))) {
    return { ...job, status: 'interrupted' };
  }
  return job;
}

export function analysisState(db) {
  const pending = pendingCount(db);
  const engine = analysisEngine(db).provider;
  const quota = cachedQuota(db);
  return { pending, engine, job: analysisJob(db), quota, block: engine === 'codex' ? quotaBlock(quota) : null,
    forecast: engine === 'codex' ? quotaForecast(db, pending, quota) : null };
}

export function requestAnalysisRun(db) {
  return transaction(db, () => {
    const current = analysisJob(db);
    if (busy.has(current?.status)) return { job: current, started: false };
    if (scanStatus(db)?.status === 'analyzing') throw new Error('ANALYSIS_IN_PROGRESS');
    if (!aiAllowed(db) && !mailAiAllowed(db)) throw new Error('PARTNER_AI_APPROVAL_REQUIRED');
    const pending = pendingCount(db);
    if (!pending) throw new Error('ANALYSIS_NOTHING_PENDING');
    if (analysisEngine(db).provider === 'codex' && quotaBlock(cachedQuota(db))) throw new Error('CODEX_QUOTA_EXHAUSTED');
    const time = now();
    const job = { id: randomUUID(), status: 'queued', createdAt: time, updatedAt: time, ownerPid: process.pid,
      pendingBefore: pending, processed: 0, remaining: pending, analysis: null, error: null };
    setSetting(db, jobKey, job);
    return { job, started: true };
  });
}

export async function runAnalysisJob(db, dirs, { runAnalyze = analyze, signal } = {}) {
  const job = setting(db, jobKey, null);
  if (job?.status !== 'queued' || job.ownerPid !== process.pid) return job;
  const update = patch => {
    Object.assign(job, patch, { updatedAt: now() });
    setSetting(db, jobKey, job);
  };
  const progress = () => {
    const remaining = pendingCount(db);
    return { remaining, processed: Math.max(0, job.pendingBefore - remaining) };
  };
  const heartbeat = setInterval(() => { try { update(progress()); } catch {} }, 5000);
  heartbeat.unref?.();
  try {
    update({ status: 'running', startedAt: now() });
    const analysis = await runAnalyze(db, dirs, signal);
    update({ status: 'done', analysis, ...progress(), finishedAt: now() });
    return job;
  } catch (error) {
    update({ status: 'failed', error: /^[A-Z_]{3,70}$/u.test(error.message) ? error.message : 'ANALYSIS_FAILED', ...progress() });
    return job;
  } finally {
    clearInterval(heartbeat);
  }
}
