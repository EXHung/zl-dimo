import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore, setSetting } from '../src/database.mjs';
import { canonicalPlace, offerPlaces, placesInText, savePlaceLookup } from '../src/offer-places.mjs';
import { paths } from '../src/runtime.mjs';

// Everything here is synthetic: invented hotels, texts and ids.
function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'dimo-places-'));
  const db = openStore(paths('mock', root));
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  return db;
}

test('the destination a post names is kept, one spelling per place, most mentioned first', () => {
  assert.deepEqual(placesInText('Combo Đà Lạt 3N2Đ, bay từ Hà Nội'), ['Đà Lạt']);
  assert.deepEqual(placesInText('Resort tại Bãi Trường, Phú Quốc'), ['Phú Quốc']);
  assert.deepEqual(placesInText('SAPA 3N2Đ\nKhách sạn Sa Pa\nsapa view núi\nMũi Né 2 đêm'), ['Sa Pa', 'Mũi Né']);
  assert.deepEqual(placesInText('𝐌𝐄𝐋𝐈𝐀́ 𝐕𝐈𝐍𝐏𝐄𝐀𝐑𝐋 𝐇𝐔𝐄̂́'), ['Huế']);
  assert.deepEqual(placesInText('Da Nang - Hoi An'), ['Đà Nẵng', 'Hội An']);
  assert.equal(canonicalPlace('sapa'), 'Sa Pa');
  assert.equal(canonicalPlace('TP HCM'), 'Hồ Chí Minh');
  assert.equal(canonicalPlace('Lâm Đồng'), null);
});

test('departure cities, office addresses, airlines and look-alike words are not destinations', () => {
  assert.deepEqual(placesInText('🌴 HÀ NỘI – BANGKOK – PATTAYA – HÀ NỘI\n🏡 VPGD: Số 7, Ngõ 1 Phố Mẫu, Hà Nội'), ['Bangkok', 'Pattaya']);
  assert.deepEqual(placesInText('Seoul 5N4D\n✈ Hàng không Sun Phuquoc Airways\n📍 21 Đường Mẫu, Quận Mẫu, Hà Nội'), ['Seoul']);
  // "làng cổ" is not Lăng Cô, "mang đến" is not Măng Đen, "hoa huệ" is not Huế.
  assert.deepEqual(placesInText('Ngôi làng cổ tích, mang đến hoa huệ'), []);
  assert.deepEqual(placesInText('Lăng Cô 2 đêm'), ['Lăng Cô']);
  // Every city listed after "khởi hành", after "từ", and the same city on a schedule line of that post.
  assert.deepEqual(placesInText('Tour Istanbul 8 ngày\nKhởi hành từ Hà Nội & TP.HCM.\n▪️ 29/12 – TP.HCM | 8 ngày\n▪️ 30/12 – Hà Nội | 8 ngày'),
    ['Istanbul']);
  assert.deepEqual(placesInText('Tour Seoul\n📍 Khởi hành: HN & HCM'), ['Seoul']);
  assert.deepEqual(placesInText('Paris 10 ngày (01/02 từ Hà Nội, 02/02 từ TP.HCM)'), ['Paris']);
  assert.deepEqual(placesInText('✈️ Bay thẳng mẫu Airlines từ TP.HCM\nTRÙNG KHÁNH 6N5Đ'), ['Trùng Khánh']);
  assert.deepEqual(placesInText('UPDATE LỊCH KHỞI HÀNH HOA ĐÔNG - BẮC KINH'), ['Bắc Kinh'], 'a schedule is not a departure');
  // A flight route starts at its first leg.
  assert.deepEqual(placesInText('Khai trương đường bay mới HÀ NỘI/ TP.HCM - TRÙNG KHÁNH'), ['Trùng Khánh']);
  assert.deepEqual(placesInText('✈ Bay thẳng Hà Nội – Thượng Hải\nThượng Hải – Ô Trấn 6N5Đ'), ['Thượng Hải']);
  assert.deepEqual(placesInText('Bay Thượng Hải khứ hồi'), ['Thượng Hải'], 'a single destination after "bay" stays');
  // A hotel named after a city abroad, and Trùng Khánh next to Cao Bằng.
  assert.deepEqual(placesInText('MẪU x PARIS DELI HOTEL ĐÀ NẴNG'), ['Đà Nẵng']);
  assert.deepEqual(placesInText('Thác Bản Giốc, Trùng Khánh, Cao Bằng 2N1Đ'), ['Cao Bằng']);
  assert.deepEqual(placesInText('Day cruise Hang Sửng Sốt – Đảo Ti Tốp\nVoucher Angsana Quan Lạn'), ['Hạ Long', 'Quan Lạn']);
  assert.deepEqual(placesInText('Ngạc nhiên sửng sốt với giá'), []);
});

