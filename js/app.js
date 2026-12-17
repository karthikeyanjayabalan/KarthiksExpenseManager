import { amountFilter, breakdown, breakdownCsv, categoryId, categoryList, DAY_SORTS, groupDays, merge, monthlyId, parseAmount, parseData, put, renameCategory, renameSub, serialize, stillToAdd, subId, subList, toCsv } from './core.js';
import { checkRepo, syncOnce } from './sync.js';

const DATA_KEY = 'karthik-expenses:data';
const GITHUB_KEY = 'karthik-expenses:github';
const TAB_KEY = 'karthik-expenses:tab';
const SORT_KEY = 'karthik-expenses:sort';
const SUMMARY_KEY = 'karthik-expenses:summary';
const $ = s => document.querySelector(s);

const stored = localStorage.getItem(DATA_KEY);
let records = stored ? parseData(stored) : {};
let github = JSON.parse(localStorage.getItem(GITHUB_KEY) ?? 'null');
let month = localDate().slice(0, 7);
let showAll = true; // open on the all-time total
let editing = null;
let tab = ['dashboard', 'manage'].includes(localStorage.getItem(TAB_KEY)) ? localStorage.getItem(TAB_KEY) : 'expenses';
const opened = new Set(); // dashboard categories showing their subcategories
let printing = false; // a printout shows every category opened

function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function asDate(iso) {
  const [y, m, d = 1] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}
const currency = () => records.currency?.value ?? 'USD';
const money = cents => new Intl.NumberFormat(undefined, { style: 'currency', currency: currency() }).format(cents / 100);
const sum = list => list.reduce((n, e) => n + e.cents, 0);
const expenses = () => Object.values(records).filter(r => r.type === 'expense' && !r.deleted)
  .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt ?? 0) - (a.createdAt ?? 0));
const budgetFor = c => records[`budget:${c}`]?.cents ?? 0; // deleted budgets carry no cents

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

/* ---------- storage ---------- */
function store(next) {
  localStorage.setItem(DATA_KEY, serialize(next)); // throws if storage is full, before memory changes
  records = next;
  render();
}
function commit(...changes) {
  store(changes.reduce((all, r) => put(all, r), records));
  scheduleSync();
}

/* ---------- rendering ---------- */
function categoryRow(c, total, max) {
  const fill = el('div', 'fill');
  fill.style.width = `${Math.min(100, (c.spent / (c.budget || max)) * 100)}%`;
  let note;
  if (!c.budget) note = el('p', 'muted', `${Math.round(c.spent / total * 100)}% of spending${showAll ? '' : ', no budget'}`);
  else if (c.spent > c.budget) note = el('p', 'muted over', `⚠ ${money(c.spent - c.budget)} over ${money(c.budget)} budget`);
  else note = el('p', 'muted', `${money(c.budget - c.spent)} left of ${money(c.budget)}`);
  return el('div', 'cat', el('div', 'cat-row', el('span', '', c.name), el('span', 'amount', money(c.spent))), el('div', 'track', fill), note);
}

const dayName = date => asDate(date).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: showAll ? 'numeric' : undefined });

// Each expense is one table row; select it (click, Enter or Space) to edit it.
function tableRow(className, cells, open) {
  const row = el('tr', className, ...cells.map(([cls, text]) => el('td', cls, text)));
  row.tabIndex = 0;
  row.onclick = open;
  row.onkeydown = ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); } };
  return row;
}
const shortDate = date => asDate(date).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: showAll ? 'numeric' : undefined });

function entryRow(e) {
  return tableRow('entry', [['date', shortDate(e.date)], ['', e.category], ['', e.sub || ''], ['note', e.note || ''], ['amount', money(e.cents)]], () => openExpense(e));
}

function todoRow(item) {
  return tableRow('entry todo', [['date', ''], ['', item.category], ['', item.sub || ''], ['note', 'Not added yet'], ['amount', money(0)]],
    () => openExpense(null, { ...item, date: `${month}-01` }));
}

