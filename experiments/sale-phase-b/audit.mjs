import { withAudit } from './audit-mcp.mjs';
import { checkCalendar } from './calendar.mjs';
import { blind, amounts, clean, screen, sensitive, feeWords } from './originals.mjs';
import { sha256,fold,paths } from '../../src/runtime.mjs';
import { mkdirSync,mkdtempSync,writeFileSync,readFileSync } from 'node:fs';
import { join } from 'node:path';

const sum=(a,fn)=>a.reduce((n,x)=>n+fn(x),0);
const group=(a,fn)=>Object.fromEntries(Object.entries(Object.groupBy(a,fn)).map(([k,v])=>[k,v.length]));
const distinct=items=>[...new Set(items)];
const logical=items=>sha256(JSON.stringify(items));
const slim=s=>fold(clean(s??'')).replace(/[^\p{L}\d]/gu,'');
const money=s=>[...amounts(s).map(x=>x.amount),...[...s.matchAll(/(?<!\d)(\d{2,4})\s*[kK]\b/g)].map(m=>Number(m[1])*1000)];
const triggers=[
  ['MEAL_REQUIRED',/bat buoc.{0,45}(?:bua|an|toi)|(?:an|bua|tiec|gala).{0,40}bat buoc|compulsory.{0,25}(?:dinner|meal)|mandatory meal/],
  ['LATE',/tra (phong )?(tre|muon)|late check.?out/],
  ['EARLY',/nhan (phong )?som|early check.?in/],
  ['MIN_STAY',/toi thieu.{0,18}dem|minimum (?:length of )?stay|min\.? stay/],
  ['WAIVER',/mien (?:phi|neu)|khong (?:tinh|thu) phi|free of charge|complimentary/],
  ['REPLACE',/thay the (?:dieu|phu luc|hop dong)|replaces (article|clause)/],
  ['SCOPE',/khong ap dung|khong ket hop|exclu(?:des?|ding)|not applicable/],
  ['CHILD',/tre em|tre thu|children|child /],
];

export function sourceIndex(d) {
  const visible=d.lines.filter(l=>!sensitive(l.text));
  const evidence=visible.flatMap(l=>{
    const s=fold(l.text);
    const roles=triggers.filter(([,re])=>re.test(s)).map(([r])=>r);
    // Candidate tokens only. Numerical coincidence is never treated as coverage.
    const tokens=money(s).filter(n=>n%100===0 && !/ma so|tai khoan|tai lieu|van phong|dia chi|address|thanh toan qua|chi nhanh|contact|lien he|www\.|statement|so dt|di dong/.test(s));
    if (!roles.length && !tokens.length) return [];
    return [{loc:l.loc,y:l.y,ocr:l.ocr||undefined,roles,feeHint:feeWords.test(s),tokens}];
  });
  return {key:d.key,hash:d.hash,format:d.format,physical:d.physical,pages:d.pages,confidence:d.confidence,
    sourceLayout:logical(d.lines.map(l=>[l.loc,l.y,l.cells,l.text])),error:d.error,regions:d.lines.length,evidence};
}

// Preserve column order and repeated prices. A monetary match elsewhere is not
// sufficient evidence for the same room, period, or board basis.
export function pendingTables(doc, projections) {
  const unlinked = projections.length === 0;
  const plans = new Set(projections.flatMap(r=>r.rates.map(l=>l.plan)));
  const rows = [];
  let hbPage;
  for (const line of doc.lines) {
    if (sensitive(line.text)) continue;
    const label = fold(line.text);
    if (/\b(?:gia (?:ban )?goi half[ -]?board|half[ -]?board package price)\b/u.test(label)) hbPage=line.page;
    const hb = hbPage != null && line.page === hbPage && !plans.has('HB');
    if (!unlinked && !hb) continue;
    const prices = amounts(line.text);
    if (!prices.length) continue;
    const isFee = feeWords.test(label);
    if (!unlinked && prices.length < 2 && !isFee) continue;
    rows.push({ loc:line.loc, kind:unlinked?'NO_LINK':'MISSING_HB', feeHint:isFee,
      cells:prices.map((v,i)=>({column:i+1,amount:v.amount})) });
  }
  return rows;
}

