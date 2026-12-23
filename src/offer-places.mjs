// Places for a verbatim offer post: the "places" label DIMO filters the Ưu đãi page by (PUT /offer-posts, 0–5 names).
// The post text itself is never changed; the places only travel next to it.
//
// Order of evidence, as DIMO asked:
//   1. the destination the post names (text, and image text when OCR has read it), not where guests leave from and not
//      the agency's office address;
//   2. else the hotels in the post: a hotel already linked on DIMO gives its place from its name or address; otherwise a
//      web lookup the agent made and saved here (with the sources it compared), so the same hotel is not looked up twice.
// Each place is written one way only (the canonical name below). Nothing certain → no place, never a guess.
import { setting, setSetting } from './database.mjs';
import { dimoHotelListing } from './hotel-names.mjs';
import { hasTable, propertyRef } from './properties.mjs';
import { fold, now, parse } from './runtime.mjs';

export const OFFER_PLACES_MAX = 5;
export const OFFER_PLACE_MAX_LENGTH = 80;
const lookupsKey = 'offer_place_lookups';

// Canonical destination → other spellings. A Vietnamese name written with accents must carry the same accents ("làng cổ"
// is not Lăng Cô, "mang đến" is not Măng Đen); written without any accent it matches by letters ("Da Lat", "SAPA").
// Wards, beaches and sights that belong to one destination point to it ("Bãi Trường" → Phú Quốc). Provinces are left out
// on purpose: "Lâm Đồng" is not a destination.
const domestic = {
  'Phú Quốc': ['PhuQuoc', 'Bãi Trường', 'Ông Lang', 'Dương Đông', 'An Thới', 'Gành Dầu', 'Hòn Thơm', 'Bãi Sao', 'Bãi Khem'],
  'Đà Lạt': ['Dalat'],
  'Nha Trang': ['NhaTrang'],
  'Cam Ranh': [],
  'Hạ Long': ['Halong', 'Bãi Cháy', 'Tuần Châu', 'Hang Sửng Sốt', 'Ti Tốp', 'Titop'],
  'Sa Pa': ['Sapa', 'Fansipan', 'Phan Xi Păng'],
  'Hội An': ['Hoian'],
  'Đà Nẵng': ['Danang'],
  'Vũng Tàu': [],
  'Côn Đảo': [],
  'Hồ Tràm': [],
  'Phan Thiết': [],
  'Mũi Né': ['Hàm Tiến'],
  'Quy Nhơn': ['Quynhon', 'Kỳ Co'],
  'Tam Cốc': [],
  'Tràng An': [],
  'Ninh Bình': [],
  'Huế': [],
  'Hà Nội': ['Hanoi'],
  'Hồ Chí Minh': ['TP HCM', 'TPHCM', 'HCM', 'Sài Gòn', 'Saigon'],
  'Cát Bà': [],
  'Hà Giang': [],
  'Mộc Châu': [],
  'Sầm Sơn': [],
  'Cửa Lò': [],
  'Phong Nha': [],
  'Pù Luông': [],
  'Cúc Phương': [],
  'Mai Châu': [],
  'Vân Đồn': [],
  'Quan Lạn': [],
  'Yên Tử': [],
  'Nghi Sơn': [],
  'Lăng Cô': [],
  'Đồng Hới': [],
  'Hải Phòng': [],
  'Đồ Sơn': [],
  'Cần Thơ': [],
  'Châu Đốc': [],
  'Hà Tiên': [],
  'Nam Du': [],
  'Lý Sơn': [],
  'Tuy Hòa': ['Tuy Hoà'],
  'Măng Đen': [],
  'Bảo Lộc': [],
  'Ninh Chữ': [],
  'Long Hải': [],
  'Cần Giờ': [],
  'Tây Ninh': ['Núi Bà Đen'],
  'Buôn Ma Thuột': ['Buôn Mê Thuột'],
  'Pleiku': [],
  'Mù Cang Chải': [],
  'Điện Biên': [],
  'Cao Bằng': ['Bản Giốc'],
  'Ba Bể': [],
  'Lạng Sơn': [],
  'Tuyên Quang': [],
  'Bắc Hà': [],
  'Y Tý': [],
};
// Abroad: the city.
const abroad = {
  'Bangkok': [], 'Pattaya': [], 'Phuket': [], 'Chiang Mai': [], 'Singapore': [], 'Kuala Lumpur': [], 'Bali': [],
  'Phnom Penh': [], 'Siem Reap': [], 'Vientiane': ['Viêng Chăn'], 'Luang Prabang': [], 'Seoul': [], 'Busan': [], 'Jeju': [],
  'Tokyo': [], 'Osaka': [], 'Kyoto': [], 'Đài Bắc': ['Taipei'], 'Bắc Kinh': ['Beijing'], 'Thượng Hải': ['Shanghai'],
  'Hồng Kông': ['Hong Kong', 'Hongkong'], 'Ma Cao': ['Macau', 'Macao'], 'Trương Gia Giới': [], 'Lệ Giang': [], 'Côn Minh': [],
  'Dubai': [], 'Istanbul': [], 'Paris': [], 'Rome': ['Roma'], 'Vatican': [], 'Venice': ['Venezia'], 'Florence': ['Firenze'],
  'Milan': ['Milano'], 'Siena': [], 'Pisa': [], 'Lucerne': ['Luzern'], 'Zurich': [], 'Interlaken': [], 'Iseltwald': [],
  'Barcelona': [], 'Madrid': [], 'Lisbon': ['Lisboa'], 'Porto': [], 'Marrakech': [], 'London': [], 'Amsterdam': [],
  'Prague': ['Praha'], 'Vienna': [], 'Budapest': [], 'Copenhagen': [], 'Oslo': [], 'Stockholm': [], 'Helsinki': [],
  'New York': [], 'Los Angeles': [], 'Las Vegas': [], 'San Francisco': [], 'Washington': [], 'Toronto': [], 'Vancouver': [],
  'Sydney': [], 'Melbourne': [], 'Trùng Khánh': ['Chongqing'], 'Thành Đô': ['Chengdu'], 'Cửu Trại Câu': ['Jiuzhaigou'],
  'Cáp Nhĩ Tân': ['Harbin'], 'Auckland': [], 'Queenstown': [], 'Moscow': ['Moskva'], 'Saint Petersburg': ['St Petersburg'],
};
const gazetteer = { ...domestic, ...abroad };
const abroadPlaces = new Set(Object.keys(abroad));
// Countries and regions: a tour that names only these has no city to give, which is reported rather than guessed.
// Words that are also everyday Vietnamese (Ý, Anh, Đức, Nga) are left out.
const countries = ['Mỹ', 'Hoa Kỳ', 'Canada', 'Pháp', 'Italy', 'Italia', 'Thụy Sĩ', 'Tây Ban Nha', 'Bồ Đào Nha', 'Maroc', 'Đan Mạch', 'Na Uy',
  'Thụy Điển', 'Phần Lan', 'Hàn Quốc', 'Nhật Bản', 'Trung Quốc', 'Đài Loan', 'Thái Lan', 'Châu Âu', 'Bắc Âu',
  'Nam Âu', 'Đông Âu', 'Tây Âu', 'Ai Cập', 'Thổ Nhĩ Kỳ', 'Ấn Độ', 'Campuchia', 'Malaysia', 'Indonesia', 'New Zealand', 'Úc'];