// Column filters. Choices list what the current period holds, plus a still-selected value that is no longer there.
const ANY = '\u0000any', NONE = '\u0000none';
function fillChoices(select, names, allLabel) {
  const keep = select.dataset.want ?? (select.value || ANY); // want: a value set before its option exists
  delete select.dataset.want;
  const values = [...new Set([...names, ...(keep === ANY ? [] : [keep])])].sort((a, b) => a.localeCompare(b));
  select.replaceChildren(...[[ANY, allLabel], ...values.map(v => [v, v === NONE ? '(None)' : v])]
    .map(([value, text]) => Object.assign(document.createElement('option'), { value, text })));
  select.value = keep;
}
function columnFilters(items) {
  fillChoices($('#f-category'), items.map(e => e.category), 'All');
  const cat = $('#f-category').value;
  fillChoices($('#f-sub'), items.filter(e => cat === ANY || e.category === cat).map(e => e.sub || NONE), 'All');
  const sub = $('#f-sub').value;
  const date = $('#f-date').value.trim().toLowerCase();
  const note = $('#f-note').value.trim().toLowerCase();
  const amount = amountFilter($('#f-amount').value);
  $('#f-amount').setAttribute('aria-invalid', amount === false);
  const active = cat !== ANY || sub !== ANY || date || note || amount;
  $('#clear-filters').hidden = !active && amount !== false;
  const byName = x => (cat === ANY || x.category === cat) && (sub === ANY || (x.sub || NONE).toLowerCase() === sub.toLowerCase());
  return {
    expense: e => byName(e) && (!amount || amount(e.cents)) && (!note || (e.note ?? '').toLowerCase().includes(note))
      && (!date || [e.date, shortDate(e.date), dayName(e.date)].some(d => d.toLowerCase().includes(date))),
    // Still-to-add rows have no date, note or amount yet, so those filters hide them.
    todo: t => byName(t) && !date && !note && !amount,
  };
}

// A heading row for a group of rows (a day, a category, or the still-to-add list) with its total.
function groupRow(name, total) {
  const head = el('th', '', name);
  head.colSpan = 4;
  head.scope = 'rowgroup';
  return el('tr', 'day', head, el('td', 'amount', total));
}

/* ---------- dashboard ---------- */
const share = (part, whole) => {
  const p = part / whole * 100;
  return p >= 1 || !p ? `${Math.round(p)}%` : '<1%';
};
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function tile(label, value, detail = '') {
  value = value.replace(/\u00a0/g, ' '); // let a narrow tile wrap between the currency code and the number
  return el('div', 'tile', el('p', 'label', label), el('p', 'tile-value', value), el('p', 'muted', detail));
}

function barRow(className, name, cents, max, describe) {
  const fill = el('div', 'bar');
  fill.style.width = `${Math.max(0.5, cents / max * 100)}%`;
  const row = el('button', `bar-row ${className}`,
    el('span', 'bar-name', name), el('div', 'bar-track', fill), el('span', 'amount', money(cents)));
  row.dataset.tip = describe;
  return row;
}

