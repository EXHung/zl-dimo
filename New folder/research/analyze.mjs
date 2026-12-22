import { execFileSync } from 'node:child_process';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readOriginal, sensitive } from '../../experiments/sale-phase-b/originals.mjs';
import { fold } from '../../src/runtime.mjs';
import { withContractSource, hash } from './source-mcp.mjs';

const clean = s => String(s ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
const tags = [
  ['room', /\b(?:gia (?:phong|hop dong|dai ly|noi dia)|room (?:rates?|type)|hang phong|travel agents?|gia ta)\b/u],
  ['public', /\b(?:gia (?:cong bo|niem yet)|rack rates?|public rates?)\b/u],
  ['child', /\b(?:tre em|tre (?:duoi|tu|thu)|children|child)\b/u],
  ['bed', /\b(?:giuong phu|extra[ -]bed|rollaway)\b/u],
  ['meal', /\b(?:bua (?:an|toi|trua|sang)|an (?:sang|toi|trua)|gala|half[ -]?board|full[ -]?board|dinner|breakfast|meal)\b/u],
  ['mandatory', /\b(?:bat buoc|mandatory|compulsory|required)\b/u],
  ['waiver', /\b(?:mien phi|khong (?:tinh|thu) phi|free of charge|complimentary|foc)\b/u],
  ['exclusion', /\b(?:khong ap dung|khong bao gom|blackout|exclud(?:es|ing)|not applicable|tr[uừ] ngay)\b/u],
  ['change', /\b(?:phu luc|appendix|addendum|thay the|supersedes|replaces|sua doi)\b/u],
  ['cancel', /\b(?:huy (?:phong|dat)|cancellation|cancel(?:led|lation)?|no[ -]show|khong den|hoan coc|refund|dat coc|deposit)\b/u],
  ['duration', /\b(?:toi thieu.{0,14}dem|minimum (?:length of )?stay|min\.? stay|consecutive nights)\b/u],
  ['arrival', /\b(?:nhan (?:phong )?som|tra (?:phong )?(?:tre|muon)|early check[ -]in|late check[ -]out)\b/u],
  ['market', /\b(?:thi truong|domestic|noi dia|inbound|outbound|all markets|india|an do|fit|git|roh)\b/u],
  ['tax', /\b(?:vat|thue|service charge|phi phuc vu)\b/u],
  ['other-fee', /\b(?:phu thu|surcharge|supplement|them gio|fee)\b/u],
  ['period', /\b(?:thoi gian (?:ap dung|luu tru|hieu luc|dat)|ngay (?:le|loai tru)|(?:book|stay)(?:ing)? (?:period|window)|validity|black\s*out|cao diem|thap diem|cuoi tuan|trong tuan|hieu luc)\b|\b(?:\d{1,2}[/.]){2}20\d{2}\b/u],
  ['unit', /\b(?:don vi tinh|vnd\/room\/night|rate basis|per room per night|per person per meal)\b/u],
  ['boundary', /\b(?:truoc\s+\d+\s+(?:ngay|gio)|(?:thu\s*[2-7]|cn\s*[-→>])|(?:\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b))/u],
];
export function roles(text) {
  const f = fold(text);
  return tags.filter(([,re])=>re.test(f)).map(([tag])=>tag);
}

export function businessText(value) {
  const text=clean(value);
  if (sensitive(text) || /\b(?:iban|beneficiary|nguoi thu huong|chu tai khoan|banking)\b/u.test(fold(text))) return '';
  return clean(text)
    .replace(/(?<![\d.,])(?:\+?84|0)[1-9](?:[ ()-]*\d){8,9}\b/gu, '[…]')
    .replace(/\b\d{9,}\b/gu, '[…]')
    .slice(0, 600);
}

export function numbers(text, numericCell = false) {
  const tokens = [];
  const f = fold(text);
  const re = /(?:(?<![\p{L}\d/.,])|(?<=vnd))(?:(\d{1,4}(?:[.,]\d{3}){1,2})(?!\d)|(\d{1,3}(?:[.,]\d{1,2})?)\s*(k|trieu|%)(?![\p{L}\d])|(\d{4,8})(?=\s*(?:vnd|d\b|₫)))(?!\d)/gu;
  for(const m of f.matchAll(re)){
    const value = m[1] ? Number(m[1].replace(/[.,]/gu,'')) : m[4] ? Number(m[4])
      : Number(m[2].replace(',','.')) * (m[3]==='k'?1000:m[3]==='trieu'?1e6:1);
    const kind = m[3]==='%'?'PERCENT':'AMOUNT_TEXT';
    if(value>0 && (kind==='PERCENT'?value<=100:value>=1000&&value<=100_000_000)){
      tokens.push({kind,value,offset:m.index,raw:text.slice(m.index,m.index+m[0].length)});
    }
  }
  if(numericCell && !tokens.length && /^\d+$/u.test(text) && +text>=10_000 && +text<=100_000_000){
    tokens.push({kind:'NUMBER_CELL',value:+text,offset:0,raw:text});
  }
  return tokens;
}

function evidence(line) {
  const text = businessText(line.text);
  if (!text) return null;
  const kinds = roles(text);
  const cells = (line.cells ?? []).flatMap(cell => {
    const value = businessText(cell.value ?? cell.s);
    const found = numbers(value, !!cell.numeric);
    if(!found.length) return [];
    return [{ loc: cell.loc ?? line.loc, x: cell.x, end: cell.end, column: cell.column, span: cell.span,
      formula: cell.formula || undefined, values: found }];
  });
  // Rendered PDF rows may contain one number split over adjacent text spans.
  const flat = numbers(text);
  if (!kinds.length && cells.length === 0 && flat.length === 0) return null;
  return { loc: line.loc, page: line.page ?? null, y: line.y, part: line.part,
    ocr: line.ocr || undefined, roles: kinds, text, numbers: flat, cells };
}

function office(bytes) {
  return JSON.parse(execFileSync('python', ['-B', fileURLToPath(new URL('office.py', import.meta.url))],
    { input:bytes, encoding:'utf8', maxBuffer:24*1024*1024, timeout:45000, windowsHide:true, stdio:['pipe','pipe','ignore'] }));
}
export function readSource(entry,bytes,temp,ocr){
  if(entry.extension==='.doc')throw Error('LEGACY_WORD_NEEDS_READER');
  return ['.xlsx','.docx'].includes(entry.extension)?office(bytes):readOriginal(bytes,temp,ocr);
}
export async function indexSource(entry, bytes, temp, ocr=false) {
  const ext = entry.extension;
  if (ext === '.doc') {
    const signature = bytes.subarray(0,8).toString('hex') === 'd0cf11e0a1b11ae1';
    return { ...entry, kind:'DOC', units:[], coverage:'BLOCKED', issues:[signature?'LEGACY_WORD_NEEDS_READER':'FILE_SIGNATURE'], evidence:[] };
  }
  const parsed = await readSource(entry,bytes,temp,ocr);
  const kind = parsed.kind ?? parsed.format;
  const expected = {'.pdf':'PDF','.docx':'DOCX','.xlsx':'XLSX','.jpg':'Image','.jpeg':'Image','.png':'Image'};
  if (kind !== expected[ext]) throw Error('FILE_SIGNATURE');
  const units = parsed.units ?? (kind==='PDF' ? parsed.pages : [{key:'image',confidence:parsed.confidence}]);
  const signals = parsed.lines.map(evidence).filter(Boolean);
  const issues = [];
  if (new Set(entry.links.map(l=>l.hotelId)).size>1) issues.push('SHARED_HASH_VERIFY_PROPERTY');
  if (!entry.links.some(l=>l.from||l.to)) issues.push('NO_DATES_IN_MANIFEST');
  if (kind==='Image' && !ocr) issues.push('OCR_REQUIRED');
  if (kind==='Image' && ocr) issues.push('VERIFY_IMAGE_VISUALLY');
  if (kind==='PDF' && units.some(p=>p.error)) issues.push('INCOMPLETE_PAGE');
  if (kind==='PDF' && units.some(p=>p.images>0)) issues.push('REVIEW_EMBEDDED_IMAGE_REGIONS');
  if (kind==='PDF' && units.some(p=>p.chars<180 || p.broken>20)) issues.push('REVIEW_SPARSE_OR_NOISY_PAGES');
  if (kind==='XLSX' && units.some(s=>s.formulaNoCache)) issues.push('FORMULA_WITHOUT_CACHE');
  if (kind==='XLSX' && units.some(s=>s.formulas)) issues.push('FORMULA_CACHE_NEEDS_CONFIRMATION');
  if (parsed.embedded) issues.push('REVIEW_OFFICE_IMAGES');
  if (!signals.length && !issues.includes('OCR_REQUIRED')) issues.push('NO_BUSINESS_EVIDENCE');
  return { ...entry, kind, units, bytes:bytes.length,
    coverage: signals.length?'INDEXED':(kind==='Image'&&!ocr?'OCR_PENDING':'REVIEW'),
    issues, linesRead:parsed.lines.length, embedded:parsed.embedded??0, evidence:signals };
}

async function batch(manifest, out, {ocr=false, only=[], limit}={}) {
  const target = resolve(out);
  if (!target.split(/[\\/]/u).includes('.local')) throw Error('OUTPUT_MUST_BE_PRIVATE_LOCAL');
  await mkdir(target,{recursive:true});
  const tmp=mkdtempDisposableSync(join(tmpdir(),'dimo-research-'));
  const staged=join(target,'.index-'+process.pid+'.part');
  try {
    const result = await withContractSource(manifest, async source=>{
      let picked = source.catalog.sources;
      if (only.length) picked = picked.filter(item=>only.some(key=>item.hash.startsWith(key)));
      if (limit) picked=picked.slice(0,Number(limit));
      const results=[];
      for (const item of picked) {
        let bytes;
        try {
          bytes = await source.original(item.hash);
          results.push(await indexSource(item,bytes,tmp.path,ocr));
        } catch (error) {
          results.push({...item,kind:'UNKNOWN',units:[],coverage:'BLOCKED',evidence:[],
            issues:[/^(MCP_SOURCE_REJECTED|FILE_SIGNATURE|OCR_FAILED|OCR_TIMEOUT|UNKNOWN_FORMAT)$/u.test(error.message)
              ?error.message:'READER_'+(error.code??error.name??'ERROR')]});
        }
        if (results.length%50===0) console.log('Đã kiểm kê',results.length,'/',picked.length);
      }
      const count = (rows,key)=>Object.fromEntries(Object.entries(Object.groupBy(rows,key)).map(([name,items])=>[name,items.length]));
      return {schema:'dimo-contract-evidence/1', manifest:source.catalog.manifest, manifestLinks:source.catalog.links,
        expected: source.catalog.sources.length, fullCorpus: picked.length===source.catalog.sources.length,
        selected: picked.length, downloaded:results, unavailable:source.catalog.unavailable,
        totals:{kind:count(results,r=>r.kind),coverage:count(results,r=>r.coverage),
          pages:results.filter(r=>r.kind==='PDF').reduce((n,r)=>n+r.units.length,0),
          sheets:results.filter(r=>r.kind==='XLSX').reduce((n,r)=>n+r.units.length,0),
          candidates:results.reduce((n,r)=>n+r.evidence.length,0),
          hotels:new Set(results.flatMap(r=>r.links.map(l=>l.hotelId))).size}};
    });
    result.digest = hash(JSON.stringify(result));
    await writeFile(staged,JSON.stringify(result),{flag:'wx'});
    await rename(staged,join(target,'index.json'));
    console.log(JSON.stringify({digest:result.digest,...result.totals},null,2));
  } finally {
    await rm(staged,{force:true});
    tmp.remove();
  }
}

if(import.meta.main){
  const {values}=parseArgs({options:{manifest:{type:'string'},out:{type:'string'},ocr:{type:'boolean'},
    only:{type:'string',multiple:true},limit:{type:'string'}}});
  if(!values.manifest||!values.out) throw Error('USE_--manifest_AND_--out');
  await batch(values.manifest,values.out,values);
}
