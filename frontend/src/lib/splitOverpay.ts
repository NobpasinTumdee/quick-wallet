/**
 * Bill split overpayment helpers: someone owes 50 and sends back 55.
 *
 * The server's billSplits.recordPayment books what was owed as the repayment
 * and the rest as one extra income row in the same wallet on the same date,
 * its note ending " · ref <first 8 of the repayment's id>" (see
 * lib/splitShares for the amounts). These two helpers are the client's part:
 * the category the extra goes under, and the ref used to find an extra again
 * (including extras written by the earlier client-side flow) when a payment
 * is undone.
 */

/** "ref 1a2b3c4d" from the repayment transaction's id. */
export function extraRef(repaymentTxId: string): string {
  const compact = String(repaymentTxId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase();
  return compact ? `ref ${compact}` : '';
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