function renderDashboard(items, total) {
  const cats = breakdown(items);
  const top = cats[0];
  const biggest = items.reduce((a, e) => (!a || e.cents > a.cents ? e : a), null);
  $('#tiles').replaceChildren(
    tile('Expenses', String(items.length), plural(cats.length, 'category', 'categories')),
    tile('Average expense', items.length ? money(Math.round(total / items.length)) : '—'),
    tile('Top category', top?.name ?? '—', top ? `${share(top.cents, total)} of spending` : ''),
    tile('Biggest expense', biggest ? money(biggest.cents) : '—', biggest ? biggest.sub || biggest.note || biggest.category : ''),
  );
  const max = Math.max(1, ...cats.map(c => c.cents));
  $('#chart').replaceChildren(...cats.flatMap(c => {
    const open = printing || opened.has(c.name);
    const row = barRow('cat-bar', c.name, c.cents, max,
      `${c.name}: ${money(c.cents)}, ${share(c.cents, total)} of spending, ${plural(c.count, 'expense')}`);
    row.type = 'button';
    row.setAttribute('aria-expanded', open);
    row.setAttribute('aria-label', row.dataset.tip);
    row.onclick = () => { open ? opened.delete(c.name) : opened.add(c.name); render(); };
    if (!open) return [row];
    const subMax = Math.max(1, ...c.subs.map(s => s.cents));
    const detail = el('div', 'subs',
      el('p', 'muted', `${share(c.cents, total)} of spending · ${plural(c.count, 'expense')} · average ${money(Math.round(c.cents / c.count))}`),
      ...c.subs.map(s => {
        const name = s.name || 'No subcategory';
        const r = barRow('sub-row', name, s.cents, subMax, `${name}: ${money(s.cents)}, ${share(s.cents, c.cents)} of ${c.name}, ${plural(s.count, 'expense')}`);
        r.append(el('span', 'sub-share muted', `${share(s.cents, c.cents)} · ${plural(s.count, 'expense')}`));
        r.setAttribute('aria-label', `${name}: ${money(s.cents)}. Show these expenses`);
        r.onclick = () => showFiltered(c.name, s.name || NONE);
        return r;
      }));
    return [row, detail];
  }));
  $('#chart-hint').hidden = !cats.length;
  if (!cats.length) $('#chart').append(el('p', 'empty', 'Nothing spent in this period.'));
  $('#export-dash').disabled = !cats.length;
}

const periodName = () => (showAll ? 'All time' : $('#month').textContent);

