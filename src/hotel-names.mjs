// Compares hotel names without accents, so the tool does not create "Bliss Tam Coc Resort" on DIMO when DIMO already
// lists "Bliss Tam Cốc Resort Ninh Bình". A match is only a question for the operator, never an automatic link.
import { parse, fold } from './runtime.mjs';
import { setting, setSetting } from './database.mjs';
import { hasTable } from './properties.mjs';

const generic = new Set(['hotel', 'hotels', 'resort', 'resorts', 'spa', 'the', 'and', 'villa', 'villas', 'homestay']);

export const plainName = name => fold(String(name ?? '')).replace(/[^a-z0-9]+/gu, ' ').trim();
const coreWords = name => plainName(name).replace(/\bkhach san\b/gu, ' ').split(/\s+/u).filter(word => word && !generic.has(word));

// One letter added, dropped or changed ("bliss" / "blis"). Words with digits and short words must be the same.
function nearWord(a, b) {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4 || /\d/u.test(a + b) || Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return Math.max(a.length, b.length) - start - end <= 1;
}

// Place names a hotel name often carries ("Len Hotel Da Lat"). The hotel list adds its provinces and address parts.
const knownPlaces = ['da lat', 'ha long', 'sapa', 'sa pa', 'tam coc', 'trang an', 'hoi an', 'nha trang', 'phu quoc', 'vung tau', 'quy nhon',
  'moc chau', 'ninh binh', 'da nang', 'hue', 'ha noi', 'hanoi', 'sai gon', 'saigon', 'ho chi minh', 'cat ba', 'pu luong', 'mui ne', 'phan thiet',
  'con dao', 'ha giang', 'cam ranh', 'lang co', 'phong nha', 'quang binh', 'cuc phuong', 'tuan chau', 'lam dong', 'lao cai', 'quang ninh'];
const placePrefix = /^(?:tinh|thanh pho|tp|quan|q|huyen|thi xa|thi tran|tt|phuong|p|xa)\s+/u;
const notPlace = new Set(['viet nam', 'vietnam']);

// Every place phrase (folded words) found in provinces and in the address parts after the street.
export function placeNames(hotels = []) {
  const places = new Set(knownPlaces);
  const add = text => {
    const plain = plainName(text).replace(placePrefix, '').trim();
    if (plain && !/\d/u.test(plain) && plain.split(' ').length <= 4 && !notPlace.has(plain)) places.add(plain);
  };
  for (const hotel of hotels) {
    if (hotel?.province_city) add(hotel.province_city);
    for (const part of String(hotel?.address ?? '').split(/[,;\-–]/u).slice(1)) add(part);
  }
  return places;
}

// Splits a name into its core words and the place phrases it names, longest place first. The first word is never a
// place: it is the brand ("Mường Thanh" is also a ward).
function splitPlaces(name, places) {
  const words = coreWords(name);
  const found = [];
  const core = [];
  for (let index = 0; index < words.length;) {
    let size = index ? 4 : 0;
    while (size > 0 && !(index + size <= words.length && places.has(words.slice(index, index + size).join(' ')))) size--;
    if (size) { found.push(words.slice(index, index + size).join(' ')); index += size; } else core.push(words[index++]);
  }
  return { core, found };
}

function wordDistance(left, right) {
  const [short, long] = [left, right].sort((a, b) => a.length - b.length);
  if (!short.length) return null;
  if (short.join('') === long.join('')) return 0;
  // One word each: the same word with one letter off ("bliss" / "blis"); a short word must be the same.
  if (short.length < 2) return long.length === 1 && nearWord(short[0], long[0]) ? 0 : null;
  const rest = [...long];
  for (const word of short) {
    let index = rest.indexOf(word);
    if (index < 0) index = rest.findIndex(other => nearWord(word, other));
    if (index < 0) return null;
    rest.splice(index, 1);
  }
  return rest.length;
}

