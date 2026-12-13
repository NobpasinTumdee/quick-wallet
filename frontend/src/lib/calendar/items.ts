/**
 * What the calendar shows, from every source, as one item shape — plus the
 * projections of things that repeat (recurring bills, card statement and due
 * days, debt due days). Pure: the tests and the benchmark load it directly.
 *
 * Real vs planned:
 *  - `planned` items are projections (a bill not paid yet, a card due day).
 *    They are drawn in outline and never count in a day's totals.
 *  - `scheduled` items are real, future-dated transactions (installment
 *    chunks). They count, as they do in Activity, and only look different.
 */

import { advanceDueDate } from '../recurrence';
import { cycleDayInMonth, dueDateFor } from '../creditMath';
import { shareState } from '../splitShares';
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
import type { PlanningData } from '../../types/planning';
import { type DateKey, type DateRange, addDays, daysInMonth, inRange, localKeyFromIso, periodOf, periodsIn } from './dates';
import { parseEventText } from './eventText';

export const CALENDAR_SOURCES = [
  'income',
  'expense',
  'transfer',
  'bill',
  'card',
  'debt',
  'owed',
  'planning',
  'goal',
  'note',
  'inbox',
  'event',
  'investment',
] as const;
export type CalendarSource = (typeof CALENDAR_SOURCES)[number];

/** On unless the user turns them off; investments start off. */
export const DEFAULT_SOURCE_ON: Record<CalendarSource, boolean> = {
  income: true,
  expense: true,
  transfer: true,
  bill: true,
  card: true,
  debt: true,
  owed: true,
  planning: true,
  goal: true,
  note: true,
  inbox: true,
  event: true,
  investment: false,
};

/** Order inside a day: what needs attention first, the money last (the day's money line already sums it). */
const SOURCE_ORDER: Record<CalendarSource, number> = {
  event: 0,
  bill: 1,
  card: 2,
  debt: 3,
  inbox: 4,
  owed: 5,
  planning: 6,
  goal: 7,
  note: 8,
  income: 9,
  expense: 10,
  transfer: 11,
  investment: 12,
};

export type CalendarRefKind =
  | 'transaction'
  | 'subscription'
  | 'wallet'
  | 'debt'
  | 'split'
  | 'planItem'
  | 'milestone'
  | 'project'
  | 'goal'
  | 'note'
  | 'inbox'
  | 'investment';

export interface CalendarItem {
  /** Unique within the calendar: `${source}:${rowId}:${date}` (plus a suffix where one row makes two items). */
  id: string;
  source: CalendarSource;
  date: DateKey;
  /** `HH:MM` for timed events; null for everything else. */
  start: string | null;
  end: string | null;
  title: string;
  /** A short second line: the person, the wallet, "Statement closes"… */
  detail: string;
  /** Signed money where the item has an amount: + comes in, − goes out. */
  amount: number | null;
  planned: boolean;
  scheduled: boolean;
  overdue: boolean;
  done: boolean;
  ref: { kind: CalendarRefKind; id: string; parentId?: string };
  /** For the card due item of the current cycle: whether the amount is known. */
  kindLabel?: 'statement' | 'due' | 'deadline' | 'purchased' | 'buy' | 'sell' | 'milestone' | 'project';
  /**
   * A recurring bill set for this day of the month that lands earlier here
   * although the month is long enough: after a shorter month the server keeps
   * the earlier day (31st → 28 Feb → 28 Mar). Only projected occurrences.
   */
  driftFromDay?: number;
  /**
   * Transactions only: the `HH:MM` the row was recorded at, when it can be
   * believed (same local day, not a bulk write — see txTime.ts). Kept apart
   * from `start`: whether it places the item is the person's choice
   * (`placeByRecordedTime`), and it is always shown as "recorded".
   */
  recorded?: string | null;
  /** Transactions only: the wallet(s) and category, for the time grid. */
  walletId?: string;
  toWalletId?: string;
  category?: string;
}

/** The time an item sits at in a day: its own, else (when asked) a transaction's recorded time. */
export function startOf(entry: CalendarItem, byRecorded: boolean): string | null {
  return entry.start ?? (byRecorded ? entry.recorded ?? null : null);
}

/**
 * A day's items by time of day (phones' week list and the day sheet): timed
 * ones first in time order, then the rest in their usual order.
 */
export function inTimeOrder(items: readonly CalendarItem[], byRecorded: boolean): CalendarItem[] {
  const timed: { entry: CalendarItem; at: string; index: number }[] = [];
  const rest: CalendarItem[] = [];
  items.forEach((entry, index) => {
    const at = startOf(entry, byRecorded);
    if (at) timed.push({ entry, at, index });
    else rest.push(entry);
  });
  timed.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.index - b.index));
  return [...timed.map((each) => each.entry), ...rest];
}

