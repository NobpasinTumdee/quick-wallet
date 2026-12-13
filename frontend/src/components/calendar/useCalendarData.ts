import { useEffect, useMemo, useReducer } from 'react';

import { type CacheEntry, getEntry, hasData, prefetch, revalidate, subscribe } from '../../api/cache';
import { buildPath } from '../../api/client';
import { computeCardState } from '../../lib/creditMath';
import { debtPaidThisMonth } from '../../lib/safeSpend';
import { usePlanningCached } from '../../lib/planning/usePlanning';
import { type DateKey, type DateRange, periodOf, periodsIn } from '../../lib/calendar/dates';
import { type DayIndex, buildDayIndex } from '../../lib/calendar/dayIndex';
import {
  type CalendarItem,
  type CalendarSource,
  type CardDue,
  goalItems,
  inboxItems,
  investmentItems,
  noteItems,
  owedItems,
  planningItems,
  projectCards,
  projectDebts,
  projectRecurring,
} from '../../lib/calendar/items';
import type {
  BillSplit,
  Debt,
  Goal,
  InboxItem,
  Investment,
  Note,
  Subscription,
  Transaction,
  WalletBalance,
} from '../../types';

/** The same key Home, Activity and Analytics cache a month under. */
export function periodKey(period: string): string {
  return buildPath('/api/transactions', { period });
}

/**
 * What a `period` request returns at most (Code.gs transactionsList_'s
 * default limit, newest first) — Activity's limit too. A month that comes
 * back this full may have older rows that neither screen has.
 */
export const PERIOD_ROW_LIMIT = 500;

/**
 * The Year view reads a whole year in one request, up to the server's cap.
 * A year that comes back at the cap falls back to its 12 month requests
 * (Activity's, 500 each), so nothing is silently cut at 5000.
 */
export const YEAR_ROW_LIMIT = 5000;

export function yearKey(year: number): string {
  return buildPath('/api/transactions', { from: `${year}-01-01`, to: `${year}-12-31`, limit: YEAR_ROW_LIMIT });
}

/** The unscoped ledger the Cards page reads; also what card amounts need here. */
export const LEDGER_KEY = buildPath('/api/transactions', { limit: 2000 });

const KEY = {
  subscriptions: '/api/subscriptions',
  wallets: '/api/wallets',
  debts: '/api/debts',
  splits: '/api/bill-splits',
  goals: '/api/goals',
  notes: '/api/notes',
  inbox: '/api/inbox',
  investments: '/api/investments',
} as const;

/**
 * Subscribes to cache keys and fetches only the ones with nothing cached.
 *
 * Unlike `useExcelQuery`, mounting does not refresh a key that already has
 * data: switching views or moving inside what is loaded costs no request.
 * Being subscribed keeps the existing rules: focus revalidation and the
 * `invalidate` after every write still refresh these keys.
 */
export function useCacheKeys(keys: readonly string[]): CacheEntry[] {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const joined = keys.join('\n');
  useEffect(() => {
    const list = joined ? joined.split('\n') : [];
    const unsubscribe = list.map((key) => subscribe(key, bump));
    for (const key of list) if (!hasData(key)) void revalidate(key);
    return () => unsubscribe.forEach((off) => off());
  }, [joined]);
  return keys.map((key) => getEntry(key));
}

/* A short id per object, so a list of data identities can be one memo dependency (lists change length as filters do). */
const ids = new WeakMap<object, number>();
let nextId = 1;
function identityKey(values: readonly unknown[]): string {
  return values
    .map((value) => {
      if (!value || typeof value !== 'object') return '-';
      let id = ids.get(value);
      if (!id) ids.set(value, (id = nextId++));
      return id;
    })
    .join(',');
}

function rows<T>(entry: CacheEntry | undefined): T[] {
  return Array.isArray(entry?.data) ? (entry!.data as T[]) : [];
}