// How many words one name has that the other does not, or null when the names are not alike. Place names count for
// nothing, so "Len Hotel" and "Len Hotel Da Lat" are alike; two names that each name a different place stay apart.
export function nameDistance(left, right, places = placeNames()) {
  const a = splitPlaces(left, places);
  const b = splitPlaces(right, places);
  const onlyA = a.found.some(place => !b.found.includes(place));
  const onlyB = b.found.some(place => !a.found.includes(place));
  // Each names a place the other does not: one chain in two places.
  if (onlyA && onlyB) return null;
  if (!a.core.length || !b.core.length) return wordDistance(coreWords(left), coreWords(right));
  const distance = wordDistance(a.core, b.core);
  // A name that adds a place must otherwise be the same: "Mường Thanh Luxury Ninh Bình" is not "Mường Thanh Luxury Sông Hàn".
  return (onlyA || onlyB) && distance ? null : distance;
}

// The house number and street, the part before the first comma: "117 Thùy Vân, Phường 2" -> "117 thuy van".
export function streetAddress(address) {
  const street = plainName(String(address ?? '').split(/[,;]/u)[0]).replace(/^(?:so|so nha)\s+/u, '');
  return /\d/u.test(street) && /[a-z]{2}/u.test(street) ? street : null;
}

// The DIMO hotels with a name alike, or at the same street address, closest first. `skip` holds the ids ruled out.
// The province is not compared: DIMO lists the same hotel under the old and the merged province.
export function similarHotels(name, hotels, { skip = [], limit = 5, address = null, places = placeNames(hotels) } = {}) {
  const ruledOut = new Set(skip.map(String));
  const street = streetAddress(address);
  return hotels.map(hotel => {
    const distance = nameDistance(name, hotel?.name, places);
    const sameStreet = street !== null && streetAddress(hotel?.address) === street;
    return { id: String(hotel?.hotel_id ?? hotel?.id ?? ''), name: String(hotel?.name ?? ''), province: hotel?.province_city ?? null,
      ...(sameStreet ? { same_address: true } : {}), distance: distance ?? (sameStreet ? 99 : null) };
  })
    .filter(hotel => hotel.id && !ruledOut.has(hotel.id) && hotel.distance !== null)
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name, 'vi')).slice(0, limit)
    .map(({ distance: _distance, ...hotel }) => hotel);
}

// ---- What the store remembers ----
// names: the DIMO name of each hotel id last listed; holds: hotels kept out of the push and the CSV until the operator
// answers; choices: the answers ({ same: id } or { separate: [ids] }); checked: created hotels already found unique,
// with the rules version they were checked under, so a rule change looks at them once more.
const keys = { names: 'dimo_hotel_names', provinces: 'dimo_hotel_provinces', holds: 'dimo_hotel_holds', choices: 'dimo_hotel_choices', checked: 'dimo_hotel_names_checked' };
const RULES = 2;
const checkedMark = hotel => RULES + ':' + hotel.name;
const load = (db, key) => setting(db, keys[key], {}) ?? {};

export function rememberDimoNames(db, hotels) {
  const names = {};
  const provinces = {};
  for (const hotel of hotels) {
    const id = hotel?.hotel_id ?? hotel?.id;
    if (id === undefined || id === null || typeof hotel.name !== 'string' || !hotel.name.trim()) continue;
    names[String(id)] = hotel.name.trim();
    if (typeof hotel.province_city === 'string' && hotel.province_city.trim()) provinces[String(id)] = hotel.province_city.trim();
  }
  if (Object.keys(names).length) { setSetting(db, keys.names, names); setSetting(db, keys.provinces, provinces); }
}

// The name and province DIMO lists for a hotel id, as the last hotel list gave them.
export function dimoHotelListing(db, id) {
  const name = load(db, 'names')[String(id)];
  return name ? { name, province_city: load(db, 'provinces')[String(id)] ?? null } : null;
}

export function dimoHotelName(db, id) {
  const known = load(db, 'names')[String(id)];
  if (known) return known;
  if (!hasTable(db, 'dimo_pending_cache')) return null;
  for (const row of db.prepare("SELECT payload FROM dimo_pending_cache WHERE kind='hotel'").all()) {
    const entry = parse(row.payload);
    const hotel = [entry?.dimo, ...(entry?.candidates ?? [])].find(item => String(item?.hotel_id) === String(id));
    if (hotel?.name) return hotel.name;
  }
  return null;
}

export const dimoHotelHold = (db, ref) => load(db, 'holds')[ref] ?? null;
export const dimoHotelHolds = db => Object.entries(load(db, 'holds')).map(([ref, hold]) => ({ ref, ...hold }));
export const chosenDimoHotel = (db, ref) => load(db, 'choices')[ref]?.same ?? null;