function item(partial: Omit<CalendarItem, 'start' | 'end' | 'detail' | 'amount' | 'planned' | 'scheduled' | 'overdue' | 'done'> & Partial<CalendarItem>): CalendarItem {
  return {
    start: null,
    end: null,
    detail: '',
    amount: null,
    planned: false,
    scheduled: false,
    overdue: false,
    done: false,
    ...partial,
  };
}

export function compareItems(a: CalendarItem, b: CalendarItem): number {
  const timed = Number(a.start !== null) - Number(b.start !== null);
  if (timed) return timed;
  if (a.start && b.start && a.start !== b.start) return a.start < b.start ? -1 : 1;
  return SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
}

/* ---- Transactions ---- */

export function transactionItem(tx: Transaction, today: DateKey, recorded: string | null = null): CalendarItem {
  const amount = Number(tx.amount) || 0;
  const source: CalendarSource = tx.type === 'income' ? 'income' : tx.type === 'expense' ? 'expense' : 'transfer';
  return item({
    id: `tx:${tx.id}`,
    source,
    date: tx.date,
    title: String(tx.note || tx.category || '').trim(),
    detail: tx.installmentIndex ? tx.installmentIndex : tx.category,
    amount: source === 'income' ? amount : source === 'expense' ? -amount : amount,
    scheduled: tx.date > today,
    ref: { kind: 'transaction', id: tx.id },
    recorded,
    walletId: tx.walletId,
    toWalletId: tx.toWalletId || undefined,
    category: tx.category,
  });
}

/* ---- Recurring bills ---- */

const MAX_STEPS = 2000;

/**
 * A recurring bill's occurrences inside `range`. Paying it moves
 * `nextDueDate` on, so projecting from there never repeats a bill that has
 * become a real transaction. A `nextDueDate` already past is one overdue
 * occurrence; later past steps are not invented.
 */
export function projectRecurring(sub: Subscription, range: DateRange, today: DateKey): CalendarItem[] {
  const out: CalendarItem[] = [];
  let date = sub.nextDueDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? ''))) return out;
  const anchorDay = Number(date.slice(8, 10));
  const drifted = (on: DateKey) => {
    if (sub.frequency === 'weekly') return undefined;
    const day = Number(on.slice(8, 10));
    const [y, m] = on.split('-').map(Number);
    /* Earlier than the day this month could have held (the 30th in April for a bill on the 31st). */
    return day < Math.min(anchorDay, daysInMonth(y, m)) ? anchorDay : undefined;
  };
  const make = (on: DateKey, overdue: boolean) =>
    item({
      driftFromDay: drifted(on),
      id: `bill:${sub.id}:${on}`,
      source: 'bill',
      date: on,
      title: sub.name,
      detail: sub.category,
      amount: -(Number(sub.amount) || 0),
      planned: true,
      overdue,
      ref: { kind: 'subscription', id: sub.id },
    });
  if (date < today) {
    if (inRange(date, range)) out.push(make(date, true));
    let steps = 0;
    while (date < today && steps < MAX_STEPS) {
      date = advanceDueDate(date, sub.frequency);
      steps += 1;
    }
  }
  let steps = 0;
  while (date <= range.end && steps < MAX_STEPS) {
    if (date >= range.start) out.push(make(date, false));
    const next = advanceDueDate(date, sub.frequency);
    if (next <= date) break;
    date = next;
    steps += 1;
  }
  return out;
}

/* ---- Credit cards ---- */

export interface CardDue {
  /** The current cycle's due date and what is still owed on it. */
  date: DateKey;
  amount: number;
}

/**
 * Statement closes and payment due days of each card, inside `range`.
 * Due days before today are left out (whether they were paid is unknown),
 * except the current cycle's, which `current` describes: shown with its
 * amount, marked overdue when past, and hidden once nothing is owed.
 */
