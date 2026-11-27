import { randomUUID } from 'node:crypto';
import { resolveTool } from './tools.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { addGroup, endGap, setting, setSetting, transaction } from './database.mjs';
import { selectedAnalysisModel } from './codex-models.mjs';
import { aiAllowed } from './extraction.mjs';
import { allowedGroupNames } from './group-exclusions.mjs';
import { fold, now, project } from './runtime.mjs';

export const manualScanKind = z.enum(['catalog','next','history','saved','retry']);
const jobKey = 'manual_scan_job';
const catalogKey = 'manual_scan_catalog';
const failureKey = 'manual_scan_failures';
const busy = new Set(['queued','running','analyzing']);
const nameKey = name => fold(name.normalize('NFKC')).replace(/\s+/gu,' ').trim();

function activeGroups(db) {
  const allowedName=allowedGroupNames(db);
  return db.prepare("SELECT id,name FROM groups WHERE state='active' AND (? OR open_approved=1) ORDER BY name,id")
    .all(Number(setting(db,'mode')==='mock')).filter(group=>allowedName(group.name));
}

export function scanStatus(db) {
  const job=setting(db,jobKey);
  if(busy.has(job?.status) && Date.now()-Date.parse(job.updatedAt)>=240000) return {...job,status:'failed',error:'SCAN_INTERRUPTED'};
  return job;
}

export function scanFailures(db) {
  const job=scanStatus(db);
  const previous=setting(db,failureKey) ?? (!busy.has(job?.status) && job?.errors?.length ?
    {kind:job.sourceKind ?? job.kind,rows:job.errors} : null);
  if(!previous) return null;
  const active=activeGroups(db);
  const rows=new Map();
  for(const failure of previous.rows) {
    const matching=active.filter(group=>failure.id ? group.id===failure.id : nameKey(group.name)===nameKey(failure.name));
    if(matching.length===1) rows.set(matching[0].id,{...matching[0],code:failure.code});
  }
  return {kind:previous.kind,rows:[...rows.values()]};
}

export function requestManualScan(db,kind) {
  return transaction(db,()=>{
    const prior=scanStatus(db);
    const heartbeat=setting(db,'heartbeat');
    if(!setting(db,'enabled',false) || !heartbeat || Date.now()-Date.parse(heartbeat)>240000) throw new Error('SCAN_COLLECTOR_REQUIRED');
    if(busy.has(prior?.status) && Date.now()-Date.parse(prior.updatedAt)<240000) throw new Error('SCAN_IN_PROGRESS');
    const job={id:randomUUID(),kind:manualScanKind.parse(kind),status:'queued',updatedAt:now(),groups:0,done:0,saved:0,partial:0,errors:[]};
    const failures=scanFailures(db);
    if(kind==='retry') {
      if(!failures?.rows.length) throw new Error('SCAN_NO_FAILED_GROUPS');
      job.targetIds=failures.rows.map(row=>row.id);
      job.sourceKind=failures.kind;
      job.groups=job.targetIds.length;
    }
    if(failures) setSetting(db,failureKey,failures);
    setSetting(db,jobKey,job);
    return job;
  });
}

function availableGroups(db,rows) {
  const allowedName=allowedGroupNames(db);
  const registered=new Set(db.prepare("SELECT id FROM groups WHERE state!='removed' AND open_approved=1").all().map(row=>row.id));
  return rows.filter(row=>allowedName(row.name) && !registered.has(row.id));
}

export function scanCandidates(db) {
  const catalog=setting(db,catalogKey);
  return catalog && Date.now()-Date.parse(catalog.updatedAt)<=3600000 ? {...catalog,rows:availableGroups(db,catalog.rows)} : null;
}

export function enrollScanGroups(db,catalogId,ids) {
  return transaction(db,()=>{
    const catalog=scanCandidates(db);
    if(catalog?.id!==catalogId || Date.now()-Date.parse(catalog.updatedAt)>3600000) throw new Error('SCAN_CATALOG_EXPIRED');
    const byId=new Map(catalog.rows.map(row=>[row.id,row]));
    const selected=[...new Set(ids)].map(id=>byId.get(id));
    if(selected.some(row=>!row)) throw new Error('SCAN_GROUP_NOT_IN_CATALOG');
    for(const row of selected) {
      const existing=db.prepare('SELECT supplier,metadata,state FROM groups WHERE id=?').get(row.id);
      addGroup(db,{...row,openApproved:true,supplier:existing?.supplier,
        metadata:existing ? JSON.parse(existing.metadata) : undefined});
      if(existing && existing.state!=='active') {
        db.prepare("UPDATE groups SET state='active',checkpoint=NULL WHERE id=?").run(row.id);
        endGap(db,row.id,now());
      }
    }
    return { added:selected.length };
  });
}

const analysisPrompt =
  'Đọc AGENTS.md và prompts/DAILY_EXTRACTION.md. Chạy quy trình phân tích tồn đọng qua MCP dimo-zalo. ' +
  'Chỉ đọc dữ liệu đối tác qua MCP. Dùng nguồn giá đã đăng ký khi phù hợp. Giữ bằng chứng và báo số tin còn tồn. ' +
  'Không mở trình duyệt Zalo, không gửi tin nhắn, không tạo tệp trung gian hoặc sửa cấu hình.';

