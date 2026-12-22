// Test helper: ties a synthetic offer post to a hotel, so the push treats the hotel as having something to show on DIMO.
// A new hotel with no approved rate sheet, contract or offer stays local (see collectPushData).
let next = 0;

export function withOffer(db, propertyId) {
  const at = '2026-12-17T00:00:00.000Z';
  const key = 'test-offer-' + propertyId + '-' + (++next);
  const fk = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.prepare(`INSERT INTO offer_posts(group_id,post_key,first_message_id,sent_at,selection,text_verbatim,content_sha256,state,ai_label,
      ai_confidence,hotel_hints,created_at,updated_at) VALUES ('test-group',?,1,?,'{}','ưu đãi thử',?,'stopped','offer',0.9,?,?,?)`)
      .run(key, at, key, JSON.stringify([{ property_id: propertyId }]), at, at);
  } finally {
    if (fk) db.exec('PRAGMA foreign_keys=ON');
  }
  return propertyId;
}