const words = text => String(text ?? '').normalize('NFKC').normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const plain = text => words(text).map(fold).join(' ');
const ascii = word => /^[a-z0-9]+$/u.test(word);
const spelling = (names, place) => names.map(name => ({ place, written: words(name), folded: words(name).map(fold) }));
const aliases = Object.entries(gazetteer).flatMap(([place, names]) => spelling([place, ...names], place))
  .sort((a, b) => b.folded.length - a.folded.length);
const countryAliases = spelling(countries, null).map((item, index) => ({ ...item, place: countries[index] }));
const canonicalByPlain = new Map(aliases.map(item => [item.folded.join(' '), item.place]));

// The one spelling DIMO gets for a place, or null for a name that is not a destination this tool knows.
export function canonicalPlace(name) {
  return canonicalByPlain.get(plain(name)) ?? null;
}

// Lines about the agency rather than the offer: office, address, company, contact. Place names there are not a destination.
const officeLine = /\b(vpgd|vp|van phong|dia chi|tru so|chi nhanh|cong ty|lien he|lh|hotline|nhom zalo|website)\b/u;
// "📍 21 Lê Văn Lương, Thanh Xuân, Hà Nội": a street address (house number first, then parts after commas).
const addressLine = line => /^[^\p{L}\p{N}]*(?:số\s+)?\d+[a-z]?(?:\/\d+)*\s+\p{L}/iu.test(line.normalize('NFKC')) &&
  (line.match(/,/gu) ?? []).length >= 2;