test('without a destination in the text the hotel gives it: linked hotel first, then a saved web lookup', t => {
  const db = store(t);
  const at = new Date().toISOString();
  db.prepare('INSERT INTO properties(property_key,name,province_city,address,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('khach-san-mau-sa-pa--lao-cai', 'Khách sạn Mẫu Sa Pa', 'Lào Cai', null, at, at);
  db.prepare('INSERT INTO properties(property_key,name,province_city,address,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('doi-mau-resort--lao-cai', 'Đồi Mẫu Resort', 'Lào Cai', null, at, at);
  db.prepare('INSERT INTO properties(property_key,name,province_city,address,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('an-mau-hotel--lam-dong', 'Ẩn Mẫu Hotel', 'Lâm Đồng', null, at, at);
  for (const [ref, id] of [['prop:khach-san-mau-sa-pa--lao-cai', 'h_1'], ['prop:doi-mau-resort--lao-cai', 'h_2'], ['prop:an-mau-hotel--lam-dong', 'h_hidden']]) {
    db.prepare("INSERT INTO dimo_item_results(ref,kind,result,dimo_id,updated_at) VALUES (?,'hotel','LINKED',?,?)").run(ref, id, at);
  }
  // DIMO lists h_1 and h_2; h_hidden is no longer listed, so nothing goes to it.
  setSetting(db, 'dimo_hotel_names', { h_1: 'Khách sạn Mẫu Sa Pa', h_2: 'Đồi Mẫu Resort' });
  const post = hints => ({ id: 1, text_verbatim: 'Giá phòng cuối tuần 1.500k', hotel_hints: JSON.stringify(hints) });

  const linked = offerPlaces(db, post([{ name: 'Khách sạn Mẫu Sa Pa', confidence: 0.9 }]));
  assert.deepEqual([linked.places, linked.how, linked.evidence[0].how], [['Sa Pa'], 'hotels', 'linked_hotel']);

  // A linked hotel whose name carries no place needs a lookup; until then it is reported, not guessed.
  assert.deepEqual(offerPlaces(db, post([{ name: 'Đồi Mẫu Resort', confidence: 0.9 }])).unsure,
    [{ hotel: 'Đồi Mẫu Resort', why: 'LINKED_HOTEL_HAS_NO_PLACE_IN_NAME_OR_ADDRESS' }]);
  assert.throws(() => savePlaceLookup(db, { hotel: 'Đồi Mẫu Resort', place: 'Sa Pa' }), /PLACE_LOOKUP_SOURCES_REQUIRED/u);
  assert.throws(() => savePlaceLookup(db, { hotel: 'Đồi Mẫu Resort', place: 'TP. Lào Cai', sources: ['x'] }), /PLACE_NAME_INVALID/u);
  savePlaceLookup(db, { hotel: 'Đồi Mẫu Resort', place: 'sapa', sources: ['https://example.test/doi-mau (12 Đường Mẫu, Sa Pa)'],
    ref: 'prop:doi-mau-resort--lao-cai' });
  const looked = offerPlaces(db, post([{ name: 'doi mau resort', confidence: 0.9 }]));
  assert.deepEqual([looked.places, looked.hotel_refs, looked.evidence[0].how], [['Sa Pa'], ['prop:doi-mau-resort--lao-cai'], 'web_lookup']);

  // A lookup tied to a hotel DIMO no longer lists keeps its place but adds no ref.
  savePlaceLookup(db, { hotel: 'Ẩn Mẫu Hotel', place: 'Đà Lạt', sources: ['https://example.test/an-mau'], ref: 'prop:an-mau-hotel--lam-dong' });
  assert.deepEqual(offerPlaces(db, post([{ name: 'Ẩn Mẫu Hotel', confidence: 0.9 }])).hotel_refs, []);

  // Two hotels of that name in two places: no place, and the reason is kept.
  savePlaceLookup(db, { hotel: 'Song Mẫu Hotel', unsure: 'Hai khách sạn cùng tên ở Đà Lạt và Nha Trang' });
  const twin = offerPlaces(db, post([{ name: 'Song Mẫu Hotel', confidence: 0.9 }]));
  assert.deepEqual([twin.places, twin.unsure[0].why], [[], 'Hai khách sạn cùng tên ở Đà Lạt và Nha Trang']);

  // The text wins over the hotels, and a tour naming only countries is reported, not guessed.
  assert.deepEqual(offerPlaces(db, { id: 2, text_verbatim: 'Combo Nha Trang', hotel_hints: JSON.stringify([{ name: 'Khách sạn Mẫu Sa Pa' }]) }).places,
    ['Nha Trang']);
  assert.deepEqual(offerPlaces(db, { id: 3, text_verbatim: 'Tour Đông Tây Mỹ 10N9D', hotel_hints: '[]' }).unsure,
    [{ hotel: null, why: 'COUNTRY_ONLY: Mỹ' }]);
});
