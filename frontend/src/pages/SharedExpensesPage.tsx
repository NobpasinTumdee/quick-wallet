/**
 * Shared expenses — every bill somebody still owes you a share of.
 *
 * ---------------------------------------------------------------------------
 * WHAT THE SCREEN IS FOR
 * ---------------------------------------------------------------------------
 * Chasing people. So the layout is ordered by that job rather than by date:
 * the roll-up says how much is out and how many people have it, open bills come
 * first, and settled ones are collapsed behind a toggle because a bill everyone
 * has paid is history, not a task.
 *
 * Every unpaid share is one tap from being settled, because that tap is the
 * only thing anyone comes here to do.
 */

import { Check, HandCoins, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { BillSplitterForm } from '../components/BillSplitterForm';
import { RepaymentModal } from '../components/RepaymentModal';
import { Icon } from '../components/Icon';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  ProgressBar,
  RefreshButton,
} from '../components/ui';
import { CreateBillSplitInput, useBillSplitter } from '../hooks/useBillSplitter';
import { cx, formatDate } from '../lib/format';
import { toast } from '../lib/toast';
import { useMoneyFormatter, useSettings } from '../state/SettingsContext';
import { BillSplit } from '../types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useConfirm } from '../hooks/useConfirm';
import { ExtraIncomeInput } from '../hooks/useBillSplitter';
import { extraCategory, extraNote, extraRef, splitReceived } from '../lib/splitOverpay';
import { Transaction } from '../types';
import { SharedSkeleton } from '../components/skeleton/pageSkeletons';