// Where guests leave from: "từ Hà Nội", "bay tại Hà Nội", and every place listed right after "khởi hành" / "xuất phát" /
// "đón khách" ("Khởi hành: HN & HCM", "Khởi hành từ Hà Nội / TP.HCM"), but not after "lịch khởi hành" (a schedule).
const departure = /(?:^| )(?:bay|khoi hanh|xuat phat|don khach|di) (?:tu|tai)$/u;
const departureLead = /(?:^| )(?:khoi hanh|xuat phat|don khach)$/u;
const scheduleLead = /(?:^| )(?:lich|ngay) khoi hanh$/u;
const gapWords = new Set(['tu', 'tai', 'va', 'hoac', 'hn']);
// An airline named after a place, and a hotel named after a city abroad ("Paris Deli Hotel Đà Nẵng").
const airline = /^(?:airways|airline|airlines|air|aviation)\b/u;
const brandWord = /^(?:deli|hotel|boutique|residence|residences|suites|inn|palace)\b/u;

function matches(line, list = aliases) {
  const written = words(line);
  const folded = written.map(fold);
  const found = [];
  const taken = new Set();
  for (const alias of list) {
    const size = alias.folded.length;
    for (let at = 0; at + size <= folded.length; at++) {
      if (alias.folded.some((word, i) => folded[at + i] !== word)) continue;
      if ([...Array(size).keys()].some(i => taken.has(at + i))) continue;
      const original = written.slice(at, at + size);
      // Accented text must carry the name's own accents; text without accents matches by its letters.
      if (!original.every(ascii) && original.join(' ') !== alias.written.join(' ')) continue;
      for (let i = 0; i < size; i++) taken.add(at + i);
      found.push({ place: alias.place, at, end: at + size, before: folded.slice(Math.max(0, at - 3), at).join(' '), after: folded.slice(at + size).join(' ') });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

// Where a flight route starts: after "đường bay" / "bay thẳng" / "chuyến bay", the first leg naming a place is the origin
// when a later leg names another ("đường bay mới Hà Nội – Trùng Khánh", "Bay thẳng Hà Nội – Thượng Hải").
function flightOrigin(raw) {
  const legs = raw.split(/\s+[-–—➜→>]+\s+/u);
  if (legs.length < 2) return [];
  let start = -1;
  let from = 0;
  for (let k = 0; k < legs.length && start < 0; k++) {
    const tokens = words(legs[k]).map(fold);
    for (let j = 0; j + 1 < tokens.length; j++) {
      const pair = tokens[j] + ' ' + tokens[j + 1];
      if (pair === 'duong bay' || pair === 'bay thang' || pair === 'chuyen bay') { start = k; from = j + 2; break; }
    }
  }
  if (start < 0) return [];
  const named = [];
  for (let k = start; k < legs.length; k++) {
    const places = matches(legs[k]).filter(item => k !== start || item.at >= from).map(item => item.place);
    if (places.length) named.push(places);
  }
  return named.length >= 2 ? named[0] : [];
}

function lineMatches(raw) {
  if (officeLine.test(plain(raw)) || addressLine(raw)) return { found: [], away: [] };
  const all = matches(raw);
  const folded = words(raw).map(fold);
  const away = new Set(flightOrigin(raw));
  let chainEnd = null;
  for (const item of all) {
    let gap = item.at;
    while (gap > 0 && gapWords.has(folded[gap - 1])) gap--;
    const prefix = folded.slice(0, gap).join(' ');
    const afterLead = departureLead.test(prefix) && !scheduleLead.test(prefix);
    if (folded[item.at - 1] === 'tu' || departure.test(item.before) || afterLead || (chainEnd !== null && gap <= chainEnd)) {
      away.add(item.place);
      chainEnd = item.end;
    }
  }
  const home = all.some(item => !abroadPlaces.has(item.place));
  let found = all.filter(item => !away.has(item.place) && !airline.test(item.after) &&
    !(home && abroadPlaces.has(item.place) && brandWord.test(item.after)));
  // "HÀ NỘI – BANGKOK – PATTAYA – HÀ NỘI": a route that starts and ends at the same place leaves from there.
  const legs = raw.split(/\s+[-–—➜→>]+\s+/u);
  if (legs.length >= 3) {
    const first = matches(legs[0]).map(item => item.place);
    const last = matches(legs.at(-1)).map(item => item.place);
    const round = first.find(place => last.includes(place));
    // Only when the route goes somewhere else: "Hang Sửng Sốt – Hang Luồn – Đảo Ti Tốp" stays in Hạ Long.
    if (round && found.some(item => item.place !== round)) found = found.filter(item => item.place !== round);
  }
  return { found, away: [...away] };
}

// Destinations a text names, most mentioned first (ties: first mentioned first). A place named anywhere as where guests
// leave from is not a destination of that text, even on a line that only lists it ("29/12 – TP.HCM | 8 ngày").
export function placesInText(text) {
  const counts = new Map();
  const away = new Set();
  let order = 0;
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    const line = lineMatches(raw);
    line.away.forEach(place => away.add(place));
    for (const item of line.found) {
      const entry = counts.get(item.place) ?? { count: 0, first: order++ };
      entry.count++;
      counts.set(item.place, entry);
    }
  }
  // Trùng Khánh is also a district of Cao Bằng (Bản Giốc): next to Cao Bằng it is not the Chinese city.
  if (counts.has('Cao Bằng')) away.add('Trùng Khánh');
  return [...counts.entries()].filter(([place]) => !away.has(place))
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first).map(([place]) => place);
}

// Countries or regions a text names (outside office lines), for telling apart "no destination" and "a country only".
export function countriesInText(text) {
  const seen = [];
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    if (officeLine.test(plain(raw)) || addressLine(raw)) continue;
    for (const item of matches(raw, countryAliases)) if (!seen.includes(item.place)) seen.push(item.place);
  }
  return seen;
}

