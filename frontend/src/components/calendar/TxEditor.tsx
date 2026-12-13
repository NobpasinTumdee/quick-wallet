import { useMemo } from 'react';

import { TransactionForm, type TransactionPayload } from '../TransactionForm';
import { useExcelDB } from '../../hooks/useExcelDB';
import type { Transaction, WalletBalance } from '../../types';
import { useCacheKeys } from './useCalendarData';

/**
 * The app's transaction form for one transaction, opened straight from the
 * Week or Day grid — the same form and the same optimistic writes as the day
 * sheet (the form closes at once; a failure rolls back with a toast).
 *
 * Wallets load (if not cached) only while it is open; the form opens once
 * they are in, since it picks its default wallet as it opens. Focus goes back
 * to the block that opened it, if it fell to the page.
 */
export function TxEditor({
  tx,
  opener,
  onClose,
}: {
  tx: Transaction | null;
  /** What had focus when the block was clicked (taken then: the form focuses its first field as it opens). */
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  const writes = useExcelDB<Transaction>('transactions', undefined, { enabled: false });
  const [walletEntry] = useCacheKeys(tx ? ['/api/wallets'] : []);
  const wallets = useMemo(
    () => (Array.isArray(walletEntry?.data) ? (walletEntry.data as WalletBalance[]).filter((w) => !w.archived) : []),
    [walletEntry?.data],
  );

  const close = () => {
    const target = opener;
    onClose();
    window.setTimeout(() => {
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost && target?.isConnected) target.focus({ preventScroll: true });
    }, 0);
  };

  function save(payload: TransactionPayload) {
    const pending = tx ? writes.update(tx.id, payload) : Promise.resolve();
    close();
    pending.catch(() => undefined);
    return Promise.resolve();
  }

  return (
    <TransactionForm
      key={tx?.id ?? 'none'}
      open={tx !== null && walletEntry?.data !== undefined}
      wallets={wallets}
      transaction={tx ?? undefined}
      busy={writes.mutating}
      onClose={close}
      onSubmit={save}
    />
  );
}
