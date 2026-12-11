import { ArrowDownLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Icon } from './Icon';
import { Alert, Button, DecimalInput, Field, Input, Modal, decimalToInput, parseDecimal } from './ui';
import { WalletPicker } from './WalletPicker';
import { cx, todayKey } from '../lib/format';
import { planPayment, shareState } from '../lib/splitShares';
import { useMoneyFormatter } from '../state/SettingsContext';
import { BillSplit, BillSplitShare, WalletBalance } from '../types';

/**
 * "Where did this land?"
 *
 * ---------------------------------------------------------------------------
 * WHY MARKING A SHARE PAID STOPPED BEING ONE CLICK
 * ---------------------------------------------------------------------------
 * It used to book the repayment straight back into the wallet that paid the
 * bill, which is wrong often enough to matter: a dinner put on a credit card
 * is handed back in cash, and a bill paid from the joint account is repaid by
 * transfer to a personal one. Every one of those produced a card or an account
 * holding money it never received.
 *
 * The app cannot infer it, so it asks — once, with the answer already filled
 * in. The cost is one tap on a flow that happens a few times per bill; the
 * thing it buys is wallet balances that are true.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS PRE-SELECTED
 * ---------------------------------------------------------------------------
 * The bill's own default when it has one — a subscription stamps it onto every
 * bill it raises, so a shared Netflix never asks twice. Otherwise the wallet
 * that paid, which is what this app did before the choice existed and is right
 * whenever the money simply goes back where it came from.
 */
export function RepaymentModal({
  bill,
  share,
  wallets,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  /** The bill the share belongs to, or null when nothing is being settled. */
  bill: BillSplit | null;
  share: BillSplitShare | null;
  /** Spending wallets only — a reimbursement is cash arriving. */
  wallets: WalletBalance[];
  busy?: boolean;
  error?: string | null;
  /**
   * `received`: what actually arrived. Above what is still owed, the rest is
   * booked as extra income; below it, a partial payment — or, with
   * `writeOffRest`, a payment and a write-off of what is left.
   */
  onConfirm: (receivingWalletId: string, date: string, received: number, writeOffRest: boolean) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const money = useMoneyFormatter();

  const [walletId, setWalletId] = useState('');
  const [date, setDate] = useState(todayKey);
  /* Pre-filled with what is still owed, so the usual case stays one tap. */
  const [received, setReceived] = useState('');
  /* Less than owed: a partial payment unless the user says otherwise. */
  const [shortMode, setShortMode] = useState<'partial' | 'writeOff'>('partial');

  /* Re-seeded whenever a different share opens the dialog, so the previous
     answer never carries over to the next person on the bill. */
  useEffect(() => {
    if (!bill) return;
    const fallback = bill.defaultRepaymentWalletId || bill.walletId;
    /* Only offer a wallet that still exists: one deleted since the bill was
       created would otherwise be pre-selected and fail on confirm. */
    const known = wallets.some((wallet) => wallet.id === fallback);
    setWalletId(known ? fallback : (wallets[0]?.id ?? ''));
    setDate(todayKey());
    setReceived(share ? decimalToInput(shareState(share).remaining) : '');
    setShortMode('partial');
  }, [bill, share, wallets]);

  if (!bill || !share) return null;

  const state = shareState(share);
  const parsed = received.trim() === '' ? null : parseDecimal(received);
  const plan = planPayment(share, parsed);
  const writeOffRest = plan.partial && shortMode === 'writeOff';

  return (
    <Modal
      open
      onClose={onCancel}
      width={420}
      title={t('split.repaymentTitle')}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!walletId || busy}
            onClick={() => onConfirm(walletId, date, plan.applied + plan.extra, writeOffRest)}
          >
            {t('split.repaymentConfirm')}
          </Button>
        </>
      }
    >
      <div className="stack repayment">
        {/* Who and how much, stated before the question is asked. */}
        <p className="repayment-headline">
          <span className="repayment-avatar" aria-hidden="true">
            <Icon icon={ArrowDownLeft} size="sm" />
          </span>
          <span>
            <strong>{share.personName}</strong>
            <small>{bill.title}</small>
          </span>
          <strong className="repayment-amount">{money(state.remaining)}</strong>
        </p>
        {state.paid > 0 && (
          <p className="repayment-sofar">
            {t('split.paidOfLeft', { paid: money(state.paid), amount: money(state.amount), left: money(state.remaining) })}
          </p>
        )}

        {error && <Alert tone="error">{error}</Alert>}

        {wallets.length === 0 ? (
          <Alert tone="warning">{t('split.needWallet')}</Alert>
        ) : (
          <>
            <Field label={t('split.receiveInto')} hint={t('split.receiveIntoHint')}>
              <WalletPicker wallets={wallets} value={walletId} onChange={setWalletId} />
            </Field>

            <Field label={t('split.amountReceived')} hint={t('split.amountReceivedHint')}>
              <DecimalInput value={received} onChange={setReceived} placeholder={decimalToInput(state.remaining)} />
            </Field>
            {plan.extra > 0 && (
              <p className="repayment-preview" role="status">
                {t('split.extraPreview', { owed: money(plan.applied), extra: money(plan.extra) })}
              </p>
            )}
            {plan.partial && (
              <fieldset className="repayment-short">
                <legend>{t('split.lessThanOwed', { left: money(plan.leftAfter) })}</legend>
                <label className={cx('repayment-choice', shortMode === 'partial' && 'is-active')}>
                  <input
                    type="radio"
                    name="repayment-short"
                    checked={shortMode === 'partial'}
                    onChange={() => setShortMode('partial')}
                  />
                  <span>
                    <strong>{t('split.partialOption')}</strong>
                    <small>{t('split.partialOptionHint', { paid: money(plan.applied), left: money(plan.leftAfter) })}</small>
                  </span>
                </label>
                <label className={cx('repayment-choice', shortMode === 'writeOff' && 'is-active')}>
                  <input
                    type="radio"
                    name="repayment-short"
                    checked={shortMode === 'writeOff'}
                    onChange={() => setShortMode('writeOff')}
                  />
                  <span>
                    <strong>{t('split.writeOffRestOption', { left: money(plan.leftAfter) })}</strong>
                    <small>{t('split.writeOffRestHint')}</small>
                  </span>
                </label>
              </fieldset>
            )}

            <Field label={t('split.repaymentDate')}>
              <Input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
            </Field>
          </>
        )}
      </div>
    </Modal>
  );
}
