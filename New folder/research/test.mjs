import assert from 'node:assert/strict';
import test from 'node:test';
import { readManifest } from './source-mcp.mjs';
import { numbers, roles } from './analyze.mjs';
import { emptyPilot, preview, verifyPilot } from './normalize.mjs';
import { buildV3Preview, withoutDates } from './v3-draft.mjs';

const H='a'.repeat(64);
const fake={downloaded:[{hash:H,links:[{hotelId:'1'}],evidence:[
  {loc:'p1L9',cells:[],numbers:[{kind:'AMOUNT_TEXT',value:200000}]},
  {loc:'p1L2',cells:[],numbers:[]},
]}]};
const booking={hotelId:'1',room:'A',plan:'BB',market:'DOMESTIC',segment:'FIT',
  booked:'2026-05-10',from:'2026-05-28',to:'2026-05-31',rooms:1,adults:2,children:[]};
const draft={...emptyPilot,records:[{id:'rate-a',hash:H,kind:'RATE',amount:200000,unit:'ROOM_NIGHT',
  scope:{hotelId:'1',room:'A',plan:'BB',market:'ALL',roomCount:[1,1],booking:['2026-05-01','2026-05-30'],
    periods:[['2026-05-28','2026-06-03']],excluded:[['2026-05-30','2026-05-30']]},
  mode:'BASE',note:'Mẫu thử',status:'EVIDENCE_MATCH',
  anchors:[{loc:'p1L9',role:'value'},{loc:'p1L2',role:'scope'}]}]};

