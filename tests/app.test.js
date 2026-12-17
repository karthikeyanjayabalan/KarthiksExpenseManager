import test from 'node:test';
import assert from 'node:assert/strict';
import { groupDays, merge, monthlyId, parseAmount, parseData, put, serialize, stillToAdd, toCsv } from '../js/core.js';
import { checkRepo, syncOnce } from '../js/sync.js';

const expense = (id, note = '') => ({ id, type: 'expense', cents: 1250, category: 'Food', date: '2026-12-14', note });
const config = { repo: 'me/data', token: 'test' };

// Minimal stand-in for GitHub's contents API, including its stale-sha conflict.
function fakeGitHub({ isPrivate = true } = {}) {
  const hub = { text: null, rev: 0, beforePut: null };
  globalThis.fetch = async (url, opts = {}) => {
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/me/data')) return json({ private: isPrivate });
    if (opts.method === 'PUT') {
      hub.beforePut?.();
      hub.beforePut = null;
      const body = JSON.parse(opts.body);
      if (body.sha !== (hub.rev ? `r${hub.rev}` : undefined)) return json({}, body.sha ? 409 : 422);
      hub.text = Buffer.from(body.content, 'base64').toString();
      hub.rev++;
      return json({});
    }
    if (hub.text === null) return json({}, 404);
    return json({ sha: `r${hub.rev}`, encoding: 'base64', content: Buffer.from(hub.text).toString('base64') });
  };
  return hub;
}
const device = records => {
  const d = { records };
  d.sync = () => syncOnce(config, () => d.records, r => { d.records = r; });
  return d;
};

test('amounts', () => {
  const good = [['12.5', 1250], ['1,234', 123400], ['1,234.50', 123450], ['1,00,000', 10000000], ['12,50', 1250], ['19.99', 1999]];
  for (const [s, n] of good) assert.equal(parseAmount(s), n, s);
  for (const s of ['', '0', '-5', 'abc', '1.234', '1e3']) assert.equal(parseAmount(s), null, s);
});

test('merge is order independent and deletions survive', () => {
  const a = put({}, expense('x'), 10);
  const b = put(a, { id: 'x', type: 'expense', deleted: true }, 5); // clock behind
  assert.ok(b.x.updatedAt > a.x.updatedAt);
  assert.deepEqual(merge(a, b), merge(b, a));
  assert.ok(merge(b, a).x.deleted);
});

test('two devices converge, with unicode notes', async () => {
  fakeGitHub();
  const phone = device(put({}, expense('p', 'Café ☕ ₹')));
  const pc = device(put({}, expense('d')));
  await phone.sync();
  await pc.sync();
  await phone.sync();
  assert.equal(serialize(phone.records), serialize(pc.records));
  assert.equal(pc.records.p.note, 'Café ☕ ₹');
});

test('a push from another device mid-sync is not overwritten', async () => {
  const hub = fakeGitHub();
  hub.beforePut = () => { hub.text = serialize(put({}, expense('other'))); hub.rev = 1; };
  await device(put({}, expense('mine'))).sync();
  assert.deepEqual(Object.keys(parseData(hub.text)), ['mine', 'other']);
});

test('damaged remote data is never overwritten', async () => {
  const hub = fakeGitHub();
  hub.text = '{"version":1,"records":[{}]}';
  hub.rev = 1;
  await assert.rejects(device(put({}, expense('a'))).sync(), /damaged/);
  assert.equal(hub.rev, 1);
});

test('public repositories are refused', async () => {
  fakeGitHub({ isPrivate: false });
  await assert.rejects(checkRepo(config), /public/);
});

test('subcategories are optional and exported', () => {
  const records = put(put({}, { ...expense('a'), category: 'Utility', sub: 'Water' }), expense('b'));
  assert.deepEqual(parseData(serialize(records)), records);
  assert.match(toCsv([records.a], 'AED'), /2026-12-14,Utility,Water,12\.50,AED,/);
  assert.throws(() => parseData(serialize(put({}, { ...expense('c'), sub: 5 }))));
});

test('monthly items show only in the current month until recorded', () => {
  const item = sub => ({ id: monthlyId('Utility', sub), type: 'monthly', category: 'Utility', sub });
  let records = put(put({}, item('Water')), item('Electricity'));
  const subs = (month, now) => stillToAdd(records, month, now).map(r => r.sub);
  assert.deepEqual(subs('2026-12', '2026-12'), ['Electricity', 'Water']);
  assert.deepEqual(subs('2027-01', '2026-12'), []);
  assert.deepEqual(subs('2026-11', '2026-12'), []);
  records = put(records, { ...expense('e'), category: 'Utility', sub: 'water' });
  assert.deepEqual(subs('2026-12', '2026-12'), ['Electricity']);
  assert.deepEqual(subs('2027-01', '2027-01'), ['Electricity', 'Water']);
  records = put(records, { id: monthlyId('Utility', 'Electricity'), type: 'monthly', deleted: true });
  assert.deepEqual(subs('2026-12', '2026-12'), []);
  assert.deepEqual(parseData(serialize(records)), records);
});

