/**
 * The card face: a glass panel tinted with the wallet's own colour, carrying
 * what is owed and how much of the limit that is.
 *
 * ---------------------------------------------------------------------------
 * WHY THERE ARE NO DIGITS IN THE MASKED NUMBER
 * ---------------------------------------------------------------------------
 * A real card shows "•••• 4821", and the obvious move is to derive four digits
 * from the wallet id so every card gets a stable-looking tail. It is also the
 * wrong move: those digits would look exactly like a real card number in an app
 * whose entire job is to be trusted about money, and the first time someone
 * compared them to the plastic in their hand they would be reading a number
 * this app invented. The dots are texture; the slot that would carry a real
 * number instead carries the billing cycle, which is information the user
 * actually needs and cannot get anywhere else on the screen.
 *
 * The exception is a number the user typed in themselves: a card number field
 * (Wallets "Fields") shows its real last four, can be revealed in full for 30
 * seconds and copied without being revealed. Name on card and expiry show when
 * those fields exist and are set to show. CVV never appears on the face.
 */

import { Copy, Eye, EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useReveal } from '../hooks/useReveal';
import { cardFaceFields, groupCardNumber, isAmex, maskedCardNumber } from '../lib/walletFields';
import { Icon } from './Icon';
import { copyWalletField } from './WalletFieldRows';

import { CardState, utilizationTone } from '../lib/creditMath';
import { cx, formatPercent, ordinal } from '../lib/format';
import { useMoneyFormatter } from '../state/SettingsContext';
import { Badge } from './ui';
import { WalletIconRenderer } from './WalletIconRenderer';

