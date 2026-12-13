/**
 * When a transaction can be placed at a time of day in Week and Day views.
 *
 * Transactions have a `date` and no time. The only clock we have is
 * `createdAt`, when the row was written (see lib/recordedTime.ts for why that
 * is always called "recorded", never the transaction's time). It is used only
 * where it is believable:
 *
 *  1. Same day: `createdAt` falls on the transaction's own `date` in the
 *     device's local time (the same clock the app uses to pick `date`). A
 *     back-dated, later-edited-to-another-day or pre-`createdAt` row stays
 *     all-day. Edits keep `createdAt` (Code.gs parseTransaction_ never sets it),
 *     so moving a row to another day moves it to all-day, and an edit on the
 *     same day keeps its time.
 *  2. Not a bulk write: one exact `createdAt` shared by rows on different
 *     dates is an import or seed, not a moment someone logged money — none of
 *     those rows is placed. Rows of one installment plan share a stamp on
 *     purpose and do not count against each other; several rows written at
 *     once on the same date (a bill split) keep their time.
 *
 * Pure, so the tests can pin the timezone and check the edges.
 */

import type { Transaction } from '../../types';
import type { DateKey } from './dates';

type Stamped = Pick<Transaction, 'id' | 'date' | 'createdAt'> & Partial<Pick<Transaction, 'installmentGroupId'>>;

/** `createdAt` as the local day and `HH:MM`, or null when missing or unparseable. */
export function localStamp(createdAt: string | undefined | null): { day: DateKey; time: string } | null {
  if (!createdAt) return null;
  const at = new Date(createdAt);
  if (Number.isNaN(at.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    day: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
    time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
  };
}

/**
 * Stamps written in bulk: shared by rows from at least two different writes
 * (an installment plan counts as one) that also carry at least two different
 * dates. (Two or more writes and two or more dates always include a pair that
 * differs in both, so this is the whole test.)
 */
export function bulkStamps(rows: readonly Stamped[]): Set<string> {
  const byStamp = new Map<string, { units: Set<string>; dates: Set<string> }>();
  for (const row of rows) {
    const stamp = row?.createdAt;
    if (!stamp) continue;
    let group = byStamp.get(stamp);
    if (!group) byStamp.set(stamp, (group = { units: new Set(), dates: new Set() }));
    group.units.add(row.installmentGroupId || row.id);
    group.dates.add(row.date);
  }
  const out = new Set<string>();
  for (const [stamp, group] of byStamp) {
    if (group.units.size > 1 && group.dates.size > 1) out.add(stamp);
  }
  return out;
}

/** The recorded `HH:MM` to place a transaction at, or null to keep it all-day. */
export function recordedStart(row: Stamped, bulk: ReadonlySet<string>): string | null {
  if (!row.createdAt || bulk.has(row.createdAt)) return null;
  const stamp = localStamp(row.createdAt);
  return stamp && stamp.day === row.date ? stamp.time : null;
}