test('CSV escapes quotes and formulas', () => {
  assert.ok(toCsv([expense('a', '=1+"2"')], 'USD').endsWith(`"'=1+""2"""`));
});

test('breakdown groups by category and subcategory, largest first', async () => {
  const { breakdown } = await import('../js/core.js');
  const e = (cents, category, sub) => ({ cents, category, sub });
  const out = breakdown([e(500, 'Food', 'Lunch'), e(300, 'Food', 'lunch'), e(100, 'Food'), e(2000, 'Car', 'Fuel')]);
  assert.deepEqual(out.map(c => [c.name, c.cents, c.count]), [['Car', 2000, 1], ['Food', 900, 3]]);
  assert.deepEqual(out[1].subs.map(s => [s.name, s.cents, s.count]), [['Lunch', 800, 2], ['', 100, 1]]);
  assert.deepEqual(breakdown([]), []);
});

test('breakdownCsv lists each category total, then its subcategories', async () => {
  const { breakdown, breakdownCsv } = await import('../js/core.js');
  const e = (cents, category, sub) => ({ cents, category, sub });
  const lines = breakdownCsv(breakdown([e(300, 'Food', 'Lunch'), e(100, 'Food'), e(600, 'Car', '=Fuel')]), 'AED').split('\r\n');
  assert.deepEqual(lines, [
    'Category,Subcategory,Amount,Currency,Share of total (%),Expenses',
    'Car,All,6.00,AED,60.0,1',
    "Car,'=Fuel,6.00,AED,60.0,1",
    'Food,All,4.00,AED,40.0,2',
    'Food,Lunch,3.00,AED,30.0,1',
    'Food,No subcategory,1.00,AED,10.0,1',
  ]);
});

test('categoryList adds, hides and keeps used categories; subList merges added and used subcategories', async () => {
  const { categoryList, subList, categoryId, subId } = await import('../js/core.js');
  let r = {};
  r = put(r, { id: categoryId('Kids'), type: 'category', name: 'Kids' });
  r = put(r, { id: categoryId('Food'), type: 'category', name: 'Food', hidden: true });
  r = put(r, { id: categoryId('Car'), type: 'category', name: 'Car', hidden: true });
  r = put(r, { id: 'e1', type: 'expense', cents: 100, category: 'Car', sub: 'Fuel', date: '2026-12-01', note: '' });
  r = put(r, { id: 'e2', type: 'expense', cents: 100, category: 'Car', sub: 'fuel', date: '2026-12-02', note: '' });
  r = put(r, { id: subId('Car', 'Wash'), type: 'sub', category: 'Car', name: 'Wash' });
  r = put(r, { id: subId('Car', 'Tyres'), type: 'sub', category: 'Car', name: 'Tyres' });
  r = put(r, { id: subId('Car', 'Tyres'), type: 'sub', deleted: true });
  const list = categoryList(r);
  assert.ok(list.includes('Kids') && list.includes('Car'), 'added and used categories are listed');
  assert.ok(!list.includes('Food'), 'hidden unused category is not listed');
  assert.deepEqual(list, [...list].sort((a, b) => a.localeCompare(b)));
  assert.deepEqual(subList(r, 'Car'), [{ name: 'Fuel', count: 2, saved: false }, { name: 'Wash', count: 0, saved: true }]);
  // A synced file with the new record types and a custom category on an expense still loads.
  assert.equal(Object.keys(parseData(serialize(r))).length, Object.keys(r).length);
});

test('days sort, and each day lists by category then subcategory', () => {
  const e = (date, cents, category, sub) => ({ date, cents, category, sub });
  const items = [e('2026-12-01', 500, 'Utility', 'Water'), e('2026-12-01', 900, 'Car', 'Petrol'), e('2026-12-01', 100, 'Utility', 'Electricity'),
    e('2026-12-09', 2000, 'Car', 'Petrol'), e('2026-11-20', 300, 'Car')];
  const dates = sort => groupDays(items, sort).map(d => d.date);
  assert.deepEqual(dates(), ['2026-12-09', '2026-12-01', '2026-11-20']);
  assert.deepEqual(dates('date-asc'), ['2026-11-20', '2026-12-01', '2026-12-09']);
  assert.deepEqual(dates('amount-desc'), ['2026-12-09', '2026-12-01', '2026-11-20']);
  assert.deepEqual(dates('amount-asc'), ['2026-11-20', '2026-12-01', '2026-12-09']);
  const dec1 = groupDays(items).find(d => d.date === '2026-12-01');
  assert.equal(dec1.cents, 1500);
  assert.deepEqual(dec1.items.map(x => `${x.category}/${x.sub}`), ['Car/Petrol', 'Utility/Electricity', 'Utility/Water']);
});