test('Nguồn dùng mã băm chung giữ từng liên kết, từ chối đường dẫn ngoài danh mục',()=>{
  const row={hotel_id:'1',hotel:'A',name:'file.pdf',sha256:H,file:'KS-1/'+H+'.pdf',status:'SAVED'};
  const res=readManifest([row,{...row,hotel_id:'2',file:'KS-2/'+H+'.pdf'},row].map(JSON.stringify).join('\n'));
  assert.equal(res.sources.length,1);
  assert.equal(res.sources[0].links.length,2);
  assert.equal(res.links,3);
  assert.throws(()=>readManifest(JSON.stringify({...row,file:'../'+H+'.pdf'})),/MANIFEST_FILE_ID/u);
});
test('Tiền giữ nhiều lần xuất hiện, giá phần trăm và tiền dính đơn vị, không lấy ngày làm tiền',()=>{
  assert.deepEqual(numbers('VND400,000net 400,000đ 50% 29/05/2026').map(r=>[r.kind,r.value]),
    [['AMOUNT_TEXT',400000],['AMOUNT_TEXT',400000],['PERCENT',50]]);
  assert.ok(roles('Trẻ em dưới 6 tuổi miễn phí khi ngủ chung').includes('waiver'));
  assert.ok(roles('Điều khoản báo trước 10 ngày').includes('boundary'));
});
test('Kiểm chứng mốc nguồn và số tiền, giữ đúng cơ sở',()=>{
  assert.equal(verifyPilot(fake,draft).records.length,1);
  assert.throws(()=>verifyPilot(fake,{...draft,records:[{...draft.records[0],amount:190000}]}),/AMOUNT_NOT_ANCHORED/u);
  assert.throws(()=>verifyPilot(fake,{...draft,records:[{...draft.records[0],scope:{...draft.records[0].scope,hotelId:'2'}}]}),/WRONG_PROPERTY/u);
});
test('Đổi nhầm giá niêm yết với giá hợp đồng trên cùng hàng bị phát hiện',()=>{
  const two=structuredClone(fake);
  two.downloaded[0].evidence[0].numbers.unshift({kind:'AMOUNT_TEXT',value:250000});
  assert.throws(()=>verifyPilot(two,draft),/OCCURRENCE_REQUIRED/u);
  const mapped=structuredClone(draft);
  mapped.records[0].anchors[0].ordinal=2;
  assert.equal(verifyPilot(two,mapped).records.length,1);
  mapped.records[0].anchors[0].ordinal=1;
  assert.throws(()=>verifyPilot(two,mapped),/AMOUNT_NOT_ANCHORED/u);
});
test('Đêm loại, ngày đặt, một phòng và tổng chưa biết được xử lý ở máy chủ',()=>{
  const result=preview(draft,booking);
  assert.deepEqual(result.rows.map(r=>r.amount),[200000,200000,null]);
  assert.equal(result.total,null);
  assert.equal(result.status,'NO_FULL_RATE');
  assert.equal(preview(draft,{...booking,to:'2026-05-30'}).status,'BASE_ONLY');
  assert.equal(preview(draft,{...booking,booked:'2026-05-31'}).subtotal,null);
  assert.equal(preview(draft,{...booking,rooms:2}).subtotal,null);
  assert.equal(preview(draft,{...booking,segment:'GIT'}).subtotal,null);
});
test('Giá chồng lấn hoặc thiếu phạm vi không tự chọn giá thấp nhất',()=>{
  const both={...draft,records:[...draft.records,{...draft.records[0],id:'other',amount:100000}]};
  assert.equal(preview(both,{...booking,to:'2026-05-29'}).subtotal,null);
  assert.equal(preview(emptyPilot,booking).subtotal,null);
  assert.throws(()=>preview(draft,{...booking,to:'2026-02-30'}));
});
test('Giữ chờ chứng cứ từ trang tính ẩn, công thức lưu sẵn và tệp chung nhiều khách sạn',()=>{
  const book=structuredClone(fake), doc=book.downloaded[0];
  doc.kind='XLSX';
  doc.units=[{key:'Giá',hidden:'visible'}];
  for(const row of doc.evidence)row.part='Giá';
  assert.equal(verifyPilot(book,draft).records.length,1);
  doc.units[0].hidden='veryHidden';
  assert.throws(()=>verifyPilot(book,draft),/SHEET_REVIEW/);
  doc.units[0].hidden='visible';
  doc.evidence[0].cells=[{loc:'p1L9',formula:true,values:doc.evidence[0].numbers}];
  assert.throws(()=>verifyPilot(book,draft),/FORMULA_REVIEW/);
  const pending=structuredClone(draft);
  Object.assign(pending.records[0],{status:'REVIEW',issue:'Kiểm tra lại công thức'});
  assert.equal(verifyPilot(book,pending).records[0].status,'REVIEW');
  doc.evidence[0].cells=[];
  doc.links[0].hotel='Khách sạn Hoa Mai';
  doc.links.push({hotelId:'2',hotel:'Khách sạn Hoa Lan'});
  assert.throws(()=>verifyPilot(book,draft),/SHARED_SOURCE_IDENTITY_REQUIRED/);
  const identified=structuredClone(draft);
  identified.records[0].anchors.push({role:'identity',loc:'p1L2'});
  doc.evidence[1].text='Khách sạn Hoa Lan';
  assert.throws(()=>verifyPilot(book,identified),/SHARED_SOURCE_IDENTITY_REQUIRED/);
  doc.evidence[1].text='KHACH SAN HOA MAI';
  assert.equal(verifyPilot(book,identified).records.length,1);
});

test('Không biến cách ghi tiền mơ hồ hoặc nhiều ô tiền trái nhau thành giá đã đối chiếu',()=>{
  const book=structuredClone(fake), doc=book.downloaded[0];
  doc.evidence[0].numbers[0].raw='2000.00';
  assert.throws(()=>verifyPilot(book,draft),/AMOUNT_FORMAT_REVIEW/);
  doc.evidence[0].numbers[0].raw='200.000';
  doc.evidence.push({loc:'p1L10',cells:[],numbers:[{kind:'AMOUNT_TEXT',value:250000}]});
  const conflict=structuredClone(draft);
  conflict.records[0].anchors.push({role:'value',loc:'p1L10'});
  assert.throws(()=>verifyPilot(book,conflict),/CONFLICTING_VALUES/);
});

test('Tách ngày loại ngay ở biên mà không dùng ngày trả phòng',()=>{
  assert.deepEqual(withoutDates([['2026-05-28','2026-06-02']],[['2026-05-28','2026-05-28'],['2026-05-30','2026-05-30']]),
    [['2026-05-29','2026-05-29'],['2026-05-31','2026-06-02']]);
});

