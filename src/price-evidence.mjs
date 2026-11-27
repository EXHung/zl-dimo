import { fold } from './runtime.mjs';

const exactMoney = /(?<![\p{L}\p{N}.,])(?:(\d+)\s*tr\s*(\d{1,3})(?![\p{L}\p{N}])|(\d+(?:[.,]\d+)*)(?:\s*(trieu|tr|nghin|ngan|k|vnd|d|₫|usd|eur|thb)(?!\p{L}))?)/giu;

export function evidencedPrices(text) {
  const amounts = new Set();
  const normalized = fold(text.normalize('NFKC'));
  for (const match of normalized.matchAll(exactMoney)) {
    const [, millions, fractional, numeric, scale] = match;
    if (millions) {
      amounts.add(Number(millions) * 1_000_000 + Number(fractional) * 10 ** (6 - fractional.length));
      continue;
    }
    if (!scale && (/^[/-]/.test(normalized.slice(match.index + match[0].length)) ||
      /[\d/]/.test(normalized[match.index - 1] ?? ''))) continue;
    const abbreviated = ['trieu','tr','nghin','ngan','k'].includes(scale);
    const grouped = /^\d{1,3}(?:[.,]\d{3})+$/.test(numeric);
    const shortScale = scale === 'trieu' || scale === 'tr';
    const value = grouped && !shortScale ? Number(numeric.replace(/[.,]/g, ''))
      : Number(numeric.replace(',', '.'));
    const amount = value * (abbreviated ? shortScale ? 1_000_000 : 1_000 : 1);
    if (Number.isFinite(amount) && (scale || grouped || value >= 10_000) && Number.isSafeInteger(Math.round(amount))) {
      amounts.add(Math.round(amount));
    }
  }
  return amounts;
}

const promotionLanguage = /\b(khuyen mai|khuyen mai gia|uu dai|giam gia|gia giam|gia hot|kich cau|flash sale|early bird|last minute|special offer|hot deal|promo|promotion)\b/;
const lodgingLanguage = /\b(khach san|luu tru|phong|dem|hang phong|hotel|resort|villa|bungalow|deluxe|superior|suite|room|night|stay)\b/;
const eventLanguage = /\b(gala dinner|goi tiec|set menu|sanh tiec)\b/;
const roomDiscount = /\b(?:giam|discount)\s+(\d{1,3}(?:[.,]\d{1,2})?)\s*%[ \t]*(?:gia[ \t]+)?(?:phong|luu tru|room|stay)\b|\b(\d{1,3}(?:[.,]\d{1,2})?)\s*%[ \t]+off[ \t]+(?:the[ \t]+)?(?:room|stay)\b/gu;
const words = value => fold(value.normalize('NFKC')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function matchesGroupProperty(name, property) {
  return typeof name === 'string' && typeof property?.name === 'string' &&
    !!words(name) && [property.name, ...(Array.isArray(property.aliases) ? property.aliases : [])]
      .some(alias => typeof alias === 'string' && words(alias) === words(name));
}

export function priceEvidenceIssue(fields, previous, sources, groupProperty) {
  const evidence = sources.filter(source => !source.unverified_image);
  const excerpts = evidence.map(source => source.excerpt).join('\n');
  const normalized = words(excerpts);
  const discount = fields.conditions?.discount_percent;
  const knownDiscount = previous?.conditions?.discount_percent;
  const observedDiscount = discount != null && [...fold(excerpts.normalize('NFKC')).matchAll(roomDiscount)]
    .some(match => Number((match[1] ?? match[2]).replace(',', '.')) === discount);
  if (discount != null && discount !== knownDiscount && !observedDiscount) return 'room_discount_not_evidenced';
  if (!previous) {
    if (fields.kind !== 'promotion' || (!promotionLanguage.test(normalized) && !observedDiscount)) {
      return 'promotional_rate_not_evidenced';
    }
    const sourceNamesProperty = fields.property && words(fields.property) &&
      (' ' + normalized + ' ').includes(' ' + words(fields.property) + ' ');
    const mappedProperty = matchesGroupProperty(fields.property, groupProperty);
    if ((!sourceNamesProperty && !mappedProperty) || !lodgingLanguage.test(normalized)) {
      return 'hotel_identity_not_evidenced';
    }
    if (!observedDiscount && !fields.rates.some(rate => rate.price !== null && rate.currency && rate.unit)) {
      return 'promotional_price_or_unit_missing';
    }
  }
  const fragments = /\n|[.!?](?=\s|$)|;/u;
  const isRoomPrice = text => lodgingLanguage.test(text) && !eventLanguage.test(text);
  const observed = new Set(evidence.flatMap(source => source.excerpt.split(fragments).flatMap(part => {
    const quote = words(part);
    const amounts = evidencedPrices(part);
    if (!quote || !amounts.size) return [];
    if (isRoomPrice(quote)) return [...amounts];
    const original = source.attachment_id ? '' : (source.message?.body ?? '');
    const context = original.split(fragments).map(words).filter(sentence =>
      (' ' + sentence + ' ').includes(' ' + quote + ' '));
    return context.length === 1 && isRoomPrice(context[0]) ? [...amounts] : [];
  })));
  for (const rate of fields.rates) {
    if (rate.price === null) continue;
    const known = previous?.rates?.some(old => old.price === rate.price && old.room === rate.room &&
      old.unit === rate.unit && old.currency === rate.currency);
    if (!known && !observed.has(rate.price)) return 'price_not_evidenced';
  }
  return null;
}