test('by category: categories A to Z, then subcategory, then newest first', () => {
  const e = (date, cents, category, sub) => ({ date, cents, category, sub });
  const groups = groupDays([e('2026-12-01', 500, 'Utility', 'Water'), e('2026-12-09', 2000, 'Car', 'Petrol'),
    e('2026-12-01', 900, 'Car', 'Petrol'), e('2026-11-20', 300, 'Car', 'Darb')], 'category');
  assert.deepEqual(groups.map(g => [g.category, g.cents]), [['Car', 3200], ['Utility', 500]]);
  assert.deepEqual(groups[0].items.map(x => `${x.sub} ${x.date}`), ['Darb 2026-11-20', 'Petrol 2026-12-09', 'Petrol 2026-12-01']);
});

test('amount column filter', async () => {
  const { amountFilter } = await import('../js/core.js');
  const pass = (f, cents) => cents.filter(amountFilter(f));
  const all = [999, 1000, 2000, 3000, 5000];
  assert.equal(amountFilter('  '), null);
  assert.deepEqual(pass('20', all), [2000]);
  assert.deepEqual(pass('> 20', all), [3000, 5000]);
  assert.deepEqual(pass('>=20', all), [2000, 3000, 5000]);
  assert.deepEqual(pass('<10', all), [999]);
  assert.deepEqual(pass('<=10', all), [999, 1000]);
  assert.deepEqual(pass('10-30', all), [1000, 2000, 3000]);
  assert.deepEqual(pass('9.99', all), [999]);
  for (const bad of ['abc', '>', '30-10', '1-2-3', '>>5']) assert.equal(amountFilter(bad), false, bad);
});

test('renaming a category or subcategory moves its expenses, budget, monthly items and subcategories', async () => {
  const { renameCategory, renameSub, categoryList, subList, categoryId, subId } = await import('../js/core.js');
  let r = {};
  r = put(r, { id: 'e1', type: 'expense', cents: 100, category: 'Car', sub: 'Fuel', date: '2026-12-01', note: '' });
  r = put(r, { id: 'e2', type: 'expense', cents: 200, category: 'Food', sub: 'Fuel', date: '2026-12-01', note: '' });
  r = put(r, { id: subId('Car', 'Wash'), type: 'sub', category: 'Car', name: 'Wash' });
  r = put(r, { id: 'budget:Car', type: 'budget', category: 'Car', cents: 5000 });
  r = put(r, { id: monthlyId('Car', 'Fuel'), type: 'monthly', category: 'Car', sub: 'Fuel' });
  const apply = changes => changes.reduce((all, c) => put(all, c), r);

  const v = apply(renameCategory(r, 'Car', 'Vehicle'));
  assert.ok(categoryList(v).includes('Vehicle') && !categoryList(v).includes('Car'));
  assert.equal(v.e1.category, 'Vehicle');
  assert.equal(v.e2.category, 'Food', 'other categories untouched');
  assert.deepEqual(subList(v, 'Vehicle').map(s => s.name), ['Fuel', 'Wash']);
  assert.ok(v['budget:Car'].deleted && v['budget:Vehicle'].cents === 5000);
  assert.ok(v[monthlyId('Car', 'Fuel')].deleted && v[monthlyId('Vehicle', 'Fuel')].sub === 'Fuel');
  assert.ok(v[subId('Car', 'Wash')].deleted && !v[subId('Vehicle', 'Wash')].deleted);
  assert.ok(!v[categoryId('vehicle')].hidden);

  const c = apply(renameCategory(r, 'Car', 'car'));
  assert.ok(categoryList(c).includes('car') && !categoryList(c).includes('Car'), 'a change of case renames');

  const s = apply(renameSub(r, 'Car', 'fuel', 'Petrol'));
  assert.equal(s.e1.sub, 'Petrol');
  assert.equal(s.e2.sub, 'Fuel', 'same subcategory name in another category untouched');
  assert.ok(s[monthlyId('Car', 'Fuel')].deleted && s[monthlyId('Car', 'Petrol')].sub === 'Petrol');
  const w = apply(renameSub(r, 'Car', 'Wash', 'Cleaning'));
  assert.ok(w[subId('Car', 'Wash')].deleted && w[subId('Car', 'Cleaning')].name === 'Cleaning');
});