// ---------- web lookups the agent made, kept so a hotel is not looked up twice ----------

const lookupKey = name => plain(name);
export const placeLookups = db => setting(db, lookupsKey, {}) ?? {};
export const placeLookup = (db, name) => placeLookups(db)[lookupKey(name)] ?? null;

// Saves what a web search found for a hotel name: its place (one canonical spelling), the sources compared (address,
// phone, website, map), and, when it turned out to be a hotel this tool already sent under another name, that ref.
// With unsure set (two hotels of that name in two places, nothing to tell them apart) no place is kept.
export function savePlaceLookup(db, { hotel, place = null, sources = [], ref = null, unsure = null, time = now() }) {
  const name = String(hotel ?? '').trim();
  if (!name || name.length > 200) throw new Error('PLACE_LOOKUP_HOTEL_REQUIRED');
  if (!unsure && !place) throw new Error('PLACE_LOOKUP_PLACE_REQUIRED');
  const canonical = place ? canonicalPlace(place) ?? cleanPlace(place) : null;
  if (place && !canonical) throw new Error('PLACE_NAME_INVALID');
  if (!unsure && !sources.length) throw new Error('PLACE_LOOKUP_SOURCES_REQUIRED');
  if (ref && !/^prop:[a-z0-9-]+$/u.test(ref)) throw new Error('PLACE_LOOKUP_REF_INVALID');
  const entry = { hotel: name, place: unsure ? null : canonical, sources: sources.map(String).slice(0, 5), ref: unsure ? null : ref,
    unsure: unsure ? String(unsure).slice(0, 300) : null, at: time };
  setSetting(db, lookupsKey, { ...placeLookups(db), [lookupKey(name)]: entry });
  return entry;
}

