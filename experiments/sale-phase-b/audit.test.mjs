import test from 'node:test';
import assert from 'node:assert/strict';
import { amounts,screen } from './originals.mjs';
import { compare,sourceIndex,pendingTables } from './audit.mjs';
import { blindForm, partition, csv, noSignal } from './review.mjs';
import { roomGrid, reviewPositions } from './downloaded-review.mjs';

function gridFixture(data, indexed, prefix = []) {
  const rows = data.map((cells, i) => ({ loc: 'T1R' + (i + 1),
    cells: cells.map(([n, value, span = 1, vertical]) => ({ loc: 'T1R' + (i + 1) + 'C' + n, value, span, vertical })) }));
  const evidence = [{ cells: Object.entries(indexed).map(([key, amounts]) => ({
    loc: 'T1' + key, values: [amounts].flat().map(value => ({ value, kind: 'AMOUNT_TEXT' })) })) }];
  const gaps = [];
  const grid = roomGrid([...prefix, ...rows], evidence, gaps);
  return { grid, gaps };
}

test('Tiêu đề dính chữ ưu tiên hạng, giữ loại giường và không gán phụ thu vào hạng trước', () => {
  const { grid, gaps } = gridFixture([
    [[1,'HạngPhòngRoom Catergories'],[2,'Số lượng'],[3,'Loại PhòngRoomType'],[4,'Giá TA']],
    [[1,'Deluxe City'],[2,'4'],[3,'Twin'],[4,'550,000']],
    [[1,'(2 giường đơn)'],[2,''],[3,''],[4,'']],
    [[1,''],[2,''],[3,''],[4,'']],
    [[1,'Studio Suite'],[2,'5'],[3,'Double/Twn'],[4,'800,000']],
    [[1,'Extra – bed'],[2,''],[3,''],[4,'200,000 VNĐ / Extra bed / đêm']],
    [[1,'Extra Person'],[2,''],[3,''],[4,'100,000']],
  ], { R2C4:550000, R5C4:800000, R6C4:200000, R7C4:100000 });
  assert.deepEqual(gaps, []);
  assert.deepEqual(grid.map(c => c.kind), ['ROOM_CELL','ROOM_CELL','EXTRA','EXTRA']);
  assert.deepEqual(grid.slice(0,2).map(c => [c.room,c.occupancy,c.configurationCell]), [
    ['Deluxe City','Twin','T1R2C3'], ['Studio Suite','Double/Twin','T1R5C3'] ]);
  assert.equal(grid[2].occupancy, undefined);
});

test('Giữ một giá vật lý qua hai hạng hoặc hai cột và phân biệt hàng thực sự trống', () => {
  const { grid, gaps } = gridFixture([
    [[1,'Loại phòngRoom Category'],[2,'Giá mùa',2]],
    [[1,''],[2,'FIT'],[3,'GIT']],
    [[1,'Superior'],[2,'950,000',1,'restart'],[3,'900,000',1,'restart']],
    [[1,'Deluxe'],[2,'',1,'continue'],[3,'',1,'continue']],
    [[1,'Studio'],[2,''],[3,'']],
    [[1,'Suite'],[2,'1,500,000',2]],
  ], { R3C2:950000, R3C3:900000, R6C2:1500000 });
  assert.equal(grid.length, 3);
  assert.deepEqual(grid[0].mergedRows, ['T1R4C2']);
  assert.deepEqual(grid[0].review, ['MERGED_ROWS']);
  assert.deepEqual(grid[2].review, ['MERGED_COLUMNS']);
  assert.deepEqual(grid[2].headers.map(h => h.label), ['Giá mùa','FIT','GIT']);
  assert.deepEqual(gaps.map(({guide,...g}) => g), [{ loc:'T1R4',reason:'SHARED_PRICE_ROW',shared:['T1R3C2','T1R3C3'] },
    { loc:'T1R5',reason:'UNPRICED_ROW' }]);
});