export function projectCards(
  wallets: readonly WalletBalance[],
  range: DateRange,
  today: DateKey,
  current: ReadonlyMap<string, CardDue> = new Map(),
): CalendarItem[] {
  const out: CalendarItem[] = [];
  /* A close in the month before the range can fall due inside it. */
  const periods = periodsIn({ start: addDays(range.start, -62), end: range.end });
  for (const wallet of wallets) {
    if (wallet.type !== 'CREDIT' || wallet.archived) continue;
    const known = current.get(wallet.id);
    if (wallet.statementDate >= 1) {
      for (const period of periods) {
        const [y, m] = period.split('-').map(Number);
        const close = cycleDayInMonth(y, m - 1, wallet.statementDate);
        if (inRange(close, range)) {
          out.push(
            item({
              id: `card:${wallet.id}:${close}:s`,
              source: 'card',
              date: close,
              title: wallet.name,
              kindLabel: 'statement',
              planned: close > today,
              ref: { kind: 'wallet', id: wallet.id },
            }),
          );
        }
        if (wallet.dueDate >= 1) {
          const due = dueDateFor(close, wallet.dueDate);
          if (!due || !inRange(due, range)) continue;
          const isCurrent = known?.date === due;
          if (isCurrent) {
            if (!(known!.amount > 0)) continue;
          } else if (due < today) {
            continue;
          }
          out.push(
            item({
              id: `card:${wallet.id}:${due}:d`,
              source: 'card',
              date: due,
              title: wallet.name,
              kindLabel: 'due',
              amount: isCurrent ? -known!.amount : null,
              planned: true,
              overdue: isCurrent && due < today,
              ref: { kind: 'wallet', id: wallet.id },
            }),
          );
        }
      }
    }
  }
  return dedupe(out);
}

/* ---- Debt ---- */

/**
 * A debt's monthly due day inside `range`, from today on, while it is not
 * settled. This month's due day already passed counts as overdue unless
 * `paidThisMonth` says a payment was recorded.
 */
export function projectDebts(
  debts: readonly Debt[],
  range: DateRange,
  today: DateKey,
  paidThisMonth: (debt: Debt) => boolean = () => false,
): CalendarItem[] {
  const out: CalendarItem[] = [];
  const periods = periodsIn(range);
  for (const debt of debts) {
    if (debt.settled || !(debt.dueDate >= 1)) continue;
    for (const period of periods) {
      const [y, m] = period.split('-').map(Number);
      const due = cycleDayInMonth(y, m - 1, debt.dueDate);
      if (!inRange(due, range)) continue;
      let overdue = false;
      if (due < today) {
        if (period !== periodOf(today) || paidThisMonth(debt)) continue;
        overdue = true;
      }
      out.push(
        item({
          id: `debt:${debt.id}:${due}`,
          source: 'debt',
          date: due,
          title: debt.title,
          amount: debt.minimumPayment > 0 ? -debt.minimumPayment : null,
          planned: true,
          overdue,
          ref: { kind: 'debt', id: debt.id },
        }),
      );
    }
  }
  return out;
}

/* ---- Who owes you ---- */

/**
 * One item per share still owed (paid and written-off parts excluded), on
 * the bill's date: its expense transaction's date when that row is known,
 * otherwise the local day the bill was created.
 */
export function owedItems(
  bills: readonly BillSplit[],
  range: DateRange,
  expenseDate: (txId: string) => DateKey | undefined = () => undefined,
): CalendarItem[] {
  const out: CalendarItem[] = [];
  for (const bill of bills) {
    const date = (bill.expenseTxId && expenseDate(bill.expenseTxId)) || localKeyFromIso(bill.createdAt);
    if (!date || !inRange(date, range)) continue;
    bill.splits.forEach((share, index) => {
      const state = shareState(share);
      if (state.settled || !(state.remaining > 0)) return;
      out.push(
        item({
          id: `owed:${bill.id}:${index}`,
          source: 'owed',
          date,
          title: share.personName,
          detail: bill.title,
          amount: state.remaining,
          ref: { kind: 'split', id: bill.id },
        }),
      );
    });
  }
  return out;
}

/* ---- Goals, notes, planning, inbox, investments ---- */

export function goalItems(goals: readonly Goal[], range: DateRange): CalendarItem[] {
  const out: CalendarItem[] = [];
  for (const goal of goals) {
    if (goal.deadline && !goal.purchased && inRange(goal.deadline, range)) {
      out.push(
        item({
          id: `goal:${goal.id}:${goal.deadline}:d`,
          source: 'goal',
          date: goal.deadline,
          title: goal.title,
          kindLabel: 'deadline',
          amount: goal.remaining > 0 ? -goal.remaining : null,
          planned: true,
          done: goal.complete,
          ref: { kind: 'goal', id: goal.id },
        }),
      );
    }
    if (goal.purchasedAt && inRange(goal.purchasedAt, range)) {
      out.push(
        item({
          id: `goal:${goal.id}:${goal.purchasedAt}:p`,
          source: 'goal',
          date: goal.purchasedAt,
          title: goal.title,
          kindLabel: 'purchased',
          done: true,
          ref: { kind: 'goal', id: goal.id },
        }),
      );
    }
  }
  return out;
}

