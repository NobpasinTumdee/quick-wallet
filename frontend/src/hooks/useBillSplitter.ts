/**
 * Bill splits, and the two writes that reach beyond them into the ledger.
 *
 * ---------------------------------------------------------------------------
 * WHY CREATE AND MARK-PAID ARE NOT `useExcelDB` WRITES
 * ---------------------------------------------------------------------------
 * Both touch two resources at once. Creating a bill writes a BillSplits row
 * *and* an expense Transaction; settling a share writes an income Transaction
 * *and* flips a flag inside the bill. The generic optimistic helper in
 * `useExcelDB` only patches its own collection, so the Wallets and Activity
 * screens would sit stale for the second or two the Apps Script round trip
 * takes — and on this feature the wallet balance is precisely the number the
 * user is watching.
 *
 * So both go through one server handler that writes both halves under the
 * script lock, and the caches are patched here by hand and rolled back as one
 * unit on failure. That is the shape `useSubscriptions.pay` established, for
 * the same reason.
 *
 * The dashboard is deliberately *not* patched, only invalidated. Its payload
 * carries derived figures — net worth, savings rate, budget progress — computed
 * server-side; reimplementing those here to shave a second off one card is how
 * two sources of truth start disagreeing.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE LEDGER ENDS UP SAYING
 * ---------------------------------------------------------------------------
 *   create      expense, the FULL bill, out of the wallet
 *   each repay  income, that one share, back into the same wallet
 *
 * Over the bill's life the pair nets to the payer's own share, which is exactly
 * what they spent. The full amount is expensed up front on purpose: until
 * someone actually pays you back, you really are down the whole bill, and a
 * wallet balance that pretended otherwise would be wrong in the direction that
 * makes people overspend.
 */

import { useCallback, useMemo, useState } from 'react';

import { mutateMatching, invalidate } from '../api/cache';
import { api, buildPath } from '../api/client';
import { toast } from '../lib/toast';
import { CollectionState, useExcelDB } from './useExcelDB';
import { sharePayments, shareState } from '../lib/splitShares';
import {
  BillSplit,
  BillSplitPaymentResult,
  BillSplitResult,
  BillSplitUndoPaymentResult,
  BillSplitUnpaidResult,
  Transaction,
  WalletBalance,
} from '../types';

/** Everything a bill write makes stale. */
const DERIVED = ['/api/bill-splits', '/api/transactions', '/api/wallets', '/api/budgets', '/api/dashboard'];

export interface CreateBillSplitInput {
  title: string;
  totalAmount: number;
  walletId: string;
  note?: string;
  /** `YYYY-MM-DD`. Defaults to today, server-side. */
  date?: string;
  /** The category for the expense row. Defaults to 'Shared'. */
  category?: string;
  splits: { personName: string; amount: number }[];
}

export interface BillSplitterState {
  /** Every bill, newest first. */
  bills: BillSplit[];
  /** Bills with somebody still owing. */
  open: BillSplit[];
  settled: BillSplit[];

  /** Owed to the user across every open bill. */
  totalOutstanding: number;
  /** Recovered across every bill. */
  totalRecovered: number;
  /** How many people, across all open bills, still owe something. */
  peopleOwing: number;

  /** Spending wallets a bill can be paid from. */
  payableFrom: WalletBalance[];

  initialLoading: boolean;
  isValidating: boolean;
  error: string | null;
  mutating: boolean;
  refresh: () => Promise<void>;

  create: (input: CreateBillSplitInput) => Promise<BillSplitResult>;
  /**
   * Corrects a bill that has not started settling.
   *
   * The server refuses once anything has been repaid — a share someone has
   * already paid cannot be rewritten without orphaning the income row that
   * recorded it — so the UI only offers this while every share is outstanding.
   */
  update: (id: string, input: CreateBillSplitInput) => Promise<BillSplitResult>;
  /**
   * Settles one share and books the money back in. Idempotent.
   *
   * `receivingWalletId` is where the money actually arrives. Omitted, the
   * server falls back to the bill's default and then to the wallet that paid —
   * but the UI always asks, because a card-paid dinner is rarely repaid onto
   * the card.
   */
  markPaid: (
    bill: BillSplit,
    index: number,
    receivingWalletId?: string,
    /** When the money arrived. Defaults to today, server-side. */
    date?: string,
  ) => Promise<BillSplitResult>;
  /** Undoes a repayment, removing the income row it wrote. */
  markUnpaid: (bill: BillSplit, index: number) => Promise<BillSplitUnpaidResult>;
  remove: (bill: BillSplit, keepTransactions?: boolean) => Promise<void>;

