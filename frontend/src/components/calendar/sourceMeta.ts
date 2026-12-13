import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Clock,
  CreditCard,
  FolderKanban,
  HandCoins,
  Inbox,
  Landmark,
  NotebookPen,
  PiggyBank,
  Repeat2,
  TrendingUp,
  type LucideIcon,
} from 'lucide-react';

import type { CalendarItem, CalendarSource } from '../../lib/calendar/items';

/** Every source has an icon as well as a colour: never colour alone. */
export const SOURCE_ICON: Record<CalendarSource, LucideIcon> = {
  income: ArrowDownLeft,
  expense: ArrowUpRight,
  transfer: ArrowLeftRight,
  bill: Repeat2,
  card: CreditCard,
  debt: Landmark,
  owed: HandCoins,
  planning: FolderKanban,
  goal: PiggyBank,
  note: NotebookPen,
  inbox: Inbox,
  event: Clock,
  investment: TrendingUp,
};

export const SOURCE_LABEL = {
  income: 'calendar.sourceIncome',
  expense: 'calendar.sourceExpense',
  transfer: 'calendar.sourceTransfer',
  bill: 'calendar.sourceBill',
  card: 'calendar.sourceCard',
  debt: 'calendar.sourceDebt',
  owed: 'calendar.sourceOwed',
  planning: 'calendar.sourcePlanning',
  goal: 'calendar.sourceGoal',
  note: 'calendar.sourceNote',
  inbox: 'calendar.sourceInbox',
  event: 'calendar.sourceEvent',
  investment: 'calendar.sourceInvestment',
} as const satisfies Record<CalendarSource, string>;

/** Sources whose items are real money rows, summed in the day's money line instead of drawn as chips. */
export const MONEY_SOURCES: ReadonlySet<CalendarSource> = new Set(['income', 'expense', 'transfer']);

/** What an item is, beyond its source: a card's statement or due day, a goal's deadline… */
export const KIND_LABEL = {
  statement: 'calendar.statementCloses',
  due: 'calendar.paymentDue',
  deadline: 'calendar.goalDeadline',
  purchased: 'calendar.goalPurchased',
  milestone: 'calendar.milestoneDue',
  project: 'calendar.projectDue',
  buy: 'calendar.bought',
  sell: 'calendar.sold',
} as const satisfies Record<NonNullable<CalendarItem['kindLabel']>, string>;
