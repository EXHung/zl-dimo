import { fold } from './runtime.mjs';

// A nationality mentioned in a surcharge, exclusion or mixed domestic table
// does not make the whole contract a foreign-only price list.
const namedMarket = /\b(?:dai loan|trung quoc|han quoc|nhat ban|an do|taiwan(?:ese)?|china|chinese|korea[n]?|japan(?:ese)?|india[n]?|foreign|international|nuoc ngoai|quoc te)\b/u;
const domestic = /\b(?:noi dia|viet nam|vietnamese|domestic|vn)\b/u;
export function marketLimits(...texts) {
  const clauses = texts.flatMap(t => fold(t ?? '').split(/[.!?;\n"{}]/u));
  let exclusive = false, exception = false;
  for (const clause of clauses) {
    if (!namedMarket.test(clause)) continue;
    const except = /\b(?:ngoai tru|(?<!luu |cu |tam )tru|khong ap dung|excluding|excludes?|except(?: for)?|not applicable to)\s+(?:(?:cho|thi truong|khach|the)\s+){0,3}(.+)/u.exec(clause);
    if (except && namedMarket.test(except[1])
        && !/\b(?:phu thu|giam gia|an sang|surcharge|discount|breakfast)\b/u.test(clause)) {
      exception = true;
      continue;
    }
    const only = /\b(?:chi (?:ap dung|danh)(?: rieng)? (?:cho )?|danh rieng cho )(?:(?:thi truong|khach) ){0,2}(.+)/u.exec(clause);
    const list = only?.[1]?.split(/[(,]/u)[0] ?? clause;
    if (!domestic.test(clause) && !/\b(?:phu thu|giam gia|surcharge|discount)\b/u.test(clause) &&
        ((only && namedMarket.test(list)) || /\b(?:indian|chinese|taiwanese|korean|japanese) (?:guests? only|market(?: only)?)\b/u.test(clause))) exclusive = true;
  }
  return { exclusive, exception };
}

// Only a self-contained room sales condition can narrow FIT. Thresholds for
// deposit, release, cancellation, free rooms or a meal have different scopes.
export function fitLimit(text) {
  const found = new Set();
  for (const clause of fold(text ?? '').split(/[.;\n]/u)) {
    if (/\b(?:khong ap dung|huy|phat|cancellation|dat coc|deposit|foc|tang|bua|an toi|gala|meal|dat som|early bird|mien phi)\b/u.test(clause)) continue;
    const max = /\b(?:fit|dat le|don le|khach le)\s+\(?(?:toi da|up to|max(?:imum)?|<=|≤)\s*0*(\d{1,3})\s*(?:phong|rooms?)\b/u.exec(clause)
      ?? /\b(?:fit|dat le|don le|khach le)\s+(?:tu )?0*(\d{1,3})\s*phong tro xuong\b/u.exec(clause)
      ?? /\bdat (?:tu )?0*1\s*[-–—]\s*0*(\d{1,3})\s*phong\s*\/\s*dem\b/u.exec(clause);
    if (max && Number(max[1]) > 0) found.add(Number(max[1]));
  }
  return found.size === 1 ? [...found][0] : null;
}

// Match a standalone restriction on occupied nights. Keep a benefit's
// exclusions, booking windows and arrival/departure restrictions independent.
export function stayExclusions(...texts) {
  const clauses = new Set();
  for (const text of texts) for (const part of String(text ?? '').split(/[;\n!?]|\.(?!\d)/u)) {
    const s = fold(part).trim();
    const match = /^(?:(?:gia phong|bang gia|luu tru) )?(?:khong ap dung (?:cho )?(?:cac )?(?:ngay|dem)|blackout dates?|lich dong phong[^:]*:)\s*:?\s*(.*)$/u.exec(s);
    if (!match || /^(?:dat|nhan|tra|check[ -]?(?:in|out)|booking)\b/u.test(match[1]) || !/\d{1,2}[./]\d{1,2}/u.test(match[1])) continue;
    const dates = match[1].replace(/^tu dem /u, '').replace(/ den het /u, '-').replace(/, mo lai \d{1,2}\/\d{1,2}\/\d{4}$/u, '');
    clauses.add(dates);
  }
  return [...clauses];
}

// Compare the end of the child band with the first adult age, including
// whether the last child birthday is included in the price.
export function childBoundary(note) {
  const f = fold(note ?? '');
  const adult = /(?:>=|≥|tu )\s*0?(\d{1,2})\s*tuoi\s*(?:tro len )?(?:tinh nhu nguoi lon|khong giuong phu)/u.exec(f);
  if (!adult) return null;
  const bands = [...f.slice(0,adult.index).matchAll(/\b\d{1,2}\s*[-–—]\s*(<|duoi )?\s*0?(\d{1,2})\s*tuoi\b/gu)];
  if (!bands.length) return null;
  const next = Math.max(...bands.map(m=>Number(m[2]) + (m[1] ? 0 : 1)));
  const age = Number(adult[1]);
  return next === age ? null : (next < age ? 'Thiếu mức tại tuổi ' + next : 'Hai mức cùng áp dụng tại tuổi ' + age);
}

export function saleRestrictions(other, surcharge) {
  const rules = new Set();
  for (const part of [other,surcharge].flatMap(s=>String(s ?? '').split(/[.;\n]/u))) {
    const s = fold(part).trim();
    if (/^(?:thanh toan truoc,? )?khong hoan huy$/u.test(s)) rules.add(part.trim() + '.');
    if (/^khong (?:ap dung cung|ket hop voi) (?:chuong trinh )?(?:khuyen mai|uu dai) khac$/u.test(s)) rules.add('Không kết hợp ưu đãi khác.');
    if (/^khong (?:nhan|tra) phong (?:vao )?ngay \d{1,2}\/\d{1,2}\/20\d\d$/u.test(s)) rules.add(part.trim() + '.');
    if (/(?:^|, )(?:phai ban kem|bat buoc dong goi kem) dich vu khac(?:,|$)/u.test(s)) rules.add('Phải bán kèm dịch vụ khác.');
    if (/^(?:du kien )?(?:khai truong|mo cua|(?:bat dau )?don khach)[^\d]{0,40}\d{1,2}[/.]\d{1,2}[/.]20\d\d$/u.test(s)) rules.add(part.trim() + '.');
    if (/^khong cong khai gia le truc tuyen \(ban goi kem .{1,75}bien do toi thieu \+\d+%\)$/u.test(s)) rules.add(part.trim() + '.');
  }
  return [...rules];
}

// Ordering and paying for a separate meal is a qualifier, not an included
// board upgrade. Neither side can be selected by the V3 room key alone.
export function mealBookingVariant(label) {
  const s = fold(label ?? '');
  if (!/\b(?:roh|git|doan|group)\b/u.test(s)) return null;
  if (/\b(?:khong dat an|without meal arrangements?)\b/u.test(s)) return 'Giá đoàn không đặt bữa riêng.';
  if (/\b(?:co dat an|with meal arrangements?)\b/u.test(s)) return 'Giá đoàn có đặt bữa riêng. Kiểm tra số bữa và mức tối thiểu.';
  return null;
}

export function sourceFeeIssues(document, type, amount, unit, ages, children) {
  if (!document || !amount || !['CHILD_CHARGE', 'EXTRA_BED', 'EXTRA_PERSON'].includes(type)) return [];
  const source = fold(document), lines = source.split(/\r?\n/u);
  const issues = new Set();
  const boundary = childBoundary(children);
  if (type === 'CHILD_CHARGE' && boundary) issues.add(boundary + '. Đối chiếu tuổi, bữa và giường trước khi tính.');
  if (type === 'CHILD_CHARGE' && /\btre(?: em)? thu (?:0?2|hai)[^.;]{0,40}bat buoc (?:dat )?giuong/u.test(fold(children ?? ''))) {
    issues.add('Trẻ thứ hai phải kê giường. Không áp phí ngủ chung cho mọi trẻ.');
  }
  const price = new RegExp('(?<![0-9.,])' + String(amount).replace(/\B(?=(\d{3})+(?!\d))/gu, '[., ]?') + '(?![0-9]|[.,][0-9])', 'u');
  for (const [i,line] of lines.entries()) {
    if (!price.test(line)) continue;
    const near = [lines[i-1],line,lines[i+1]].join(' ');
    const bed = /\b(?:giuong phu|extra bed)\b/u;
    if (type === 'EXTRA_BED' && ages.age_min == null &&
        /(?:giuong phu|extra bed)\s*[:(]?\s*(?:tu |≥|>=)\s*\d{1,2}\s*(?:tuoi|years?|\))/u.test(near)) {
      issues.add('Nguồn có tuổi tối thiểu cho giường phụ. Kiểm tra tuổi và cột giá.');
    }
    const child = /\b(?:tre|children|child)\b/u;
    if (type === 'CHILD_CHARGE' && child.test(line)) {
      const values = [...line.matchAll(/\b\d{1,3}(?:[.,]\d{3})+\b/gu)].map(m=>m[0].replace(/[.,]/gu,''));
      if (new Set(values).size > 1) issues.add('Có nhiều mức phí trẻ trong cùng hàng. Kiểm tra cột mùa và gói.');
      if (/\b(?:tre(?: em)? thu (?:2|hai)|second child)\b/u.test(line) && ages.age_min == null) {
        issues.add('Phí phụ thuộc thứ tự trẻ và giường. Kiểm tra từng phòng.');
      }
    }
    if (unit === 'PER_PERSON_PER_NIGHT' && (type === 'CHILD_CHARGE' ? child.test(line) : bed.test(line))
        && /(?:vnd|vnd net|vnđ|dong)\s*\/\s*(?:nguoi|pax|tre|child)\b/u.test(line)
        && !/(?:\/\s*(?:dem|night)|per night|moi dem)\b/u.test(near)) {
      issues.add('Nguồn chỉ nêu phí theo người hoặc trẻ. Chưa xác nhận nhân theo đêm.');
    }
  }
  return [...issues];
}

// Inherit only a complete exclusion clause. Excluding a discount, meal or
// cancellation option on holidays is not an instruction to drop room rates.
export function rateHolidayExclusion(note) {
  return String(note ?? '').split(/[;\n.!?]/u).find(clause =>
    /^(?:(?:gia (?:phong|tren|hop dong)|bang gia(?: nay)?)\s+)?(?:khong ap dung|khong bao gom|ngoai tru|tru)\s+(?:(?:cho|vao|trong|cac|nhung|ngay|dip|giai doan|ky|mua)\s+)*(?:le|tet)(?:[\s,/&-]+(?:va |ngay |dip )*(?:le|tet))*$|^(?:room rates? )?(?:excluding|excludes?|except(?: for)?) (?:all )?(?:national |public )?holidays?$/u
      .test(fold(clause).replace(/\s+/gu, ' ').trim())) ?? null;
}

// A missing unit can follow the approved default. An explicit, unresolved
// alternative unit can change the multiplier, even on a reviewed legacy row.
export function disputedRoomUnit(...notes) {
  return notes.some(note => fold(String(note ?? '')).split(/[.!?;\n]/u).some(part =>
    /\b(?:can (?:xac nhan|hoi|kiem tra|doi chieu)|chua (?:ro|xac nhan)|khong ro|verify|confirm|unclear)\b/u.test(part)
    && /\b(?:(?:tinh|gia) (?:theo |tren )?|don vi (?:tinh )?(?:la )?|per )(?:futon|giuong|khach|nguoi|beds?|guests?|pax)\b|\/\s*(?:futon|giuong|khach|nguoi|beds?|guests?|pax)\b/u.test(part)
    && !/\b(?:phu thu|giuong phu|extra bed|surcharge)\b/u.test(part)));
}

export function extraBedLimit(text) {
  const match = /\b(?:toi da|max(?:imum)?\.?)\s*0?([1-9])\s*(?:giuong phu|extra beds?)?\s*(?:\/|per |moi )\s*(?:phong|room)\b/u.exec(fold(text));
  return match ? Number(match[1]) : null;
}

// "Chỉ áp dụng hạng A và B", "trừ hạng C", "chỉ từ hạng D trở lên": the saved room names a fee is limited to, or null.
// Every name must be one saved room (a bed note in brackets does not count as another name). "Trở lên" needs a table
// whose printed order is also its price order around that room. rooms: [{ name, price }] in source order.
export function feeRooms(text, rooms) {
  const plain = s => fold(s).replace(/\s+/gu, ' ').trim();
  const bare = s => plain(s).replace(/\s*\([^()]*\)/gu, '').trim();
  const list = [];
  for (const room of rooms ?? []) {
    const known = list.find(r => plain(r.name) === plain(room.name));
    if (!known) list.push({ name: room.name, price: room.price });
  }
  const find = raw => {
    const name = plain(raw).replace(/^(?:cac |nhung )?(?:hang phong |loai phong |hang |phong )?/u, '').replace(/[)\s]+$/u, '').trim();
    if (!name) return null;
    const exact = list.filter(r => plain(r.name) === name);
    const hits = exact.length ? exact : list.filter(r => bare(r.name) === name);
    return hits.length === 1 ? hits[0] : null;
  };
  const names = raw => {
    const found = raw.split(/\s*[,/&]\s*|\s+va\s+/u).map(find);
    return found.length && found.every(Boolean) ? new Set(found) : null;
  };
  const f = plain(text);
  const end = '(?=\\s*(?:[.;)]|$))';
  const forms = [
    [new RegExp(`\\b(?:chi )?tu (?:hang|loai) (?:phong )?([^.;()]{2,60}?) tro len${end}`, 'gu'), raw => {
      const first = find(raw);
      const at = list.indexOf(first);
      if (at < 0 || list.some(r => !(r.price > 0)) || list.slice(0, at).some(r => r.price >= first.price)
        || list.slice(at + 1).some(r => r.price < first.price)) return null;
      return new Set(list.slice(at));
    }],
    [new RegExp(`\\bchi ap dung (?:cho |voi )?([^.;()]{2,120}?)${end}`, 'gu'), names],
    [new RegExp(`\\b(?:ap dung (?:cho |voi )?)?tat ca (?:cac )?(?:hang|loai) phong (?:ngoai )?tru ([^.;()]{2,120}?)${end}`, 'gu'), raw => {
      const out = names(raw);
      return out && out.size < list.length ? new Set(list.filter(r => !out.has(r))) : null;
    }],
  ];
  const matches = forms.flatMap(([re, read]) => [...f.matchAll(re)].map(m => ({ m, read })));
  if (matches.length !== 1) return null;
  const [{ m, read }] = matches;
  const found = read(m[1]);
  if (!found) return null;
  return { rooms: [...found].map(r => r.name), rest: f.slice(0, m.index) + ' ' + f.slice(m.index + m[0].length) };
}

// Free text cannot narrow an ALL/ALL_DAYS selector in a downstream calculator.
export function chargeScopeIssues({ text, type, room, day, periodKind }) {
  const f = fold(text ?? '').replace(/\s+/gu, ' ');
  const issues = [];
  const tier = /\b(?:(?:chi )?tu hang(?: phong)?\b|chi tu loai phong\b|hang (?:phong )?[^.;]{1,50} tro len\b|(?:rooms?|suites?) (?:and|or) (?:higher|above)\b|(?:from|starting with) (?:the )?[^.;]{1,45} (?:and above|or higher|upwards)\b)/u.test(f);
  if (!room && (tier || /(?<!\b(?:luu|cu|tam) )\btru (?!khi\b)|\b(?:ngoai tru |khong ap dung\b|except |excluding |phong rieng\b|hang phong thuong\b|chi ap dung\b|chi (?:cho|voi) (?:phong|hang)\b|khong (?:the ke|ke duoc) giuong phu\b|not available (?:in|for)\b)/u.test(f))) {
    issues.push('Phụ thu có giới hạn hoặc ngoại lệ. Không áp cho toàn bộ hạng phòng.');
  }
  // After diacritic folding, "phụ thu 2 triệu" and "trẻ thứ 2" both
  // contain "thu 2". Neither describes a Monday.
  const calendar = f.replace(/\bphu thu\b|\b(?:tre(?: em)?|be|te|nguoi(?: lon)?|khach|dem|phong) thu\s*(?:0?\d+|hai|ba|tu|nam|sau|bay)\b/gu, ' ');
  const weekday = /\b(?:cuoi tuan|trong tuan|dau tuan|weekends?|weekdays?|thu ?(?:[2-7]|hai|ba|tu|nam|sau|bay)|t[2-7]|chu nhat|monday|tuesday|wednesday|thursday|fri(?:day)?|sat(?:urday)?|sunday)\b/u.test(calendar);
  const dated = /\b(?:[0-3]?\d\/[01]?\d(?:\/20\d\d)?|20\d\d-\d\d-\d\d|ngay le|le tet|tet nguyen dan|(?:public )?holidays?)\b/u.test(f);
  if ((!day || day === 'ALL_DAYS') && (weekday || (periodKind !== 'HOLIDAY' && (dated || type === 'HOLIDAY_ADDITIVE' || type === 'FESTIVAL_ADDITIVE')))) {
    issues.push('Phụ thu giới hạn theo ngày. Cần đối chiếu đúng thứ hoặc đêm lễ.');
  }
  if (/\b(?:tre(?: em)?|be|te|child)\s+(?:thu\s*(?:\d+|hai|ba)|no\.? *\d+)\b|\b0?[1-9]\s+(?:tre(?: em)?|be|te|children)\b|\bvuot tieu chuan\b/u.test(f)) {
    issues.push('Mức phụ thu phụ thuộc số trẻ hoặc thứ tự trẻ. Kiểm tra theo từng phòng.');
  }
  if (/\b(?:nguoi lon|adults?)\b/u.test(f) && /\b(?:tre(?: em)?|te|children|child)\b[^.;]{0,24}\d{1,2}\s*(?:tuoi|years?)\b/u.test(f)) {
    issues.push('Một khoản ghi cả người lớn và trẻ theo tuổi. Cần xác nhận đối tượng, số khách và cách bố trí giường.');
  }
  if (type === 'EXTRA_BED' && /\b(?:ngu chung|khong (?:ke |them )?giuong|without (?:an )?extra bed|sharing (?:existing )?bed)\b/u.test(f)) {
    issues.push('Khoản ngủ chung chưa đủ căn cứ tính như giường phụ.');
  }
  if (type === 'CHILD_CHARGE' && /\b(?:ke|them|co) giuong phu\b/u.test(f) && !/\bkhong (?:ke|them|co) giuong phu\b/u.test(f)) {
    issues.push('Phí trẻ có giường phụ. Kiểm tra lựa chọn giường và tránh cộng hai lần.');
  }
  if (/\b(?:[01]?\d|2[0-3])(?::[0-5]\d|h(?:[0-5]\d)?)\b/u.test(f)) {
    issues.push('Phụ thu phụ thuộc giờ sử dụng. Kiểm tra đúng khung giờ trước khi tính.');
  }
  return issues;
}
