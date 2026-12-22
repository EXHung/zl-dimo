// Local, ephemeral MCP for the audit. Only named, permission-checked resources.
// No raw SQL/path arguments, no migration, no processing queues or network transport.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { extname, dirname } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { setting, blobPath } from '../../src/database.mjs';
import { paths, sha256, fold } from '../../src/runtime.mjs';
import { aiAllowed, ensureAiAllowed } from '../../src/extraction.mjs';
import { mailAiAllowed, ensureMailAiAllowed, getRateSheet } from '../../src/rate-sheets.mjs';
import { exportHotelsV3Csv } from '../../src/dimo-v3-export.mjs';
import { validateForZlDimoExport } from '../../src/dimo-v3-validate.mjs';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = value => ({ content:[{type:'text',text:JSON.stringify(value)}] });
const annotations = {readOnlyHint:true,openWorldHint:false};
const rateFile = name => /hop dong|contract|bang gia|rate\s*(sheet|chart|card|agreement|proposal)|phu luc|addendum|appendix|tariff|gia (ta|net|phong|lu hanh|dai ly)|\bhd(kt|nt)?\b|\b(?:room|agent|wholesale|net|ta|fit|git) rates?\b|minimum (stay|length)|chinh sach (gia|phu thu|tre em|huy phong)|\bta\b.*20(26|27)|20(26|27).*\bta\b/.test(fold(name ?? '').replace(/[_-]/g,' '));

function inventory(db) {
  const docs = [];
  if (mailAiAllowed(db)) {
    for (const r of db.prepare(`SELECT f.id,f.name,f.sha256,f.bytes,m.received_at received,q.outcome,q.status,
      (SELECT count(*) FROM supplier_mail_records r WHERE r.mail_id=f.mail_id AND r.kind='rate_sheet') legacy
      FROM supplier_mail_files f JOIN supplier_mail m ON m.id=f.mail_id
      LEFT JOIN mail_file_analysis q ON q.mail_file_id=f.id`).all()) {
      docs.push({...r,key:'M'+r.id});
    }
  }
  for (const {id} of db.prepare("SELECT id FROM groups WHERE state='active' AND open_approved=1").all()) {
    if (!aiAllowed(db,id)) continue;
    for (const r of db.prepare(`SELECT a.id,a.name,a.bytes,a.sha256,m.collected_at received,a.download_status status
      FROM attachments a JOIN messages m ON m.id=a.message_id AND m.revision=a.revision
      WHERE m.group_id=? AND NOT coalesce(m.recalled,0) AND a.kind IN ('document','image')`).all(id)) {
      docs.push({...r,key:'Z'+r.id,group:id});
    }
  }
  const byKey = new Map(docs.map(d=>[d.key,d]));
  const sheets = new Map();
  const blocked = new Set();
  for (const r of db.prepare(`SELECT s.id,s.property_id property,s.rate_type kind,s.version,s.file_sha256 hash,
    t.source_kind,t.mail_file_id,t.attachment_id FROM rate_sheets s JOIN rate_sheet_sources t ON s.id=t.sheet_id`).all()) {
    const key = r.source_kind === 'mail_file' ? 'M'+r.mail_file_id : 'Z'+r.attachment_id;
    const d=byKey.get(key);
    if (!d || d.sha256 !== r.hash || !d.sha256 || !r.property) { blocked.add(r.id); continue; }
    const {id,property,kind,version}=r;
    (d.sheets ??= []).push({id,property,kind,version});
    sheets.set(id,d);
  }
  for (const id of blocked) sheets.delete(id);
  const list=[];
  for (const d of docs) {
    const refs = (d.sheets??[]).filter(s=>sheets.has(s.id));
    const ext=extname(d.name??'').toLowerCase();
    if (!refs.length && !rateFile(d.name) && !['rate_sheet','policy_only'].includes(d.outcome)) continue;
    list.push({ key:d.key, hash:d.sha256, size:d.bytes, ext, received:d.received, status:d.status,
      outcome:d.outcome, legacyInMail:d.legacy, refs, candidate:rateFile(d.name)||d.outcome==='policy_only', label:refs.length ? undefined : fold(d.name??'')
        .replace(/[\w.-]+@[\w.-]+|\d{6,}/g,'…').slice(0,105) });
  }
  return {list,byKey};
}

