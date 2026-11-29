import { randomUUID } from 'node:crypto';
import { setting, setSetting, transaction } from './database.mjs';
import { aiAllowed, imageQueueSummary } from './extraction.mjs';
import { quotaBlock } from './codex-quota.mjs';
import { codexModelFor, codexSession } from './manual-scans.mjs';
import { now } from './runtime.mjs';

// "Tiếp tục bằng Codex": a pass the user starts from the dashboard over the messages another engine (Gemini) left
// waiting for a model that can read images. It changes nothing in the saved model choice. The job record lives in the
// store, so a second click, a page reload or a restarted dashboard joins or resumes the same work instead of starting
// another pass over the same messages; Codex leases from an interrupted pass are resumed by the next one.
const jobKey = 'vision_job';
const busy = new Set(['queued', 'running']);

function ownerAlive(pid) {
  if (!Number.isInteger(pid)) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export function visionJob(db) {
  const job = setting(db, jobKey, null);
  if (busy.has(job?.status) && (Date.now() - Date.parse(job.updatedAt) >= 240000 || !ownerAlive(job.ownerPid))) {
    return { ...job, status: 'interrupted' };
  }
  return job;
}

export function visionState(db) {
  return { ...imageQueueSummary(db), job: visionJob(db) };
}

// Count requests settled by this pass, including leases it resumed from a previous interrupted pass.
function settledSince(db, since) {
  const row = db.prepare(`SELECT SUM(q.status='resolved') AS processed, SUM(q.status='needs_review') AS review
    FROM image_requests q JOIN processing_runs r ON r.id=q.resolve_run WHERE r.queue='image' AND q.resolved_at>=?`).get(since);
  return { processed: row.processed ?? 0, needsReview: row.review ?? 0 };
}

export function requestVisionRun(db) {
  return transaction(db, () => {
    const current = visionJob(db);
    if (busy.has(current?.status)) return { job: current, started: false };
    if (!aiAllowed(db)) throw new Error('PARTNER_AI_APPROVAL_REQUIRED');
    const queue = imageQueueSummary(db);
    if (!queue.available || !queue.waiting) throw new Error('VISION_NOTHING_WAITING');
    const time = now();
    const job = { id: randomUUID(), status: 'queued', createdAt: time, updatedAt: time, ownerPid: process.pid,
      waitingBefore: queue.waiting, processed: 0, needsReview: 0, remaining: queue.waiting, sessions: 0, error: null };
    setSetting(db, jobKey, job);
    return { job, started: true };
  });
}

// Runs the queued pass in this process. `checkCodex` is the Kiểm tra hệ thống step for Codex: when Codex is missing,
// signed out or has no model, the pass stops before touching the queue and says which step to fix. `quota` reads the
// Codex usage windows: a used-up window, before or during the pass, blocks it with CODEX_QUOTA_EXHAUSTED.
export async function runVisionJob(db, dirs, { checkCodex, runSession = codexSession, maxSessions = 6, budgetMs = 45 * 60000, signal,
  quota = null } = {}) {
  const job = setting(db, jobKey, null);
  if (job?.status !== 'queued' || job.ownerPid !== process.pid) return job;
  const update = patch => {
    Object.assign(job, patch, { updatedAt: now() });
    setSetting(db, jobKey, job);
  };
  const heartbeat = setInterval(() => { try { update({}); } catch {} }, 10000);
  heartbeat.unref?.();
  try {
    update({ status: 'running', startedAt: now() });
    const readiness = await checkCodex(db, dirs, { signal });
    if (!readiness?.ok) {
      update({ status: 'blocked', error: readiness?.code ?? 'CODEX_MODEL_SCAN_FAILED', detail: readiness?.message ?? null,
        remaining: imageQueueSummary(db).waiting });
      return job;
    }
    const readQuota = async () => { try { return quota ? await quota({ signal }) : null; } catch { return null; } };
    const blocked = quotaBlock(await readQuota());
    if (blocked) {
      update({ status: 'blocked', error: 'CODEX_QUOTA_EXHAUSTED', resetsAt: blocked.resetsAt, remaining: imageQueueSummary(db).waiting });
      return job;
    }
    const model = codexModelFor(db);
    const started = Date.now();
    let outcome = 'pending';
    for (let session = 0; session < maxSessions && Date.now() - started < budgetMs && !signal?.aborted; session++) {
      const before = imageQueueSummary(db).waiting;
      if (!before) break;
      outcome = await runSession(db, dirs, signal, { queue: 'image', model });
      const after = imageQueueSummary(db).waiting;
      update({ sessions: session + 1, remaining: after, ...settledSince(db, job.startedAt) });
      if (!after || after >= before || outcome === 'quota') break;
    }
    const remaining = imageQueueSummary(db).waiting;
    const counts = settledSince(db, job.startedAt);
    if (remaining && (outcome === 'quota' || (outcome === 'failed' && quotaBlock(await readQuota())))) {
      update({ status: 'blocked', error: 'CODEX_QUOTA_EXHAUSTED', remaining, ...counts, finishedAt: now() });
      return job;
    }
    update({ status: outcome === 'failed' && !counts.processed && !counts.needsReview ? 'failed' : 'done', remaining, ...counts,
      error: outcome === 'failed' ? 'VISION_PASS_FAILED' : null, finishedAt: now() });
    return job;
  } catch (error) {
    update({ status: 'failed', error: /^[A-Z_]{3,70}$/u.test(error.message) ? error.message : 'VISION_PASS_FAILED' });
    return job;
  } finally {
    clearInterval(heartbeat);
  }
}