export function compare(doc,src,p,entry,property) {
  const by=type=>p.records.filter(r=>r.record_type===type);
  const rates=by('ROOM_RATE'),charges=by('CHARGE'),policies=by('POLICY');
  const lines=p.sheets.flatMap(s=>s.lines), amountsByPage=new Map();
  const all=new Set();
  for(const l of doc.lines) {
    const key=l.page??null;
    if(sensitive(l.text)) continue;
    if(!amountsByPage.has(key)) amountsByPage.set(key,new Set());
    for(const n of money(l.text)){all.add(n);amountsByPage.get(key).add(n);}
  }
  const savedText=fold(JSON.stringify(p.sheets.map(s=>[s.conditions,s.lines.map(l=>l.conditions)])));
  const csvText=fold(JSON.stringify(p.records.map(r=>r.payload)));
  const savedValues=new Set(money(savedText)),csvValues=new Set(money(csvText));
  const chargeValues=new Set(charges.map(r=>Number(r.payload.amount)));
  const roomValues=new Set(rates.map(r=>Number(r.payload.amount)));
  const flags=[];
  const source=by('SOURCE_DOCUMENT').find(r=>r.payload.sha256===entry.hash);
  if(!p.valid||!source) flags.push('SOURCE_OR_EXPORT');
  if(doc.physical && doc.physical!==source?.payload.page_count)flags.push('PAGE_COUNT');
  if(doc.error)flags.push('ORIGINAL_UNREADABLE');
  if(doc.confidence<75)flags.push('OCR_LOW');
  if(rates.length!==lines.length)flags.push('COUNT_CHECK');
  const missingHints=src.evidence.flatMap(l=>l.tokens.filter(n=>!roomValues.has(n)&&!chargeValues.has(n)&&!csvValues.has(n))
    .map(n=>({loc:l.loc,amount:n,conditionText:savedValues.has(n),feeHint:l.feeHint,ocr:l.ocr})));
  const scopeSignals=triggers.flatMap(([role,re])=>{
    const locs=src.evidence.filter(l=>l.roles.includes(role)).map(l=>l.loc);
    return locs.length&&!re.test(csvText)?[{role,locs,conditionText:re.test(savedText)}]:[];
  });
  const chargeReview=charges.map(({row_number:row,record_id:id,payload:c})=>{
    const values=distinct(money(c.source_excerpt??''));
    return {row,id,amount:c.amount,percent:c.percent,kind:c.charge_type,unit:c.charge_unit,
      ageMin:c.age_min,ageMax:c.age_max,inclusive:c.age_max_inclusive,
      mandatoryMeal:c.blocked_reason?.includes('Có bữa bắt buộc')??false,
      grouped:c.blocked_reason?.includes('nhiều mức')??false,
      state:c.effective_state,plan:c.rate_plan_ref,period:c.period_group,ref:c.page_ref,
      rooms:c.applies_to_rooms,day:c.day_applicability,segment:c.booking_segment,maxQuantity:c.max_quantity,
      blockedReason:c.blocked_reason,
      otherInClause:values.filter(n=>n!==Number(c.amount)), amountNotSeen:c.amount!==null&&!all.has(Number(c.amount))};
  });
  const saved=new Map();
  for (const l of lines) {
    const k=l.price+'|'+slim(l.excerpt);
    if(!saved.has(k))saved.set(k,[]);
    saved.get(k).push(l);
  }
  const periods=by('PERIOD');
  const mapped=rates.map(({row_number:row,record_id:id,payload:r})=>{
    // The exporter can append a labelled internal reading note. Never use
    // numbers in that note as evidence for the actual amount.
    const original=(r.source_excerpt??'').split(' — Ghi chú khi đọc tệp, không phải điều kiện đặt phòng: ')[0];
    const candidates=saved.get(r.amount+'|'+slim(original));
    const exact=candidates?.shift();
    const ranges=periods.filter(q=>q.payload.group_code===r.period_group)
      .map(q=>[q.payload.start_date,q.payload.end_date]).sort();
    const issues=[];
    if(!exact) issues.push('CHECK_QUOTE');
    if(doc.format==='PDF' && exact?.page && !amountsByPage.get(Number(exact.page))?.has(Number(r.amount))) issues.push('CHECK_PAGE_AMOUNT');
    if(r.amount!==null&&!all.has(Number(r.amount))) issues.push('NO_EXACT_TOKEN');
    if(exact && ranges.length && ((exact.stay_start && ranges[0][0]!==exact.stay_start) ||
        (exact.stay_end && ranges.at(-1)[1]!==exact.stay_end)))issues.push('CHECK_BOUNDARIES');
    const amountPages=issues.includes('CHECK_PAGE_AMOUNT') ?
      [...amountsByPage].filter(([page,values])=>page!=null&&values.has(Number(r.amount))).map(([page])=>page) : undefined;
    return {row,id,amount:r.amount,state:r.effective_state,room:r.room_ref,plan:r.meal_basis,market:r.market_scope,
      holiday:r.holiday_rule,day:r.day_applicability,weekdays:r.days_of_week,occupancy:r.occupancy,
      amountPages,needsEvidence:issues.some(x=>x!=='CHECK_BOUNDARIES'),blockedReason:r.blocked_reason,
      segment:r.booking_segment,segmentRule:r.segment_rule,minNights:r.min_stay_nights,
      planRef:r.rate_plan_ref,bookingWindow:r.booking_window_group,termsHash:logical(r.conditions ?? null),
      ref:r.page_ref,group:r.period_group,ranges,issues,position:exact?.position,sheet:exact?.sheet_id,
      originalRange:exact?[exact.stay_start,exact.stay_end]:null};
  });
  const reverse=p.records.map(({record_type:type,record_id:id,row_number:row,payload:r})=>({
    row,id,type,ref:r.page_ref,source:r.source_ref??null,
    excerptHash:r.source_excerpt?sha256(r.source_excerpt):null,
    possibleLocs:r.source_excerpt?doc.lines.filter(l=>slim(r.source_excerpt).length>=6 &&
      slim(l.text).includes(slim(r.source_excerpt))).map(l=>l.loc).slice(0,8):undefined
  }));
  return {key:entry.key,hash:entry.hash,property,hotel:p.sheets[0].property,sheets:entry.refs.filter(r=>r.property===property),
    valid:p.valid,csvHash:p.csvHash,localPlaceholder:p.placeholder,sourceId:source?.record_id,declaredPages:source?.payload.page_count,
    savedLines:lines.length,charges:chargeReview,rates:mapped,policies:policies.length,reviewItems:by('REVIEW_ITEM').length,
    flags,missingHints,scopeSignals,reverse,calendar:checkCalendar(mapped)};
}