function createServer(db,dirs) {
  const server = new McpServer({name:'dimo-local-contract-audit',version:'1.0.0'});
  const {list,byKey}=inventory(db);
  function resource(key,hash) {
    const d=byKey.get(key);
    const entry=list.find(e=>e.key===key && e.hash===hash && (e.refs.length ||
      (e.candidate && ['.docx','.pdf'].includes(e.ext) && ['stored','needs_review',null].includes(e.status)
      && !/combo|promotion|seoul|cruise|du thuyen|close sale|change of hotel management|inbound/.test(e.label))));
    if (!d || !entry) throw Error('NO_ELIGIBLE_CONTRACT');
    if (d.group) ensureAiAllowed(db,d.group);
    else ensureMailAiAllowed(db);
    return entry;
  }
  server.registerTool('contract_register',{description:'Approved attachment receipts and sheet IDs only.',annotations,inputSchema:{}},
    () => text(list));
  const inputSchema={key:z.string().regex(/^[MZ]\d+$/),hash:digest};
  server.registerTool('contract_original',{description:'Read SHA-checked original for a linked sheet or an approved contract candidate.',
    annotations,inputSchema},({key,hash})=>{
    const e=resource(key,hash);
    const path=blobPath(dirs,hash);
    const st=lstatSync(path);
    if (!st.isFile() || st.size!==e.size || st.size>64*1024*1024 ||
      dirname(realpathSync(path))!==realpathSync(dirs.attachments)) throw Error('INVALID_CONTRACT');
    const bytes=readFileSync(path);
    if (sha256(bytes)!==hash) throw Error('HASH_MISMATCH');
    return text({data:bytes.toString('base64')});
  });
  server.registerTool('contract_projection',{description:'Read saved lines and run only the local V3 serializer for a given hotel and file.',
    annotations,inputSchema:{...inputSchema,property:z.number().int().positive()}},({key,hash,property})=>{
    const e=resource(key,hash);
    const ids=[...new Set(e.refs.filter(r=>r.property===property).map(r=>r.id))];
    if (!ids.length) throw Error('NO_ELIGIBLE_SHEET');
    // The exporter hydrates all sibling sheets before filtering by ID.
    const siblings=db.prepare('SELECT t.* FROM rate_sheet_sources t JOIN rate_sheets s ON s.id=t.sheet_id WHERE s.property_id=?').all(property);
    for (const r of siblings) {
      if (r.source_kind==='mail_file') ensureMailAiAllowed(db);
      else if (r.group_id) ensureAiAllowed(db,r.group_id);
      else throw Error('GROUP_SCOPE_UNKNOWN');
    }
    const sheets=ids.map(id=>{
      const s=getRateSheet(db,id);
      if (s.file_sha256!==hash) throw Error('SOURCE_CHANGED');
      const {property,rate_type,version,stay_start,stay_end,booking_start,booking_end,conditions,issues,lines}=s;
      return {id,property,rate_type,version,stay_start,stay_end,booking_start,booking_end,conditions,issues,lines};
    });
    const options={propertyIds:[property],rateSheetIds:ids,includePromotions:false,includeSupplierUpdates:false};
    let exported=exportHotelsV3Csv(db,options);
    let placeholder=false;
    if (!exported.ok && exported.validation?.issues?.some(i=>i.message?.includes('not linked'))) {
      placeholder=true;
      exported=exportHotelsV3Csv(db,{...options,targetOverrides:{[property]:{targetHotelId:'AUDIT_ONLY_'+property}}});
    }
    const parsed=exported.ok ? validateForZlDimoExport(exported.csv) : null;
    const records=parsed?.records.filter(r=>r.record_type!=='HOTEL_LINK') ?? [];
    return text({sheets,records,placeholder,valid:Boolean(parsed?.ok),
      csvHash:exported.ok?sha256(exported.csv):null, problems:exported.ok?[]:exported.validation?.issues?.map(i=>i.record_id)});
  });
  return server;
}

export async function withAudit(fn) {
  if (!process.argv.includes('--local-audit')) throw Error('EXPLICIT_LOCAL_AUDIT_REQUIRED');
  const dirs=paths('live');
  const db=new DatabaseSync(dirs.db,{readOnly:true,timeout:2500});
  const client=new Client({name:'sale-phase-b',version:'1.0.0'});
  let server;
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    if (setting(db,'mode')!=='live' || !db.prepare('PRAGMA query_only').get().query_only) throw Error('INVALID_MODE');
    server=createServer(db,dirs);
    const [a,b]=InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const call=async(name,args={})=>{
      const result=await client.callTool({name,arguments:args});
      if (result.isError) throw Error(name+'_FAILED');
      return JSON.parse(result.content[0].text);
    };
    const list=await call('contract_register');
    return await fn({list,original:async({key,hash})=>Buffer.from((await call('contract_original',{key,hash})).data,'base64'),
      projection:({key,hash},property)=>call('contract_projection',{key,hash,property})});
  } finally {
    try { await client.close(); await server?.close(); } finally { db.close(); }
  }
}

if (import.meta.main) await withAudit(({list})=>{
  const counts=(items,f)=>Object.fromEntries(Object.entries(Object.groupBy(items,f)).map(([k,v])=>[k,v.length]));
  const linked=list.filter(f=>f.refs.length);
  console.log({receipts:list.length,linked:linked.length,unique:new Set(linked.map(f=>f.hash)).size,
    properties:new Set(linked.flatMap(f=>f.refs.map(r=>r.property))).size,linkedByType:counts(linked,f=>f.ext),
    byChannel:counts(linked,f=>f.key[0]),kinds:counts(linked.flatMap(f=>f.refs),r=>r.kind),
    unlinked:counts(list.filter(f=>!f.refs.length),f=>f.status+' '+(f.outcome??'')),MB:Math.round(linked.reduce((n,f)=>n+f.size,0)/1e6)});
});