export function noteItems(notes: readonly Note[], range: DateRange): CalendarItem[] {
  const out: CalendarItem[] = [];
  for (const note of notes) {
    const date = localKeyFromIso(note.createdAt);
    if (!date || !inRange(date, range)) continue;
    const title = note.title.trim() || note.body.split('\n').find((line) => line.trim())?.trim() || '';
    out.push(item({ id: `note:${note.id}`, source: 'note', date, title: title.slice(0, 120), ref: { kind: 'note', id: note.id } }));
  }
  return out;
}

export function planningItems(data: PlanningData | null | undefined, range: DateRange): CalendarItem[] {
  if (!data) return [];
  const out: CalendarItem[] = [];
  const projects = new Map(data.projects.map((p) => [p.id, p]));
  const doneStatus = new Set(data.statuses.filter((s) => s.kind === 'done').map((s) => s.id));
  const live = (projectId: string) => {
    const project = projects.get(projectId);
    return project !== undefined && project.state !== 'archived';
  };
  for (const card of data.items) {
    if (!card.dueDate || card.archivedAt || !live(card.projectId) || !inRange(card.dueDate, range)) continue;
    out.push(
      item({
        id: `plan:${card.id}`,
        source: 'planning',
        date: card.dueDate,
        title: card.title,
        detail: projects.get(card.projectId)?.name ?? '',
        planned: true,
        done: doneStatus.has(card.statusId) || Boolean(card.completedAt),
        ref: { kind: 'planItem', id: card.id, parentId: card.projectId },
      }),
    );
  }
  for (const milestone of data.milestones) {
    if (!milestone.dueDate || !live(milestone.projectId) || !inRange(milestone.dueDate, range)) continue;
    out.push(
      item({
        id: `plan-m:${milestone.id}`,
        source: 'planning',
        date: milestone.dueDate,
        title: milestone.title,
        detail: projects.get(milestone.projectId)?.name ?? '',
        kindLabel: 'milestone',
        planned: true,
        done: milestone.state === 'closed',
        ref: { kind: 'milestone', id: milestone.id, parentId: milestone.projectId },
      }),
    );
  }
  for (const project of data.projects) {
    if (!project.dueDate || project.state === 'archived' || !inRange(project.dueDate, range)) continue;
    out.push(
      item({
        id: `plan-p:${project.id}`,
        source: 'planning',
        date: project.dueDate,
        title: project.name,
        kindLabel: 'project',
        planned: true,
        ref: { kind: 'project', id: project.id, parentId: project.id },
      }),
    );
  }
  return out;
}

/** Dated inbox items. `note` items are calendar events (timed or all-day); the other two keep their amount. */
export function inboxItems(items: readonly InboxItem[], range: DateRange): CalendarItem[] {
  const out: CalendarItem[] = [];
  for (const entry of items) {
    if (!entry.dueDate || !inRange(entry.dueDate, range)) continue;
    const done = entry.status === 'resolved';
    if (entry.type === 'note') {
      const fields = parseEventText(entry.text);
      out.push(
        item({
          id: `event:${entry.id}`,
          source: 'event',
          date: entry.dueDate,
          start: fields.start,
          end: fields.end,
          title: fields.title,
          detail: fields.description,
          done,
          ref: { kind: 'inbox', id: entry.id },
        }),
      );
    } else {
      const amount = Number(entry.amount) || 0;
      out.push(
        item({
          id: `inbox:${entry.id}`,
          source: 'inbox',
          date: entry.dueDate,
          title: entry.text,
          amount: amount ? (entry.type === 'to-receive' ? amount : -amount) : null,
          planned: !done,
          done,
          ref: { kind: 'inbox', id: entry.id },
        }),
      );
    }
  }
  return out;
}

export function investmentItems(investments: readonly Investment[], range: DateRange): CalendarItem[] {
  const out: CalendarItem[] = [];
  for (const lot of investments) {
    if (lot.buyDate && inRange(lot.buyDate, range)) {
      out.push(
        item({
          id: `inv:${lot.id}:b`,
          source: 'investment',
          date: lot.buyDate,
          title: lot.symbol,
          kindLabel: 'buy',
          amount: -(Number(lot.costBasis) || 0),
          ref: { kind: 'investment', id: lot.id },
        }),
      );
    }
    if (lot.status === 'sold' && lot.sellDate && inRange(lot.sellDate, range)) {
      out.push(
        item({
          id: `inv:${lot.id}:s`,
          source: 'investment',
          date: lot.sellDate,
          title: lot.symbol,
          kindLabel: 'sell',
          amount: (Number(lot.sellPrice) || 0) * (Number(lot.quantity) || 0),
          ref: { kind: 'investment', id: lot.id },
        }),
      );
    }
  }
  return out;
}

function dedupe(items: CalendarItem[]): CalendarItem[] {
  const seen = new Set<string>();
  return items.filter((entry) => (seen.has(entry.id) ? false : (seen.add(entry.id), true)));
}
