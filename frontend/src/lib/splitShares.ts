/**
 * Where a bill split share stands: paid, partly paid, written off.
 *
 * Mirrors `shareState_` / `splitsStatus_` / `decorateBillSplit_` in Code.gs
 * rule for rule, so a screen can show a share's status (and patch it
 * optimistically) without waiting for the server. The server stays the
 * authority: every write answers with the bill it decided on.
 *
 * Stored inside the Splits (JSON) cell, no new column:
 *   payments    [{ txId, amount, date, clientId?, extraTxId? }], oldest first
 *   writtenOff  what the user stopped expecting; no transaction is written,
 *               because the whole bill already left the wallet as an expense
 * A share from before these keys existed reads as: isPaid → one payment of
 * the full amount (its repaymentTxId), otherwise none.
 */
import type { BillSplit, BillSplitPayment, BillSplitShare } from '../types';

const cents = (value: unknown) => Math.round((Number(value) || 0) * 100);
const fromCents = (value: number) => value / 100;
/** Half a cent, as the server's SPLIT_EPSILON. */
const EPS_CENTS = 0.5;

export type ShareStatus = 'unpaid' | 'partial' | 'paid' | 'writtenOff' | 'partialWrittenOff';

export interface ShareState {
  amount: number;
  payments: BillSplitPayment[];
  paid: number;
  writtenOff: number;
  /** Still expected back. */
  remaining: number;
  /** Paid or written off: nothing left. */
  settled: boolean;
  fullyPaid: boolean;
  status: ShareStatus;
}

export function sharePayments(share: Partial<BillSplitShare> | null | undefined): BillSplitPayment[] {
  if (!share) return [];
  if (Array.isArray(share.payments)) {
    return share.payments.filter((p) => p && Number(p.amount) > 0);
  }
  if (share.isPaid) {
    return [{ txId: String(share.repaymentTxId || ''), amount: fromCents(cents(share.amount)), date: '' }];
  }
  return [];
}

export function shareState(share: Partial<BillSplitShare> | null | undefined): ShareState {
  const amountC = cents(share?.amount);
  const payments = sharePayments(share);
  const paidC = payments.reduce((sum, p) => sum + cents(p.amount), 0);
  const offC = Math.max(0, cents(share?.writtenOff));
  const remainingC = Math.max(0, amountC - paidC - offC);
  const settled = remainingC <= EPS_CENTS;
  const fullyPaid = paidC >= amountC - EPS_CENTS;
  let status: ShareStatus;
  if (fullyPaid) status = 'paid';
  else if (offC > 0 && settled) status = paidC > 0 ? 'partialWrittenOff' : 'writtenOff';
  else if (paidC > 0) status = 'partial';
  else status = 'unpaid';
  return {
    amount: fromCents(amountC),
    payments,
    paid: fromCents(paidC),
    writtenOff: fromCents(offC),
    remaining: fromCents(remainingC),
    settled,
    fullyPaid,
    status,
  };
}

export interface BillTotals {
  owed: number;
  collected: number;
  writtenOff: number;
  outstanding: number;
  settled: boolean;
  /** Shares still expecting money. */
  peopleOwing: number;
}

/** The bill's figures, as decorateBillSplit_ computes them. */
export function billTotals(splits: readonly Partial<BillSplitShare>[] | null | undefined): BillTotals {
  let owedC = 0;
  let collectedC = 0;
  let offC = 0;
  let owing = 0;
  for (const share of splits ?? []) {
    const state = shareState(share);
    const amountC = cents(state.amount);
    const got = Math.min(cents(state.paid), amountC);
    owedC += amountC;
    collectedC += got;
    offC += Math.min(cents(state.writtenOff), Math.max(0, amountC - got));
    if (!state.settled) owing += 1;
  }
  return {
    owed: fromCents(owedC),
    collected: fromCents(collectedC),
    writtenOff: fromCents(offC),
    outstanding: fromCents(Math.max(0, owedC - collectedC - offC)),
    settled: owing === 0,
    peopleOwing: owing,
  };
}

/** The bill with its figures recomputed from its shares (optimistic patches). */
export function withTotals(bill: BillSplit, splits: BillSplitShare[]): BillSplit {
  const totals = billTotals(splits);
  return {
    ...bill,
    splits,
    recovered: totals.collected,
    writtenOff: totals.writtenOff,
    outstanding: totals.outstanding,
    recoveredPercent: totals.owed > 0 ? (totals.collected / totals.owed) * 100 : 100,
    status: totals.settled ? 'settled' : 'open',
  };
}

/** A share after one more payment / a write-off / an undo, other keys kept. */
export function shareWith(share: BillSplitShare, payments: BillSplitPayment[], writtenOff: number): BillSplitShare {
  const next: BillSplitShare = { ...share, payments, writtenOff: fromCents(Math.max(0, cents(writtenOff))) };
  next.isPaid = shareState(next).fullyPaid;
  next.repaymentTxId = payments.length ? String(payments[payments.length - 1].txId || '') : '';
  return next;
}

export interface PaymentPlan {
  /** Booked against the share. */
  applied: number;
  /** Above what was owed: one extra income row. */
  extra: number;
  /** Left on the share after this payment. */
  leftAfter: number;
  /** Less than what is owed. */
  partial: boolean;
}

/**
 * What a payment of `received` does to a share. Empty / zero / not a number
 * means "what is still owed".
 */
export function planPayment(share: Partial<BillSplitShare>, received: number | null | undefined): PaymentPlan {
  const remainingC = cents(shareState(share).remaining);
  const gotC = received === null || received === undefined || !Number.isFinite(received) || received <= 0
    ? remainingC
    : cents(received);
  const appliedC = Math.min(gotC, remainingC);
  return {
    applied: fromCents(appliedC),
    extra: fromCents(Math.max(0, gotC - remainingC)),
    leftAfter: fromCents(remainingC - appliedC),
    partial: gotC < remainingC,
  };
}