  /**
   * One payment against a share — all of what is owed, part of it, or more
   * (the rest becomes one extra income row, server-side). `clientId` makes it
   * safe to retry: the server writes nothing for a key it has already seen.
   */
  recordPayment: (bill: BillSplit, index: number, input: RecordPaymentInput) => Promise<BillSplitPaymentResult>;
  /** Removes a share's latest payment (its extra row is reported, not removed). */
  undoPayment: (bill: BillSplit, index: number) => Promise<BillSplitUndoPaymentResult>;
  /** Stops expecting what is left of a share. No transaction. */
  writeOff: (bill: BillSplit, index: number) => Promise<BillSplit>;
  undoWriteOff: (bill: BillSplit, index: number) => Promise<BillSplit>;
  /** The extra income row carrying `ref` in its note, if there is one. */
  findExtra: (ref: string) => Promise<Transaction | null>;
  /** Deletes one extra income row (after the user confirmed). */
  deleteExtra: (tx: Transaction) => Promise<void>;

  /** The underlying collection, for anything generic. */
  collection: CollectionState<BillSplit>;
}

export interface RecordPaymentInput {
  /** What arrived. Above what is owed, the rest is booked as extra income. */
  amount: number;
  receivingWalletId: string;
  date: string;
  /** Idempotency key: the same key on a retry writes nothing new. */
  clientId: string;
  /** Category and sentence for the extra row (the server appends its ref). */
  extraCategory: string;
  extraNote: string;
}