export function SharedExpensesPage() {
  const { t } = useTranslation();
  const money = useMoneyFormatter();
  const { settings } = useSettings();
  const splitter = useBillSplitter();

  const [formOpen, setFormOpen] = useState(false);
  const [showSettled, setShowSettled] = useState(false);
  const [busyShare, setBusyShare] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const { open, settled, totalOutstanding, totalRecovered, peopleOwing, payableFrom } = splitter;

  /** The bill being corrected, or undefined when recording a new one. */
  const [editing, setEditing] = useState<BillSplit | undefined>();

  async function createBill(input: CreateBillSplitInput) {
    setActionError(null);
    if (editing) {
      try {
        await splitter.update(editing.id, input);
        toast.success(t('split.savedToast', { title: input.title }));
        setFormOpen(false);
        setEditing(undefined);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : t('split.recordFailed'));
        throw err;
      }
      return;
    }
    try {
      const result = await splitter.create(input);
      toast.success(
        t('split.createdToast', {
          amount: money(result.billSplit.totalAmount),
          owed: money(result.billSplit.owedTotal),
        }),
        t('split.createdToastTitle'),
      );
      setFormOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('split.recordFailed'));
      throw err;
    }
  }

  /** The share waiting on a "which wallet?" answer. */
  const [settling, setSettling] = useState<{ bill: BillSplit; index: number } | null>(null);

  /**
   * Books money received above a share as one income row. On failure the
   * repayment stays saved and the toast offers "Try again", which looks for
   * the row first so it can never be created twice.
   */
  async function saveExtra(input: ExtraIncomeInput, retry: boolean, repaid: string) {
    try {
      await splitter.recordExtra(input, { checkFirst: retry });
      if (retry) toast.success(t('split.extraRecorded', { extra: money(input.amount) }));
      return true;
    } catch {
      toast.error(
        t('split.extraFailed', { amount: repaid, extra: money(input.amount) }),
        t('split.extraFailedTitle'),
        { duration: 20000, action: { label: t('split.tryAgain'), onClick: () => void saveExtra(input, true, repaid) } },
      );
      return false;
    }
  }

  async function pay(bill: BillSplit, index: number, receivingWalletId: string, date: string, received: number) {
    const share = bill.splits[index];
    const outcome = splitReceived(share.amount, received);
    // Keyed per share, not per page: two people on the same bill can be marked
    // off in sequence without the second button going dead while the first
    // settles.
    setBusyShare(`${bill.id}:${index}`);
    setActionError(null);
    try {
      const result = await splitter.markPaid(bill, index, receivingWalletId, date);
      setSettling(null);
      const wallet = payableFrom.find((w) => w.id === receivingWalletId);

      /* Only after the repayment is saved, and only once: an "already paid"
         answer means another tab settled it, extra and all. */
      const repaymentTx = result.transaction;
      let extraSaved = false;
      if (!result.alreadyPaid && outcome.extra > 0 && repaymentTx) {
        const ref = extraRef(repaymentTx.id);
        extraSaved = await saveExtra(
          {
            walletId: repaymentTx.walletId || receivingWalletId,
            amount: outcome.extra,
            date: repaymentTx.date || date,
            category: extraCategory(settings.categories),
            note: extraNote(t('split.extraNote', { name: share.personName, bill: bill.title }), ref),
            ref,
          },
          false,
          money(share.amount),
        );
      }

      if (result.alreadyPaid) {
        toast.success(t('split.alreadyPaid', { name: share.personName }), t('split.paidToastTitle'));
      } else if (extraSaved) {
        toast.success(
          t('split.paidWithExtraToast', {
            name: share.personName,
            amount: money(share.amount),
            extra: money(outcome.extra),
            wallet: wallet?.name ?? '',
          }),
          t('split.paidToastTitle'),
        );
      } else if (outcome.extra <= 0) {
        toast.success(
          t('split.paidToast', {
            name: share.personName,
            amount: money(share.amount),
            wallet: wallet?.name ?? '',
          }),
          t('split.paidToastTitle'),
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('split.recordFailed'));
    } finally {
      setBusyShare(null);
    }
  }

  async function undo(bill: BillSplit, index: number) {
    setBusyShare(`${bill.id}:${index}`);
    setActionError(null);
    /* Read before the undo clears it: the extra (if any) carries this ref. */
    const ref = extraRef(bill.splits[index]?.repaymentTxId ?? '');
    try {
      await splitter.markUnpaid(bill, index);
      if (ref) {
        // Best effort: a failed lookup leaves the extra in Activity, never breaks the undo.
        const extra = await splitter.findExtra(ref).catch(() => null);
        if (extra) confirmExtra.ask(extra);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('split.recordFailed'));
    } finally {
      setBusyShare(null);
    }
  }

  const confirmDelete = useConfirm<BillSplit>();
  /** After undoing a repayment that had an extra: offer to delete it too. */
  const confirmExtra = useConfirm<Transaction>();

  async function remove(bill: BillSplit) {
    setActionError(null);
    try {
      await splitter.remove(bill);
      toast.success(t('split.deleted', { title: bill.title }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('common.somethingWentWrong'));
    }
  }

  /* ---------------------------------------------------------------- */
  /* One bill                                                          */
  /* ---------------------------------------------------------------- */

  const billCard = (bill: BillSplit) => {
    const wallet = payableFrom.find((w) => w.id === bill.walletId);
    const isSettled = bill.status === 'settled';
    /* Defensive, not decorative: one malformed row in the cache used to take
       the entire page down rather than just itself. */
    const shares = bill.splits ?? [];

    return (
      <article key={bill.id} className={cx('split-card', isSettled && 'is-settled')}>
        <header className="split-card-head">
          <div className="stack" style={{ gap: 2, minWidth: 0 }}>
            <span className="split-card-title truncate">{bill.title}</span>
            <span className="list-item-sub">
              {formatDate(bill.createdAt, settings.locale)}
              {wallet && ` · ${t('split.paidFrom', { wallet: wallet.name })}`}
            </span>
          </div>
          <Badge tone={isSettled ? 'positive' : 'warning'}>
            {t(isSettled ? 'split.statusSettled' : 'split.statusOpen')}
          </Badge>
        </header>

        <div className="split-card-figures">
          <div className="metric">
            <span className="section-label">{t('split.leavesNowLabel')}</span>
            <span className="metric-value">{money(bill.totalAmount)}</span>
          </div>
          <div className="metric metric--accent">
            <span className="section-label">{t('split.youCoverLabel')}</span>
            <span className="metric-value">{money(bill.ownShare)}</span>
          </div>
          <div className={cx('metric', bill.outstanding > 0 && 'metric--negative')}>
            <span className="section-label">{t('split.owedToYou')}</span>
            <span className={cx('metric-value', bill.outstanding > 0 && 'text-negative')}>
              {money(bill.outstanding)}
            </span>
          </div>
        </div>

        {/* Progress is against what is *owed*, not the bill total: your own
            share was never going to come back, and counting it would leave a
            fully-settled bill stuck short of 100%. */}
        <div className="split-progress">
          <ProgressBar
            percent={bill.recoveredPercent}
            tone={isSettled ? 'ok' : 'warning'}
            label={t('split.recoveredOf', {
              recovered: money(bill.recovered),
              owed: money(bill.owedTotal),
            })}
          />
          <span className="split-progress-legend">
            {t('split.recoveredOf', {
              recovered: money(bill.recovered),
              owed: money(bill.owedTotal),
            })}
          </span>
        </div>

        <ul className="split-people">
          {shares.map((share, index) => {
            const key = `${bill.id}:${index}`;
            const busy = busyShare === key;
            return (
              <li key={key} className={cx('split-person', share.isPaid && 'is-paid')}>
                <span className="split-person-mark" aria-hidden="true">
                  {share.isPaid ? <Icon icon={Check} size="sm" /> : share.personName.charAt(0)}
                </span>
                <span className="split-person-name truncate">{share.personName}</span>
                <span className="split-person-amount">
                  {share.isPaid ? t('split.paid') : t('split.owesAmount', { amount: money(share.amount) })}
                </span>
                {share.isPaid ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={busy}
                    title={t('split.undoFor', { name: share.personName })}
                    aria-label={t('split.undoFor', { name: share.personName })}
                    onClick={() => void undo(bill, index)}
                  >
                    <Icon icon={RotateCcw} size="sm" />
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busy}
                    aria-label={t('split.markPaidFor', { name: share.personName })}
                    onClick={() => setSettling({ bill, index })}
                  >
                    {t('split.markPaid')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>

        {bill.note && <p className="split-card-note">{bill.note}</p>}

        <footer className="split-card-foot">
          {/* Offered only while nothing has come back. Once a share is repaid
              there is an income row pinned to the amount it was repaid
              against, and rewriting that share would orphan it — the server
              refuses, so the button goes rather than failing on press. */}
          {bill.splits.every((share) => !share.isPaid) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setEditing(bill);
                setFormOpen(true);
              }}
              aria-label={t('split.editBill')}
            >
              <Icon icon={Pencil} size="sm" />
              {t('common.edit')}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => confirmDelete.ask(bill)}
            aria-label={t('split.deleteBill')}
          >
            <Icon icon={Trash2} size="sm" />
            {t('split.deleteBill')}
          </Button>
        </footer>
      </article>
    );
  };

  /* ---------------------------------------------------------------- */

  return (
    <>
      <div className="page-head">
        <div className="stack" style={{ gap: 4 }}>
          <span className="section-label">{t('split.navLabel')}</span>
          <h1 className="page-title">{t('split.title')}</h1>
          <p className="page-lede">{t('split.lede')}</p>
        </div>
        <div className="cluster">
          <RefreshButton
            onRefresh={splitter.refresh}
            busy={splitter.isValidating}
            label={t('split.refresh')}
          />
          {settled.length > 0 && (
            <Button size="sm" onClick={() => setShowSettled((v) => !v)}>
              {t(showSettled ? 'split.hideSettled' : 'split.showSettled')}
            </Button>
          )}
          <Button size="sm" variant="primary" onClick={() => setFormOpen(true)}>
            <Icon icon={Plus} size="sm" />
            {t('split.newBill')}
          </Button>
        </div>
      </div>

      {actionError && (
        <Alert tone="error" onDismiss={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}

      {splitter.initialLoading ? (
        <SharedSkeleton />
      ) : splitter.error && !splitter.bills.length ? (
        <Card padded>
          <Alert tone="error">{splitter.error}</Alert>
        </Card>
      ) : splitter.bills.length === 0 ? (
        <Card padded>
          <EmptyState
            icon={<Icon icon={HandCoins} size="xl" />}
            title={t('split.emptyTitle')}
            description={t('split.emptyBody')}
            action={
              <Button variant="primary" onClick={() => setFormOpen(true)}>
                {t('split.splitFirstBill')}
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          {/* ---- Roll-up across every bill ---- */}
          <section className={cx('split-hero', totalOutstanding <= 0 && 'is-clear')}>
            <div className="split-hero-primary">
              <span className="section-label">{t('split.owedToYou')}</span>
              <span className="hero-value">{money(totalOutstanding)}</span>
              <div className="hero-meta">
                <Badge tone={peopleOwing > 0 ? 'warning' : 'positive'}>
                  {peopleOwing > 0
                    ? t('split.peopleOwing', { count: peopleOwing })
                    : t('split.nobodyOwes')}
                </Badge>
                <span>{t('split.openBills', { count: open.length })}</span>
              </div>
            </div>

            <div className="hero-metrics">
              <div className="metric metric--positive">
                <span className="section-label">{t('split.recoveredTotal')}</span>
                <span className="metric-value text-positive">{money(totalRecovered)}</span>
              </div>
              <div className="metric">
                <span className="section-label">{t('split.settledBills')}</span>
                <span className="metric-value">{settled.length}</span>
              </div>
            </div>
          </section>

          <div className="split-grid">{open.filter(Boolean).map(billCard)}</div>

          {showSettled && settled.length > 0 && (
            <div className="split-grid">{settled.filter(Boolean).map(billCard)}</div>
          )}

          {/* The accounting note, kept at the bottom where it answers the
              question rather than pre-empting it. */}
          <Alert tone="info">{t('split.ledgerExplainer', { total: money(totalRecovered + totalOutstanding) })}</Alert>
        </>
      )}

      <RepaymentModal
        bill={settling?.bill ?? null}
        share={settling ? (settling.bill.splits[settling.index] ?? null) : null}
        wallets={payableFrom}
        busy={busyShare !== null}
        error={actionError}
        onConfirm={(receivingWalletId, date, received) => {
          if (settling) void pay(settling.bill, settling.index, receivingWalletId, date, received);
        }}
        onCancel={() => {
          setSettling(null);
          setActionError(null);
        }}
      />

      <BillSplitterForm
        open={formOpen}
        wallets={payableFrom}
        bill={editing}
        busy={splitter.mutating}
        error={actionError}
        onClose={() => {
          setFormOpen(false);
          setEditing(undefined);
          setActionError(null);
        }}
        onSubmit={createBill}
      />
      <ConfirmDialog
        open={confirmExtra.open}
        busy={confirmExtra.busy}
        title={t('split.deleteExtraTitle')}
        body={t('split.deleteExtraBody', {
          amount: money(confirmExtra.subject?.amount ?? 0),
          note: confirmExtra.subject?.note ?? '',
        })}
        confirmLabel={t('split.deleteExtraConfirm')}
        cancelLabel={t('split.deleteExtraKeep')}
        onConfirm={() =>
          void confirmExtra.run(async (tx) => {
            await splitter.deleteExtra(tx);
            toast.success(t('split.extraDeleted'));
          })
        }
        onClose={confirmExtra.cancel}
      />

      <ConfirmDialog
        open={confirmDelete.open}
        busy={confirmDelete.busy}
        title={t('split.deleteTitle')}
        body={
          <>
            <strong className="confirm-subject">{confirmDelete.subject?.title}</strong>
            {t('split.deleteWarning')}
          </>
        }
        confirmLabel={t('split.deleteAction')}
        onConfirm={() => void confirmDelete.run(remove)}
        onClose={confirmDelete.cancel}
      />

    </>
  );
}
