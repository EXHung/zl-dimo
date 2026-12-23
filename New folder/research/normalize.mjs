import { createHash } from 'node:crypto';
import { z } from 'zod';
import { invalidMealPlanLabel, mealPlanKey, occupancyLabel } from '../../src/rate-occupancy.mjs';
import { ambiguousRateAmount } from '../../src/rate-sheets.mjs';
import { fold } from '../../src/runtime.mjs';

const ISO = /^\d{4}-\d{2}-\d{2}$/u;
function realDate(value) {
  if (!ISO.test(value)) return false;
  const date = new Date(value+'T00:00:00Z');
  return !Number.isNaN(date.getTime())&&date.toISOString().slice(0,10)===value;
}
const day=z.string().refine(realDate);
const range=z.tuple([day,day]).refine(([start,end])=>start<=end);
const planLabel=z.string().trim().min(1)
  .refine(p=>!occupancyLabel(p),'Cấu hình phòng không phải gói giá')
  .refine(p=>!invalidMealPlanLabel(p),'Nhóm khách, mùa hoặc thứ không phải gói giá');
const occupancyKey=value=>occupancyLabel(value)??value?.trim()??null;
const scope=z.object({
  hotelId:z.string().min(1), room:z.string().trim().min(1).optional(),
  plan:planLabel.optional(),
  occupancy:z.string().trim().min(1).max(50).optional(),
  market:z.enum(['DOMESTIC','INBOUND','ALL']).optional(), segment:z.enum(['FIT','GIT','ALL']).optional(),
  periods:z.array(range).min(1).optional(), weekdays:z.array(z.number().int().min(0).max(6)).min(1).optional(),
  booking:range.optional(), excluded:z.array(range).optional(), minNights:z.number().int().positive().optional(),
  maxAdults:z.number().int().positive().optional(),
  roomCount:z.tuple([z.number().int().positive(),z.number().int().positive().nullable()])
    .refine(([min,max])=>max===null||max>=min).optional(),
  ages:z.object({min:z.number().int().nonnegative(),max:z.number().int().nonnegative(),inclusive:z.boolean()})
    .refine(ages=>ages.inclusive?ages.max>=ages.min:ages.max>ages.min).optional(),
}).strict();
const anchor=z.object({loc:z.string().min(1),role:z.enum(['value','scope','exception','context','identity']),
  ordinal:z.number().int().positive().optional()}).strict();
const record=z.object({
  id:z.string().regex(/^[a-z][a-z0-9-]+$/u),
  hash:z.string().regex(/^[a-f0-9]{64}$/u),
  kind:z.enum(['RATE','CHARGE','WAIVER','CONDITION','CANCELLATION','DEPOSIT']),
  amount:z.number().int().positive().nullable(), percent:z.number().min(0).max(100).optional(),
  unit:z.enum(['ROOM_NIGHT','PERSON_NIGHT','PERSON_MEAL','PERSON','BED_NIGHT','PERCENT','NONE','UNSPECIFIED']),
  scope, anchors:z.array(anchor).min(1), note:z.string().min(1),
  mode:z.enum(['BASE','REPLACE','ADD','INCLUDED','ALTERNATIVE','INFORMATION']).optional(),
  status:z.enum(['EVIDENCE_MATCH','REVIEW']), issue:z.string().min(1).optional(),
}).strict();
const pilot=z.object({schema:z.literal('dimo-normalized-pilot/1'),records:z.array(record),
  issues:z.array(z.object({hash:z.string(),scope,reason:z.string(),loc:z.string().optional()}).strict())}).strict();

