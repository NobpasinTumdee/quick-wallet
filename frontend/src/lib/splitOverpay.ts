/**
 * Bill split overpayment: someone owes 50 and sends back 55.
 *
 * The repayment itself is saved exactly as before (50, category
 * "Reimbursement", by billSplits.markPaid). The extra 5 becomes one ordinary
 * income transaction in the same wallet on the same date. The two are tied
 * together by a short reference in the extra's note — `ref` plus the first
 * eight characters of the repayment's transaction id — which transactions.list
 * `search` (note and category, whole table) can find again. That is what lets
 * "Try again" create only a missing extra, never a second one, and lets undoing
 * the repayment offer to remove the extra too.
 *
 * No partial repayments exist: a share is paid in full or not. Receiving less
 * than owed therefore still records the full share, and the UI says so.
 */

/** Money in whole cents, so 50.1 + 4.9 never becomes 54.99999. */
function cents(value: number): number {
  return Math.round((Number(value) || 0) * 100);
}

export interface OverpaySplit {
  /** What the repayment records: always the share amount. */
  repayment: number;
  /** Received above the share, > 0 only when there is an extra. */
  extra: number;
  /** Received less than owed (and more than 0). */
  short: boolean;
}

/** `received` empty / 0 / not a number means "the amount owed". */
export function splitReceived(owed: number, received: number | null | undefined): OverpaySplit {
  const owedC = cents(owed);
  const gotC = received === null || received === undefined || !Number.isFinite(received) || received <= 0
    ? owedC
    : cents(received);
  return {
    repayment: owedC / 100,
    extra: gotC > owedC ? (gotC - owedC) / 100 : 0,
    short: gotC < owedC,
  };
}

/** "ref 1a2b3c4d" from the repayment transaction's id. */
export function extraRef(repaymentTxId: string): string {
  const compact = String(repaymentTxId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase();
  return compact ? `ref ${compact}` : '';
}

/** Transaction notes are capped at 300 characters by Code.gs. */
export const NOTE_MAX = 300;

/**
 * The extra's note: the translated sentence, then " · ref xxxxxxxx". The
 * sentence is shortened if needed so the reference is never cut off.
 */
export function extraNote(sentence: string, ref: string): string {
  const tail = ref ? ` · ${ref}` : '';
  const room = NOTE_MAX - tail.length;
  const head = sentence.length > room ? `${sentence.slice(0, Math.max(0, room - 1)).trimEnd()}…` : sentence;
  return head + tail;
}

/**
 * The category for the extra: the user's own "Other" (their spelling) when it
 * is in their list — categories are one list, not split by income/expense —
 * otherwise "Reimbursement", the category the repayment itself uses. Never a
 * new category.
 */
export function extraCategory(categories: readonly string[] | undefined): string {
  const other = (categories ?? []).find((c) => String(c).trim().toLowerCase() === 'other');
  return other ? String(other).trim() : 'Reimbursement';
}
