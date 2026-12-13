/**
 * One per-day index per data version: every view reads it, none rebuilds it.
 *
 * A day's money (`totals`) comes from `sumTotals` in lib/txTotals over that
 * day's real transactions, so it is exactly what Activity's day header shows
 * for the same rows: transfers are counted but in neither sum, installment
 * chunks (future-dated real rows) count, projections never do.
 */

import { type TxTotals, sumTotals } from '../txTotals';
import type { Transaction } from '../../types';
import { type DateKey, type DateRange, firstOfPeriod, inRange, lastOfPeriod } from './dates';
import { type CalendarItem, type CalendarSource, compareItems, transactionItem } from './items';
import { bulkStamps, recordedStart } from './txTime';

export interface DayData {
  key: DateKey;
  totals: TxTotals;
  /** Every item that day, sorted, unfiltered. */
  items: CalendarItem[];
  /** Items per source, for dots and the legend. */
  counts: Partial<Record<CalendarSource, number>>;
}

export type DayIndex = Map<DateKey, DayData>;

const ZERO: TxTotals = { income: 0, expense: 0, net: 0, count: 0, transfers: 0 };

export function emptyDay(key: DateKey): DayData {
  return { key, totals: ZERO, items: [], counts: {} };
}

/**
 * Builds the index from the transactions loaded for the visible range (one
 * row per id) and the other sources' items. Rows outside `range` are left
 * out, so a neighbour month's key does not leak into the totals.
 */
export function buildDayIndex(
  transactions: readonly Transaction[],
  others: readonly CalendarItem[],
  range: DateRange,
  today: DateKey,
): DayIndex {
  const rowsByDay = new Map<DateKey, Transaction[]>();
  const itemsByDay = new Map<DateKey, CalendarItem[]>();
  const seen = new Set<string>();
  /* Over every loaded row, not only the range's: a bulk write shows itself across dates. */
  const bulk = bulkStamps(transactions);

  for (const tx of transactions) {
    if (!tx || seen.has(tx.id) || !inRange(tx.date, range)) continue;
    seen.add(tx.id);
    let rows = rowsByDay.get(tx.date);
    if (!rows) rowsByDay.set(tx.date, (rows = []));
    rows.push(tx);
    let list = itemsByDay.get(tx.date);
    if (!list) itemsByDay.set(tx.date, (list = []));
    list.push(transactionItem(tx, today, recordedStart(tx, bulk)));
  }
  for (const entry of others) {
    if (!inRange(entry.date, range)) continue;
    let list = itemsByDay.get(entry.date);
    if (!list) itemsByDay.set(entry.date, (list = []));
    list.push(entry);
  }

  const index: DayIndex = new Map();
  for (const [key, items] of itemsByDay) {
    items.sort(compareItems);
    const counts: Partial<Record<CalendarSource, number>> = {};
    for (const entry of items) counts[entry.source] = (counts[entry.source] ?? 0) + 1;
    const rows = rowsByDay.get(key);
    index.set(key, { key, totals: rows ? sumTotals(rows) : ZERO, items, counts });
  }
  return index;
}

export function dayOf(index: DayIndex, key: DateKey): DayData {
  return index.get(key) ?? emptyDay(key);
}

/** The items a filter set lets through, in the day's order. */
export function visibleItems(day: DayData, on: Readonly<Record<CalendarSource, boolean>>): CalendarItem[] {
  return day.items.filter((entry) => on[entry.source]);
}

/** The sources present in a day that are switched on, in display order, deduped. */
export function visibleSources(day: DayData, on: Readonly<Record<CalendarSource, boolean>>): CalendarSource[] {
  const out: CalendarSource[] = [];
  for (const entry of day.items) {
    if (on[entry.source] && !out.includes(entry.source)) out.push(entry.source);
  }
  return out;
}

/** How many items of each source fall inside `range`, for the legend. */
export function countSources(index: DayIndex, range: DateRange): Record<CalendarSource, number> {
  const out = {} as Record<CalendarSource, number>;
  for (const [key, day] of index) {
    if (!inRange(key, range)) continue;
    for (const [source, n] of Object.entries(day.counts) as [CalendarSource, number][]) {
      out[source] = (out[source] ?? 0) + n;
    }
  }
  return out;
}

export interface MonthSummary {
  totals: TxTotals;
  /** Planned bill, card and debt amounts still ahead (from today) in the month. */
  billsDue: number;
  /** What the month's bills still have owed to you (written-off parts excluded). */
  owed: number;
}

/**
 * The summary bar over any days: a month (Month view), a week or a day.
 * `totals` is `sumTotals` over the rows the index holds for those days —
 * for a month, the same rows Activity shows, so the two can never disagree.
 */
export function rangeSummary(index: DayIndex, range: DateRange, today: DateKey): MonthSummary {
  const rows: Pick<Transaction, 'type' | 'amount'>[] = [];
  let billsDue = 0;
  let owed = 0;
  for (const [key, day] of index) {
    if (!inRange(key, range)) continue;
    for (const entry of day.items) {
      if (entry.ref.kind === 'transaction') {
        rows.push({ type: entry.source as Transaction['type'], amount: Math.abs(entry.amount ?? 0) });
      } else if ((entry.source === 'bill' || entry.source === 'card' || entry.source === 'debt') && entry.planned) {
        if ((key >= today || entry.overdue) && entry.amount) billsDue += Math.abs(entry.amount);
      } else if (entry.source === 'owed' && entry.amount) {
        owed += entry.amount;
      }
    }
  }
  return { totals: sumTotals(rows), billsDue: round2(billsDue), owed: round2(owed) };
}

/** The month bar: `rangeSummary` over the month's own days (not the grid's outside days). */
export function monthSummary(index: DayIndex, period: string, today: DateKey): MonthSummary {
  return rangeSummary(index, { start: firstOfPeriod(period), end: lastOfPeriod(period) }, today);
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Items per source over a range (every source the index holds; a source that is off is not loaded, so it has none). */
export function rangeCounts(index: DayIndex, range: DateRange): Partial<Record<CalendarSource, number>> {
  const out: Partial<Record<CalendarSource, number>> = {};
  for (const [key, day] of index) {
    if (key < range.start || key > range.end) continue;
    for (const [source, count] of Object.entries(day.counts) as [CalendarSource, number][]) {
      out[source] = (out[source] ?? 0) + count;
    }
  }
  return out;
}