export function VirtualCard({
  card,
  onClick,
}: {
  card: CardState;
  onClick?: () => void;
}) {
  const { t } = useTranslation();
  const money = useMoneyFormatter();
  const { wallet } = card;
  const tone = utilizationTone(card.utilization);
  const reveal = useReveal();
  const face = cardFaceFields(wallet.fields);
  const number = face.number;
  const numberShown = !!number && (!number.masked || reveal.isShown(number.id));
  const masked = number ? maskedCardNumber(number.value, face.network) : '';
  const maskedDots = masked.slice(0, -4);
  const maskedLast4 = masked.slice(-4);
  /* Whole groups, so a narrow face drops a group rather than cutting one in
     half. Amex's lone dot before the last four ("•1234") stays with them. */
  const dotGroups = maskedDots.split(' ').filter(Boolean);
  const dotTail = maskedDots.endsWith(' ') ? '' : (dotGroups.pop() ?? '');
  /* Buttons cannot sit inside the face when the face is itself a button. */
  const controls = !onClick;

  /* The wallet's colour drives the whole face through two custom properties,
     so a user who recolours a card in the wallet form recolours this without
     the stylesheet knowing any card names. */
  const style = {
    '--card-tint': wallet.color,
    // Clamped so an over-limit card fills the bar rather than overflowing it.
    '--card-fill': `${Math.min(100, Math.max(0, card.utilization))}%`,
  } as React.CSSProperties;

  const Element = onClick ? 'button' : 'div';

  return (
    <Element
      type={onClick ? 'button' : undefined}
      className={cx(
        'vcard',
        `vcard--${tone}`,
        onClick && 'vcard--interactive',
        (number || face.name || face.expiry) && 'vcard--details',
      )}
      style={style}
      onClick={onClick}
    >
      <div className="vcard-sheen" aria-hidden="true" />

      <header className="vcard-head">
        <WalletIconRenderer icon={wallet.icon} className="vcard-icon" />
        {card.overdue ? (
          <Badge tone="negative">{t('cards.overdueBadge')}</Badge>
        ) : card.dueSoon ? (
          <Badge tone="warning">{t('cards.dueSoonBadge')}</Badge>
        ) : wallet.cashbackRate > 0 ? (
          <Badge tone="accent">{t('cards.cashbackBadge', { percent: formatPercent(wallet.cashbackRate, 1) })}</Badge>
        ) : null}
      </header>

      {number ? (
        <div className="vcard-number vcard-number--real">
          {numberShown ? (
            <span className="vcard-digits">{groupCardNumber(number.value, isAmex(number.value, face.network))}</span>
          ) : (
            /* The dots shrink first, so the last four always stay visible. */
            <span className="vcard-digits is-masked">
              <span className="vcard-dots">
                {dotGroups.map((group, index) => (
                  <span key={index}>{group}</span>
                ))}
              </span>
              <span className={cx('vcard-last4', dotGroups.length > 0 && 'is-spaced')}>
                {dotTail}
                {maskedLast4}
              </span>
            </span>
          )}
          {controls && number.masked && (
            <button
              type="button"
              className="wf-icon-btn vcard-btn"
              aria-pressed={numberShown}
              aria-label={t(numberShown ? 'walletFields.hide' : 'walletFields.reveal', { label: t('walletFields.cardNumberLabel') })}
              title={t(numberShown ? 'walletFields.hide' : 'walletFields.reveal', { label: t('walletFields.cardNumberLabel') })}
              onClick={() => reveal.toggle(number.id)}
            >
              <Icon icon={numberShown ? EyeOff : Eye} size="sm" />
            </button>
          )}
          {controls && number.copy && (
            <button
              type="button"
              className="wf-icon-btn vcard-btn"
              aria-label={t('walletFields.copyThing', { label: t('walletFields.cardNumberLabel') })}
              title={t('walletFields.copyThing', { label: t('walletFields.cardNumberLabel') })}
              onClick={() => void copyWalletField(number, t)}
            >
              <Icon icon={Copy} size="sm" />
            </button>
          )}
        </div>
      ) : (
        <div className="vcard-number" aria-hidden="true">
          <span>••••</span>
          <span>••••</span>
          <span>••••</span>
          <span>••••</span>
        </div>
      )}

      {(face.name || face.expiry) && (
        <div className="vcard-holder">
          <span className="vcard-holder-name">{face.name?.value ?? ''}</span>
          {face.expiry && (
            <span className="vcard-holder-exp">
              <span className="vcard-cycle-label">{t('walletFields.validThru')}</span>
              <span className="vcard-cycle-value">{face.expiry.value}</span>
            </span>
          )}
        </div>
      )}

      <div className="vcard-owed">
        <span className="vcard-owed-label">{t('wallets.owed')}</span>
        {/* Always positive: computeCardState flipped the ledger's sign once so
            nothing downstream has to think about it. */}
        <span className="vcard-owed-value">{money(Math.max(0, card.currentBalance))}</span>
      </div>

      {card.hasLimit && (
        <div className="vcard-meter">
          <div className="vcard-meter-track">
            <div className="vcard-meter-fill" />
          </div>
          <div className="vcard-meter-legend">
            <span>{t('cards.percentUsedShort', { percent: formatPercent(card.utilization, 0) })}</span>
            <span>{t('cards.limitShort', { amount: money(wallet.creditLimit, { compact: true }) })}</span>
          </div>
        </div>
      )}

      <footer className="vcard-foot">
        <span className="vcard-name truncate">{wallet.name}</span>
        {wallet.statementDate > 0 && wallet.dueDate > 0 ? (
          <span className="vcard-cycle">
            <span className="vcard-cycle-label">{t('cards.closesDue')}</span>
            <span className="vcard-cycle-value">
              {ordinal(wallet.statementDate)} / {ordinal(wallet.dueDate)}
            </span>
          </span>
        ) : (
          <span className="vcard-cycle">
            <span className="vcard-cycle-label">{t('cards.cycle')}</span>
            <span className="vcard-cycle-value">{t('cards.cycleNotSet')}</span>
          </span>
        )}
      </footer>
    </Element>
  );
}