// A destination this tool does not list yet: kept as written if it reads like one place name (no "TP", "tỉnh", ward,
// postcode), so a lookup can still name "Nghi Sơn" or "Tà Xùa".
function cleanPlace(place) {
  const text = String(place).normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!text || text.length > OFFER_PLACE_MAX_LENGTH || /\d/u.test(text) || /[,;/]/u.test(text)) return null;
  if (/^(tp|thanh pho|tinh|phuong|xa|quan|huyen|thi xa|thi tran)\b/u.test(plain(text))) return null;
  return text.split(' ').map(word => word.charAt(0).toLocaleUpperCase('vi') + word.slice(1)).join(' ');
}

// ---------- hotels ----------

// The DIMO hotel a local property was sent to and is still listed there (a hidden hotel is no longer listed).
function linkedRef(db, propertyKey) {
  if (!hasTable(db, 'dimo_item_results')) return null;
  const ref = propertyRef(propertyKey);
  const row = db.prepare("SELECT dimo_id FROM dimo_item_results WHERE kind='hotel' AND ref=? AND result IN ('LINKED','CREATED') AND dimo_id IS NOT NULL")
    .get(ref);
  return row && dimoHotelListing(db, row.dimo_id) ? ref : null;
}

const listedRef = (db, ref) => hasTable(db, 'dimo_item_results') && Boolean(db.prepare(
  "SELECT dimo_id FROM dimo_item_results WHERE kind='hotel' AND ref=? AND result IN ('LINKED','CREATED') AND dimo_id IS NOT NULL").all(ref)
  .some(row => dimoHotelListing(db, row.dimo_id)));

// A post tied to a hotel that DIMO no longer lists (hidden or merged away): one of its hotels was sent to DIMO, and none
// of the DIMO ids it went to is in the current listing.
export function postOnHiddenHotel(db, post) {
  if (!hasTable(db, 'dimo_item_results')) return false;
  return hotelHints(post).some(hint => {
    const property = propertyFor(db, hint);
    if (!property) return false;
    const rows = db.prepare("SELECT dimo_id FROM dimo_item_results WHERE kind='hotel' AND ref=? AND result IN ('LINKED','CREATED') AND dimo_id IS NOT NULL")
      .all(propertyRef(property.property_key));
    return rows.length > 0 && !rows.some(row => dimoHotelListing(db, row.dimo_id));
  });
}

function propertyFor(db, hint) {
  if (hint.property_id) return db.prepare('SELECT * FROM properties WHERE id=?').get(hint.property_id) ?? null;
  const want = plain(hint.name);
  return db.prepare('SELECT * FROM properties').all().find(row => plain(row.name) === want) ?? null;
}

const hotelHints = post => (Array.isArray(post.hotel_hints) ? post.hotel_hints : parse(post.hotel_hints ?? '[]'))
  .filter(hint => hint?.name);

