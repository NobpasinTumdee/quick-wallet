/* Transactions placed by recorded time (Calendar Week and Day). The rules
   depend on the local day, so this file pins the app's real zone: Asia/Bangkok,
   UTC+7 with no daylight saving. Each test file runs in its own process. */
process.env.TZ = 'Asia/Bangkok';

import './support/register.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { localStamp, bulkStamps, recordedStart } = await import('../src/lib/calendar/txTime.ts');
const { buildDayIndex } = await import('../src/lib/calendar/dayIndex.ts');
const { inTimeOrder, startOf } = await import('../src/lib/calendar/items.ts');
const { placeTimed, foldLanes, TX_MINUTES } = await import('../src/lib/calendar/timeGrid.ts');
const prefs = await import('../src/lib/calendar/prefs.ts');
const { sumTotals } = await import('../src/lib/txTotals.ts');

const tx = (id, date, createdAt, extra = {}) => ({
  id, userId: 'u', walletId: 'w1', toWalletId: '', type: 'expense', amount: 100, category: 'Food', note: id, date,
  createdAt, installmentGroupId: '', installmentIndex: '', ...extra,
});
const none = new Set();

test('the zone is pinned (UTC+7)', () => {
  assert.equal(new Date('2026-12-13T00:00:00Z').getTimezoneOffset(), -420);
});

test('same local day: placed at the local HH:MM', () => {
  assert.equal(recordedStart(tx('a', '2026-12-13', '2026-12-13T07:32:10.000Z'), none), '14:32');
});

test('timezone edges: 23:59 and 00:01 local', () => {
  /* 23:59 local on the 13th = 16:59Z the 13th. */
  assert.equal(recordedStart(tx('late', '2026-12-13', '2026-12-13T16:59:00.000Z'), none), '23:59');
  /* 00:01 local on the 14th = 17:01Z the 13th: it belongs to the 14th, not the 13th. */
  assert.equal(recordedStart(tx('next', '2026-12-13', '2026-12-13T17:01:00.000Z'), none), null);
  assert.equal(recordedStart(tx('next', '2026-12-14', '2026-12-13T17:01:00.000Z'), none), '00:01');
});

test('a UTC stamp on the previous UTC day still counts by the local day', () => {
  /* 00:01 local on the 13th is 17:01Z on the 12th: same local day as the date. */
  const row = tx('early', '2026-12-13', '2026-12-12T17:01:00.000Z');
  assert.equal(localStamp(row.createdAt).day, '2026-12-13');
  assert.equal(recordedStart(row, none), '00:01');
  /* The UTC date would have said the 12th: a row dated the 12th is not placed. */
  assert.equal(recordedStart({ ...row, date: '2026-12-12' }, none), null);
});

test('back-dated, future-dated, missing and broken stamps stay all-day', () => {
  assert.equal(recordedStart(tx('back', '2026-12-10', '2026-12-13T05:00:00.000Z'), none), null);
  assert.equal(recordedStart(tx('ahead', '2026-12-20', '2026-12-13T05:00:00.000Z'), none), null);
  assert.equal(recordedStart(tx('old', '2026-12-13', ''), none), null);
  assert.equal(recordedStart(tx('bad', '2026-12-13', 'not a date'), none), null);
  assert.equal(localStamp(undefined), null);
});

test('an edit keeps createdAt: same day keeps the time, a new date moves it to all-day', () => {
  const original = tx('e', '2026-12-13', '2026-12-13T03:15:00.000Z');
  assert.equal(recordedStart(original, none), '10:15');
  /* Code.gs keeps createdAt on update; amount or note changes do not matter. */
  assert.equal(recordedStart({ ...original, amount: 999, note: 'changed' }, none), '10:15');
  assert.equal(recordedStart({ ...original, date: '2026-12-11' }, none), null);
});

test('bulk stamp: one createdAt over different dates times none of them', () => {
  const stamp = '2026-10-18T10:45:00.000Z'; // 17:45 local on 18 Oct
  const rows = [
    tx('i1', '2026-07-01', stamp),
    tx('i2', '2026-09-30', stamp),
    tx('i3', '2026-10-18', stamp), // on the stamp's own day: would read 17:45, but it is an import
    tx('i4', '2026-10-18', stamp),
    tx('real', '2026-10-18', '2026-10-18T11:35:00.000Z'),
  ];
  const bulk = bulkStamps(rows);
  assert.deepEqual([...bulk], [stamp]);
  assert.equal(recordedStart(rows[2], bulk), null);
  assert.equal(recordedStart(rows[3], bulk), null);
  assert.equal(recordedStart(rows[4], bulk), '18:35');
});

test('rows written together on one date keep their time (a bill split, two incomes at once)', () => {
  const stamp = '2026-12-11T18:56:00.000Z'; // 01:56 local on the 12th
  const rows = [tx('a', '2026-12-12', stamp, { type: 'income' }), tx('b', '2026-12-12', stamp, { type: 'income' })];
  const bulk = bulkStamps(rows);
  assert.equal(bulk.size, 0);
  assert.equal(recordedStart(rows[0], bulk), '01:56');
});

test('installments share a stamp across months on purpose: only the first month is placed', () => {
  const stamp = '2026-12-13T04:00:00.000Z'; // 11:00 local
  const plan = ['2026-12-13', '2027-01-13', '2027-02-13'].map((date, i) =>
    tx(`p${i}`, date, stamp, { installmentGroupId: 'g1', installmentIndex: `${i + 1}/3` }),
  );
  const bulk = bulkStamps(plan);
  assert.equal(bulk.size, 0);
  assert.equal(recordedStart(plan[0], bulk), '11:00');
  assert.equal(recordedStart(plan[1], bulk), null); // a later month: not its recorded day
  /* …but a different write with the same stamp on another date is a bulk write after all. */
  const withOther = [...plan, tx('other', '2026-12-01', stamp)];
  assert.ok(bulkStamps(withOther).has(stamp));
});