test('Hạng nhiều cột giữ tòa theo đúng vMerge và không kéo tòa sang dòng trống', () => {
  const { grid } = gridFixture([
    [[1,'Loại phòng',2],[3,'Giá phòng/đêm (VND)']],
    [[1,'Superior'],[2,'Tower A',1,'restart'],[3,'850,000']],
    [[1,'Suite'],[2,'',1,'continue'],[3,'950,000']],
    [[1,'Suite'],[2,''],[3,'1,100,000']],
  ], { R2C3:850000, R3C3:950000, R4C3:1100000 });
  assert.equal(grid.length, 3);
  assert.deepEqual(grid[1].categoryDetails, [{loc:'T1R2C2',label:'Tower A'}]);
  assert.equal(grid[2].categoryDetails, undefined);
  assert.ok(grid.every(c => c.review.includes('COMPOSITE_CATEGORY')));
});

test('Chỉ nhân nghìn khi có bằng chứng sát bảng, tách giá sàn và ROH khỏi giá phòng', () => {
  const rows = [
    [[1,'Loại phòng'],[2,'Giá đại lý'],[3,'Minimum TA Rates']],
    [[1,'Suite'],[2,'1.790'],[3,'2.100']],
    [[1,'Đặt trên 15 phòng'],[2,'ROH 1.500'],[3,'']],
  ];
  const indexed = { R2C2:1790, R2C3:2100, R3C2:1500 };
  const unit = { loc:'P7', text:'Đơn vị tính: Nghìn VNĐ/ Unit: Thousand VND' };
  const { grid } = gridFixture(rows, indexed, [unit]);
  assert.deepEqual(grid.map(c => c.kind), ['ROOM_CELL','MINIMUM_REVIEW','ROH_REVIEW']);
  assert.equal(grid[0].amount, 1790000);
  assert.equal(grid[0].unitCell, 'P7');
  assert.equal(grid[0].rawAmount, 1790);
  assert.ok(grid[1].review.includes('MINIMUM_RATE'));
  assert.ok(grid[2].review.includes('VERIFY_ROH_THRESHOLD'));
  assert.equal(grid[2].amount, 1500000);
  const withoutUnit = gridFixture(rows, indexed, [unit,{loc:'P8',text:'Phụ lục khác'}]);
  assert.equal(withoutUnit.grid.length, 0);
  assert.equal(withoutUnit.gaps.length, 3);
});

test('Bảng khác mẫu có đơn giá và khoảng giá phải để lại vị trí chưa phân loại', () => {
  const { grid, gaps } = gridFixture([
    [[1,'Thời điểm'],[2,'Thứ'],[3,'Giá phòng đôi (chưa bao gồm VAT)']],
    [[1,'01/01–26/04'],[2,'6,7'],[3,'350.000']],
    [[1,'27/04–02/05'],[2,'Ngày lễ'],[3,'500.000–800.000']],
  ], { R2C3:350000, R3C3:[500000,800000] });
  assert.deepEqual(grid, []);
  assert.deepEqual(gaps.map(({guide,...g}) => g), [{loc:'T1R2C3',reason:'UNMAPPED_AMOUNT'}, {loc:'T1R3C3',reason:'MULTIPLE_AMOUNTS'}]);
  assert.equal(gaps[0].guide.hint, 'UNKNOWN');
});

