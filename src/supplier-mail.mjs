import { readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { blobPath, saveBlob, setting, transaction } from './database.mjs';
import { fold, localDate, sha256 } from './runtime.mjs';

export const maxMailFile = 25 * 1024 * 1024;
export const mailLastMarkKey = 'mail_last_scan_mark';
export const mailScanKey = 'mail_scan_job';
const label = z.string().trim().min(1).max(250);
const detail = z.string().trim().min(1).max(1500);
const key = z.string().trim().min(1).max(1000);
const date = z.iso.date();
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const currency = z.string().regex(/^[A-Z]{3}$/u);
const price = z.number().int().positive().max(1e12);
const sourceUrl = z.url().refine(value => {
  const url=new URL(value);
  return url.protocol==='https:' && !url.username && !url.password;
});
const fileInput = z.strictObject({
  key,name:z.string().min(1).max(250),mime:label,path:z.string().min(1).max(2048),bytes:z.number().int().positive().max(maxMailFile).optional(),
  sha256:hash.optional(),
});
const basis = { key,property:label,sourceFile:key.optional(),evidence:detail };
const policy = z.strictObject({category:z.enum(['inclusions','children','holiday','cancellation','payment','reservation','other']),detail});
const record = z.discriminatedUnion('kind',[
  z.strictObject({...basis,kind:z.literal('rate_sheet'),currency,unit:label.nullable(),
    seasons:z.array(z.strictObject({name:label,from:date.nullable(),through:date.nullable()})).min(1).max(40),
    rates:z.array(z.strictObject({room:label,prices:z.record(label,price)})).min(1).max(180),policies:z.array(policy).max(30)}),
  z.strictObject({...basis,kind:z.literal('promotion'),title:label,bookingFrom:date.nullable(),bookingThrough:date.nullable(),
    stayFrom:date.nullable(),stayThrough:date.nullable(),discount:z.number().positive().max(100).nullable(),
    price:price.nullable(),currency:currency.nullable(),unit:label.nullable(),conditions:detail.nullable(),
    priceBasis:z.literal('starting_price').optional()}),
  z.strictObject({...basis,kind:z.literal('policy'),...policy.shape}),
]);
const ordered = (from,through) => !from || !through || from<=through;
const schema = z.strictObject({mailbox:z.email(),messageId:key,sender:label,subject:label,
  receivedAt:z.iso.datetime({offset:true}),url:sourceUrl.optional(),
  // The text of the email itself (hotel name, contact): context for reading its files, never a source of prices alone.
  body:z.string().max(20000).optional(),files:z.array(fileInput).max(30),records:z.array(record).max(150)});

export const mailFileTypes = {
  '.pdf':'application/pdf', '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls':'application/vnd.ms-excel', '.xlsm':'application/vnd.ms-excel.sheet.macroenabled.12',
  '.csv':'text/csv', '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  // Partners often answer a price request with a photo or screenshot of the rate table.
  '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png',
};
export const mailImageTypes = new Set(['.jpg', '.jpeg', '.png']);

function localFileSize(file) {
  if(!isAbsolute(file.path) || /[\\/\u0000-\u001f]/u.test(file.name)) throw new Error('MAIL_FILE_INVALID');
  const stat=statSync(file.path);
  if(!stat.isFile()) throw new Error('MAIL_FILE_INVALID');
  if(stat.size<1 || stat.size>maxMailFile || (file.bytes!==undefined && file.bytes!==stat.size)) throw new Error('MAIL_FILE_SIZE_MISMATCH');
  return stat.size;
}

function prepareFile(file,size) {
  const ext=extname(file.name).toLowerCase();
  const mime=mailFileTypes[ext];
  const declared=file.mime.toLowerCase().split(';')[0].trim();
  if(!mime || ![mime,'application/octet-stream',...(ext==='.csv'?['text/plain','application/vnd.ms-excel']:[])].includes(declared)) {
    throw new Error('MAIL_FILE_TYPE_MISMATCH');
  }
  const data=readFileSync(file.path);
  const digest=sha256(data);
  if(data.length!==size || (file.sha256 && file.sha256!==digest)) throw new Error('MAIL_FILE_INTEGRITY_ERROR');
  const formatMatches=ext==='.pdf' ? data.subarray(0,1024).includes(Buffer.from('%PDF-')) :
    ext==='.jpg' || ext==='.jpeg' ? data.subarray(0,3).toString('hex')==='ffd8ff' :
    ext==='.png' ? data.subarray(0,8).toString('hex')==='89504e470d0a1a0a' : ext==='.xls' ?
    data.subarray(0,8).toString('hex')==='d0cf11e0a1b11ae1' : ext==='.csv' ? !data.includes(0) :
    data.subarray(0,4).toString('hex')==='504b0304' && data.includes(Buffer.from(ext==='.docx'?'word/document.xml':'xl/workbook.xml'));
  if(!formatMatches) throw new Error('MAIL_FILE_TYPE_MISMATCH');
  return {...file,data,size,digest,mime};
}

export function importSupplierMail(db,dirs,input) {
  const mail=schema.parse(input);
  const validateUnique = rows => new Set(rows.map(item=>item.key)).size===rows.length;
  if(!validateUnique(mail.files) || !validateUnique(mail.records)) throw new Error('MAIL_DUPLICATE_SOURCE_KEY');
  const sizes=mail.files.map(localFileSize);
  if(sizes.reduce((sum,size)=>sum+size,0)>64*1024*1024) throw new Error('MAIL_IMPORT_SIZE_LIMIT');
  const files=mail.files.map((file,index)=>prepareFile(file,sizes[index]));
  const mailbox=mail.mailbox.toLowerCase();
  for(const item of mail.records) {
    if(item.kind==='rate_sheet' && (!item.seasons.every(season=>ordered(season.from,season.through)) ||
      !item.rates.every(rate=>Object.keys(rate.prices).length && Object.keys(rate.prices).every(name=>item.seasons.some(s=>s.name===name))))) {
      throw new Error('MAIL_INVALID_RATE_SHEET');
    }
    if(item.kind==='promotion') {
      const quotedPrice = item.price && item.currency;
      const validPrice = item.priceBasis==='starting_price' ? quotedPrice && !item.discount : item.discount || quotedPrice && item.unit;
      if(!ordered(item.bookingFrom,item.bookingThrough) || !ordered(item.stayFrom,item.stayThrough) || !validPrice) {
        throw new Error('MAIL_INVALID_PROMOTION');
      }
    }
  }
  return transaction(db,()=>{
    db.prepare(`INSERT INTO supplier_mail(mailbox,message_key,sender,subject,received_at,source_url) VALUES(?,?,?,?,?,?)
      ON CONFLICT(mailbox,message_key) DO NOTHING`).run(mailbox,mail.messageId,mail.sender,mail.subject,new Date(mail.receivedAt).toISOString(),mail.url??null);
    if(mail.body?.trim() && hasColumn(db,'supplier_mail','body')) {
      db.prepare('UPDATE supplier_mail SET body=? WHERE mailbox=? AND message_key=? AND body IS NULL').run(mail.body.trim(),mailbox,mail.messageId);
    }
    const source=db.prepare('SELECT id,sender,subject,received_at FROM supplier_mail WHERE mailbox=? AND message_key=?').get(mailbox,mail.messageId);
    if(source.sender!==mail.sender || source.subject!==mail.subject || source.received_at!==new Date(mail.receivedAt).toISOString()) {
      throw new Error('MAIL_SOURCE_CONFLICT');
    }
    const lookup=db.prepare('SELECT sha256,name,mime FROM supplier_mail_files WHERE mail_id=? AND attachment_key=?');
    const newKeys=new Set(files.map(file=>file.key));
    if(mail.records.some(item=>item.sourceFile && !newKeys.has(item.sourceFile) && !lookup.get(source.id,item.sourceFile))) {
      throw new Error('MAIL_RECORD_FILE_MISSING');
    }
    for(const file of files) {
      const previous=lookup.get(source.id,file.key);
      if(previous && (previous.sha256!==file.digest || previous.name!==file.name || previous.mime!==file.mime)) throw new Error('MAIL_FILE_SOURCE_CONFLICT');
    }
    // A new file nobody has normalised in this import waits for the analysis, which reads it and saves its rate sheet.
    const queue=hasTable(db,'mail_file_analysis') ? db.prepare(`INSERT INTO mail_file_analysis(mail_file_id,status,queued_at,updated_at)
      VALUES(?,'pending',?,?) ON CONFLICT(mail_file_id) DO NOTHING`) : null;
    const described=new Set(mail.records.map(item=>item.sourceFile).filter(Boolean));
    const queuedAt=new Date().toISOString();
    for(const file of files) {
      saveBlob(dirs,file.data);
      const added=db.prepare(`INSERT INTO supplier_mail_files(mail_id,attachment_key,name,mime,bytes,sha256) VALUES(?,?,?,?,?,?)
        ON CONFLICT(mail_id,attachment_key) DO NOTHING`).run(source.id,file.key,file.name,file.mime,file.size,file.digest);
      if(queue && added.changes && !described.has(file.key)) queue.run(Number(added.lastInsertRowid),queuedAt,queuedAt);
    }
    // created_at keeps the first time DIMO stored a record; re-imports only refresh the payload.
    const stamped=hasColumn(db,'supplier_mail_records','created_at');
    const saveRecord=db.prepare(`INSERT INTO supplier_mail_records(mail_id,record_key,kind,payload${stamped ? ',created_at' : ''})
      VALUES(?,?,?,?${stamped ? ',?' : ''}) ON CONFLICT(mail_id,record_key) DO UPDATE SET kind=excluded.kind,payload=excluded.payload`);
    const storedAt=new Date().toISOString();
    for(const item of mail.records) saveRecord.run(source.id,item.key,item.kind,JSON.stringify(item),...(stamped ? [storedAt] : []));
    return {id:source.id,files:files.length,records:mail.records.length};
  });
}

const hasTable = (db,name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
export const hasMailTables = db => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='supplier_mail_files'").get();
// The dashboard never migrates, so newer columns are used only once another DIMO command has applied them.
export const hasColumn = (db,table,column) => !!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table,column);

export function listSupplierMail(db,{kind,term='',limit=60}={}) {
  if(!hasMailTables(db)) return [];
  const matches=fold(term.trim());
  const rows=db.prepare(`SELECT r.id,r.payload,m.id AS mailId,m.sender,m.subject,m.received_at,m.source_url
    FROM supplier_mail_records r JOIN supplier_mail m ON m.id=r.mail_id WHERE (? IS NULL OR r.kind=?)
    ORDER BY m.received_at DESC,r.id DESC`).iterate(kind??null,kind??null);
  const attachments=db.prepare(`SELECT id,name,mime,bytes,sha256 FROM supplier_mail_files
    WHERE mail_id=? AND (? IS NULL OR attachment_key=?) ORDER BY id`);
  const results=[];
  for(const {payload,...meta} of rows) {
    const item=record.parse(JSON.parse(payload));
    if(matches && !fold([item.property,meta.sender,meta.subject].join(' ')).includes(matches)) continue;
    results.push({...item,...meta,files:attachments.all(meta.mailId,item.sourceFile??null,item.sourceFile??null)});
    if(results.length>=limit) break;
  }
  return results;
}

const mailEnds = item => [item.bookingThrough,item.stayThrough].filter(Boolean);

// Partition of email promotions. Every record lands in exactly one bucket so nothing is lost from view.
export function mailValidity(item,today=localDate()) {
  if(item.priceBasis==='starting_price') return 'reference';
  const ends=mailEnds(item);
  if(ends.some(end=>end<today)) return 'expired';
  if(item.bookingFrom && item.bookingFrom>today) return 'upcoming';
  return ends.length ? 'active' : 'undated';
}

export function mailProgramKey(item) {
  return JSON.stringify([item.mailId,item.sourceFile??null,String(item.title ?? '').split(' · ')[0],
    item.bookingFrom,item.bookingThrough,item.stayFrom,item.stayThrough]);
}

export function mailOffersByValidity(db,term,today=localDate()) {
  const buckets={active:[],upcoming:[],undated:[],expired:[],references:[]};
  const names={active:'active',upcoming:'upcoming',undated:'undated',expired:'expired',reference:'references'};
  for(const item of listSupplierMail(db,{kind:'promotion',term,limit:500})) {
    const bucket=buckets[names[mailValidity(item,today)]];
    if(bucket.length<100) bucket.push(item);
  }
  return buckets;
}

export function mailStats(db,today=localDate()) {
  const empty={mails:0,files:0,records:{promotion:0,rate_sheet:0,policy:0},programs:{active:0,upcoming:0,undated:0,expired:0},
    referenceHotels:0,rateSheetHotels:0,lastReceivedAt:null};
  if(!hasMailTables(db)) return empty;
  const totals=db.prepare(`SELECT (SELECT COUNT(*) FROM supplier_mail) AS mails,(SELECT COUNT(*) FROM supplier_mail_files) AS files,
    (SELECT MAX(received_at) FROM supplier_mail) AS last`).get();
  const records={...empty.records};
  for(const row of db.prepare('SELECT kind,COUNT(*) AS n FROM supplier_mail_records GROUP BY kind').all()) records[row.kind]=row.n;
  const programs={active:new Set(),upcoming:new Set(),undated:new Set(),expired:new Set()};
  const references=new Set();
  for(const item of listSupplierMail(db,{kind:'promotion',limit:5000})) {
    const state=mailValidity(item,today);
    if(state==='reference') references.add(fold(item.property.trim()));
    else programs[state].add(mailProgramKey(item));
  }
  const rateSheetHotels=new Set(listSupplierMail(db,{kind:'rate_sheet',limit:5000}).map(item=>fold(item.property.trim())));
  return {mails:totals.mails,files:totals.files,records,
    programs:Object.fromEntries(Object.entries(programs).map(([key,set])=>[key,set.size])),
    referenceHotels:references.size,rateSheetHotels:rateSheetHotels.size,lastReceivedAt:totals.last};
}

const recordKinds=['promotion','rate_sheet','policy'];

// Email "messages" view: one row per imported supplier mail, newest first, offset-paged.
export function listMailMessages(db,{term='',from,until,offset=0,limit=25}={}) {
  if(!hasMailTables(db)) return {rows:[],next:null};
  const matches=fold(String(term ?? '').trim());
  const rows=db.prepare(`SELECT m.id,m.sender,m.subject,m.received_at,m.source_url,
      (SELECT group_concat(json_extract(r.payload,'$.property'),' | ') FROM supplier_mail_records r WHERE r.mail_id=m.id) AS properties
    FROM supplier_mail m WHERE (? IS NULL OR m.received_at>=?) AND (? IS NULL OR m.received_at<?)
    ORDER BY m.received_at DESC,m.id DESC`).iterate(from??null,from??null,until??null,until??null);
  const files=db.prepare('SELECT id,name,bytes FROM supplier_mail_files WHERE mail_id=? ORDER BY id');
  const kinds=db.prepare(`SELECT kind,COUNT(*) AS n,SUM(json_extract(payload,'$.priceBasis')='starting_price') AS refs
    FROM supplier_mail_records WHERE mail_id=? GROUP BY kind`);
  const page=[];
  let skipped=0;
  for(const row of rows) {
    if(matches && !fold([row.sender,row.subject,row.properties ?? ''].join(' ')).includes(matches)) continue;
    if(skipped<offset) { skipped++; continue; }
    if(page.length===limit) return {rows:page,next:offset+limit};
    const records=Object.fromEntries(recordKinds.map(kind=>[kind,0]));
    let references=0;
    for(const item of kinds.all(row.id)) { records[item.kind]=item.n; references+=item.refs ?? 0; }
    const properties=[...new Set(String(row.properties ?? '').split(' | ').map(value=>value.trim()).filter(Boolean))];
    page.push({id:row.id,sender:row.sender,subject:row.subject,received_at:row.received_at,hasSource:Boolean(row.source_url),
      properties:properties.slice(0,8),moreProperties:Math.max(0,properties.length-8),records,references,files:files.all(row.id)});
  }
  return {rows:page,next:null};
}

// The source URL is never taken from the browser: it is looked up by id and must point to Gmail over HTTPS.
export function mailSourceUrl(db,id) {
  const row=hasMailTables(db) ? db.prepare('SELECT source_url FROM supplier_mail WHERE id=?').get(id) : null;
  if(!row?.source_url) throw new Error('MAIL_SOURCE_NOT_AVAILABLE');
  const url=new URL(row.source_url);
  if(url.origin!=='https://mail.google.com' || url.username || url.password) throw new Error('MAIL_SOURCE_NOT_AVAILABLE');
  return url.href;
}

export function readLastMailScanMark(db) {
  const saved = setting(db, mailLastMarkKey, null);
  if (saved?.at && Number.isFinite(Date.parse(saved.at))) {
    return {
      at: saved.at,
      seenMessageIds: Array.isArray(saved.seenMessageIds) ? saved.seenMessageIds : [],
    };
  }
  const job = setting(db, mailScanKey, null);
  const fallbackAt = job?.status === 'done' && !job?.result?.failedReads?.length ? job.result?.windowEnd : null;
  if (fallbackAt && Number.isFinite(Date.parse(fallbackAt))) {
    return { at: fallbackAt, seenMessageIds: [] };
  }
  return null;
}

// Compact, display-safe view of the last Gmail scan (no per-message list, no boundary ids).
export function mailScanSnapshot(db) {
  const job=setting(db,mailScanKey,null);
  const lastMark=readLastMailScanMark(db);
  let compact=null;
  if(job?.status) {
    const {items,...result}=job.result ?? {};
    compact={status:job.status,mode:job.mode ?? result.mode ?? null,label:job.label ?? result.label ?? null,
      startedAt:job.startedAt ?? null,finishedAt:job.finishedAt ?? null,error:job.error ?? null,
      result:job.result ? {...result,itemCount:Array.isArray(items) ? items.length : 0} : null};
  }
  return {account:setting(db,'mail_expected_account',null),lastMarkAt:lastMark?.at ?? null,job:compact};
}

export function readSupplierMailFile(db,dirs,id) {
  if(!hasMailTables(db)) throw new Error('MAIL_FILE_NOT_FOUND');
  const file=db.prepare('SELECT name,mime,bytes,sha256 FROM supplier_mail_files WHERE id=?').get(id);
  if(!file) throw new Error('MAIL_FILE_NOT_FOUND');
  const target=blobPath(dirs,file.sha256);
  if(file.bytes>maxMailFile || statSync(target).size!==file.bytes) throw new Error('MAIL_FILE_INTEGRITY_ERROR');
  const data=readFileSync(target);
  if(data.length!==file.bytes || sha256(data)!==file.sha256) throw new Error('MAIL_FILE_INTEGRITY_ERROR');
  return {...file,data};
}
