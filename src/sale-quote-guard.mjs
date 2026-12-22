// Last check for the local Sale adapter, before showing a subtotal or composing
// a quote. Rules come from the selected contract. No hotel IDs or default fees.
// Kept self-contained for the offline HTML preview.
export function screenSaleQuote({ stay, room, quote, rules = {}, offer = {} }) {
  const { qty, adults, kids, from, to } = stay;
  const invalid = reason => ({ invalid: reason, notes: [reason], fees: [], subtotal: null, total: null });
  const notes = new Set([...(quote.warns ?? []), ...(rules.review ?? []), ...(offer.review ?? [])]);
  const date = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) &&
    Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0, 10) === x;
  if (!date(from) || !date(to) || to <= from) return invalid('Kiểm tra ngày nhận và trả phòng.');
  if (!Number.isSafeInteger(qty) || qty < 1 || !Number.isSafeInteger(adults) || adults < qty ||
      !Array.isArray(kids) || kids.some(age => !Number.isInteger(age) || age < 0 || age > (rules.maxChildAge ?? 11))) {
    return invalid('Kiểm tra số phòng, số người lớn và tuổi từng trẻ.');
  }
  if (rules.noArrival?.includes(from)) return invalid('Khách sạn không nhận khách vào ngày này. Đổi ngày đến.');
  if (rules.noDeparture?.includes(to)) return invalid('Khách sạn không cho trả phòng vào ngày này. Đổi ngày trả.');
  // Only use bounds explicitly mapped for this offer. A payment, cancellation
  // or group-dinner threshold must not select a different room rate.
  if ((offer.minRooms != null && (!Number.isSafeInteger(offer.minRooms) || offer.minRooms < 1 || qty < offer.minRooms)) ||
      (offer.maxRooms != null && (!Number.isSafeInteger(offer.maxRooms) || qty > offer.maxRooms))) {
    return invalid('Số phòng nằm ngoài phạm vi của giá đã chọn.');
  }
  for (const terms of [rules,offer]) {
    if (terms.closedNights?.some(d=>!date(d) || (from<=d && d<to))) return invalid('Kiểm tra đêm đóng phòng trong kỳ lưu trú.');
    if (terms.uncertainAges?.some(age=>kids.includes(age))) notes.add('Xác nhận mức phụ thu tại tuổi giao giữa hai nhóm.');
    if (terms.markets || terms.excludedMarkets) {
      if (typeof stay.market !== 'string' || !stay.market.trim() ||
          (terms.markets != null && !Array.isArray(terms.markets)) ||
          (terms.excludedMarkets != null && !Array.isArray(terms.excludedMarkets))) return invalid('Cần xác nhận thị trường áp dụng cho khách.');
      if ((terms.markets && !terms.markets.includes(stay.market)) || terms.excludedMarkets?.includes(stay.market)) {
        return invalid('Giá này không áp dụng cho thị trường của khách.');
      }
    }
  }
  if (offer.mealBooking != null && (typeof offer.mealBooking !== 'boolean' || stay.mealBooking !== offer.mealBooking)) {
    return invalid('Kiểm tra lựa chọn đặt bữa riêng của đoàn.');
  }
  if (offer.mealBooking && quote.mealCostVerified !== true) notes.add('Xác nhận mức ăn tối thiểu và tiền bữa riêng của đoàn.');
  if (offer.packageOnly && stay.packaged !== true) return invalid('Giá chỉ áp dụng khi bán kèm dịch vụ khác.');
  if (room.stock != null && qty > room.stock) return invalid('Số phòng vượt quỹ của hạng này. Giảm số phòng hoặc chia hạng.');
  const max = room.maxGuests ?? rules.maxGuests;
  if (max != null && adults + kids.length > qty * max) return invalid('Vượt tổng số khách tối đa của hạng phòng.');
  if (room.noExtraBed && stay.bedding === 'bed' && kids.some(age => age >= (room.bedFrom ?? 0))) {
    return invalid('Hạng này không kê giường phụ. Chọn cách ngủ hoặc hạng khác.');
  }
  const allowed = room.allowed ?? rules.allowed;
  if (allowed != null) {
    // A single room must satisfy one whole alternative. For mixed allocations,
    // keep the largest child capacity attainable for each adult count.
    if (!Array.isArray(allowed) || !allowed.length || !allowed.every(x => /^[1-9]\d?A\d{1,2}C$/.test(x))) {
      return invalid('Chưa xác định được cấu hình khách của hạng phòng.');
    }
    const caps = allowed.map(x => x.match(/\d+/g).map(Number));
    if (adults > qty * Math.max(...caps.map(x => x[0])) || kids.length > qty * Math.max(...caps.map(x => x[1]))) {
      return invalid('Vượt sức chứa. Đổi hạng hoặc thêm phòng.');
    }
    let states = new Map([[0, 0]]);
    for (let i = 0; i < qty; i++) {
      const next = new Map();
      for (const [a, c] of states) for (const [ma, mc] of caps) {
        const used = Math.min(adults, a + ma);
        next.set(used, Math.max(next.get(used) ?? 0, c + mc));
      }
      states = next;
    }
    if ((states.get(adults) ?? -1) < kids.length) return invalid('Số người lớn và trẻ em không phù hợp với cấu hình phòng.');
    if (qty > 1 && kids.length) notes.add('Xác nhận cách xếp người lớn và trẻ em từng phòng.');
  }
  if (room.maxOlderChildren != null && kids.filter(age => age >= room.olderFrom).length > qty * room.maxOlderChildren) {
    return invalid('Vượt số trẻ trong nhóm tuổi được ở cùng phòng.');
  }
  if (rules.maxBeds != null && room.adults != null &&
      Math.max(0, adults - room.adults * qty) + (stay.bedding === 'bed' ? kids.filter(age => age >= rules.bedFrom).length : 0) > qty * rules.maxBeds) {
    return invalid('Vượt số giường phụ cho phép. Đổi hạng hoặc thêm phòng.');
  }
  const count = (Date.parse(to) - Date.parse(from)) / 86400000;
  const dates = new Set();
  let base = 0;
  for (const n of quote.priced) {
    if (n.hit?.effective_state === 'BLOCKED') return invalid('Giá của một đêm đang chờ xác minh.');
    if (['WEEKDAY','WEEKEND'].includes(n.hit?.day_applicability)) {
      const dow = ['SUN','MON','TUE','WED','THU','FRI','SAT'][new Date(n.date).getUTCDay()];
      if (typeof n.hit.days_of_week !== 'string' || !n.hit.days_of_week.split(',').includes(dow)) {
        return invalid('Chưa xác nhận giá áp dụng đúng thứ trong tuần.');
      }
    }
    if (!date(n.date) || n.date < from || n.date >= to || dates.has(n.date) ||
        !Number.isSafeInteger(n.hit?.price) || n.hit.price <= 0) return invalid('Đêm ở trùng, sai kỳ hoặc chưa có đơn giá hợp lệ.');
    dates.add(n.date);
    base += n.hit.price * qty;
    const min = n.hit.period?.min ?? 1;
    if (count < min) return invalid('Kỳ này yêu cầu ở ít nhất ' + min + ' đêm.');
  }
  if (!dates.size || dates.size !== count || quote.missing?.length) notes.add('Chưa đủ giá cho từng đêm ở.');
  if (dates.size && (!Number.isSafeInteger(base) || base !== quote.roomTotal)) return invalid('Tiền phòng chưa khớp tổng từng đêm.');
  if (offer.booking) {
    const [start, end] = offer.booking;
    if (!date(start) || !date(end) || start > end) return invalid('Kiểm tra lại kỳ đặt của gói.');
    if (stay.bookedOn != null && (!date(stay.bookedOn) || stay.bookedOn < start || stay.bookedOn > end)) {
      return invalid('Ngày đặt ngoài thời gian áp dụng gói.');
    }
    if (!stay.bookedOn) notes.add('Xác nhận ngày đặt trong thời gian áp dụng gói.');
  }
  if (offer.newOnly && stay.newBooking === false) return invalid('Gói chỉ áp dụng cho đặt mới.');
  if (offer.exclusive && stay.combined === true) return invalid('Không cộng dồn gói này với ưu đãi khác.');
  if ((offer.newOnly && stay.newBooking !== true) || (offer.exclusive && stay.combined !== false)) {
    notes.add('Xác nhận đặt mới và không kết hợp ưu đãi khác.');
  }
  const fees = [];
  for (const f of quote.fees) {
    if (f.extra?.min > count) return invalid('Kỳ này yêu cầu ở ít nhất ' + f.extra.min + ' đêm.');
    if (f.extra?.confirm || f.unknown || !Number.isSafeInteger(f.value) || f.value < 0) {
      notes.add(f.extra?.confirm || (f.unknown ? 'Cần xác nhận ' + f.unknown + '.' : 'Cần xác nhận đơn giá phụ thu.'));
      continue;
    }
    if (f.dates?.some(d => !dates.has(d)) || (f.dates && new Set(f.dates).size !== f.dates.length)) {
      notes.add('Kiểm tra đêm áp dụng phụ thu.');
      continue;
    }
    fees.push(f);
  }
  const subtotal = dates.size ? fees.reduce((sum, f) => sum + f.value, base) : null;
  if (subtotal != null && !Number.isSafeInteger(subtotal)) return invalid('Kiểm tra số tiền và số lượng.');
  return { invalid: null, notes: [...notes], fees, subtotal, total: notes.size ? null : subtotal };
}