test('Ngưỡng số phòng gắn đúng tiêu đề, ngày theo ô gộp, khoảng tiền không tự chọn', () => {
  const { grid, gaps } = gridFixture([
    [[1,'Thời điểm'],[2,'Thứ'],[3,'Giá phòng đôi (chưa bao gồm VAT)',3]],
    [[1,'Số lượng',2],[3,'< 20 phòng'],[4,'20 – 40 phòng'],[5,'>40 phòng']],
    [[1,'01/06–31/07',1,'restart'],[2,'2,3,4,5,CN'],[3,'300.000'],[4,'250.000'],[5,'250.000']],
    [[1,'',1,'continue'],[2,'6,7'],[3,'600.000–1.000.000']],
  ], { R3C3:300000, R3C4:250000, R3C5:250000, R4C3:[600000,1000000] });
  assert.deepEqual(grid, []);
  assert.deepEqual(gaps.map(x => x.guide.rooms), [{max:19},{min:20,max:40},{min:41},{max:19}]);
  assert.equal(gaps[3].guide.hint, 'ROOM_TIER');
  assert.deepEqual(gaps[3].guide.range, {min:600000,max:1000000});
  assert.deepEqual(gaps[3].guide.rowLabels.map(c => c.loc), ['T1R3C1','T1R4C2']);
  assert.deepEqual(gaps[3].guide.headers.map(c => c.loc), ['T1R1C3','T1R2C3']);
  assert.equal(gaps[3].guide.amount, undefined);
});

test('Gợi ý chỉ để rà soát, phân biệt công bố, hợp đồng, không kê giường, ROH và dịch vụ', () => {
  const { grid, gaps } = gridFixture([
    [[1,'Chính sách giường phụ'],[2,'Giá công bố'],[3,'Giá hợp đồng']],
    [[1,'Thấp điểm'],[2,'500.000'],[3,'400.000']],
    [[1,'Trẻ em ngủ chung với cha mẹ'],[2,''],[3,'150.000']],
    [[1,'Giá ROH 750.000đ từ 10P trở lên',3]],
    [[1,'Hội trường tầng 2'],[2,'1.500.000']],
    [[1,'Phụ thu bungalow 300.000 và villa 600.000',3]],
  ], { R2C2:500000,R2C3:400000,R3C3:150000,R4C1:750000,R5C2:1500000,R6C1:[300000,600000] });
  assert.deepEqual(grid, []);
  assert.deepEqual(gaps.map(g => g.guide.hint), ['EXTRA_BED','EXTRA_BED','NO_EXTRA_BED','ROH','EVENT','ROOM_SPECIFIC_CHARGE']);
  assert.deepEqual(gaps.slice(0,2).map(g => g.guide.market), ['PUBLIC','CONTRACT']);
  assert.deepEqual(gaps[3].guide.rooms, {min:10});
  assert.deepEqual(gaps[5].guide.values, [300000,600000]);
  assert.equal(gaps[5].guide.range, undefined);
});

test('Bảng Word theo cột vật lý giữ ô trống, tách giá công bố và bỏ hội trường', () => {
  const row = (n, entries) => ({ loc: 'T1R' + n, cells: entries.map(([col, value, span = 1]) =>
    ({ loc: 'T1R' + n + 'C' + col, value, span })) });
  const evidence = [{ cells: [3, 4].flatMap(r => [2, 4, 5].map(n => ({
    loc: 'T1R' + r + 'C' + n, values: [{ value: 950000, kind: 'AMOUNT_TEXT' }] }))) }];
  const rows = [row(1, [[1,'Hạng phòng'],[2,'Giá niêm yết'],[3,'Cao điểm',2],[5,'Giường phụ']]),
    row(2, [[3,'Double'],[4,'Triple']]), row(3, [[1,'Suite'],[2,'950.000'],[3,''],[4,'950.000'],[5,'950.000']]),
    row(4, [[1,'Hội trường tầng 1'],[2,'950.000'],[4,'950.000']])];
  const grid = roomGrid(rows, evidence);
  assert.deepEqual(grid.map(x => x.kind), ['PUBLIC','ROOM_CELL','EXTRA']);
  assert.deepEqual(grid[1].headers.map(h => h.label), ['Cao điểm','Triple']);
  assert.equal(grid[1].cell, 'T1R3C4');
  assert.deepEqual(roomGrid(rows, []), []);
  const flipped = roomGrid([row(1, [[1,'Loại phòng'],[2,'Suite']]),
    row(2, [[1,'Định mức'],[2,'2 người']]), row(3, [[1,'Giá phòng'],[2,'950.000']])], evidence);
  assert.equal(flipped[0].room, 'Suite');
  assert.equal(flipped[0].roomCell, 'T1R1C2');
});