export function useBillSplitter(): BillSplitterState {
  const collection = useExcelDB<BillSplit>('bill-splits');
  const wallets = useExcelDB<WalletBalance>('wallets');

  const bills = collection.items;

  const { open, settled, totalOutstanding, totalRecovered, peopleOwing } = useMemo(() => {
    const openBills: BillSplit[] = [];
    const settledBills: BillSplit[] = [];
    let outstanding = 0;
    let recovered = 0;
    let owing = 0;

    for (const bill of bills) {
      if (bill.status === 'settled') settledBills.push(bill);
      else openBills.push(bill);

      outstanding += Number(bill.outstanding) || 0;
      recovered += Number(bill.recovered) || 0;
      // Written off or paid both count as no longer owing.
      owing += (bill.splits ?? []).filter((s) => !shareState(s).settled).length;
    }

    const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
    return {
      open: openBills,
      settled: settledBills,
      totalOutstanding: round2(outstanding),
      totalRecovered: round2(recovered),
      peopleOwing: owing,
    };
  }, [bills]);

  const payableFrom = useMemo(
    () => wallets.items.filter((w) => !w.archived && w.mode === 'expense'),
    [wallets.items],
  );

  /* ---------------------------------------------------------------- */
  /* Cache patching                                                    */
  /* ---------------------------------------------------------------- */

  /**
   * Moves a wallet's balance the way `computeWalletBalances_` would.
   *
   * Returns the rollback so a failed write can put it back exactly, rather than
   * leaving a refetch to eventually correct a number the user already saw.
   */
  const patchWallet = useCallback((walletId: string, delta: number, isIncome: boolean) => {
    return mutateMatching<WalletBalance[]>('/api/wallets', (rows) =>
      (rows ?? []).map((wallet) =>
        wallet.id === walletId
          ? {
              ...wallet,
              balance: wallet.balance + delta,
              income: isIncome ? wallet.income + Math.abs(delta) : wallet.income,
              expense: isIncome ? wallet.expense : wallet.expense + Math.abs(delta),
              transactionCount: wallet.transactionCount + 1,
            }
          : wallet,
      ),
    );
  }, []);

  const addTransaction = useCallback((tx: Transaction) => {
    return mutateMatching<Transaction[]>('/api/transactions', (rows) =>
      [tx, ...(rows ?? [])].sort((a, b) =>
        `${b.date}${b.createdAt}`.localeCompare(`${a.date}${a.createdAt}`),
      ),
    );
  }, []);

  const replaceBill = useCallback((bill: BillSplit) => {
    return mutateMatching<BillSplit[]>('/api/bill-splits', (rows) =>
      (rows ?? []).map((row) => (row.id === bill.id ? bill : row)),
    );
  }, []);

  /* ---------------------------------------------------------------- */
  /* Writes                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * True while `create` is in flight.
   *
   * `create` bypasses the collection's generic mutation helper — see the note
   * inside it — and so never moved `collection.mutating`. Every consumer
   * reading `mutating` to disable a control was therefore told the write had
   * already finished before it began, which is how a double-click produced two
   * bills and two expenses.
   */
  const [creating, setCreating] = useState(false);

  const create = useCallback(
    async (input: CreateBillSplitInput) => {
      setCreating(true);
      /* Not optimistic. The server decides the expense row's id, the bill's id
         and every derived figure on it, and a bill whose totals were guessed
         locally would flicker the moment the real one arrived. It is one round
         trip and the form stays open until it lands. */
      let result: BillSplitResult;
      try {
        result = await api.post<BillSplitResult>('/api/bill-splits', input);
      } finally {
        /* Cleared as soon as the request settles, not after the cache writes
           below: those are synchronous, and leaving the flag up through them
           would keep the button disabled for a frame after the sheet closed. */
        setCreating(false);
      }

      /* Belt and braces. A create that answers with anything but a bill means
         the request was routed somewhere else — which is exactly what used to
         happen, and the `undefined` it pushed into the cache took the whole
         render tree down on the next paint. Failing loudly here keeps the
         damage to one toast instead of a white screen. */
      if (!result?.billSplit?.id) {
        throw new Error('The server did not return the new bill');
      }

      mutateMatching<BillSplit[]>('/api/bill-splits', (rows) => [result.billSplit, ...(rows ?? [])]);
      if (result.transaction) {
        addTransaction(result.transaction);
        patchWallet(input.walletId, -result.transaction.amount, false);
      }
      invalidate(DERIVED);
      return result;
    },
    [addTransaction, patchWallet],
  );

  const update = useCallback(
    async (id: string, input: CreateBillSplitInput) => {
      setCreating(true);
      let result: BillSplitResult;
      try {
        result = await api.patch<BillSplitResult>(`/api/bill-splits/${id}`, input);
      } finally {
        setCreating(false);
      }

      if (!result?.billSplit?.id) {
        throw new Error('The server did not return the updated bill');
      }

      mutateMatching<BillSplit[]>('/api/bill-splits', (rows) =>
        (rows ?? []).map((row) => (row.id === id ? result.billSplit : row)),
      );
      /* The expense row may have moved wallet, changed amount or both, and the
         wallet balances follow from it — all of which the server has already
         recomputed. Refetched rather than patched here: an edit is rare and
         deliberate, unlike marking a share paid, so one extra round trip buys
         correctness with nothing a user would notice. */
      if (result.transaction) {
        mutateMatching<Transaction[]>('/api/transactions', (rows) =>
          (rows ?? []).map((row) => (row.id === result.transaction?.id ? result.transaction : row)),
        );
      }
      invalidate(DERIVED);
      return result;
    },
    [],
  );

  const markPaid = useCallback(
    async (bill: BillSplit, index: number, receivingWalletId?: string, date?: string) => {
      const share = bill.splits?.[index];
      if (!share) throw new Error('That person is not on this bill');

      /* Optimistic: this is the one control the user taps repeatedly, and a
         second of nothing happening after each tap is what makes a tracker
         feel broken. Every patch here is undone as one unit on failure. */
      const rollbacks: (() => void)[] = [];

      const nextSplits = bill.splits.map((s, i) =>
        i === index ? { ...s, isPaid: true } : s,
      );
      const recovered = nextSplits
        .filter((s) => s.isPaid)
        .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);

      rollbacks.push(
        replaceBill({
          ...bill,
          splits: nextSplits,
          recovered,
          outstanding: bill.owedTotal - recovered,
          recoveredPercent: bill.owedTotal > 0 ? (recovered / bill.owedTotal) * 100 : 100,
          status: nextSplits.every((s) => s.isPaid) ? 'settled' : 'open',
        }),
      );
      /* The wallet the money lands in, which is the one whose balance must
         move — not the one that paid. Resolved the same way the server will,
         so the optimistic patch and the eventual row agree. */
      const landing = receivingWalletId || bill.defaultRepaymentWalletId || bill.walletId;
      rollbacks.push(patchWallet(landing, share.amount, true));

      try {
        const result = await api.post<BillSplitResult>(
          `/api/bill-splits/${bill.id}/mark-paid`,
          { index, receivingWalletId, date },
        );

        /* The server is the authority on what actually happened — including
           "nothing", when the share was already settled by another tab. */
        if (!result?.billSplit?.id) throw new Error('The server did not return the updated bill');
        replaceBill(result.billSplit);
        if (result.transaction) addTransaction(result.transaction);
        else if (result.alreadyPaid) {
          // Undo the balance patch: no money moved this time.
          rollbacks[1]();
        }

        invalidate(DERIVED);
        return result;
      } catch (err) {
        rollbacks.forEach((undo) => undo());
        toast.error(err instanceof Error ? err.message : 'Could not record the payment');
        throw err;
      }
    },
    [replaceBill, patchWallet, addTransaction],
  );

  const markUnpaid = useCallback(
    async (bill: BillSplit, index: number) => {
      const share = bill.splits?.[index];
      if (!share) throw new Error('That person is not on this bill');

      const result = await api.post<BillSplitUnpaidResult>(
        `/api/bill-splits/${bill.id}/mark-unpaid`,
        { index },
      );

      if (!result?.billSplit?.id) throw new Error('The server did not return the updated bill');
      replaceBill(result.billSplit);
      if (result.removedTransactionId) {
        mutateMatching<Transaction[]>('/api/transactions', (rows) =>
          (rows ?? []).filter((row) => row.id !== result.removedTransactionId),
        );
        /* Out of whatever wallet it actually landed in. The server reports
           that back precisely because the bill row cannot know it: a
           repayment may have gone somewhere other than the paying wallet. */
        patchWallet(result.removedWalletId || bill.walletId, -(result.removedAmount || share.amount), true);
      }
      invalidate(DERIVED);
      return result;
    },
    [replaceBill, patchWallet],
  );

  const remove = useCallback(
    async (bill: BillSplit, keepTransactions = false) => {
      await api.delete<{ ok: boolean; removedTransactions: number }>(
        `/api/bill-splits/${bill.id}`,
        { keepTransactions },
      );

      mutateMatching<BillSplit[]>('/api/bill-splits', (rows) =>
        (rows ?? []).filter((row) => row.id !== bill.id),
      );

      if (!keepTransactions) {
        const removedIds = new Set(
          [
            bill.expenseTxId,
            ...(bill.splits ?? []).flatMap((s) => [
              s.repaymentTxId,
              ...sharePayments(s).flatMap((p) => [p.txId, p.extraTxId ?? '']),
            ]),
          ].filter(Boolean),
        );
        mutateMatching<Transaction[]>('/api/transactions', (rows) =>
          (rows ?? []).filter((row) => !removedIds.has(row.id)),
        );
      }

      // Balances are the sum of many rows here rather than one delta, so they
      // are refetched rather than reconstructed.
      invalidate(DERIVED);
      await wallets.refresh();
    },
    [wallets],
  );

  const findExtra = useCallback(async (ref: string): Promise<Transaction | null> => {
    if (!ref) return null;
    const rows = await api.get<Transaction[]>(
      buildPath('/api/transactions', { search: ref, type: 'income', limit: 20 }),
    );
    const needle = ref.toLowerCase();
    return (rows ?? []).find((row) => String(row.note ?? '').toLowerCase().includes(needle)) ?? null;
  }, []);

  /** After any share write: the bill as the server decided, rows, balances. */
  const settleWrite = useCallback(
    async (billSplit: BillSplit | undefined, added: (Transaction | null | undefined)[], removedIds: string[]) => {
      if (!billSplit?.id) throw new Error('The server did not return the updated bill');
      replaceBill(billSplit);
      for (const tx of added) if (tx) addTransaction(tx);
      if (removedIds.length) {
        const gone = new Set(removedIds);
        mutateMatching<Transaction[]>('/api/transactions', (rows) => (rows ?? []).filter((row) => !gone.has(row.id)));
      }
      invalidate(DERIVED);
      if (added.some(Boolean) || removedIds.length) await wallets.refresh();
    },
    [replaceBill, addTransaction, wallets],
  );

  const recordPayment = useCallback(
    async (bill: BillSplit, index: number, input: RecordPaymentInput) => {
      const result = await api.post<BillSplitPaymentResult>(`/api/bill-splits/${bill.id}/record-payment`, {
        index,
        amount: input.amount,
        receivingWalletId: input.receivingWalletId,
        date: input.date,
        clientId: input.clientId,
        extraCategory: input.extraCategory,
        extraNote: input.extraNote,
      });
      await settleWrite(result?.billSplit, [result?.transaction, result?.extraTransaction], []);
      return result;
    },
    [settleWrite],
  );

  const undoPayment = useCallback(
    async (bill: BillSplit, index: number) => {
      const last = shareState(bill.splits?.[index]).payments.slice(-1)[0];
      const result = await api.post<BillSplitUndoPaymentResult>(`/api/bill-splits/${bill.id}/undo-payment`, {
        index,
        // Only the payment this screen shows: a stale screen gets a 409.
        txId: last?.txId || undefined,
      });
      await settleWrite(result?.billSplit, [], result?.removedTransactionId ? [result.removedTransactionId] : []);
      return result;
    },
    [settleWrite],
  );

  const writeOff = useCallback(
    async (bill: BillSplit, index: number) => {
      const result = await api.post<{ ok: boolean; billSplit: BillSplit }>(`/api/bill-splits/${bill.id}/write-off`, { index });
      await settleWrite(result?.billSplit, [], []);
      return result.billSplit;
    },
    [settleWrite],
  );

  const undoWriteOff = useCallback(
    async (bill: BillSplit, index: number) => {
      const result = await api.post<{ ok: boolean; billSplit: BillSplit }>(`/api/bill-splits/${bill.id}/undo-write-off`, { index });
      await settleWrite(result?.billSplit, [], []);
      return result.billSplit;
    },
    [settleWrite],
  );

  const deleteExtra = useCallback(
    async (tx: Transaction) => {
      await api.delete<{ ok: boolean }>(`/api/transactions/${tx.id}`);
      mutateMatching<Transaction[]>('/api/transactions', (rows) => (rows ?? []).filter((row) => row.id !== tx.id));
      invalidate(DERIVED);
      await wallets.refresh();
    },
    [wallets],
  );

  const refresh = useCallback(async () => {
    await Promise.all([collection.refresh(), wallets.refresh()]);
  }, [collection, wallets]);

  return {
    bills,
    open,
    settled,
    totalOutstanding,
    totalRecovered,
    peopleOwing,
    payableFrom,
    initialLoading: collection.initialLoading || wallets.initialLoading,
    isValidating: collection.isValidating || wallets.isValidating,
    error: collection.error ?? wallets.error,
    mutating: collection.mutating || wallets.mutating || creating,
    refresh,
    create,
    update,
    markPaid,
    markUnpaid,
    remove,
    recordPayment,
    undoPayment,
    writeOff,
    undoWriteOff,
    findExtra,
    deleteExtra,
    collection,
  };
}
