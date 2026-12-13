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

import { Ban, Check, HandCoins, Pencil, Plus, RotateCcw, Trash2, Undo2 } from 'lucide-react';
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
import { useFocusTarget } from '../hooks/useFocusTarget';
import { extraCategory, extraRef } from '../lib/splitOverpay';
import { ShareStatus, billTotals, planPayment, shareState } from '../lib/splitShares';
import { Transaction } from '../types';
import { SharedSkeleton } from '../components/skeleton/pageSkeletons';

/** A share's status as a badge: text, never colour alone. */
const STATUS_LABEL = {
  unpaid: 'split.statusUnpaid',
  partial: 'split.statusPartial',
  paid: 'split.statusPaid',
  writtenOff: 'split.statusWrittenOff',
  partialWrittenOff: 'split.statusPartialWrittenOff',
} as const satisfies Record<ShareStatus, string>;
const STATUS_TONE: Record<ShareStatus, 'neutral' | 'positive' | 'warning' | 'accent'> = {
  unpaid: 'neutral',
  partial: 'warning',
  paid: 'positive',
  writtenOff: 'neutral',
  partialWrittenOff: 'accent',
};

/** Idempotency key for one payment (see billSplits.recordPayment). */
function newClientId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function SharedExpensesPage() {
  /* `?focus=<id>` from the calendar: scroll to the item and flash it. */
  useFocusTarget();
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
  /* `clientId` is made when the dialog opens and reused if Confirm is pressed
     again after an error, so a payment the server already took is never
     written twice. */
  const [settling, setSettling] = useState<{ bill: BillSplit; index: number; clientId: string } | null>(null);
  const openSettle = (bill: BillSplit, index: number) => setSettling({ bill, index, clientId: newClientId() });

  async function pay(
    bill: BillSplit,
    index: number,
    clientId: string,
    receivingWalletId: string,
    date: string,
    received: number,
    writeOffRest: boolean,
  ) {
    const share = bill.splits[index];
    const plan = planPayment(share, received);
    // Keyed per share, not per page: two people on the same bill can be marked
    // off in sequence without the second button going dead while the first
    // settles.
    setBusyShare(`${bill.id}:${index}`);
    setActionError(null);
    try {
      /* One call: the repayment, and the extra row when more than was owed
         arrived, land together on the server. */
      const result = await splitter.recordPayment(bill, index, {
        amount: plan.applied + plan.extra,
        receivingWalletId,
        date,
        clientId,
        extraCategory: extraCategory(settings.categories),
        extraNote: t('split.extraNote', { name: share.personName, bill: bill.title }),
      });
      setSettling(null);
      const wallet = payableFrom.find((w) => w.id === receivingWalletId)?.name ?? '';
      const after = result.billSplit.splits[index];

      if (result.alreadyPaid) {
        toast.success(t('split.alreadyPaid', { name: share.personName }), t('split.paidToastTitle'));
        return;
      }
      if (writeOffRest && after && !shareState(after).settled) {
        await splitter.writeOff(result.billSplit, index);
        toast.success(
          t('split.paidAndWrittenOffToast', { name: share.personName, amount: money(plan.applied), left: money(plan.leftAfter) }),
          t('split.paidToastTitle'),
        );
      } else if (plan.extra > 0) {
        toast.success(
          t('split.paidWithExtraToast', { name: share.personName, amount: money(plan.applied), extra: money(plan.extra), wallet }),
          t('split.paidToastTitle'),
        );
      } else if (plan.partial) {
        toast.success(
          t('split.partialToast', { name: share.personName, amount: money(plan.applied), left: money(plan.leftAfter), wallet }),
          t('split.paidToastTitle'),
        );
      } else {
        toast.success(t('split.paidToast', { name: share.personName, amount: money(plan.applied), wallet }), t('split.paidToastTitle'));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('split.recordFailed'));
    } finally {
      setBusyShare(null);
    }
  }

  /** Undoes the latest payment; offers to delete its extra-income row too. */
  async function undoPayment(bill: BillSplit, index: number) {
    setBusyShare(`${bill.id}:${index}`);
    setActionError(null);
    /* Read before the undo clears it: an extra written by the older flow is
       found by this ref; one written by the server is named in the reply. */
    const ref = extraRef(shareState(bill.splits[index]).payments.slice(-1)[0]?.txId ?? '');
    /* Looked up alongside the undo rather than after it: the extra row is
       untouched by the undo, and three round trips in a row kept the
       "delete the extra too?" question waiting ~10 seconds. Best effort: a
       failed lookup leaves the extra in Activity, never breaks the undo. */
    const lookup = ref ? splitter.findExtra(ref).catch(() => null) : Promise.resolve(null);
    try {
      const result = await splitter.undoPayment(bill, index);
      const extra = await lookup;
      if (extra && (!result.extraTxId || extra.id === result.extraTxId)) confirmExtra.ask(extra);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('split.recordFailed'));
    } finally {
      setBusyShare(null);
    }
  }

  async function undoWriteOff(bill: BillSplit, index: number) {
    setBusyShare(`${bill.id}:${index}`);
    setActionError(null);
    try {
      await splitter.undoWriteOff(bill, index);
      toast.success(t('split.writeOffUndoneToast', { name: bill.splits[index]?.personName ?? '' }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('split.recordFailed'));
    } finally {
      setBusyShare(null);
    }
  }

  /** "Won't pay": asked first, because it closes the share. */
  const confirmWriteOff = useConfirm<{ bill: BillSplit; index: number }>();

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
    const totals = billTotals(shares);

    return (
      <article key={bill.id} data-focus-id={bill.id} className={cx('split-card', isSettled && 'is-settled')}>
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

        {/* Collected / written off / still owed, once anything has moved. */}
        {(totals.collected > 0 || totals.writtenOff > 0) && (
          <dl className="split-summary">
            <div>
              <dt>{t('split.collected')}</dt>
              <dd className="text-positive">{money(totals.collected)}</dd>
            </div>
            {totals.writtenOff > 0 && (
              <div>
                <dt>{t('split.writtenOffLabel')}</dt>
                <dd>{money(totals.writtenOff)}</dd>
              </div>
            )}
            <div>
              <dt>{t('split.stillOwed')}</dt>
              <dd className={cx(totals.outstanding > 0 && 'text-negative')}>{money(totals.outstanding)}</dd>
            </div>
          </dl>
        )}

        <ul className="split-people">
          {shares.map((share, index) => {
            const key = `${bill.id}:${index}`;
            const busy = busyShare === key;
            const state = shareState(share);
            const name = share.personName;
            return (
              <li key={key} className={cx('split-person', `is-${state.status}`, state.fullyPaid && 'is-paid')}>
                <span className="split-person-mark" aria-hidden="true">
                  {state.fullyPaid ? (
                    <Icon icon={Check} size="sm" />
                  ) : state.settled ? (
                    <Icon icon={Ban} size="sm" />
                  ) : (
                    name.charAt(0)
                  )}
                </span>
                <span className="split-person-main">
                  <span className="split-person-name truncate">{name}</span>
                  <span className="split-person-status">
                    <Badge tone={STATUS_TONE[state.status]}>{t(STATUS_LABEL[state.status])}</Badge>
                    {state.status === 'partial' && (
                      <span className="split-person-detail">
                        {t('split.paidOfLeft', { paid: money(state.paid), amount: money(state.amount), left: money(state.remaining) })}
                      </span>
                    )}
                    {(state.status === 'partialWrittenOff' || state.status === 'writtenOff') && (
                      <span className="split-person-detail">
                        {state.paid > 0
                          ? t('split.paidOfWrittenOff', { paid: money(state.paid), amount: money(state.amount), off: money(state.writtenOff) })
                          : t('split.writtenOffOf', { off: money(state.writtenOff) })}
                      </span>
                    )}
                  </span>
                </span>
                <span className="split-person-amount">
                  {state.fullyPaid
                    ? t('split.paid')
                    : state.settled
                      ? state.paid > 0
                        ? money(state.paid)
                        : '—'
                      : t('split.owesAmount', { amount: money(state.remaining) })}
                </span>
                <span className="split-person-actions">
                  {state.writtenOff > 0 ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy}
                      title={t('split.undoWriteOffFor', { name })}
                      aria-label={t('split.undoWriteOffFor', { name })}
                      onClick={() => void undoWriteOff(bill, index)}
                    >
                      <Icon icon={Undo2} size="sm" />
                    </Button>
                  ) : state.payments.length > 0 ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy}
                      title={t(state.payments.length > 1 || !state.fullyPaid ? 'split.undoLastPaymentFor' : 'split.undoFor', { name })}
                      aria-label={t(state.payments.length > 1 || !state.fullyPaid ? 'split.undoLastPaymentFor' : 'split.undoFor', { name })}
                      onClick={() => void undoPayment(bill, index)}
                    >
                      <Icon icon={RotateCcw} size="sm" />
                    </Button>
                  ) : null}
                  {!state.settled && (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        title={t('split.writeOffFor', { name, amount: money(state.remaining) })}
                        aria-label={t('split.writeOffFor', { name, amount: money(state.remaining) })}
                        onClick={() => confirmWriteOff.ask({ bill, index })}
                      >
                        <Icon icon={Ban} size="sm" />
                        <span className="split-action-label">{t('split.writeOff')}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={busy}
                        aria-label={t(state.paid > 0 ? 'split.addPaymentFor' : 'split.markPaidFor', { name })}
                        onClick={() => openSettle(bill, index)}
                      >
                        {t(state.paid > 0 ? 'split.addPayment' : 'split.markPaid')}
                      </Button>
                    </>
                  )}
                </span>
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
          {shares.every((share) => {
            const state = shareState(share);
            return state.paid === 0 && state.writtenOff === 0;
          }) && (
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
        onConfirm={(receivingWalletId, date, received, writeOffRest) => {
          if (settling) {
            void pay(settling.bill, settling.index, settling.clientId, receivingWalletId, date, received, writeOffRest);
          }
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
        open={confirmWriteOff.open}
        busy={confirmWriteOff.busy}
        title={t('split.writeOffTitle')}
        body={(() => {
          const subject = confirmWriteOff.subject;
          const share = subject ? subject.bill.splits[subject.index] : null;
          if (!subject || !share) return null;
          const state = shareState(share);
          return (
            <>
              <strong className="confirm-subject">
                {share.personName} · {subject.bill.title}
              </strong>
              {t('split.writeOffBody', { amount: money(state.remaining), name: share.personName })}
            </>
          );
        })()}
        confirmLabel={t('split.writeOffConfirm')}
        onConfirm={() =>
          void confirmWriteOff.run(async ({ bill, index }) => {
            const name = bill.splits[index]?.personName ?? '';
            const amount = money(shareState(bill.splits[index]).remaining);
            await splitter.writeOff(bill, index);
            toast.success(t('split.writtenOffToast', { name, amount }));
          })
        }
        onClose={confirmWriteOff.cancel}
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
