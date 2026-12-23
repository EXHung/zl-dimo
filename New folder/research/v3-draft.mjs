import { HEADER, SCHEMAS, SCHEMA_VERSION, dumpsPayload, serializeCsvRows, validateForZlDimoExport } from '../../src/dimo-v3-validate.mjs';
import { invalidMealPlanLabel, mealPlanKey, occupancyLabel } from '../../src/rate-occupancy.mjs';
import { salePeriodsOverlap } from '../../src/sale-rate-matrix.mjs';
import { verifyPilot } from './normalize.mjs';

const shift=(value,offset)=>new Date(Date.parse(value)+offset*86400000).toISOString().slice(0,10);
export function withoutDates(ranges, breaks) {
  let result=ranges;
  for(const [first,last] of breaks){
    result=result.flatMap(([start,end])=>{
      if(first>end||last<start)return [[start,end]];
      return [...(first>start?[[start,shift(first,-1)]]:[]),...(last<end?[[shift(last,1),end]]:[])];
    });
  }
  return result;
}

// Narrow pilot adapter: exact VND room/night prices of one promotion document.
// Charges, other sources and unresolved scope remain in the research ledger.
export function buildV3Preview(index,pilot,{hotelId,plan,mealBasis,scopePage,unitPage,identityNote}){
  if(occupancyLabel(plan))throw Error('V3_OCCUPANCY_IS_NOT_PLAN');
  if(typeof plan!=='string'||!plan.trim()||invalidMealPlanLabel(plan))throw Error('V3_INVALID_PLAN');
  const meal=mealPlanKey(plan);
  if(['bb','hb','ro','fb','ai'].includes(meal)&&meal!==mealPlanKey(mealBasis))throw Error('V3_MEAL_BASIS_MISMATCH');
  // This entry point can be called directly. Re-check source anchors before
  // deriving any draft price, even when a caller marked it EVIDENCE_MATCH.
  const rates=verifyPilot(index,pilot).records.filter(r=>r.kind==='RATE'&&r.status==='EVIDENCE_MATCH'
    &&r.scope.hotelId===hotelId&&mealPlanKey(r.scope.plan)===meal);
  if(!rates.length||new Set(rates.map(r=>r.hash)).size!==1)throw Error('V3_ONE_SOURCE_REQUIRED');
  if(!['BB','HB','RO','FB','AI'].includes(mealBasis)||!/^p[1-9]\d*$/u.test(scopePage)||!/^p[1-9]\d*$/u.test(unitPage))throw Error('V3_SCOPE_EVIDENCE_REQUIRED');
  const doc=index.downloaded.find(d=>d.hash===rates[0].hash);
  if(doc.kind!=='PDF'||rates.some(r=>r.scope.market!=='ALL'||r.unit!=='ROOM_NIGHT'||!r.scope.booking
    ||r.scope.weekdays||r.scope.minNights||r.scope.segment))throw Error('V3_SCOPE_OUTSIDE_PILOT');
  const variants=new Map();
  const stays=rates.map(({scope:s})=>{
    const ranges=withoutDates(s.periods,s.excluded??[]);
    if(!ranges.length)throw Error('V3_EMPTY_PERIOD');
    const key=JSON.stringify([s.room.trim().toLowerCase(),occupancyLabel(s.occupancy)??s.occupancy?.trim().toLowerCase()??null]);
    const previous=variants.get(key)??[];
    const [min,max]=s.roomCount??[1,null];
    if(previous.some(other=>other.min<=(max??Infinity)&&min<=(other.max??Infinity)
      &&other.booking[0]<=s.booking[1]&&s.booking[0]<=other.booking[1]
      &&salePeriodsOverlap(other,{ranges})))throw Error('V3_OVERLAPPING_RATES');
    previous.push({ranges,booking:s.booking,min,max});
    variants.set(key,previous);
    return ranges;
  });
  const link=doc.links.find(l=>l.hotelId===hotelId);
  const hotel='h_'+hotelId.replace(/^h_/u,'');
  const url='dimo-research://sha256/'+doc.hash;
  const rows=[HEADER];
  const add=(type,id,payload,operation='CREATE')=>{
    const optional=Object.fromEntries(SCHEMAS[type].filter(field=>!field.required).map(field=>[field.name,null]));
    rows.push([SCHEMA_VERSION,type,id,hotel,operation,dumpsPayload({...optional,...payload})]);
  };
  const evidence=(page,excerpt)=>({source_ref:'src',page_ref:page,source_excerpt:excerpt});
  const groups=[];
  add('HOTEL_LINK','link',{target_hotel_id:hotelId,expected_name:link.hotel,source_url:url,identity_evidence:identityNote},'LINK');
  add('SOURCE_DOCUMENT','src',{source_url:url,filename:link.name,sha256:doc.hash,media_type:'application/pdf',
    page_count:doc.units.length,document_kind:'PROMOTION',title:plan,market_scope:'ALL_MARKETS',
    language:'vi/en',validity_note:'Giá thử theo kỳ đặt, kỳ ở và ngày loại trừ của nguồn.',
    signed_status:'NOT_A_CONTRACT',inclusion:'IMPORTABLE',sequence_no:1});
  for(const [i,room] of [...new Set(rates.map(r=>r.scope.room))].entries()){
    const roomId='room_'+(i+1);groups.push([room,roomId]);
    add('ROOM_CATEGORY',roomId,{...evidence(scopePage,room),original_name:room,normalized_name:room});
  }
  add('RATE_PLAN','plan',{...evidence(unitPage,plan),code:'PILOT',name:plan,meal_basis:mealBasis});
  const windows=new Map();
  for(const [i,r] of rates.entries()){
    const [a,b]=r.scope.booking;
    const key=a+'/'+b;
    if(!windows.has(key)){
      const id='BOOK_'+(windows.size+1);windows.set(key,id);
      add('PERIOD','booking_'+id.toLowerCase(),{...evidence(scopePage,key),group_code:id,label:'Kỳ đặt',
        kind:'BOOKING_WINDOW',start_date:a,end_date:b,raw_text:key,date_status:'EXACT'});
    }
    const stay='STAY_'+(i+1),segments=stays[i];
    for(const [j,[start,end]] of segments.entries()){
      add('PERIOD','period_'+i+'_'+j,{...evidence(scopePage,r.note),group_code:stay,label:'Kỳ ở thử '+(i+1),
        kind:'PROMOTION_STAY',start_date:start,end_date:end,raw_text:r.note,date_status:'EXACT'});
    }
  }
  for(const [i,r] of rates.entries()){
    const token=r.anchors.find(a=>a.role==='value');
    const source=doc.evidence.find(x=>x.loc===token.loc||x.cells.some(cell=>cell.loc===token.loc));
    const values=source.cells.find(cell=>cell.loc===token.loc&&cell.loc!==source.loc)?.values
      ??(source.numbers.length?source.numbers:source.cells.flatMap(cell=>cell.values));
    const quoted=token.ordinal?values[token.ordinal-1]:values.find(c=>c.kind!=='PERCENT'&&c.value===r.amount);
    if(!quoted||quoted.kind==='PERCENT'||quoted.value!==r.amount||!quoted.raw)throw Error('V3_AMOUNT_SOURCE_REQUIRED');
    const reason='Chờ duyệt phạm vi, phụ thu và đêm đủ căn cứ. Đây là bản thử cục bộ.';
    const [min,max]=r.scope.roomCount??[];
    const count=min==null?null:max==null?'Từ '+min+' phòng':min===max?min+' phòng':min+'–'+max+' phòng';
    const id='rate_'+(i+1);
    add('ROOM_RATE',id,{...evidence('p'+source.page,source.text),room_ref:groups.find(([name])=>name===r.scope.room)[1],
      rate_plan_ref:'plan',occupancy:occupancyLabel(r.scope.occupancy)??r.scope.occupancy??null,period_group:'STAY_'+(i+1),booking_window_group:windows.get(r.scope.booking.join('/')),
      rate_kind:'PROMOTIONAL',market_scope:'ALL_MARKETS',booking_segment:'UNSPECIFIED',
      day_applicability:'ALL_DAYS',holiday_rule:'NOT_STATED',meal_basis:mealBasis,currency:'VND',
      amount:String(r.amount),raw_amount_text:quoted.raw,
      charge_unit:'ROOM_NIGHT',tax_status:'NOT_STATED',service_charge_status:'NOT_STATED',
      conditions:[r.note,count].filter(Boolean).join(' · '),effective_state:'BLOCKED',blocked_reason:reason});
  }
  const csv=serializeCsvRows(rows);
  const checked=validateForZlDimoExport(csv);
  if(!checked.ok)throw Error('V3_DRAFT_VALIDATION '+JSON.stringify(checked.issues));
  return {csv, records:checked.records.length};
}