export interface CalendarData {
  index: DayIndex;
  /** The month keys' rows for this range (one per id), what the totals are made of. */
  loading: boolean;
  /** Nothing cached yet for the range's transactions: skeleton cells. */
  initialLoading: boolean;
  error: string | null;
  retry: () => void;
  /** Transaction id → date, from every loaded key (for bill dates). */
  transactions: Transaction[];
  wallets: WalletBalance[];
  /** Wallet id → name, from cached lists only (empty when none is cached). */
  walletNames: ReadonlyMap<string, string>;
  /** Inbox rows (when the Inbox or Events filter is on), for editing events. */
  inbox: InboxItem[];
  /** Months (`YYYY-MM`) in the range whose request came back at the row limit: totals may miss older rows. */
  truncated: ReadonlySet<string>;
  /** Year view: the year's one request came back full, so its months were loaded instead. */
  yearFallback: boolean;
}

/**
 * Everything the visible range needs, from the shared cache, and one day
 * index built from it per data version.
 *
 * Transactions come from the month keys the range touches (exactly what
 * Activity shows for those months). Other sources are fetched once and
 * sliced; each only while its filter is on.
 */
export function useCalendarData({
  range,
  on,
  today,
  neighbours,
  inboxStatus,
  year = null,
}: {
  range: DateRange;
  on: Readonly<Record<CalendarSource, boolean>>;
  today: DateKey;
  /** Month periods to warm quietly (Month view only), when not cached. */
  neighbours: readonly string[];
  /** Done / not done waiting on the server, shown at once (id → status). */
  inboxStatus: Readonly<Record<string, InboxItem['status']>>;
  /** Year view: the year's one request (or its months when it comes back full). */
  year?: number | null;
}): CalendarData {
  const periods = useMemo(() => periodsIn(range), [range]);
  const wantCards = on.card;
  const wantDebts = on.debt;

  const wholeYear = year === null ? null : yearKey(year);
  const [yearEntry] = useCacheKeys(wholeYear ? [wholeYear] : []);
  const yearFull = wholeYear !== null && rows<Transaction>(yearEntry).length >= YEAR_ROW_LIMIT;

  const txKeys = useMemo(() => {
    const keys = wholeYear && !yearFull ? [wholeYear] : periods.map(periodKey);
    /* A debt's "paid this month" check reads the current month's rows. */
    if (wantDebts && !keys.includes(periodKey(periodOf(today)))) keys.push(periodKey(periodOf(today)));
    return keys;
  }, [periods, wantDebts, today, wholeYear, yearFull]);

  const sourceKeys = useMemo(() => {
    const keys: string[] = [];
    if (on.bill) keys.push(KEY.subscriptions);
    if (wantCards) keys.push(KEY.wallets, LEDGER_KEY);
    if (wantDebts) keys.push(KEY.debts);
    if (on.owed) keys.push(KEY.splits);
    if (on.goal) keys.push(KEY.goals);
    if (on.note) keys.push(KEY.notes);
    if (on.inbox || on.event) keys.push(KEY.inbox);
    if (on.investment) keys.push(KEY.investments);
    return keys;
  }, [on.bill, wantCards, wantDebts, on.owed, on.goal, on.note, on.inbox, on.event, on.investment]);

  const txEntries = useCacheKeys(txKeys);
  const sourceEntries = useCacheKeys(sourceKeys);
  const planning = usePlanningCached(undefined, 'calendar', on.planning);

  useEffect(() => {
    for (const period of neighbours) {
      const key = periodKey(period);
      if (!hasData(key)) prefetch(key);
    }
  }, [neighbours]);

  const byKey = (key: string) => sourceEntries[sourceKeys.indexOf(key)];

  /* Stable identities: the index rebuilds only when a source's data does. */
  const txVersion = identityKey(txEntries.map((entry) => entry.data));
  const sourceVersion = identityKey(sourceEntries.map((entry) => entry.data));

  /* Every loaded row of the keys, once each; the index keeps only the range's days. */
  const rangeTransactions = useMemo(() => {
    const out: Transaction[] = [];
    const seen = new Set<string>();
    for (const entry of txEntries) {
      for (const tx of rows<Transaction>(entry)) {
        if (!seen.has(tx.id)) {
          seen.add(tx.id);
          out.push(tx);
        }
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txKeys, txVersion]);

  const wallets = rows<WalletBalance>(byKey(KEY.wallets));
  /* Names for the time grid: the list loaded with the Cards filter (the default), else whatever the app
     already has cached — never a request of its own. */
  const cachedWallets = wallets.length ? wallets : rows<WalletBalance>(getEntry(KEY.wallets));
  const walletNamesKey = cachedWallets.map((w) => `${w.id}:${w.name}`).join('|');
  const walletNames = useMemo(
    () => new Map(cachedWallets.map((w) => [w.id, w.name] as const)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [walletNamesKey],
  );

  const inboxData = byKey(KEY.inbox)?.data;
  const inbox = useMemo(() => {
    const list = rows<InboxItem>({ data: inboxData } as CacheEntry);
    if (Object.keys(inboxStatus).length === 0) return list;
    return list.map((row) => (inboxStatus[row.id] && inboxStatus[row.id] !== row.status ? { ...row, status: inboxStatus[row.id] } : row));
  }, [inboxData, inboxStatus]);

  const truncated = useMemo(
    () =>
      new Set(
        periods.filter(
          (period) => rows<Transaction>(txEntries[txKeys.indexOf(periodKey(period))]).length >= PERIOD_ROW_LIMIT,
        ),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [periods, txKeys, txVersion],
  );

  const index = useMemo(() => {
    const others: CalendarItem[] = [];
    const ledger = rows<Transaction>(byKey(LEDGER_KEY));
    const allTx = new Map<string, string>();
    for (const entry of [...txEntries, ...(wantCards ? [byKey(LEDGER_KEY)] : [])]) {
      for (const tx of rows<Transaction>(entry)) allTx.set(tx.id, tx.date);
    }

    if (on.bill) {
      for (const sub of rows<Subscription>(byKey(KEY.subscriptions))) others.push(...projectRecurring(sub, range, today));
    }
    if (wantCards) {
      const current = new Map<string, CardDue>();
      for (const wallet of wallets) {
        if (wallet.type !== 'CREDIT' || wallet.archived) continue;
        if (byKey(LEDGER_KEY)?.data === undefined) continue;
        const state = computeCardState(wallet, ledger, today);
        if (state.paymentDueDate) current.set(wallet.id, { date: state.paymentDueDate, amount: state.statementBalance });
      }
      others.push(...projectCards(wallets, range, today, current));
    }
    if (wantDebts) {
      const monthRows = rows<Transaction>(txEntries[txKeys.indexOf(periodKey(periodOf(today)))]);
      const period = periodOf(today);
      others.push(
        ...projectDebts(rows<Debt>(byKey(KEY.debts)), range, today, (debt) => debtPaidThisMonth(debt, monthRows, period)),
      );
    }
    if (on.owed) others.push(...owedItems(rows<BillSplit>(byKey(KEY.splits)), range, (id) => allTx.get(id)));
    if (on.goal) others.push(...goalItems(rows<Goal>(byKey(KEY.goals)), range));
    if (on.note) others.push(...noteItems(rows<Note>(byKey(KEY.notes)), range));
    if (on.planning) others.push(...planningItems(planning.data, range));
    if (on.inbox || on.event) others.push(...inboxItems(inbox, range));
    if (on.investment) others.push(...investmentItems(rows<Investment>(byKey(KEY.investments)), range));
    return buildDayIndex(rangeTransactions, others, range, today);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, today, rangeTransactions, planning.data, sourceKeys, sourceVersion, txVersion, wantCards, wantDebts, on, inbox]);

  /* Loading = a key the view itself needs has nothing yet (the debt check's extra month does not hold it up). */
  const viewKeys = wholeYear && !yearFull ? [wholeYear] : periods.map(periodKey);
  const missing = viewKeys.some((key) => txEntries[txKeys.indexOf(key)]?.data === undefined);
  const error = [...txEntries, ...sourceEntries].find((entry) => entry.error)?.error ?? null;

  return {
    index,
    loading: [...txEntries, ...sourceEntries].some((entry) => entry.validating) || planning.loading,
    initialLoading: missing && !error,
    error,
    retry: () => {
      for (const key of [...txKeys, ...sourceKeys]) void revalidate(key, { force: true });
    },
    transactions: rangeTransactions,
    wallets,
    walletNames,
    inbox,
    truncated,
    yearFallback: yearFull,
  };
}