function download(text, name) {
  const a = el('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff', text], { type: 'text/csv' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('#export-dash').onclick = () => {
  const items = expenses().filter(e => showAll || e.date.startsWith(month));
  download(breakdownCsv(breakdown(items), currency()), `spending-by-category-${showAll ? 'all-time' : month}.csv`);
};
$('#print').onclick = () => print();
addEventListener('beforeprint', () => {
  printing = true;
  render();
  $('#print-title').textContent = `Karthik's expenses · ${tab === 'dashboard' ? 'Spending by category' : 'Expense list'} · ${periodName()} · printed ${new Date().toLocaleDateString(undefined, { dateStyle: 'medium' })}`;
});
addEventListener('afterprint', () => { printing = false; render(); });

// Hover details for a mouse; touch and keyboard get the same text from the expanded row and its label.
const tip = $('#tip');
$('#chart').addEventListener('pointermove', ev => {
  const row = ev.pointerType === 'mouse' && ev.target.closest('[data-tip]');
  if (!row) { tip.hidden = true; return; }
  tip.textContent = row.dataset.tip;
  tip.hidden = false;
  const x = Math.min(ev.clientX + 14, innerWidth - tip.offsetWidth - 8);
  const y = ev.clientY + 18 + tip.offsetHeight > innerHeight ? ev.clientY - tip.offsetHeight - 10 : ev.clientY + 18;
  tip.style.transform = `translate(${x}px, ${y}px)`;
});
$('#chart').addEventListener('pointerleave', () => { tip.hidden = true; });

function render() {
  const items = expenses().filter(e => showAll || e.date.startsWith(month));
  const total = sum(items);
  const dash = tab === 'dashboard';
  for (const t of ['expenses', 'dashboard', 'manage']) $(`#tab-${t}`).setAttribute('aria-pressed', tab === t);
  document.querySelector('main').dataset.tab = tab;
  // On the Expenses tab the summary pane is hidden unless the person chose to show it.
  const summary = tab === 'dashboard' || (tab === 'expenses' && localStorage.getItem(SUMMARY_KEY) === 'shown');
  document.querySelector('main').dataset.summary = summary;
  $('.overview').hidden = !summary;
  $('#toggle-summary').setAttribute('aria-expanded', summary);
  $('#toggle-summary').textContent = summary ? 'Hide summary' : 'Show summary';
  $('.entries').hidden = tab !== 'expenses';
  $('#overview-cats').hidden = dash;
  $('#dashboard').hidden = !dash;
  $('#manage').hidden = tab !== 'manage';
  if (dash) renderDashboard(items, total);
  if (tab === 'manage') renderManage();
  $('#month').textContent = asDate(month).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  $('#total').textContent = money(total);
  $('#view-all').setAttribute('aria-pressed', showAll);
  $('#view-month').setAttribute('aria-pressed', !showAll);
  $('#month-nav').hidden = showAll;
  $('#total-label').textContent = showAll ? 'Total spent' : 'Spent this month';

  const cats = categoryList(records)
    .map(name => ({ name, spent: sum(items.filter(e => e.category === name)), budget: showAll ? 0 : budgetFor(name) })) // budgets are monthly
    .filter(c => c.spent || c.budget)
    .sort((a, b) => b.spent - a.spent);
  const budgeted = cats.filter(c => c.budget);
  const left = budgeted.reduce((n, c) => n + c.budget - c.spent, 0);
  $('#budget-line').textContent = showAll ? `${items.length} ${items.length === 1 ? 'expense' : 'expenses'}`
    : !budgeted.length ? 'No budgets set'
    : `${money(Math.abs(left))} ${left >= 0 ? 'left' : 'over'} across budgeted categories`;
  const max = Math.max(1, ...cats.map(c => c.spent));
  $('#categories').replaceChildren(...cats.map(c => categoryRow(c, total, max)));
  if (!cats.length) $('#categories').append(el('p', 'muted', 'Nothing spent yet.'));

  const q = $('#search').value.trim().toLowerCase();
  const keep = columnFilters(items);
  const days = groupDays(items.filter(e => keep.expense(e) && `${e.note} ${e.category} ${e.sub ?? ''}`.toLowerCase().includes(q)), $('#sort').value);
  const todo = showAll ? [] : stillToAdd(records, month, localDate().slice(0, 7))
    .filter(t => keep.todo(t) && `${t.category} ${t.sub}`.toLowerCase().includes(q));
  const groups = days.map(group => el('tbody', '', groupRow(group.category ?? dayName(group.date), money(group.cents)), ...group.items.map(entryRow)));
  if (todo.length) groups.unshift(el('tbody', 'todo-group', groupRow('Still to add this month', `${todo.length} left`), ...todo.map(todoRow)));
  if (!groups.length) {
    const cell = el('td', 'empty', items.length ? 'No matching expenses.' : 'No expenses here yet. Select Add expense to record one.');
    cell.colSpan = 5;
    groups.push(el('tbody', '', el('tr', '', cell)));
  }
  $('#list').querySelectorAll('tbody').forEach(b => b.remove());
  $('#list').append(...groups);
}

function shiftMonth(by) {
  const d = asDate(month);
  month = localDate(new Date(d.getFullYear(), d.getMonth() + by, 1)).slice(0, 7);
  render();
}
$('#prev').onclick = () => shiftMonth(-1);
$('#next').onclick = () => shiftMonth(1);
$('#search').oninput = render;

// The table's own scroll bar is hidden; a copy sits under the filter row, where it is easy to reach.
const tableWrap = $('.table-wrap'), hbar = $('#hbar');
function fitScrollBar() {
  const row = hbar.closest('tr');
  row.hidden = true;
  const overflow = tableWrap.scrollWidth > tableWrap.clientWidth + 1;
  if (!overflow) return;
  row.hidden = false;
  hbar.style.width = `${tableWrap.clientWidth}px`;
  hbar.firstChild.style.width = `${tableWrap.scrollWidth}px`;
  hbar.scrollLeft = tableWrap.scrollLeft;
}
const follow = (from, to) => () => { if (Math.abs(to.scrollLeft - from.scrollLeft) >= 1) to.scrollLeft = from.scrollLeft; };
hbar.onscroll = follow(hbar, tableWrap);
tableWrap.onscroll = follow(tableWrap, hbar);
new ResizeObserver(fitScrollBar).observe(tableWrap);
new ResizeObserver(fitScrollBar).observe($('#list'));
for (const id of ['#f-date', '#f-note', '#f-amount']) $(id).oninput = render;
$('#f-category').onchange = () => { $('#f-sub').value = ANY; render(); };
$('#f-sub').onchange = render;
function clearFilters() {
  for (const id of ['#f-date', '#f-note', '#f-amount']) $(id).value = '';
  $('#f-category').value = $('#f-sub').value = ANY;
}
$('#clear-filters').onclick = () => { clearFilters(); render(); };
// From the dashboard: the Expenses tab, same period, filtered to one category and subcategory.
function showFiltered(category, sub) {
  clearFilters();
  $('#search').value = '';
  $('#f-category').dataset.want = category;
  $('#f-sub').dataset.want = sub;
  $('.table-wrap').scrollTo(0, 0);
  showTab('expenses');
}
$('#toggle-summary').onclick = () => {
  localStorage.setItem(SUMMARY_KEY, localStorage.getItem(SUMMARY_KEY) === 'shown' ? 'hidden' : 'shown');
  render();
};
$('#sort').append(...Object.entries(DAY_SORTS).map(([value, text]) => Object.assign(document.createElement('option'), { value, text })));
$('#sort').value = DAY_SORTS[localStorage.getItem(SORT_KEY)] ? localStorage.getItem(SORT_KEY) : 'date-desc';
$('#sort').onchange = () => { localStorage.setItem(SORT_KEY, $('#sort').value); render(); };
function showTab(name) {
  tab = name;
  localStorage.setItem(TAB_KEY, name);
  render();
}
$('#tab-expenses').onclick = () => showTab('expenses');
$('#tab-dashboard').onclick = () => showTab('dashboard');
$('#tab-manage').onclick = () => showTab('manage');
$('#view-all').onclick = () => { showAll = true; render(); };
$('#view-month').onclick = () => { showAll = false; render(); };

/* ---------- expense form ---------- */
const form = $('#expense-form');
const field = form.elements;

let wasMonthly = false;
function isMonthly(category, sub) {
  const r = records[monthlyId(category, sub)];
  return !!r && !r.deleted;
}

// Suggest the chosen category's subcategories, added or already used.
function suggestSubs() {
  $('#subs').replaceChildren(...subList(records, field.category.value).map(s => new Option(s.name)));
}
field.category.onchange = suggestSubs;

// e is an expense to edit; draft prefills a new one.
function openExpense(e = null, draft = null) {
  editing = e;
  const from = e ?? draft;
  form.reset();
  form.querySelector('.error').textContent = '';
  $('#expense-title').textContent = e ? 'Edit expense' : 'Add expense';
  $('#amount-currency').textContent = `(${currency()})`;
  $('#delete').hidden = !e;
  $('#save-new').hidden = !e;
  field.category.replaceChildren(...categoryList(records).map(c => new Option(c)));
  const today = localDate();
  field.date.value = from?.date ?? (showAll || today.startsWith(month) ? today : `${month}-01`);
  if (from) {
    field.category.value = from.category;
    field.sub.value = from.sub ?? '';
  }
  if (e) {
    field.amount.value = (e.cents / 100).toFixed(2);
    field.note.value = e.note;
  }
  wasMonthly = !!from && isMonthly(from.category, from.sub);
  field.monthly.checked = wasMonthly;
  suggestSubs();
  $('#expense-dialog').showModal();
  if (!e) field.amount.focus();
}
$('#add').onclick = () => openExpense();

// With no original, the form is saved as a separate new expense.
function saveExpense(original) {
  const error = form.querySelector('.error');
  const cents = parseAmount(field.amount.value);
  const date = field.date.value;
  if (!cents) { error.textContent = 'Enter an amount above zero, such as 12.50.'; field.amount.focus(); return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { error.textContent = 'Choose a date.'; field.date.focus(); return; }
  const category = field.category.value;
  const sub = field.sub.value.trim();
  const changes = [];
  if (field.monthly.checked !== wasMonthly) { // only when the box was changed
    const item = { id: monthlyId(category, sub), type: 'monthly' };
    changes.push(field.monthly.checked ? { ...item, category, sub } : { ...item, deleted: true });
  }
  try {
    commit(...changes, {
      id: original?.id ?? crypto.randomUUID(), type: 'expense', createdAt: original?.createdAt ?? Date.now(),
      cents, category, sub: sub || undefined, date, note: field.note.value.trim(),
    });
  } catch { error.textContent = 'Could not save: this browser is out of storage.'; return; }
  month = date.slice(0, 7);
  render();
  $('#expense-dialog').close();
}
form.onsubmit = ev => { ev.preventDefault(); saveExpense(editing); };
$('#save-new').onclick = () => saveExpense(null);
$('#delete').onclick = () => {
  if (!confirm('Delete this expense on all your devices?')) return;
  commit({ id: editing.id, type: 'expense', deleted: true });
  $('#expense-dialog').close();
};

/* ---------- categories page ---------- */
const openCats = new Set(); // categories showing their subcategories
const cleanName = text => text.trim().replace(/\s+/g, ' ');
let renaming = null; // { category } or { category, sub } while its rename form is open

// The inline form that replaces a name while it is being renamed.
function renameForm(current, label, taken, save) {
  const input = el('input');
  const first = renaming.draft === undefined; // a re-render (say, after a sync) keeps what was typed
  input.value = first ? current : renaming.draft;
  input.oninput = () => { renaming.draft = input.value; };
  input.maxLength = 40;
  input.autocomplete = 'off';
  input.setAttribute('aria-label', label);
  const cancel = el('button', 'quiet', 'Cancel');
  cancel.type = 'button';
  cancel.onclick = () => { renaming = null; render(); };
  const error = el('p', 'error');
  error.setAttribute('role', 'alert');
  const form = el('form', 'add-row rename', input, el('button', 'primary', 'Save'), cancel);
  form.noValidate = true;
  form.onkeydown = ev => { if (ev.key === 'Escape') cancel.onclick(); };
  form.onsubmit = ev => {
    ev.preventDefault();
    const name = cleanName(input.value);
    if (!name) { error.textContent = 'Type a name first.'; input.focus(); return; }
    if (name === current) { cancel.onclick(); return; }
    const clash = taken.find(t => t.toLowerCase() === name.toLowerCase() && t.toLowerCase() !== current.toLowerCase());
    if (clash) { error.textContent = `${clash} already exists. Choose another name.`; input.focus(); return; }
    renaming = null;
    save(name);
  };
  renaming.draft = input.value;
  if (first) queueMicrotask(() => { input.focus(); input.select(); });
  return el('div', 'rename-box', form, error);
}

function renameButton(label, action) {
  const b = el('button', 'quiet', 'Rename');
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.onclick = action;
  return b;
}

function renderManage() {
  const list = categoryList(records);
  const counts = new Map();
  for (const e of expenses()) counts.set(e.category, (counts.get(e.category) ?? 0) + 1);
  $('#category-list').replaceChildren(...list.map(name => {
    const used = counts.get(name) ?? 0;
    const subs = subList(records, name);
    const box = el('details', 'cat-card');
    box.open = openCats.has(name);
    box.ontoggle = () => { box.open ? openCats.add(name) : openCats.delete(name); };
    box.append(el('summary', '', el('span', 'cat-name', name),
      el('span', 'muted', `${plural(used, 'expense')} · ${plural(subs.length, 'subcategory', 'subcategories')}`)));

    const rows = subs.map(s => {
      if (renaming?.category === name && renaming.sub === s.name) {
        return renameForm(s.name, `New name for ${s.name}`, subs.map(x => x.name), to => commit(...renameSub(records, name, s.name, to)));
      }
      const row = el('div', 'sub-item', el('span', '', s.name), el('span', 'muted', plural(s.count, 'expense')),
        renameButton(`Rename ${s.name}`, () => { renaming = { category: name, sub: s.name }; render(); }));
      if (!s.count) row.append(removeButton(`Remove ${s.name}`, () => commit({ id: subId(name, s.name), type: 'sub', deleted: true })));
      return row;
    });
    if (!rows.length) rows.push(el('p', 'muted', 'No subcategories yet.'));

    const input = el('input');
    input.placeholder = 'New subcategory';
    input.maxLength = 40;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', `New subcategory in ${name}`);
    const error = el('p', 'error');
    error.setAttribute('role', 'alert');
    const add = el('form', 'add-row', input, el('button', '', 'Add'));
    add.noValidate = true;
    add.onsubmit = ev => {
      ev.preventDefault();
      const sub = cleanName(input.value);
      if (!sub) { error.textContent = 'Type a name first.'; input.focus(); return; }
      const same = subs.find(s => s.name.toLowerCase() === sub.toLowerCase());
      if (same) { error.textContent = `${name} already has ${same.name}.`; input.focus(); return; }
      openCats.add(name);
      commit({ id: subId(name, sub), type: 'sub', category: name, name: sub });
      $(`#category-list details[data-name="${CSS.escape(name)}"] input`)?.focus();
    };
    const body = el('div', 'cat-body', ...rows, add, error);
    if (renaming?.category === name && !renaming.sub) {
      body.prepend(renameForm(name, `New name for the ${name} category`, list, to => {
        openCats.delete(name);
        openCats.add(to);
        commit(...renameCategory(records, name, to));
      }));
    } else {
      body.prepend(renameButton(`Rename the ${name} category`, () => { renaming = { category: name }; openCats.add(name); render(); }));
      body.firstChild.textContent = 'Rename category';
      body.firstChild.classList.add('cat-rename');
    }
    if (!used) {
      body.append(removeButton(`Remove the ${name} category`, () => {
        if (!confirm(`Remove the ${name} category on all your devices?`)) return;
        const changes = [{ id: categoryId(name), type: 'category', name, hidden: true }];
        if (budgetFor(name)) changes.push({ id: `budget:${name}`, type: 'budget', deleted: true });
        commit(...changes);
      }, 'Remove category'));
    }
    box.dataset.name = name;
    box.append(body);
    return box;
  }));
}

function removeButton(label, action, text = 'Remove') {
  const b = el('button', 'danger quiet', text);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.onclick = action;
  return b;
}

$('#add-category').onsubmit = ev => {
  ev.preventDefault();
  const input = $('#new-category');
  const error = $('#category-error');
  const name = cleanName(input.value);
  if (!name) { error.textContent = 'Type a name first.'; input.focus(); return; }
  const same = categoryList(records).find(c => c.toLowerCase() === name.toLowerCase());
  if (same) { error.textContent = `${same} is already a category.`; input.focus(); return; }
  error.textContent = '';
  input.value = '';
  openCats.add(name);
  commit({ id: categoryId(name), type: 'category', name });
};

/* ---------- settings ---------- */
const prefs = $('#prefs-form');
const gh = $('#github-form');
const codes = Intl.supportedValuesOf?.('currency') ?? ['USD', 'EUR', 'GBP', 'INR', 'AUD', 'CAD', 'SGD', 'AED', 'JPY'];
prefs.elements.currency.append(...codes.map(c => new Option(c)));
let budgetCats = [];

$('#open-settings').onclick = () => {
  prefs.elements.currency.value = currency();
  budgetCats = categoryList(records);
  $('#budgets').replaceChildren(...budgetCats.map(c => {
    const input = el('input');
    input.name = `budget:${c}`;
    input.inputMode = 'decimal';
    input.autocomplete = 'off';
    input.value = budgetFor(c) ? (budgetFor(c) / 100).toFixed(2) : '';
    return el('label', '', c, input);
  }));
  gh.elements.repo.value = github?.repo ?? '';
  gh.elements.token.value = '';
  gh.elements.token.placeholder = github ? 'Saved. Paste a new one to replace it' : '';
  $('#disconnect').hidden = !github;
  document.querySelectorAll('#settings-dialog .error').forEach(n => { n.textContent = ''; });
  $('#settings-dialog').showModal();
};
prefs.onsubmit = ev => {
  ev.preventDefault();
  const changes = [];
  const code = prefs.elements.currency.value;
  if (code !== currency()) changes.push({ id: 'currency', type: 'currency', value: code });
  for (const c of budgetCats) {
    const id = `budget:${c}`;
    const text = prefs.elements[id].value.trim();
    const cents = text ? parseAmount(text) : 0;
    if (cents === null) { prefs.querySelector('.error').textContent = `The ${c} budget is not a valid amount.`; return; }
    if (cents !== budgetFor(c)) changes.push(cents ? { id, type: 'budget', category: c, cents } : { id, type: 'budget', deleted: true });
  }
  if (changes.length) commit(...changes);
  $('#settings-dialog').close();
};
gh.onsubmit = async ev => {
  ev.preventDefault();
  const error = gh.querySelector('.error');
  const button = gh.querySelector('[type=submit]');
  const repo = gh.elements.repo.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/(\.git|\/)$/, '');
  const token = gh.elements.token.value.trim() || github?.token;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { error.textContent = 'Enter the repository as owner/name.'; return; }
  if (!token) { error.textContent = 'Paste an access token.'; return; }
  error.textContent = '';
  button.disabled = true;
  try {
    await checkRepo({ repo, token });
    github = { repo, token };
    localStorage.setItem(GITHUB_KEY, JSON.stringify(github));
    $('#settings-dialog').close();
    sync();
  } catch (e) { error.textContent = e.message; } finally { button.disabled = false; }
};
$('#disconnect').onclick = () => {
  localStorage.removeItem(GITHUB_KEY);
  github = null;
  status('Not connected');
  $('#settings-dialog').close();
};
$('#export').onclick = () => download(toCsv(expenses(), currency()), `expenses-${localDate()}.csv`);
document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => b.closest('dialog').close(); });