test('Cùng một gói, chỉ lấy giá đúng cấu hình gắn với hạng',()=>{
  const scoped = occupancy=>({...draft.records[0],scope:{...draft.records[0].scope,occupancy}});
  const records=[scoped('Double/Twin'),{...scoped('Triple'),id:'rate-b',amount:310000}];
  const pilot={...draft,records};
  assert.equal(preview(pilot,booking).subtotal,null);
  assert.equal(preview(pilot,{...booking,occupancy:'Triple'}).subtotal,620000);
  assert.equal(preview(pilot,{...booking,occupancy:'Double/Twin'}).subtotal,400000);
  assert.equal(preview(pilot,{...booking,room:'B',occupancy:'Triple'}).subtotal,null);
  const invalid=structuredClone(draft);
  invalid.records[0].scope.plan='Triple';
  assert.throws(()=>verifyPilot(fake,invalid),/Cấu hình phòng/u);
});

test('Gói ăn đồng nghĩa không che giá mâu thuẫn, cấu hình trống không thay cho Triple',()=>{
  const alias=structuredClone(draft.records[0]);
  alias.scope.plan='Ăn sáng';
  alias.id='rate-b';
  assert.equal(preview({...draft,records:[alias]},booking).subtotal,400000);
  assert.equal(preview({...draft,records:[...draft.records,alias]},booking).subtotal,null);
  assert.equal(preview(draft,{...booking,occupancy:'Triple'}).subtotal,null);
  alias.scope.occupancy='TWN/DBL';
  assert.equal(preview({...draft,records:[alias]},{...booking,occupancy:'Double/Twin'}).subtotal,400000);
  for(const plan of ['FIT','Cuối tuần','Cao điểm']){
    alias.scope.plan=plan;
    assert.throws(()=>verifyPilot(fake,{...draft,records:[alias]}),/Nhóm khách/u);
    assert.throws(()=>preview(draft,{...booking,plan}),/Nhóm khách/u);
  }
});

test('Bản V3 chặn gói khai sai và giá chồng sau khi trừ ngày loại',()=>{
  const index=structuredClone(fake),doc=index.downloaded[0];
  Object.assign(doc,{kind:'PDF',units:[{}]});
  Object.assign(doc.links[0],{hotel:'Khách sạn mẫu',name:'bang-gia.pdf'});
  Object.assign(doc.evidence[0],{page:1,text:'A 200.000 đồng/phòng/đêm, gồm ăn sáng.'});
  doc.evidence[0].numbers[0].raw='200.000';
  const options={hotelId:'1',plan:'Ăn sáng',mealBasis:'BB',unitPage:'p1',scopePage:'p1',identityNote:'Khách sạn mẫu'};
  const build=(data,opts={})=>buildV3Preview(index,data,{...options,...opts});
  assert.throws(()=>build(draft,{plan:'FIT'}),/INVALID_PLAN/u);
  assert.throws(()=>build(draft,{mealBasis:'RO'}),/MEAL_BASIS_MISMATCH/u);
  assert.throws(()=>build({...draft,records:[{...draft.records[0],amount:2000000}]}),/AMOUNT_NOT_ANCHORED/u);
  const alias=structuredClone(draft.records[0]);
  alias.id='rate-b';
  alias.scope.plan=options.plan;
  const both={...draft,records:[...draft.records,alias]};
  assert.throws(()=>build(both),/OVERLAPPING_RATES/u);
  alias.scope.periods=[['2026-05-30','2026-05-30']];
  alias.scope.excluded=[];
  const {csv}=build(both);
  assert.match(csv,/1 phòng/u);
  assert.match(csv,/BLOCKED/u);
  const row=doc.evidence[0];
  row.cells=[{loc:'p1L9C2',values:row.numbers}];
  row.numbers=[];
  const cellDraft=structuredClone(draft);
  cellDraft.records[0].anchors[0].loc='p1L9C2';
  assert.match(build(cellDraft).csv,/200\.000/u);
  delete row.cells[0].values[0].raw;
  assert.throws(()=>build(cellDraft),/AMOUNT_SOURCE_REQUIRED/u);
});
