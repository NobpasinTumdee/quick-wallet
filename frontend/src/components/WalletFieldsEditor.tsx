import { ArrowDown, ArrowUp, Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useReveal } from '../hooks/useReveal';
import { cx } from '../lib/format';
import { toast } from '../lib/toast';
import {
  CARD_NETWORKS,
  FIELD_KINDS,
  FIELD_PRESETS,
  MAX_FIELDS,
  MAX_LABEL,
  formatFieldInput,
  inputModeFor,
  isExpired,
  luhnValid,
  makeField,
  parseExpiry,
  digitsOnly,
  maskedByDefault,
  maxLengthFor,
  serverDroppedFields,
} from '../lib/walletFields';
import { TranslationKey } from '../locales';
import { WalletField, WalletFieldKind } from '../types';
import { Icon } from './Icon';
import { Input, Select } from './ui';

const KIND_LABEL: Record<WalletFieldKind, TranslationKey> = {
  text: 'walletFields.kindText',
  account: 'walletFields.kindAccount',
  name: 'walletFields.kindName',
  phone: 'walletFields.kindPhone',
  cardNumber: 'walletFields.kindCardNumber',
  expiry: 'walletFields.kindExpiry',
  cvv: 'walletFields.kindCvv',
  network: 'walletFields.kindNetwork',
};

/** After a save: the server answered without `fields`, so it is an old Code.gs. */
export function warnIfServerDroppedFields(sent: WalletField[], reply: unknown, t: TFunction) {
  if (serverDroppedFields(sent, reply)) {
    toast.warning(t('walletFields.oldServer'), t('walletFields.oldServerTitle'), { duration: 12000 });
  }
}

/** Off for every field input: no saving, no autofill, no spellcheck of card numbers. */
const QUIET_INPUT = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-lpignore': 'true',
  'data-1p-ignore': 'true',
  'data-form-type': 'other',
} as const;

/**
 * The wallet form's "Details" section: the user's own fields, in order,
 * each with label, value, kind and three switches (hide / show / copy), plus
 * move up / down and delete. Presets add a field in one tap.
 *
 * Masked values are hidden in the input too, unless it has focus or the eye
 * was tapped; the eye re-masks by itself like everywhere else.
 */