/* ---------- sync ---------- */
let running = false;
let again = false;
let timer;
let lastError = '';

function status(text, detail = '') {
  $('#sync').textContent = text;
  $('#sync').title = detail;
}
function scheduleSync() {
  if (!github) return;
  status('Saved here');
  clearTimeout(timer);
  timer = setTimeout(sync, 1200);
}
async function sync() {
  if (!github) return;
  if (running) { again = true; return; }
  running = true;
  status('Syncing…');
  try {
    await syncOnce(github, () => records, next => { if (serialize(next) !== serialize(records)) store(next); });
    lastError = '';
    status(github ? 'Synced' : 'Not connected');
  } catch (e) {
    lastError = e.message;
    status(navigator.onLine ? 'Sync problem' : 'Offline', e.message);
  } finally {
    running = false;
    if (again) { again = false; sync(); }
  }
}
$('#sync').onclick = () => {
  if (!github) { $('#open-settings').click(); return; }
  if (lastError) alert(lastError);
  sync();
};
addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); sync(); } }); // a new month may have begun
addEventListener('storage', e => { // another tab changed something
  if (e.key === DATA_KEY && e.newValue) { records = merge(records, parseData(e.newValue)); render(); }
  if (e.key === GITHUB_KEY) { github = JSON.parse(e.newValue ?? 'null'); status(github ? 'Connected' : 'Not connected'); }
});

render();
sync();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