// Looks at the hotels this push would create, and once at each hotel an earlier push created. Returns the refs to hold.
// `list` fetches the DIMO hotel list and runs only when there is a hotel to look at.
export async function holdSimilarHotels(db, hotels, list) {
  const answers = hasTable(db, 'dimo_item_results')
    ? new Map(db.prepare("SELECT ref,result,dimo_id FROM dimo_item_results WHERE kind='hotel'").all().map(row => [row.ref, row])) : new Map();
  const choices = load(db, 'choices');
  const checked = load(db, 'checked');
  const before = load(db, 'holds');
  const look = hotels.filter(hotel => {
    if (choices[hotel.ref]?.same) return false;
    const answer = answers.get(hotel.ref);
    return !answer || before[hotel.ref] || (answer.result === 'CREATED' && answer.dimo_id && checked[hotel.ref] !== checkedMark(hotel));
  });
  // A hotel the operator matched to a DIMO id is sent under DIMO's latest name, so the list is read for it too.
  const chosen = hotels.filter(hotel => choices[hotel.ref]?.same);
  if (!look.length && !chosen.length) { setSetting(db, keys.holds, {}); return new Set(); }
  const listed = await list();
  rememberDimoNames(db, listed);
  const listedIds = new Set(listed.map(item => String(item?.hotel_id ?? item?.id)));
  for (const hotel of chosen) {
    if (listedIds.has(choices[hotel.ref].same)) continue;
    // The chosen hotel is no longer listed (hidden): ask again rather than send to it.
    delete choices[hotel.ref];
    look.push(hotel);
  }
  setSetting(db, keys.choices, choices);
  const holds = {};
  const places = placeNames([...listed, ...look]);
  for (const hotel of look) {
    const created = answers.get(hotel.ref)?.dimo_id ?? null;
    // The same name is held too: DIMO's own check skips a hotel listed under another province.
    const similar = similarHotels(hotel.name, listed, { skip: [created ?? '', ...(choices[hotel.ref]?.separate ?? [])],
      address: hotel.address ?? null, places });
    if (similar.length) holds[hotel.ref] = { name: hotel.name, dimo_id: created === null ? null : String(created), similar,
      // False once DIMO has hidden the hotel this tool created: the remaining one can then be picked.
      dimo_listed: created !== null && listed.some(item => String(item?.hotel_id ?? item?.id) === String(created)) };
    else if (created !== null) checked[hotel.ref] = checkedMark(hotel);
  }
  setSetting(db, keys.holds, holds);
  setSetting(db, keys.checked, checked);
  return new Set(Object.keys(holds));
}

// DIMO hid a duplicate and kept another id: every later push links this hotel to the kept one. The kept id must be listed.
export function moveToKeptHotel(db, { ref, hotelId, listed }) {
  if (!listed.some(item => String(item?.hotel_id ?? item?.id) === String(hotelId))) throw new Error('DIMO_HOTEL_NOT_LISTED');
  const choices = load(db, 'choices');
  const holds = load(db, 'holds');
  choices[ref] = { same: String(hotelId) };
  delete holds[ref];
  setSetting(db, keys.choices, choices);
  setSetting(db, keys.holds, holds);
  return { ref, same: String(hotelId) };
}

// The operator's answer for a held hotel: one of the DIMO hotels shown, or a different hotel from all of them.
export function answerHotelHold(db, { ref, hotelId = null }) {
  const holds = load(db, 'holds');
  const hold = holds[ref];
  if (!hold) throw new Error('HOTEL_HOLD_NOT_FOUND');
  const choices = load(db, 'choices');
  if (hotelId !== null) {
    if (!hold.similar.some(hotel => hotel.id === String(hotelId))) throw new Error('HOTEL_HOLD_NOT_FOUND');
    // The hotel exists twice on DIMO already; only DIMO can merge the two.
    if (hold.dimo_listed) throw new Error('HOTEL_NEEDS_DIMO_MERGE');
    choices[ref] = { same: String(hotelId) };
  } else choices[ref] = { separate: [...new Set([...(choices[ref]?.separate ?? []), ...hold.similar.map(hotel => hotel.id)])] };
  delete holds[ref];
  setSetting(db, keys.choices, choices);
  setSetting(db, keys.holds, holds);
  return { ref, ...choices[ref] };
}