test('Báo cáo ngoại tuyến giữ lần xuất hiện, tách OCR và mốc phạt hủy khỏi giá phòng', () => {
  const positions = reviewPositions([{ loc:'p2OCR1', text:'Mức phạt hủy FIT < 8 phòng GIT > 8 phòng', ocr:true,
    roles:['cancel'],numbers:[{value:50,kind:'PERCENT'},{value:50,kind:'PERCENT'}] }]);
  assert.equal(positions[0].layer,'OCR');
  assert.deepEqual(positions[0].issue, { kind:'CANCEL_GAP', rooms:[8] });
  assert.deepEqual(positions[0].values.map(v=>v.occurrence),[1,2]);
  assert.ok(!Object.hasOwn(positions[0], 'text'));
});

test('Không ghép số thứ tự với tiền hoặc khớp đuôi số',()=>{
  assert.deepEqual(amounts('02 950,000 1.420.000 350 12/02/2027 270,000').map(m=>m.amount),[950000,1420000,270000]);
});

test('Giữ cả hai ô giá trùng nhau ở bảng HB chưa nhập và tách bảng đã nối',()=>{
  const doc={lines:[
    {loc:'p1L1',page:1,text:'Bảng BB 120.000 135.000'},
    {loc:'p2L1',page:2,text:'Giá bán gói Halfboard'},
    {loc:'p2L2',page:2,text:'DEMO 280.000 280.000'},
    {loc:'p2L3',page:2,text:'Phụ thu trẻ em 48.000'},
  ]};
  const rows=pendingTables(doc,[{rates:[{plan:'BB'}]}]);
  assert.equal(rows.length,2);
  assert.deepEqual(rows[0].cells,[{column:1,amount:280000},{column:2,amount:280000}]);
  assert.equal(rows[1].feeHint,true);
  assert.equal(pendingTables(doc,[]).length,3);
  assert.deepEqual(pendingTables(doc,[{rates:[{plan:'HB'}]}]),[]);
});
test('Xếp loại theo bản gốc, giữ từng phạm vi đã gắn và loại bản trùng chưa gắn',()=>{
  const e={hash:'a',label:'bang gia TA',refs:[]};
  assert.equal(screen(e,new Set(['a'])),'duplicate');
  assert.equal(screen({...e,refs:[1]},new Set(['a'])),'linked');
  assert.equal(screen({...e,label:'combo ta 2028'},new Set()),'offer');
});
test('Đối chiếu phân biệt cùng số trong lời dẫn, giá theo dòng, số trang và thay đổi kỳ',()=>{
  const doc={key:'X',hash:'a',format:'PDF',physical:2,pages:[],lines:[
    {loc:'p1L1',page:1,text:'DEMO 1.420.000'},
    {loc:'p2L1',page:2,text:'Đêm lễ 800.000 đồng, đêm khác 600.000 đồng'},
    {loc:'p2L2',page:2,text:'Trả muộn 420.000 đồng'},
  ]};
  const p={valid:true,sheets:[{property:'DEMO',conditions:{},lines:[{id:1,sheet_id:1,price:1420000,
    excerpt:'DEMO 1.420.000',page:1,stay_start:'2028-01-01',stay_end:'2028-06-30'}]}],
    records:[
      {record_type:'SOURCE_DOCUMENT',payload:{sha256:'a',page_count:1}},
      {record_type:'PERIOD',payload:{group_code:'P',start_date:'2028-01-01',end_date:'2028-01-31'}},
      {record_type:'ROOM_RATE',payload:{period_group:'P',amount:'1420000',source_excerpt:'DEMO 1.420.000'}},
      {record_type:'CHARGE',payload:{amount:'800000',source_excerpt:doc.lines[1].text}},
    ]};
  const r=compare(doc,sourceIndex(doc),p,{key:'X',hash:'a',refs:[]},1);
  assert.deepEqual(r.flags,['PAGE_COUNT']);
  assert.deepEqual(r.charges[0].otherInClause,[600000]);
  assert.deepEqual(r.rates[0].issues,['CHECK_BOUNDARIES']);
  assert.deepEqual(r.missingHints.map(i=>i.amount),[420000]);
  assert.equal(r.scopeSignals[0].role,'LATE');
  assert.equal(noSignal(r),false);
});