// Places for one offer post, with the reason for each and the hotel refs a lookup tied to it.
export function offerPlaces(db, post) {
  const ocr = hasTable(db, 'offer_post_parts')
    ? db.prepare(`SELECT a.ocr_text FROM offer_post_parts x JOIN attachments a ON a.id=x.attachment_id
        WHERE x.post_id=? AND x.kind='image' AND a.ocr_status='done' AND a.ocr_text IS NOT NULL ORDER BY x.seq`).all(post.id).map(row => row.ocr_text)
    : [];
  const fromText = placesInText([post.text_verbatim ?? '', ...ocr].join('\n'));
  if (fromText.length) {
    return { places: fromText.slice(0, OFFER_PLACES_MAX), how: ocr.length ? 'text_and_image_text' : 'text', hotel_refs: [], unsure: null, evidence: [] };
  }
  const places = [];
  const refs = [];
  const evidence = [];
  const unsure = [];
  for (const hint of hotelHints(post)) {
    const property = propertyFor(db, hint);
    const ref = property ? linkedRef(db, property.property_key) : null;
    if (ref) {
      // The hotel's own address is where it is (the office/address filter is for agencies inside a post).
      const place = matches([property.name, property.address ?? '', property.province_city ?? ''].join('\n'))[0]?.place ?? null;
      if (place) { places.push(place); evidence.push({ hotel: hint.name, how: 'linked_hotel', ref }); continue; }
    }
    // The hotel's own name says where it is ("Emerald Wave Suites Seaview Nha Trang").
    const named = placesInText(hint.name)[0] ?? null;
    if (named) { places.push(named); evidence.push({ hotel: hint.name, how: 'hotel_name' }); continue; }
    const lookup = placeLookup(db, hint.name);
    if (lookup?.place) {
      places.push(lookup.place);
      evidence.push({ hotel: hint.name, how: 'web_lookup', sources: lookup.sources });
      // The post already carries the ref of a hint with a property id; a lookup ref is only added while DIMO still lists it.
      const carried = hint.property_id ? ref : null;
      if (lookup.ref && lookup.ref !== carried && !refs.includes(lookup.ref) && listedRef(db, lookup.ref)) refs.push(lookup.ref);
    } else unsure.push({ hotel: hint.name, why: lookup?.unsure ?? (ref ? 'LINKED_HOTEL_HAS_NO_PLACE_IN_NAME_OR_ADDRESS' : 'NOT_LOOKED_UP') });
  }
  if (!places.length && !unsure.length) {
    const named = countriesInText([post.text_verbatim ?? '', ...ocr].join('\n'));
    if (named.length) unsure.push({ hotel: null, why: 'COUNTRY_ONLY: ' + named.join(', ') });
  }
  const counts = new Map();
  for (const place of places) counts.set(place, (counts.get(place) ?? 0) + 1);
  const ordered = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a));
  return { places: ordered.slice(0, OFFER_PLACES_MAX), how: ordered.length ? 'hotels' : 'none', hotel_refs: refs,
    unsure: unsure.length ? unsure : null, evidence };
}

// The places the tool would send for the newest offer posts still in date, without sending anything.
export function offerPlacesReport(db, { limit = 30, today = null } = {}) {
  if (!hasTable(db, 'offer_posts')) return [];
  const day = today ?? new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
  const rows = db.prepare(`SELECT p.*,g.name AS group_name FROM offer_posts p JOIN groups g ON g.id=p.group_id
    WHERE p.ai_label='offer_post' AND p.state IN ('published','ready','incomplete')
      AND COALESCE(p.booking_to, date(p.sent_at,'+30 days'))>=? ORDER BY p.sent_at DESC,p.id DESC LIMIT ?`).all(day, Math.min(limit, 200));
  return rows.map(post => ({ id: post.id, external_id: 'zlpost:' + post.post_key.slice(0, 24), group: post.group_name, sent_at: post.sent_at,
    hotel_hints: hotelHints(post).map(hint => hint.name), ...offerPlaces(db, post) }));
}
