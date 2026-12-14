// Pure data logic. Every synced item is a record: {id, type, updatedAt, deleted?, ...}.
export const CATEGORIES = ['Food', 'Groceries', 'Transport', 'Housing', 'Bills', 'Health', 'Shopping', 'Entertainment', 'Travel', 'Other',
  'Utility', 'Restaurant', 'School', 'Subscription', 'Car'];

const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isCents = n => Number.isSafeInteger(n) && n > 0;

export function validRecord(r) {
  if (!r || typeof r.id !== 'string' || !Number.isFinite(r.updatedAt)) return false;
  if (r.deleted) return true;
  if (r.type === 'expense') return isCents(r.cents) && isDate(r.date) && CATEGORIES.includes(r.category) && typeof r.note === 'string' && ['undefined', 'string'].includes(typeof r.sub);
  if (r.type === 'budget') return isCents(r.cents) && CATEGORIES.includes(r.category);
  if (r.type === 'currency') return /^[A-Z]{3}$/.test(r.value);
  return false;
}

export function parseData(text) {
  const data = JSON.parse(text);
  if (data?.version !== 1 || !Array.isArray(data.records) || !data.records.every(validRecord)) {
    throw new Error('The expense data file is damaged or from a newer app version. It was not changed.');
  }
  return Object.fromEntries(data.records.map(r => [r.id, r]));
}

export function serialize(records) {
  const sorted = Object.values(records).sort((a, b) => (a.id < b.id ? -1 : 1));
  return JSON.stringify({ version: 1, records: sorted }, null, 1);
}

// Newest edit wins per record; ties resolve the same way on every device.
export function merge(a, b) {
  const out = { ...a };
  for (const [id, r] of Object.entries(b)) {
    const old = out[id];
    if (!old || r.updatedAt > old.updatedAt ||
      (r.updatedAt === old.updatedAt && JSON.stringify(r) > JSON.stringify(old))) out[id] = r;
  }
  return out;
}

export function put(records, record, now = Date.now()) {
  const updatedAt = Math.max(now, (records[record.id]?.updatedAt ?? 0) + 1);
  return { ...records, [record.id]: { ...record, updatedAt } };
}

// Returns integer cents, or null when the text is not a clear positive amount.
export function parseAmount(text) {
  let s = text.trim();
  if (/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d{1,2})?$/.test(s)) s = s.replaceAll(',', '');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  else if (/^\d{1,3},\d{3}$/.test(s)) s = s.replace(',', '');
  if (!/^(\d+\.?\d{0,2}|\.\d{1,2})$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return isCents(cents) && cents <= 1e13 ? cents : null;
}

export function toCsv(expenses, currency) {
  const cell = v => {
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheets treating notes as formulas
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const rows = expenses.map(e => [e.date, e.category, e.sub ?? '', (e.cents / 100).toFixed(2), currency, e.note]);
  return [['Date', 'Category', 'Subcategory', 'Amount', 'Currency', 'Note'], ...rows].map(r => r.map(cell).join(',')).join('\r\n');
}
