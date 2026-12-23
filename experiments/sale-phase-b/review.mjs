// Pure helpers. Keep all family assignments and generated files outside the checkout.
import { createHash } from 'node:crypto';

const digest=s=>createHash('sha256').update(s).digest('hex');
export function csv(grid) {
  return '\uFEFF'+grid.map(row=>row.map(cell=>{
    const s=String(cell??'');
    return '"'+(/^\s*[=+@-]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n')+'\r\n';
}

// Conservative strata only. Confirm template equivalence before using as a benchmark.
export function partition(audit,families) {
  const assigned=new Map(), properties=new Map(), hashes=new Set();
  for(const [id,keys] of Object.entries(families)) {
    for(const key of keys) {
      if(assigned.has(key))throw Error('DUPLICATE_KEY');
      assigned.set(key,id);
    }
  }
  const groups=Object.keys(families).sort((a,b)=>digest(a).localeCompare(digest(b)));
  if(groups.length<2)throw Error('INSUFFICIENT_FAMILIES');
  const evaluation=new Set(groups.slice(0,Math.ceil(groups.length/3)));
  const result=audit.sources.map(s=>{
    if(!assigned.has(s.key)||hashes.has(s.hash))throw Error('CHECK_FAMILY_MAP');
    hashes.add(s.hash);
    const family=assigned.get(s.key);
    for(const r of audit.reports.filter(r=>r.hash===s.hash)){
      if(properties.has(r.property)&&properties.get(r.property)!==family)throw Error('SPLIT_PROPERTY');
      properties.set(r.property,family);
    }
    return {key:s.key,hash:s.hash,family,split:evaluation.has(family)?'Đánh giá dự kiến':'Phát triển'};
  });
  if(assigned.size!==result.length)throw Error('UNKNOWN_KEY');
  return result;
}

export function blindForm(sources,reader) {
  const header=['Phiếu','Mã tệp','SHA-256','Loại','Trang vật lý / phạm vi','Đọc xong?','Bảng, dòng, cột hoặc vùng',
    'Phiên bản theo nguồn','Cơ sở','Thị trường, kênh, đoàn','Hạng phòng','Gói','Loại khoản hoặc điều kiện',
    'Bắt buộc, tùy chọn, đã gồm, miễn, không có khoản, chưa rõ, không đọc được',
    'Ngày đặt','Ngày ở, đêm hoặc bữa','Thứ, ngày lễ và giờ','Tuổi, số khách, thứ tự, giường','Số tiền','Tiền tệ',
    'Tỷ lệ %','Đơn vị, giá nền','Thuế và phí','Tối thiểu, điều kiện khác','Ngoại lệ, thay thế, cộng dồn',
    'Bằng chứng ngắn đã bỏ thông tin cá nhân','Cần xác nhận','Thời gian duyệt vùng (giây)'];
  const rows=[];
  const order=sources.toSorted((a,b)=>digest(reader+a.hash).localeCompare(digest(reader+b.hash)));
  for(const s of order){
    const pages=s.format==='PDF'&&s.physical ? Array.from({length:s.physical},(_,i)=>i+1) : ['Toàn tệp'];
    for(const page of pages){
      const row=[reader,s.key,s.hash,s.format,page];
      rows.push([...row,...Array(header.length-row.length).fill('')]);
    }
  }
  return [header,...rows];
}

export function noSignal(r) {
  return !r.flags.length&&!r.missingHints.length&&!r.scopeSignals.length&&
    r.rates.every(l=>!l.issues.length)&&r.charges.every(c=>!c.amountNotSeen&&!c.otherInClause.length);
}