test('the index stores the recorded time on the item; start stays null; totals unchanged', () => {
  const range = { start: '2026-12-01', end: '2026-12-31' };
  const rows = [
    tx('t1', '2026-12-13', '2026-12-13T07:32:00.000Z'),
    tx('t2', '2026-12-13', '2026-12-01T03:00:00.000Z', { type: 'income', amount: 50 }),
  ];
  const index = buildDayIndex(rows, [], range, '2026-12-13');
  const day = index.get('2026-12-13');
  const t1 = day.items.find((e) => e.id.startsWith('tx:t1'));
  const t2 = day.items.find((e) => e.id.startsWith('tx:t2'));
  assert.equal(t1.start, null);
  assert.equal(t1.recorded, '14:32');
  assert.equal(t2.recorded, null);
  assert.equal(t1.walletId, 'w1');
  assert.deepEqual(day.totals, sumTotals(rows));
  assert.equal(startOf(t1, true), '14:32');
  assert.equal(startOf(t1, false), null);
});

test('the bulk rule sees every loaded row, not only the visible range', () => {
  const stamp = '2026-12-13T05:00:00.000Z';
  const rows = [tx('in', '2026-12-13', stamp), tx('out', '2026-11-02', stamp)];
  const index = buildDayIndex(rows, [], { start: '2026-12-13', end: '2026-12-13' }, '2026-12-13');
  assert.equal(index.get('2026-12-13').items[0].recorded, null);
});

test('time order: timed first by time, then the rest; switch off ignores recorded times', () => {
  const index = buildDayIndex(
    [
      tx('late', '2026-12-13', '2026-12-13T12:00:00.000Z'), // 19:00
      tx('early', '2026-12-13', '2026-12-13T01:00:00.000Z'), // 08:00
      tx('allday', '2026-12-13', '2026-12-01T01:00:00.000Z'),
    ],
    [{ id: 'event:x', source: 'event', date: '2026-12-13', start: '09:30', end: null, title: 'Meet', detail: '', amount: null,
       planned: false, scheduled: false, overdue: false, done: false, ref: { kind: 'event', id: 'x' } }],
    { start: '2026-12-13', end: '2026-12-13' },
    '2026-12-13',
  );
  const items = index.get('2026-12-13').items;
  assert.deepEqual(inTimeOrder(items, true).map((e) => e.ref.id), ['early', 'x', 'late', 'allday']);
  const off = inTimeOrder(items, false).map((e) => e.ref.id);
  assert.equal(off[0], 'x');
  assert.equal(off.length, 4);
});

test('placed transactions are 20 minutes; off places only real timed items', () => {
  const index = buildDayIndex([tx('a', '2026-12-13', '2026-12-13T07:32:00.000Z')], [], { start: '2026-12-13', end: '2026-12-13' }, '2026-12-13');
  const items = index.get('2026-12-13').items;
  const [p] = placeTimed(items, true);
  assert.equal(p.start, 14 * 60 + 32);
  assert.equal(p.end - p.start, TX_MINUTES);
  assert.equal(p.recorded, true);
  assert.equal(placeTimed(items, false).length, 0);
  /* 23:50: clipped at midnight, never past the day. */
  const late = buildDayIndex([tx('z', '2026-12-13', '2026-12-13T16:50:00.000Z')], [], { start: '2026-12-13', end: '2026-12-13' }, '2026-12-13');
  assert.equal(placeTimed(late.get('2026-12-13').items, true)[0].end, 24 * 60);
});

test('more lanes than slots fold into one "+N" per cluster', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'].map((id, i) => tx(id, '2026-12-13', `2026-12-13T05:0${i}:00.000Z`)); // 12:00–12:04, all overlapping
  const index = buildDayIndex([...rows, tx('lone', '2026-12-13', '2026-12-13T10:00:00.000Z')], [], { start: '2026-12-13', end: '2026-12-13' }, '2026-12-13');
  const placed = placeTimed(index.get('2026-12-13').items, true);
  assert.equal(placed.find((p) => p.item.ref.id === 'a').lanes, 5);
  const { shown, more } = foldLanes(placed, 3);
  assert.equal(more.length, 1);
  assert.equal(more[0].items.length, 3); // lanes 2..4 folded into the third slot
  assert.equal(more[0].lane, 2);
  assert.equal(more[0].start, 12 * 60 + 2);
  assert.equal(shown.filter((p) => p.lanes === 3).length, 2);
  assert.ok(shown.some((p) => p.item.ref.id === 'lone' && p.lanes === 1)); // a calm cluster is untouched
  assert.equal(shown.length + more[0].items.length, placed.length);
  /* Enough slots: nothing folds. */
  assert.equal(foldLanes(placed, 5).more.length, 0);
});

test('pref: on by default, old prefs without the field read as on, off round-trips', () => {
  assert.equal(prefs.defaultCalendarPrefs().placeByRecordedTime, true);
  const old = prefs.sanitizeCalendarPrefs({ kind: 'calendar', format: 1, weekStart: 1, sources: {}, yearMetric: 'expense' });
  assert.equal(old.placeByRecordedTime, true);
  const off = prefs.sanitizeCalendarPrefs(prefs.serializeCalendarPrefs({ ...old, placeByRecordedTime: false }));
  assert.equal(off.placeByRecordedTime, false);
  assert.equal(prefs.sanitizeCalendarPrefs(prefs.serializeCalendarPrefs(old)).placeByRecordedTime, true);
});