export function analysisArgs(db, dirs) {
  const cli = join(project, 'src', 'cli.mjs');
  const chosen = selectedAnalysisModel(db);
  if (chosen?.provider === 'gemini') {
    return ['--model', chosen.id, '--sandbox', '--disable-slash-commands',
      '--add-dir', project, '--print-timeout', '600s', '-p', analysisPrompt];
  }
  return ['exec', '--ephemeral', '--sandbox', 'read-only', '-C', project,
    ...(chosen?.id ? ['-m', chosen.id] : []),
    '-c', 'mcp_servers.dimo-zalo.command=' + JSON.stringify(process.execPath),
    '-c', 'mcp_servers.dimo-zalo.args=' + JSON.stringify([cli, 'mcp', '--live', '--data-dir', dirs.root]),
    analysisPrompt];
}

async function analyze(db,dirs,signal) {
  if(dirs.mode!=='live') return 'synthetic';
  if(!aiAllowed(db)) return 'approval_required';
  const pending=db.prepare(`SELECT COUNT(*) AS count FROM messages m JOIN groups g ON g.id=m.group_id
    WHERE g.state='active' AND m.processing_status='pending'`).get().count;
  if(!pending) return 'no_pending';
  const chosen=selectedAnalysisModel(db);
  const useGemini=chosen?.provider==='gemini';
  const tool=resolveTool(db,useGemini ? 'gemini' : 'codex') ?? { command:useGemini ? 'agy' : 'codex', prefix:[] };
  const executable=tool.command;
  const args=[...tool.prefix,...analysisArgs(db,dirs)];
  let tempWorkspace=null;
  let cwd=project;
  if(useGemini) {
    tempWorkspace=mkdtempSync(join(tmpdir(),'dimo-gemini-run-'));
    const cli=join(project,'src','cli.mjs');
    mkdirSync(join(tempWorkspace,'.agents'),{recursive:true});
    writeFileSync(join(tempWorkspace,'.agents','mcp_config.json'),JSON.stringify({
      mcpServers:{'dimo-zalo':{command:process.execPath,args:[cli,'mcp','--live','--data-dir',dirs.root]}},
    },null,2));
    cwd=tempWorkspace;
  }
  try {
    return await new Promise(resolve=>{
      const child=spawn(executable,args,{cwd,stdio:'ignore',windowsHide:true,
        signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(600000)]) : AbortSignal.timeout(600000)});
      child.once('error',()=>resolve('failed'));
      child.once('close',code=>{
        if(code!==0 || signal?.aborted) return resolve('failed');
        try { resolve(db.prepare(`SELECT 1 FROM messages m JOIN groups g ON g.id=m.group_id
          WHERE g.state='active' AND m.processing_status='pending' LIMIT 1`).get() ? 'pending' : 'processed'); }
        catch { resolve('failed'); }
      });
    });
  } finally {
    if(tempWorkspace) rmSync(tempWorkspace,{recursive:true,force:true,maxRetries:4});
  }
}

export async function runManualScan(db,dirs,adapter,readGroup,shouldRun,signal) {
  const job=scanStatus(db);
  if(job?.status!=='queued') return false;
  const update=patch=>{
    Object.assign(job,patch,{updatedAt:now()});
    setSetting(db,jobKey,job);
    setSetting(db,'heartbeat',job.updatedAt);
  };
  const analysisAbort=new AbortController();
  const inspectHeartbeat=setInterval(()=>{
    if(!shouldRun()) analysisAbort.abort();
    try { update({}); } catch {}
  },10000);
  inspectHeartbeat.unref();
  try {
    update({status:'running'});
    if(job.kind==='catalog') {
      const catalog=await adapter.catalog({full:true,shouldRun});
      if(!shouldRun()) throw new Error('SCAN_INTERRUPTED');
      const rows=availableGroups(db,catalog);
      setSetting(db,catalogKey,{id:job.id,updatedAt:now(),rows});
      update({status:'done',groups:rows.length,done:rows.length});
      return true;
    }
    const list=activeGroups(db).filter(group=>!job.targetIds || job.targetIds.includes(group.id));
    const kind=job.sourceKind ?? job.kind;
    const remaining=job.kind==='retry' ? new Map((scanFailures(db)?.rows ?? []).map(row=>[row.id,row])) : null;
    update({groups:list.length});
    for(const group of list) {
      if(!shouldRun()) throw new Error('SCAN_INTERRUPTED');
      try {
        const result=await readGroup(group.id,kind,shouldRun);
        job.saved+=result.saved;
        if(!result.complete) job.partial++;
        remaining?.delete(group.id);
      } catch(error) {
        const code=/^[A-Z_]{3,70}$/u.test(error.message) ? error.message : 'COLLECTOR_ERROR';
        if(['LOGIN_REQUIRED','ACCOUNT_MISMATCH','ACCOUNT_RESTRICTED','WEB_ORIGIN_UNEXPECTED'].includes(code)) throw error;
        const failure={id:group.id,name:group.name,code};
        job.errors.push(failure);
        remaining?.set(group.id,failure);
      }
      if(remaining) setSetting(db,failureKey,{kind,rows:[...remaining.values()]});
      update({done:job.done+1});
    }
    if(!shouldRun()) throw new Error('SCAN_INTERRUPTED');
    setSetting(db,failureKey,{kind:job.sourceKind ?? job.kind,rows:job.errors});
    update({status:'analyzing'});
    const analysis=await analyze(db,dirs,signal ? AbortSignal.any([signal,analysisAbort.signal]) : analysisAbort.signal);
    update({status:'done',analysis});
  } catch(error) {
    update({status:'failed',error:/^[A-Z_]{3,70}$/u.test(error.message) ? error.message : 'COLLECTOR_ERROR'});
  } finally { clearInterval(inspectHeartbeat); }
  return true;
}