export async function build(audit) {
  const linkedHashes=new Set(audit.list.filter(e=>e.refs.length).map(e=>e.hash));
  const ledger=audit.list.map(({label,...e},i)=>({...e,scope:screen(audit.list[i],linkedHashes)}));
  const docs=await blind(audit,{ocr:true});
  // Freeze the independent source inventory before asking the MCP server for any projections.
  const sources=docs.map(sourceIndex),sourceDigest=logical(sources);
  const reports=[];
  for (const [i,doc] of docs.entries()) {
    const entry=ledger.find(e=>e.key===doc.key);
    for (const property of distinct(entry.refs.map(s=>s.property))) {
      const projection=await audit.projection(entry,property);
      reports.push(compare(doc,sources[i],projection,entry,property));
    }
  }
  const pages=sources.flatMap(s=>s.pages);
  const pending=docs.map(doc=>({key:doc.key,hash:doc.hash,
    rows:pendingTables(doc,reports.filter(r=>r.hash===doc.hash))})).filter(t=>t.rows.length);
  const charges=reports.flatMap(r=>r.charges), rates=reports.flatMap(r=>r.rates);
  const totals={register:ledger.length,scope:group(ledger,e=>e.scope),documents:docs.length,formats:group(docs,d=>d.format),
    physicalPages:pages.length,pageErrors:pages.filter(p=>p.error).length,
    ocrPages:pages.filter(p=>p.confidence!=null).length,linkedHashes:linkedHashes.size,
    hotels:distinct(reports.map(r=>r.property)).length,projections:reports.length,valid:reports.filter(r=>r.valid).length,
    sheets:distinct(reports.flatMap(r=>r.sheets.map(s=>s.id))).length,
    savedLines:sum(reports,r=>r.savedLines),rates:rates.length,rateStates:group(rates,r=>r.state),
    charges:charges.length,chargeStates:group(charges,c=>c.state),policies:sum(reports,r=>r.policies),
    multipleAmounts:charges.filter(c=>c.otherInClause.length).length,
    pageMismatch:reports.filter(r=>r.flags.includes('PAGE_COUNT')).map(r=>r.key),
    checkRate:group(rates.flatMap(r=>r.issues),s=>s),needsEvidence:rates.filter(r=>r.needsEvidence).length,
    lineSignals:sum(reports,r=>r.missingHints.length),
    scopeSignals:sum(reports,r=>r.scopeSignals.length)};
  return {schema:'sale-audit/phase-b/1',at:new Date().toISOString(),approval:'unverified',totals,
    sourceDigest,ledgerDigest:logical(ledger),exporter:sha256(readFileSync(new URL('../../src/dimo-v3-export.mjs',import.meta.url))),
    ledger,sources,reports,pending};
}

if(import.meta.main) {
  const result=await withAudit(build);
  console.log(result.totals);
  for(const s of result.sources) if(s.error||s.pages.some(p=>p.confidence!=null||p.error)) console.log(s.key,s.error??'',
    s.pages.filter(p=>p.error||p.confidence!=null).map(p=>[p.page,p.chars,p.inkFraction?.toFixed(5),p.confidence,p.error??'']));
  for(const r of result.reports) if(r.charges.some(c=>c.otherInClause.length))
    console.log(r.key, r.charges.filter(c=>c.otherInClause.length).map(c=>c.row+':'+c.otherInClause.map(v=>v/1000).join('/')).join(' '));
  if (process.argv.includes('--report')) {
    const dir=paths('live').reports;
    mkdirSync(dir,{recursive:true,mode:0o700});
    const folder=mkdtempSync(join(dir,'sale-audit-'));
    writeFileSync(join(folder,'audit.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
    console.log(folder);
  }
}