export function WalletFieldsEditor({
  fields,
  onChange,
  extraActions,
}: {
  fields: WalletField[];
  onChange: (next: WalletField[]) => void;
  /** Extra add buttons (the card template on credit wallets). */
  extraActions?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const reveal = useReveal();
  const [focused, setFocused] = useState<string | null>(null);
  const focusNext = useRef<{ id: string; part: 'label' | 'value' } | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);

  useEffect(() => {
    const want = focusNext.current;
    if (!want || !listRef.current) return;
    focusNext.current = null;
    const el = listRef.current.querySelector<HTMLElement>(`[data-field="${want.id}"][data-part="${want.part}"]`);
    el?.focus();
  }, [fields]);

  const network = fields.find((f) => f.kind === 'network')?.value;
  const full = fields.length >= MAX_FIELDS;

  const set = (id: string, patch: Partial<WalletField>) =>
    onChange(fields.map((f) => (f.id === id ? { ...f, ...patch } : f)));

  const move = (index: number, by: -1 | 1) => {
    const to = index + by;
    if (to < 0 || to >= fields.length) return;
    const next = [...fields];
    [next[index], next[to]] = [next[to], next[index]];
    onChange(next);
  };

  const add = (kind: WalletFieldKind, label: string) => {
    if (full) return;
    const field = makeField(kind, label);
    focusNext.current = { id: field.id, part: label ? 'value' : 'label' };
    onChange([...fields, field]);
  };

  return (
    <div className="wf-editor">
      {fields.length > 0 && (
        <ol className="wf-edit-list" ref={listRef}>
          {fields.map((field, index) => {
            const name = field.label.trim() || t('walletFields.fieldNumber', { number: index + 1 });
            const shown = reveal.isShown(field.id) || focused === field.id;
            const masked = field.masked && !shown;
            return (
              <li key={field.id} className="wf-edit-row">
                <div className="wf-edit-top">
                  <Input
                    {...QUIET_INPUT}
                    className="wf-edit-label"
                    value={field.label}
                    maxLength={MAX_LABEL}
                    placeholder={t('walletFields.labelPlaceholder')}
                    aria-label={t('walletFields.label')}
                    data-field={field.id}
                    data-part="label"
                    onChange={(e) => set(field.id, { label: e.target.value })}
                  />
                  <Select
                    className="wf-edit-kind"
                    value={field.kind}
                    aria-label={t('walletFields.kind')}
                    onChange={(e) => {
                      const kind = e.target.value as WalletFieldKind;
                      set(field.id, {
                        kind,
                        value: formatFieldInput(kind, field.value, network),
                        masked: maskedByDefault(kind) || (field.masked && !maskedByDefault(field.kind)),
                      });
                    }}
                  >
                    {FIELD_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {t(KIND_LABEL[kind])}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="wf-edit-value">
                  {field.kind === 'network' ? (
                    <Select
                      value={field.value}
                      aria-label={name}
                      data-field={field.id}
                      data-part="value"
                      onChange={(e) => set(field.id, { value: e.target.value })}
                    >
                      <option value="">—</option>
                      {CARD_NETWORKS.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                      {field.value && !(CARD_NETWORKS as readonly string[]).includes(field.value) && (
                        <option value={field.value}>{field.value}</option>
                      )}
                    </Select>
                  ) : (
                    <Input
                      {...QUIET_INPUT}
                      className={cx('wf-edit-input', masked && 'is-masked')}
                      value={field.value}
                      inputMode={inputModeFor(field.kind)}
                      maxLength={maxLengthFor(field.kind)}
                      aria-label={name}
                      data-field={field.id}
                      data-part="value"
                      onFocus={() => setFocused(field.id)}
                      onBlur={() => setFocused((cur) => (cur === field.id ? null : cur))}
                      onChange={(e) => set(field.id, { value: formatFieldInput(field.kind, e.target.value, network) })}
                    />
                  )}
                  {field.masked && field.kind !== 'network' && (
                    <button
                      type="button"
                      className="wf-icon-btn"
                      aria-pressed={reveal.isShown(field.id)}
                      aria-label={t(reveal.isShown(field.id) ? 'walletFields.hide' : 'walletFields.reveal', { label: name })}
                      title={t(reveal.isShown(field.id) ? 'walletFields.hide' : 'walletFields.reveal', { label: name })}
                      /* Keeps focus where it is, so a tap on the eye does not
                         count as "focused" and the toggle is what decides. */
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => reveal.toggle(field.id)}
                    >
                      <Icon icon={reveal.isShown(field.id) ? EyeOff : Eye} size="sm" />
                    </button>
                  )}
                </div>

                <FieldHints field={field} />

                <div className="wf-edit-bar">
                  <div className="wf-switches">
                    <Switch label={t('walletFields.masked')} hint={t('walletFields.maskedHint')} on={field.masked} onToggle={() => set(field.id, { masked: !field.masked })} />
                    <Switch label={t('walletFields.show')} hint={t('walletFields.showHint')} on={field.show} onToggle={() => set(field.id, { show: !field.show })} />
                    <Switch label={t('walletFields.copy')} hint={t('walletFields.copyHint')} on={field.copy} onToggle={() => set(field.id, { copy: !field.copy })} />
                  </div>
                  <div className="wf-order">
                    <button type="button" className="wf-icon-btn" disabled={index === 0} aria-label={t('walletFields.moveUp', { label: name })} title={t('walletFields.moveUp', { label: name })} onClick={() => move(index, -1)}>
                      <Icon icon={ArrowUp} size="sm" />
                    </button>
                    <button type="button" className="wf-icon-btn" disabled={index === fields.length - 1} aria-label={t('walletFields.moveDown', { label: name })} title={t('walletFields.moveDown', { label: name })} onClick={() => move(index, 1)}>
                      <Icon icon={ArrowDown} size="sm" />
                    </button>
                    <button type="button" className="wf-icon-btn wf-icon-btn--danger" aria-label={t('walletFields.remove', { label: name })} title={t('walletFields.remove', { label: name })} onClick={() => onChange(fields.filter((f) => f.id !== field.id))}>
                      <Icon icon={Trash2} size="sm" />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className="wf-add">
        <span className="wf-add-title">
          {t('walletFields.addField')}
          <span className="wf-add-count">{t('walletFields.count', { count: fields.length, max: MAX_FIELDS })}</span>
        </span>
        {full ? (
          <p className="field-hint">{t('walletFields.limitReached', { count: MAX_FIELDS })}</p>
        ) : (
          <div className="wf-presets" role="group" aria-label={t('walletFields.addFieldMenu')}>
            {extraActions}
            {FIELD_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="wf-preset"
                onClick={() => add(preset.kind, preset.id === 'custom' ? '' : t(preset.labelKey))}
              >
                <Icon icon={Plus} size="sm" />
                {t(preset.labelKey)}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Notes under a value: the CVV storage note and soft card checks. None blocks saving. */
function FieldHints({ field }: { field: WalletField }) {
  const { t } = useTranslation();
  if (field.kind === 'cvv') return <p className="wf-note">{t('walletFields.cvvNote')}</p>;
  if (field.kind === 'cardNumber' && digitsOnly(field.value).length >= 12 && !luhnValid(field.value)) {
    return <p className="wf-note wf-note--warn" role="status">{t('walletFields.warnLuhn')}</p>;
  }
  if (field.kind === 'expiry' && field.value.length >= 4) {
    if (!parseExpiry(field.value)) return <p className="wf-note wf-note--warn" role="status">{t('walletFields.warnExpiryFormat')}</p>;
    if (isExpired(field.value)) return <p className="wf-note wf-note--warn" role="status">{t('walletFields.warnExpired')}</p>;
  }
  return null;
}

function Switch({ label, hint, on, onToggle }: { label: string; hint: string; on: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={cx('wf-switch', on && 'is-on')} aria-pressed={on} title={hint} onClick={onToggle}>
      <span className="wf-switch-dot" aria-hidden="true" />
      {label}
    </button>
  );
}
