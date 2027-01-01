// A standalone tracking/booking code or long transaction number identifies a
// specific record. Prefixes and semantic neighbors can refer to another order.
// Leave amounts, dates and natural-language questions to normal hybrid search.
export function referenceQuery(query) {
  const q = String(query ?? '').trim();
  if (/^\d{8,32}$/.test(q)) return q;
  if (/^(?:rs|inr|rupees)\d+$/i.test(q)) return null;
  return /^(?=[a-z0-9]{5,64}$)(?=.*[a-z])(?=.*\d{3})[a-z0-9]+\d$/i.test(q) ? q : null;
}
