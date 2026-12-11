import { Copy, Eye, EyeOff } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { useReveal } from '../hooks/useReveal';
import { cx } from '../lib/format';
import { toast } from '../lib/toast';
import { copyValue, displayValue, maskedText, normalizeFields } from '../lib/walletFields';
import { WalletField } from '../types';
import { Icon } from './Icon';
import { copyText } from './widgets/CopyField';

/** Copies a field's real value (even while masked) and says so. */
export async function copyWalletField(field: WalletField, t: TFunction) {
  if (await copyText(copyValue(field))) toast.success(t('walletFields.copied', { label: field.label }));
  else toast.error(t('walletFields.copyFailed'));
}

/**
 * A wallet's visible fields as label / value rows, with reveal (eye) for
 * masked ones and a copy button where asked. Copy always takes the real
 * value and never reveals it on screen.
 *
 * `exclude` leaves out fields shown elsewhere (the card face shows some).
 */
export function WalletFieldRows({
  fields,
  className,
  exclude,
  network,
}: {
  fields: WalletField[] | undefined;
  className?: string;
  /** Field ids not to list here. */
  exclude?: ReadonlySet<string>;
  /** The card's network, for Amex grouping of a card number. */
  network?: string;
}) {
  const { t } = useTranslation();
  const reveal = useReveal();
  const all = normalizeFields(fields);
  const rows = all.filter((f) => f.show && f.value.trim() && !exclude?.has(f.id));
  if (!rows.length) return null;
  const cardNetwork = network ?? all.find((f) => f.kind === 'network')?.value;

  return (
    <dl className={cx('wf-rows', className)}>
      {rows.map((field) => {
        const hidden = field.masked && !reveal.isShown(field.id);
        return (
          <div key={field.id} className="wf-row">
            <dt className="wf-row-label">{field.label}</dt>
            <dd className="wf-row-value">
              <span className={cx('wf-row-text', hidden && 'is-masked')}>
                {hidden ? maskedText(field) : displayValue(field, cardNetwork)}
              </span>
              {field.masked && (
                <button
                  type="button"
                  className="wf-icon-btn"
                  aria-pressed={!hidden}
                  aria-label={t(hidden ? 'walletFields.reveal' : 'walletFields.hide', { label: field.label })}
                  title={t(hidden ? 'walletFields.reveal' : 'walletFields.hide', { label: field.label })}
                  onClick={() => reveal.toggle(field.id)}
                >
                  <Icon icon={hidden ? Eye : EyeOff} size="sm" />
                </button>
              )}
              {field.copy && (
                <button
                  type="button"
                  className="wf-icon-btn"
                  aria-label={t('walletFields.copyThing', { label: field.label })}
                  title={t('walletFields.copyThing', { label: field.label })}
                  onClick={() => void copyWalletField(field, t)}
                >
                  <Icon icon={Copy} size="sm" />
                </button>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