const valuesAt = line => line.numbers.length?line.numbers:line.cells.flatMap(cell=>cell.values);
const hotelKey=text=>fold(String(text??'')).replace(/[^\p{L}\d]+/gu,' ').trim();
export function verifyPilot(index, raw){
  const value=pilot.parse(raw);
  const docs=new Map(index.downloaded.map(d=>[d.hash,d]));
  const ids=new Set();
  for (const item of value.records) {
    if(ids.has(item.id)) throw Error('PILOT_DUPLICATE_ID');
    ids.add(item.id);
    const source=docs.get(item.hash);
    if(!source?.links.some(l=>l.hotelId===item.scope.hotelId)) throw Error('PILOT_WRONG_PROPERTY');
    const checking=item.status==='EVIDENCE_MATCH';
    const regions=new Map(source.evidence.flatMap(r=>[[r.loc,r],...r.cells.map(c=>[c.loc,r])]));
    if(checking&&new Set(source.links.map(l=>l.hotelId)).size>1){
      const names=source.links.filter(l=>l.hotelId===item.scope.hotelId).map(l=>hotelKey(l.hotel)).filter(Boolean);
      const matches=item.anchors.some(a=>{
        if(a.role!=='identity')return false;
        const row=regions.get(a.loc);
        return names.some(name=>[row?.text,row?.part].some(value=>(' '+hotelKey(value)+' ').includes(' '+name+' ')));
      });
      if(!matches)throw Error('PILOT_SHARED_SOURCE_IDENTITY_REQUIRED '+item.id);
    }
    const amountEvidence=[];
    for(const link of item.anchors){
      const row=regions.get(link.loc);
      if(!row) throw Error('PILOT_UNKNOWN_ANCHOR '+item.id+' '+link.loc);
      if(checking&&source.kind==='XLSX'){
        const sheet=source.units?.find(s=>s.key===row.part);
        if(sheet?.hidden!=='visible') throw Error('PILOT_SHEET_REVIEW '+item.id);
        if(row.cells.some(c=>c.formula)) throw Error('PILOT_FORMULA_REVIEW '+item.id);
      }
      if(link.role==='value'){
        const exactCell=row.cells.find(c=>c.loc===link.loc&&c.loc!==row.loc);
        const numbers=exactCell?.values??valuesAt(row);
        if(numbers.length>1&&!link.ordinal)throw Error('PILOT_OCCURRENCE_REQUIRED '+item.id);
        if(link.ordinal&&!numbers[link.ordinal-1])throw Error('PILOT_OCCURRENCE_MISSING '+item.id);
        const chosen=link.ordinal?[numbers[link.ordinal-1]]:numbers;
        if(checking&&chosen.some(x=>x.kind!=='PERCENT'&&x.raw&&ambiguousRateAmount(x.raw,x.value))){
          throw Error('PILOT_AMOUNT_FORMAT_REVIEW '+item.id);
        }
        amountEvidence.push(...chosen);
      }
    }
    if(item.amount!==null && !amountEvidence.some(x=>x.kind!=='PERCENT'&&x.value===item.amount)) throw Error('PILOT_AMOUNT_NOT_ANCHORED '+item.id);
    if(item.percent!==undefined&&!amountEvidence.some(x=>x.kind==='PERCENT'&&x.value===item.percent)) throw Error('PILOT_PERCENT_NOT_ANCHORED '+item.id);
    if(item.status==='REVIEW'&&!item.issue) throw Error('PILOT_MISSING_REVIEW_REASON '+item.id);
    if(item.kind==='RATE'&&item.status==='EVIDENCE_MATCH'){
      const s=item.scope;
      if(amountEvidence.some(x=>x.kind==='PERCENT'||x.value!==item.amount)) throw Error('PILOT_CONFLICTING_VALUES '+item.id);
      if(item.amount===null||item.unit!=='ROOM_NIGHT'||!s.room||!s.plan||!s.market||(!s.segment&&!s.roomCount)||!s.periods
        ||!item.anchors.some(a=>a.role==='scope')) throw Error('PILOT_INCOMPLETE_RATE '+item.id);
    }
  }
  for(const item of value.issues){
    const source=docs.get(item.hash);
    if(!source?.links.some(l=>l.hotelId===item.scope.hotelId)) throw Error('PILOT_WRONG_ISSUE_SOURCE');
    if(item.loc&&!source.evidence.some(r=>r.loc===item.loc||r.cells.some(c=>c.loc===item.loc))){
      throw Error('PILOT_UNKNOWN_ISSUE_ANCHOR '+item.loc);
    }
  }
  return value;
}
const within=(d,[start,end])=>d>=start&&d<=end;
function applies(s, q, night, duration, isRate=false) {
  return s.hotelId===q.hotelId&&(!s.room||s.room===q.room)&&(!s.plan||mealPlanKey(s.plan)===mealPlanKey(q.plan))
    &&((!isRate&&!s.occupancy)||occupancyKey(s.occupancy)===occupancyKey(q.occupancy))
    &&(!s.market||s.market==='ALL'||s.market===q.market)&&(!s.segment||s.segment==='ALL'||s.segment===q.segment)
    &&(!s.periods||s.periods.some(r=>within(night,r)))&&(!s.excluded||!s.excluded.some(r=>within(night,r)))
    &&(!s.weekdays||s.weekdays.includes(new Date(night+'T00:00:00Z').getUTCDay()))
    &&(!s.booking||within(q.booked,s.booking))
    &&(!s.minNights||duration>=s.minNights)
    &&(!s.maxAdults||q.adults<=s.maxAdults)
    &&(!s.roomCount||q.rooms>=s.roomCount[0]&&(s.roomCount[1]===null||q.rooms<=s.roomCount[1]));
}
const request=z.object({hotelId:z.string(),room:z.string().trim().min(1),plan:planLabel,
  occupancy:z.string().trim().min(1).max(50).optional(),
  market:z.enum(['DOMESTIC','INBOUND']),segment:z.enum(['FIT','GIT']),from:day,to:day,booked:day,
  rooms:z.coerce.number().int().min(1).max(100),adults:z.coerce.number().int().min(1).max(20),
  children:z.array(z.number().int().min(0).max(17)).max(20)}).strict();

