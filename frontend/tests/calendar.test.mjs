import './support/register.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

const dates = await import('../src/lib/calendar/dates.ts');
const { parseEventText, formatEventText, eventCharsLeft, titleLooksTimed, EVENT_TEXT_MAX } = await import('../src/lib/calendar/eventText.ts');
const items = await import('../src/lib/calendar/items.ts');
const { buildDayIndex, dayOf, monthSummary, rangeSummary, visibleSources, countSources } = await import('../src/lib/calendar/dayIndex.ts');
const prefs = await import('../src/lib/calendar/prefs.ts');
const { sumTotals } = await import('../src/lib/txTotals.ts');

const tx = (id, date, type, amount, extra = {}) => ({
  id, userId: 'u', walletId: 'w', toWalletId: '', type, amount, category: 'Food', note: id, date,
  createdAt: `${date}T03:00:00.000Z`, installmentGroupId: '', installmentIndex: '', ...extra,
});

/* ---- dates ---- */

test('date keys come from local parts and roll over correctly', () => {
  assert.equal(dates.keyOf(2026, 0, 32), '2026-02-01');
  assert.equal(dates.addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(dates.addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(dates.addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(dates.addMonths('2026-03-31', -1), '2026-02-28');
  assert.equal(dates.diffDays('2026-12-31', '2027-01-02'), 2);
  assert.equal(dates.parseKey('2026-02-30'), null);
  assert.equal(dates.weekdayOf('2026-12-13'), 0); // a Sunday
});

test('ISO timestamps land on the local day (Asia/Bangkok in CI via TZ, or the machine zone)', () => {
  const iso = new Date(2026, 11, 13, 0, 30).toISOString(); // 00:30 local
  assert.equal(dates.localKeyFromIso(iso), '2026-12-13');
  assert.equal(dates.localKeyFromIso('2026-12-13'), '2026-12-13');
  assert.equal(dates.localKeyFromIso(''), null);
  assert.equal(dates.localKeyFromIso('nope'), null);
});

test('month grid is 4 to 6 whole weeks from the week start', () => {
  const dec = dates.monthGrid('2026-12', 0);
  assert.equal(dec.start, '2026-11-29');
  assert.equal(dates.weekdayOf(dec.start), 0);
  assert.equal(dec.weeks, 5);
  assert.equal(dec.end, dates.addDays(dec.start, 34));
  const decMon = dates.monthGrid('2026-12', 1);
  assert.equal(decMon.start, '2026-11-30');
  assert.equal(dates.monthGrid('2026-02', 0).weeks, 4); // Feb 2026 starts on a Sunday
  assert.equal(dates.monthGrid('2026-08', 0).weeks, 6);
  assert.deepEqual(dates.periodsIn(dec), ['2026-11', '2026-12', '2027-01']);
  assert.deepEqual(dates.weekRange('2026-12-16', 1), { start: '2026-12-14', end: '2026-12-20' });
});

test('locale week start falls back to Sunday', () => {
  assert.ok([0, 1].includes(dates.localeWeekStart('en-GB')));
  assert.equal(dates.localeWeekStart('not a locale!!'), 0);
});

/* ---- event text ---- */

test('event text: strict time prefix, canonical writing', () => {
  assert.deepEqual(parseEventText('09:00 Dentist'), { start: '09:00', end: null, title: 'Dentist', description: '' });
  assert.deepEqual(parseEventText('09:00-10:30 Dentist\nBring the letter'), {
    start: '09:00', end: '10:30', title: 'Dentist', description: 'Bring the letter',
  });
  assert.equal(parseEventText('09:00–10:30 Dentist').end, '10:30');
  for (const plain of ['9:00 Dentist', '24:00 x', '09:60 x', ' 09:00 x', '09:00Dentist', '09:00', '09:00 ', 'Lunch at 12:00', '09:00—10:00 x']) {
    const parsed = parseEventText(plain);
    assert.equal(parsed.start, null, plain);
  }
  assert.equal(parseEventText('10:00-09:00 Backwards').end, null);
  assert.equal(parseEventText('10:00-09:00 Backwards').start, '10:00');
  const fields = { start: '09:00', end: '10:30', title: ' Dentist\nvisit ', description: ' Bring\r\nletter ' };
  assert.equal(formatEventText(fields), '09:00–10:30 Dentist visit\nBring\nletter');
  assert.equal(formatEventText({ start: null, end: null, title: 'All day', description: '' }), 'All day');
  assert.deepEqual(parseEventText(formatEventText(fields)), { start: '09:00', end: '10:30', title: 'Dentist visit', description: 'Bring\nletter' });
  assert.equal(eventCharsLeft({ start: '09:00', end: null, title: 'abc', description: '' }), EVENT_TEXT_MAX - 9);
  assert.equal(titleLooksTimed('10:00 deadline'), true);
  assert.equal(titleLooksTimed('Deadline at 10:00'), false);
});

/* ---- projections ---- */

const range = { start: '2026-12-01', end: '2027-03-31' };

test('recurring: projects from nextDueDate, one overdue occurrence, month ends clamp', () => {
  const sub = { id: 's1', name: 'Gym', amount: 500, frequency: 'monthly', nextDueDate: '2026-12-31', category: 'Health' };
  const out = items.projectRecurring(sub, range, '2026-12-13');
  assert.deepEqual(out.map((i) => i.date), ['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-28']);
  assert.ok(out.every((i) => i.planned && i.amount === -500 && !i.overdue));
  const late = items.projectRecurring({ ...sub, nextDueDate: '2026-12-05' }, range, '2026-12-13');
  assert.equal(late[0].date, '2026-12-05');
  assert.equal(late[0].overdue, true);
  assert.equal(late[1].date, '2027-01-05');
  assert.equal(late.filter((i) => i.overdue).length, 1);
  const weekly = items.projectRecurring({ ...sub, frequency: 'weekly', nextDueDate: '2026-12-14' }, { start: '2026-12-01', end: '2026-12-31' }, '2026-12-13');
  assert.deepEqual(weekly.map((i) => i.date), ['2026-12-14', '2026-12-21', '2026-12-28']);
});

test('cards: statement and due days, current cycle amount, paid hides it, past dues dropped', () => {
  const card = { id: 'c1', name: 'Visa', type: 'CREDIT', archived: false, statementDate: 31, dueDate: 15 };
  const window = { start: '2027-01-01', end: '2027-02-28' };
  const out = items.projectCards([card], window, '2027-01-10', new Map([['c1', { date: '2027-01-15', amount: 1200 }]]));
  const statements = out.filter((i) => i.kindLabel === 'statement').map((i) => i.date);
  assert.deepEqual(statements, ['2027-01-31', '2027-02-28']);
  const dues = out.filter((i) => i.kindLabel === 'due');
  assert.deepEqual(dues.map((i) => [i.date, i.amount]), [['2027-01-15', -1200], ['2027-02-15', null]]);
  const paid = items.projectCards([card], window, '2027-01-10', new Map([['c1', { date: '2027-01-15', amount: 0 }]]));
  assert.equal(paid.some((i) => i.date === '2027-01-15'), false);
  const later = items.projectCards([card], window, '2027-01-20');
  assert.equal(later.some((i) => i.kindLabel === 'due' && i.date === '2027-01-15'), false);
  const overdue = items.projectCards([card], window, '2027-01-20', new Map([['c1', { date: '2027-01-15', amount: 50 }]]));
  assert.equal(overdue.find((i) => i.date === '2027-01-15').overdue, true);
  assert.equal(items.projectCards([{ ...card, archived: true }], window, '2027-01-10').length, 0);
});

test('debts: monthly from today, this month overdue unless paid, settled skipped', () => {
  const debt = { id: 'd1', title: 'Car', dueDate: 5, minimumPayment: 3000, settled: false };
  const out = items.projectDebts([debt], { start: '2026-12-01', end: '2027-01-31' }, '2026-12-13');
  assert.deepEqual(out.map((i) => [i.date, i.overdue]), [['2026-12-05', true], ['2027-01-05', false]]);
  const paid = items.projectDebts([debt], { start: '2026-12-01', end: '2027-01-31' }, '2026-12-13', () => true);
  assert.deepEqual(paid.map((i) => i.date), ['2027-01-05']);
  assert.equal(items.projectDebts([{ ...debt, settled: true }], range, '2026-12-13').length, 0);
});

test('owed: unpaid and partly paid shares, written-off excluded, on the bill date', () => {
  const bill = {
    id: 'b1', title: 'Dinner', expenseTxId: 'e1', createdAt: '2026-12-10T05:00:00.000Z',
    splits: [
      { personName: 'Ann', amount: 300, isPaid: false, repaymentTxId: '' },
      { personName: 'Bo', amount: 300, isPaid: false, repaymentTxId: 'p', payments: [{ txId: 'p', amount: 100, date: '2026-12-11' }] },
      { personName: 'Cy', amount: 300, isPaid: false, repaymentTxId: '', writtenOff: 300 },
      { personName: 'Di', amount: 300, isPaid: true, repaymentTxId: 'q' },
    ],
  };
  const out = items.owedItems([bill], range, (id) => (id === 'e1' ? '2026-12-08' : undefined));
  assert.deepEqual(out.map((i) => [i.title, i.amount, i.date]), [['Ann', 300, '2026-12-08'], ['Bo', 200, '2026-12-08']]);
  const fallback = items.owedItems([bill], range);
  assert.ok(fallback.every((i) => i.date === dates.localKeyFromIso(bill.createdAt)));
});

test('inbox: dated notes are events (timed parsed), others keep their amount', () => {
  const list = [
    { id: 'i1', text: '09:00–10:00 Dentist\nletter', amount: 0, dueDate: '2026-12-14', type: 'note', status: 'pending' },
    { id: 'i2', text: 'Pay Ann', amount: 120, dueDate: '2026-12-15', type: 'to-pay', status: 'pending' },
    { id: 'i3', text: 'Ann pays me', amount: 80, dueDate: '2026-12-15', type: 'to-receive', status: 'resolved' },
    { id: 'i4', text: 'Undated', amount: 0, dueDate: '', type: 'note', status: 'pending' },
  ];
  const out = items.inboxItems(list, range);
  assert.equal(out.length, 3);
  assert.deepEqual([out[0].source, out[0].start, out[0].end, out[0].title, out[0].detail], ['event', '09:00', '10:00', 'Dentist', 'letter']);
  assert.deepEqual([out[1].source, out[1].amount, out[1].planned], ['inbox', -120, true]);
  assert.deepEqual([out[2].amount, out[2].done, out[2].planned], [80, true, false]);
});

test('planning: cards, milestones and projects with due dates; archived skipped', () => {
  const data = {
    projects: [{ id: 'p1', name: 'House', state: 'active', dueDate: '2027-01-20' }, { id: 'p2', name: 'Old', state: 'archived', dueDate: '2027-01-21' }],
    statuses: [{ id: 'st-done', kind: 'done' }, { id: 'st-todo', kind: 'todo' }],
    milestones: [{ id: 'm1', projectId: 'p1', title: 'Permit', dueDate: '2027-01-05', state: 'closed' }],
    items: [
      { id: 'c1', projectId: 'p1', statusId: 'st-todo', title: 'Paint', dueDate: '2026-12-20', archivedAt: '', completedAt: '' },
      { id: 'c2', projectId: 'p1', statusId: 'st-done', title: 'Tiles', dueDate: '2026-12-21', archivedAt: '', completedAt: '' },
      { id: 'c3', projectId: 'p1', statusId: 'st-todo', title: 'Gone', dueDate: '2026-12-22', archivedAt: '2026-12-01', completedAt: '' },
      { id: 'c4', projectId: 'p2', statusId: 'st-todo', title: 'Archived project', dueDate: '2026-12-23', archivedAt: '', completedAt: '' },
    ],
  };
  const out = items.planningItems(data, range);
  assert.deepEqual(out.map((i) => [i.title, i.done]), [['Paint', false], ['Tiles', true], ['Permit', true], ['House', false]]);
});

test('goals, notes and investments', () => {
  const goals = items.goalItems([
    { id: 'g1', title: 'Bike', deadline: '2027-02-01', purchased: false, purchasedAt: '', remaining: 4000, complete: false },
    { id: 'g2', title: 'Phone', deadline: '', purchased: true, purchasedAt: '2026-12-02', remaining: 0, complete: true },
  ], range);
  assert.deepEqual(goals.map((i) => [i.date, i.kindLabel, i.amount]), [['2027-02-01', 'deadline', -4000], ['2026-12-02', 'purchased', null]]);
  const notes = items.noteItems([{ id: 'n1', title: '', body: '\n  First line\nmore', createdAt: new Date(2026, 11, 3, 23, 50).toISOString() }], range);
  assert.deepEqual([notes[0].date, notes[0].title], ['2026-12-03', 'First line']);
  const inv = items.investmentItems([{ id: 'l1', symbol: 'AAPL', buyDate: '2026-12-01', status: 'sold', sellDate: '2027-01-02', sellPrice: 10, quantity: 3, costBasis: 25 }], range);
  assert.deepEqual(inv.map((i) => [i.kindLabel, i.amount]), [['buy', -25], ['sell', 30]]);
});

/* ---- index and totals ---- */

test('day index: totals equal Activity (sumTotals) per day, transfers and projections excluded', () => {
  const rows = [
    tx('a', '2026-12-13', 'income', 1200),
    tx('b', '2026-12-13', 'expense', 450),
    tx('c', '2026-12-13', 'transfer', 999),
    tx('d', '2026-12-20', 'expense', 100, { installmentIndex: '2/10' }),
    tx('a', '2026-12-13', 'income', 1200), // duplicate from a second key
    tx('x', '2026-11-30', 'expense', 7), // outside the range
  ];
  const sub = { id: 's1', name: 'Gym', amount: 500, frequency: 'monthly', nextDueDate: '2026-12-13', category: '' };
  const others = items.projectRecurring(sub, { start: '2026-12-01', end: '2026-12-31' }, '2026-12-13');
  const index = buildDayIndex(rows, others, { start: '2026-12-01', end: '2026-12-31' }, '2026-12-13');
  const day = dayOf(index, '2026-12-13');
  assert.deepEqual(day.totals, sumTotals([rows[0], rows[1], rows[2]]));
  assert.deepEqual([day.totals.income, day.totals.expense, day.totals.net, day.totals.transfers], [1200, 450, 750, 1]);
  assert.equal(day.counts.bill, 1);
  assert.equal(day.items[0].source, 'bill'); // planned bill before the money
  const later = dayOf(index, '2026-12-20');
  assert.equal(later.items[0].scheduled, true);
  assert.equal(later.totals.expense, 100); // installments count, as in Activity
  assert.equal(dayOf(index, '2026-11-30').items.length, 0);
  const summary = monthSummary(index, '2026-12', '2026-12-13');
  assert.deepEqual([summary.totals.income, summary.totals.expense, summary.totals.net], [1200, 550, 650]);
  assert.equal(summary.billsDue, 500);
  const on = { ...items.DEFAULT_SOURCE_ON, bill: false };
  assert.deepEqual(visibleSources(day, on), ['income', 'expense', 'transfer']);
  assert.equal(countSources(index, { start: '2026-12-01', end: '2026-12-31' }).expense, 2);
});

test('timed events sort after all-day items, by start time', () => {
  const list = items.inboxItems([
    { id: 'e2', text: '14:00 Late', dueDate: '2026-12-14', type: 'note', status: 'pending', amount: 0 },
    { id: 'e1', text: '09:00 Early', dueDate: '2026-12-14', type: 'note', status: 'pending', amount: 0 },
    { id: 'e3', text: 'All day', dueDate: '2026-12-14', type: 'note', status: 'pending', amount: 0 },
  ], range);
  const index = buildDayIndex([], list, range, '2026-12-13');
  assert.deepEqual(dayOf(index, '2026-12-14').items.map((i) => i.title), ['All day', 'Early', 'Late']);
});

/* ---- prefs ---- */

test('calendar prefs ride the UiPrefs layout envelope and sanitise', () => {
  const p = { weekStart: 1, sources: { investment: true, note: false }, yearMetric: 'net', placeByRecordedTime: false, updatedAt: 5 };
  const json = prefs.serializeCalendarPrefs(p);
  const parsed = JSON.parse(json);
  assert.equal(parsed.v, 1);
  assert.deepEqual(parsed.cards, []);
  assert.equal(parsed.kind, 'calendar');
  assert.deepEqual(prefs.sanitizeCalendarPrefs(json), p);
  assert.deepEqual(prefs.sanitizeCalendarPrefs('{"v":1,"cards":[]}'), prefs.defaultCalendarPrefs());
  assert.deepEqual(prefs.sanitizeCalendarPrefs({ kind: 'calendar', format: 1, weekStart: 3, sources: { bogus: true, bill: 'yes' }, yearMetric: 'x' }), prefs.defaultCalendarPrefs());
  const on = prefs.sourcesOn(p);
  assert.equal(on.investment, true);
  assert.equal(on.note, false);
  assert.equal(prefs.sourcesOn(prefs.defaultCalendarPrefs()).investment, false);
});

/* ---- step 2 ---- */

test('recurring: drift after a shorter month is flagged, the clamp itself is not', () => {
  const range = { start: '2027-01-01', end: '2027-05-31' };
  const sub = { id: 's', name: 'Rent', amount: 100, frequency: 'monthly', nextDueDate: '2027-01-31', category: 'Home' };
  const got = items.projectRecurring(sub, range, '2027-01-01').map((each) => [each.date, each.driftFromDay]);
  assert.deepEqual(got, [
    ['2027-01-31', undefined],
    ['2027-02-28', undefined], // February is short: a clamp, not a drift
    ['2027-03-28', 31], // March has a 31st: the server's date drifted
    ['2027-04-28', 31],
    ['2027-05-28', 31],
  ]);
  const weekly = items.projectRecurring({ ...sub, frequency: 'weekly' }, range, '2027-01-01');
  assert.ok(weekly.every((each) => each.driftFromDay === undefined));
});

test('Home inbox: only past-dated pending notes leave the card; money items always stay', async () => {
  const { isPastNote, inboxTitle, summarizeInbox } = await import('../src/lib/inbox.ts');
  const today = '2026-12-13';
  const row = (type, dueDate, status = 'pending', text = 'x') => ({ id: `${type}${dueDate}${status}`, text, amount: type === 'note' ? 0 : 50, dueDate, type, status });
  assert.equal(isPastNote(row('note', '2026-12-12'), today), true);
  assert.equal(isPastNote(row('note', '2026-12-13'), today), false); // today stays
  assert.equal(isPastNote(row('note', ''), today), false); // undated stays
  assert.equal(isPastNote(row('to-pay', '2026-12-01'), today), false);
  assert.equal(isPastNote(row('to-receive', '2026-12-01'), today), false);
  const kept = [row('note', '2026-12-12'), row('to-pay', '2026-12-01'), row('note', '2026-12-20')].filter((each) => !isPastNote(each, today));
  assert.equal(summarizeInbox(kept, today).pending, 2);
  assert.equal(summarizeInbox(kept, today).owed, 50);
  assert.equal(inboxTitle(row('note', '', 'pending', '09:00–10:00 Dentist\nBring the letter')), '09:00–10:00 Dentist');
});

test('event form round trip: what is saved reads back the same', () => {
  const fields = { start: '09:30', end: '11:00', title: 'Dentist', description: 'Line one\nLine two' };
  const text = formatEventText(fields);
  assert.deepEqual(parseEventText(text), fields);
  assert.equal(eventCharsLeft(fields), EVENT_TEXT_MAX - text.length);
  const allDay = { start: null, end: null, title: 'Pay day', description: '' };
  assert.deepEqual(parseEventText(formatEventText(allDay)), allDay);
});

/* ---- step 3 ---- */

test('time grid: overlapping events share lanes, chains count, no end means 30 minutes', async () => {
  const { placeTimed, DEFAULT_MINUTES } = await import('../src/lib/calendar/timeGrid.ts');
  const ev = (id, start, end = null) => ({ id, source: 'event', date: '2026-12-14', start, end, title: id, detail: '', amount: null, planned: false, scheduled: false, overdue: false, done: false, ref: { kind: 'inbox', id } });
  const placed = placeTimed([ev('a', '09:00', '10:00'), ev('b', '09:30', '10:30'), ev('c', '10:15', '11:00'), ev('d', '12:00'), ev('allday', null)]);
  const by = Object.fromEntries(placed.map((p) => [p.item.id, p]));
  assert.equal(placed.length, 4); // the all-day item is not placed
  assert.deepEqual([by.a.lane, by.b.lane, by.c.lane], [0, 1, 0]); // c reuses a's lane
  assert.deepEqual([by.a.lanes, by.b.lanes, by.c.lanes], [2, 2, 2]); // one cluster through b
  assert.deepEqual([by.d.lane, by.d.lanes, by.d.end - by.d.start], [0, 1, DEFAULT_MINUTES]);
});

test('range summary: a week sums its own days; the month summary is the month range', () => {
  const rows = [tx('w1', '2026-12-07', 'income', 100), tx('w2', '2026-12-13', 'expense', 40), tx('out', '2026-12-14', 'expense', 5)];
  const range = { start: '2026-11-29', end: '2027-01-02' };
  const index = buildDayIndex(rows, [], range, '2026-12-13');
  const week = rangeSummary(index, { start: '2026-12-07', end: '2026-12-13' }, '2026-12-13');
  assert.deepEqual([week.totals.income, week.totals.expense, week.totals.net], [100, 40, 60]);
  const month = monthSummary(index, '2026-12', '2026-12-13');
  assert.deepEqual(month, rangeSummary(index, { start: '2026-12-01', end: '2026-12-31' }, '2026-12-13'));
  assert.equal(month.totals.expense, 45);
});

/* ---- step 4 ---- */

test('heatmap: quartile levels by size, empty days left out, net keeps its sign', async () => {
  const { buildHeatmap } = await import('../src/lib/calendar/heatmap.ts');
  const rows = [10, 20, 30, 40, 50, 60, 70, 1000].map((amount, i) => tx(`e${i}`, `2026-03-${String(i + 1).padStart(2, '0')}`, 'expense', amount));
  rows.push(tx('i1', '2026-03-01', 'income', 100));
  const range = { start: '2026-01-01', end: '2026-12-31' };
  const index = buildDayIndex(rows, [], range, '2026-12-13');
  const expense = buildHeatmap(index, range, 'expense');
  assert.equal(expense.days.size, 8);
  assert.equal(expense.days.get('2026-03-01').level, 1);
  assert.equal(expense.days.get('2026-03-08').level, 4); // the outlier is one level, not the whole scale
  assert.ok(expense.days.get('2026-03-04').level <= 2);
  assert.equal(expense.max, 1000);
  const net = buildHeatmap(index, range, 'net');
  assert.equal(net.days.get('2026-03-01').negative, false); // +100 − 10
  assert.equal(net.days.get('2026-03-02').negative, true);
  const income = buildHeatmap(index, range, 'income');
  assert.deepEqual([...income.days.keys()], ['2026-03-01']);
});

/* ---- step 5 ---- */

test('filters: only changes from the defaults are stored; counts cover the range', async () => {
  const { rangeCounts } = await import('../src/lib/calendar/dayIndex.ts');
  let p = prefs.defaultCalendarPrefs();
  p = prefs.withSource(p, 'note', false);
  p = prefs.withSource(p, 'investment', true);
  assert.deepEqual(p.sources, { note: false, investment: true });
  p = prefs.withSource(p, 'note', true);
  p = prefs.withSource(p, 'investment', false);
  assert.deepEqual(p.sources, {});
  assert.equal(prefs.sourcesOn(p).investment, false);

  const range = { start: '2026-03-01', end: '2026-03-31' };
  const rows = [tx('a', '2026-03-02', 'expense', 5), tx('b', '2026-03-03', 'income', 9), tx('c', '2026-04-01', 'expense', 1)];
  const index = buildDayIndex(rows, [], { start: '2026-02-23', end: '2026-04-05' }, '2026-03-15');
  assert.deepEqual(rangeCounts(index, range), { expense: 1, income: 1 });
});

test('text on a saved accent keeps 4.5:1; a passing theme colour is left alone', async () => {
  const { readableOnAccent } = await import('../src/lib/accentContrast.ts');
  const { contrastRatio } = await import('../src/lib/explorerPalette.ts');
  // Dark theme text (#050c1e) on the default saved accent: 4.1:1 → white.
  assert.equal(readableOnAccent('#3768f5', '#050c1e'), '#ffffff');
  assert.ok(contrastRatio('#ffffff', '#3768f5') >= 4.5);
  // Light theme: white already passes.
  assert.equal(readableOnAccent('#3768f5', '#ffffff'), null);
  // The dark theme's own accent with its own text: unchanged.
  assert.equal(readableOnAccent('#5d8bff', '#050c1e'), null);
  // A pale accent with white text → black.
  assert.equal(readableOnAccent('#ffe08a', '#ffffff'), '#000000');
  // Unparseable: no change.
  assert.equal(readableOnAccent('var(--x)', '#ffffff'), null);
});
