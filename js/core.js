// Pure data logic. Every synced item is a record: {id, type, updatedAt, deleted?, ...}.
// Built-in categories; more can be added, and unused ones hidden, with category records.
export const CATEGORIES = ['Food', 'Groceries', 'Transport', 'Housing', 'Bills', 'Health', 'Shopping', 'Entertainment', 'Travel', 'Other',
  'Utility', 'Restaurant', 'School', 'Subscription', 'Car'];

const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isCents = n => Number.isSafeInteger(n) && n > 0;
const isName = s => typeof s === 'string' && s.trim() !== '' && s.length <= 100;

export function validRecord(r) {
  if (!r || typeof r.id !== 'string' || !Number.isFinite(r.updatedAt)) return false;
  if (r.deleted) return true;
  if (r.type === 'expense') return isCents(r.cents) && isDate(r.date) && isName(r.category) && typeof r.note === 'string' && ['undefined', 'string'].includes(typeof r.sub);
  if (r.type === 'budget') return isCents(r.cents) && isName(r.category);
  if (r.type === 'monthly') return isName(r.category) && typeof r.sub === 'string';
  if (r.type === 'category') return isName(r.name) && ['undefined', 'boolean'].includes(typeof r.hidden);
  if (r.type === 'sub') return isName(r.category) && isName(r.name);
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

/* ---------- categories and subcategories ---------- */
export const categoryId = name => `category:${name.toLowerCase()}`;
export const subId = (category, name) => `sub:${category.toLowerCase()}:${name.toLowerCase()}`;
const liveOf = (records, type) => Object.values(records).filter(r => r.type === type && !r.deleted);

// Every category to offer, by name: built-in and added ones unless hidden, plus any that have expenses.
export function categoryList(records) {
  const names = new Map(CATEGORIES.map(c => [c.toLowerCase(), c]));
  for (const r of liveOf(records, 'category')) {
    if (r.hidden) names.delete(r.name.toLowerCase());
    else names.set(r.name.toLowerCase(), r.name);
  }
  for (const e of liveOf(records, 'expense')) if (!names.has(e.category.toLowerCase())) names.set(e.category.toLowerCase(), e.category);
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

// A category's subcategories: added ones and ones used by expenses, with how often each is used.
export function subList(records, category) {
  const subs = new Map();
  const entry = name => {
    const key = name.toLowerCase();
    if (!subs.has(key)) subs.set(key, { name, count: 0, saved: false });
    return subs.get(key);
  };
  for (const r of liveOf(records, 'sub')) if (r.category === category) entry(r.name).saved = true;
  for (const e of liveOf(records, 'expense')) if (e.category === category && e.sub) entry(e.sub).count++;
  return [...subs.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Monthly items are expenses expected every month, identified by category and subcategory.
export const monthlyId = (category, sub = '') => `monthly:${category}:${sub.toLowerCase()}`;

// Renaming. Each returns the records to change so that every expense, budget, monthly item and saved
// subcategory under the old name moves to the new one. Names compare without case, as the lists do.
const same = (a, b) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
// Re-key a record: when its id changes the old one is deleted, so other devices drop it too.
const move = (old, next) => (old.id === next.id ? [next] : [{ id: old.id, type: old.type, deleted: true }, next]);
const strip = ({ updatedAt, ...r }) => r;

export function renameCategory(records, from, to) {
  const changes = [];
  for (const r of Object.values(records).filter(r => !r.deleted)) {
    if (r.type === 'expense' && same(r.category, from)) changes.push({ ...strip(r), category: to });
    else if (r.type === 'sub' && same(r.category, from)) changes.push(...move(r, { ...strip(r), id: subId(to, r.name), category: to }));
    else if (r.type === 'budget' && same(r.category, from)) changes.push(...move(r, { ...strip(r), id: `budget:${to}`, category: to }));
    else if (r.type === 'monthly' && same(r.category, from)) changes.push(...move(r, { ...strip(r), id: monthlyId(to, r.sub), category: to }));
  }
  // Hide the old name (built-in names can't be deleted), unless only its case changed.
  if (categoryId(from) !== categoryId(to)) changes.push({ id: categoryId(from), type: 'category', name: from, hidden: true });
  changes.push({ id: categoryId(to), type: 'category', name: to });
  return changes;
}

export function renameSub(records, category, from, to) {
  const changes = [];
  for (const r of Object.values(records).filter(r => !r.deleted && same(r.category, category))) {
    if (r.type === 'expense' && same(r.sub, from)) changes.push({ ...strip(r), sub: to });
    else if (r.type === 'sub' && same(r.name, from)) changes.push(...move(r, { ...strip(r), id: subId(category, to), name: to }));
    else if (r.type === 'monthly' && r.sub && same(r.sub, from)) changes.push(...move(r, { ...strip(r), id: monthlyId(r.category, to), sub: to }));
  }
  return changes;
}

// Items not yet recorded in the given month. Only the current month has any.
export function stillToAdd(records, month, currentMonth) {
  if (month !== currentMonth) return [];
  const live = Object.values(records).filter(r => !r.deleted);
  const done = new Set(live.filter(r => r.type === 'expense' && r.date.startsWith(month)).map(e => monthlyId(e.category, e.sub)));
  return live.filter(r => r.type === 'monthly' && !done.has(r.id))
    .sort((a, b) => a.category.localeCompare(b.category) || a.sub.localeCompare(b.sub));
}

// The expense list grouped by day. Days are ordered by the chosen sort; within a day,
// expenses are ordered by category, then subcategory, then largest amount first.
export const DAY_SORTS = { 'date-desc': 'Newest date first', 'date-asc': 'Oldest date first', 'amount-desc': 'Highest day total first', 'amount-asc': 'Lowest day total first', category: 'By category' };
export function groupDays(expenses, sort = 'date-desc') {
  if (sort === 'category') return groupCategories(expenses);
  const days = new Map();
  for (const e of expenses) {
    if (!days.has(e.date)) days.set(e.date, []);
    days.get(e.date).push(e);
  }
  const byCategory = (a, b) => a.category.localeCompare(b.category) || (a.sub ?? '').localeCompare(b.sub ?? '') || b.cents - a.cents;
  const list = [...days].map(([date, items]) => ({ date, cents: items.reduce((n, e) => n + e.cents, 0), items: items.sort(byCategory) }));
  const newest = (a, b) => b.date.localeCompare(a.date);
  const order = {
    'date-asc': (a, b) => a.date.localeCompare(b.date),
    'amount-desc': (a, b) => b.cents - a.cents || newest(a, b),
    'amount-asc': (a, b) => a.cents - b.cents || newest(a, b),
  }[sort] ?? newest;
  return list.sort(order);
}

// The expense list grouped by category, A to Z; within a category, by subcategory, then newest date first.
function groupCategories(expenses) {
  const cats = new Map();
  for (const e of expenses) {
    if (!cats.has(e.category)) cats.set(e.category, []);
    cats.get(e.category).push(e);
  }
  const bySub = (a, b) => (a.sub ?? '').localeCompare(b.sub ?? '') || b.date.localeCompare(a.date) || b.cents - a.cents;
  return [...cats].map(([category, items]) => ({ category, cents: items.reduce((n, e) => n + e.cents, 0), items: items.sort(bySub) }))
    .sort((a, b) => a.category.localeCompare(b.category));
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
// The Amount column filter: "50" (exactly), ">50", ">=50", "<20", "<=20" or "10-30" (inclusive).
// Returns a test for cents, null when the filter is empty, or false when it can't be read.
export function amountFilter(text) {
  const s = text.replace(/\s+/g, '');
  if (!s) return null;
  const range = s.match(/^([^-]+)-([^-]+)$/);
  if (range) {
    const [lo, hi] = [parseAmount(range[1]), parseAmount(range[2])];
    return lo !== null && hi !== null && lo <= hi && (c => c >= lo && c <= hi);
  }
  const [, op = '=', num] = s.match(/^(>=|<=|>|<|=)?(.*)$/);
  const n = parseAmount(num);
  if (n === null) return false;
  return { '=': c => c === n, '>': c => c > n, '>=': c => c >= n, '<': c => c < n, '<=': c => c <= n }[op];
}

export function parseAmount(text) {
  let s = text.trim();
  if (/^\d{1,3}(,\d{2,3})*,\d{3}(\.\d{1,2})?$/.test(s)) s = s.replaceAll(',', '');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  else if (/^\d{1,3},\d{3}$/.test(s)) s = s.replace(',', '');
  if (!/^(\d+\.?\d{0,2}|\.\d{1,2})$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return isCents(cents) && cents <= 1e13 ? cents : null;
}

function csv(rows) {
  const cell = v => {
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheets treating notes as formulas
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return rows.map(r => r.map(cell).join(',')).join('\r\n');
}

export function toCsv(expenses, currency) {
  const rows = expenses.map(e => [e.date, e.category, e.sub ?? '', (e.cents / 100).toFixed(2), currency, e.note]);
  return csv([['Date', 'Category', 'Subcategory', 'Amount', 'Currency', 'Note'], ...rows]);
}

// The dashboard as a table: a total row per category, then its subcategories.
export function breakdownCsv(cats, currency) {
  const total = cats.reduce((n, c) => n + c.cents, 0);
  const pct = cents => (cents / total * 100).toFixed(1);
  const rows = cats.flatMap(c => [
    [c.name, 'All', (c.cents / 100).toFixed(2), currency, pct(c.cents), c.count],
    ...c.subs.map(s => [c.name, s.name || 'No subcategory', (s.cents / 100).toFixed(2), currency, pct(s.cents), s.count]),
  ]);
  return csv([['Category', 'Subcategory', 'Amount', 'Currency', 'Share of total (%)', 'Expenses'], ...rows]);
}

// Spending per category, largest first, each split into its subcategories.
export function breakdown(expenses) {
  const cats = new Map();
  for (const e of expenses) {
    const c = cats.get(e.category) ?? { name: e.category, cents: 0, count: 0, subs: new Map() };
    c.cents += e.cents;
    c.count++;
    const key = e.sub ?? '';
    const s = c.subs.get(key.toLowerCase()) ?? { name: key, cents: 0, count: 0 };
    s.cents += e.cents;
    s.count++;
    c.subs.set(key.toLowerCase(), s);
    cats.set(e.category, c);
  }
  const bySize = (a, b) => b.cents - a.cents || a.name.localeCompare(b.name);
  return [...cats.values()].map(c => ({ ...c, subs: [...c.subs.values()].sort(bySize) })).sort(bySize);
}