test('Chỉ đối chiếu trang PDF, tách ghi chú của người đọc khỏi bằng chứng và không tự sửa trang',()=>{
  const excerpt='Demo 1.200.000';
  const p={valid:true,sheets:[{property:'Demo',lines:[{excerpt,price:1200000,page:1}]}],records:[
    {record_type:'SOURCE_DOCUMENT',payload:{sha256:'a',page_count:2}},
    {record_type:'ROOM_RATE',payload:{amount:'1200000',page_ref:'p1',holiday_rule:'EXCLUDES_HOLIDAYS',
      source_excerpt:excerpt+' — Ghi chú khi đọc tệp, không phải điều kiện đặt phòng: Hỏi đơn vị.'}},
  ]};
  const run=(format,text=excerpt)=>{
    const doc={format,lines:[{loc:'L',page:format==='PDF'?2:null,text}]};
    return compare(doc,sourceIndex(doc),p,{key:'X',hash:'a',refs:[]},1).rates[0];
  };
  const pdf=run('PDF');
  assert.deepEqual(pdf.issues,['CHECK_PAGE_AMOUNT']);
  assert.equal(pdf.needsEvidence,true);
  assert.deepEqual(pdf.amountPages,[2]);
  assert.equal(pdf.ref,'p1');
  assert.equal(pdf.holiday,'EXCLUDES_HOLIDAYS');
  for(const kind of ['Word','Image']) {
    assert.deepEqual(run(kind).issues,[]);
    assert.deepEqual(run(kind,'Chưa thấy giá').issues,['NO_EXACT_TOKEN']);
  }
});

test('Phiếu trống bao phủ cả trang trắng, không chép đáp án và phòng công thức CSV',()=>{
  const sources=[
    {key:'A',hash:'a',format:'PDF',physical:2,evidence:[{value:'SECRET_DEMO'}]},
    {key:'B',hash:'b',format:'Word',physical:null,flags:['SECRET_DEMO']},
  ];
  for(const reader of ['A','B']) {
    const [header,...rows]=blindForm(sources,reader);
    assert.deepEqual(rows.map(r=>r[4]).sort(),[1,2,'Toàn tệp']);
    assert.ok(rows.every(row=>row.length===header.length && row.slice(5).every(x=>x==='')));
    assert.ok(!csv(rows).includes('SECRET_DEMO'));
  }
  assert.equal(csv([['=2+2','giá "mẫu"',0,null]]),'\uFEFF"\'=2+2","giá ""mẫu""","0",""\r\n');
});

test('Các phiên bản và mẫu cùng cơ sở ở một tập, không lặp hash',()=>{
  const audit={sources:['a','b','c'].map(hash=>({hash,key:hash})),
    reports:[{hash:'a',property:1},{hash:'b',property:1},{hash:'c',property:2}]};
  const groups={F1:['a','b'],F2:['c']};
  const [a,b,c]=partition(audit,groups);
  assert.equal(a.split,b.split);
  assert.notEqual(a.split,c.split);
  assert.throws(()=>partition(audit,{F1:['a'],F2:['b','c']}),/SPLIT_PROPERTY/);
  assert.throws(()=>partition(audit,{F1:['a','b'],F2:['a','c']}),/DUPLICATE_KEY/);
  audit.sources[2].hash='a';
  assert.throws(()=>partition(audit,groups),/CHECK_FAMILY_MAP/);
});