export function preview(pilotData, input) {
  const q=request.parse(input);
  const start=Date.parse(q.from),end=Date.parse(q.to);
  const days=(end-start)/86400000;
  if(days<1||days>60) throw Error('STAY_RANGE_LIMIT');
  const rows=[];
  const reasons=new Set(['Nguồn thử nghiệm chưa có hai người đọc độc lập và chưa đủ điều kiện chốt báo giá.']);
  for(let i=0;i<days;i++){
    const night=new Date(start+86400000*i).toISOString().slice(0,10);
    let choices=pilotData.records.filter(r=>r.kind==='RATE'&&r.status==='EVIDENCE_MATCH'
      &&(r.scope.segment||q.segment==='FIT')&&applies(r.scope,q,night,days,true));
    if(choices.some(r=>r.mode==='REPLACE')) choices=choices.filter(r=>r.mode==='REPLACE');
    const hit=choices.length===1?choices[0]:null;
    if(!hit) reasons.add(choices.length?'Có nhiều giá cùng phạm vi, cần xác minh hiệu lực.':'Có đêm thiếu giá đủ phạm vi.');
    for(const issue of pilotData.issues) if(applies(issue.scope,q,night,days)) reasons.add(issue.reason);
    rows.push({date:night,unitAmount:hit?.amount??null,amount:hit?hit.amount*q.rooms:null,id:hit?.id??null,
      hash:hit?.hash??null,loc:hit?.anchors.find(a=>a.role==='value')?.loc??null});
  }
  if(q.children.length) reasons.add('Chưa đối chiếu toàn bộ phụ thu trẻ em theo tuổi và cách ngủ.');
  return {id:createHash('sha256').update(JSON.stringify(q)).digest('hex').slice(0,16),
    rows,subtotal:rows.some(r=>r.amount!==null)?rows.reduce((n,r)=>n+(r.amount??0),0):null,
    total:null, status:rows.every(r=>r.amount!==null)?'BASE_ONLY':'NO_FULL_RATE',reasons:[...reasons]};
}
export const emptyPilot={schema:'dimo-normalized-pilot/1', records:[], issues:[]};
