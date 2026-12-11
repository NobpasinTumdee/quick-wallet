import type { WalletField, WalletFieldKind } from '../types';

/**
 * Wallet fields: copyable details a user keeps on a wallet (account number,
 * PromptPay, card details…). Stored by Code.gs as JSON in the Wallets
 * `Fields` column; these are the client's rules for them, kept identical to
 * parseWalletFields_ / walletFieldsOut_ on the server.
 *
 * The values are plain text in the user's Google Sheet. Nothing here logs
 * them, and nothing outside the wallets.* replies ever carries them.
 */

export const FIELD_KINDS: WalletFieldKind[] = [
  'text', 'account', 'name', 'phone', 'cardNumber', 'expiry', 'cvv', 'network',
];

export const MAX_FIELDS = 20;
export const MAX_LABEL = 40;
export const MAX_VALUE = 200;
export const MAX_FIELDS_JSON = 8000;

/** How long a revealed value stays on screen before it is masked again. */
export const REVEAL_MS = 30_000;

export const MASK = '•••••';

export const CARD_NETWORKS = ['Visa', 'Mastercard', 'JCB', 'UnionPay', 'Amex', 'Other'] as const;

/** Kinds masked unless the user says otherwise. */
export function maskedByDefault(kind: WalletFieldKind): boolean {
  return kind === 'cardNumber' || kind === 'cvv';
}

export function isFieldKind(value: unknown): value is WalletFieldKind {
  return typeof value === 'string' && (FIELD_KINDS as string[]).includes(value);
}

export function newFieldId(): string {
  let id = '';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  for (const b of bytes) id += alphabet[b % alphabet.length];
  return `f_${id}`;
}

export function makeField(kind: WalletFieldKind, label: string, value = ''): WalletField {
  return { id: newFieldId(), label, value, kind, masked: maskedByDefault(kind), show: true, copy: true };
}

/**
 * Whatever the server (or an old server, or a broken cell) sent, as a clean
 * list. Never throws: anything unusable is no fields.
 */
export function normalizeFields(raw: unknown): WalletField[] {
  let list: unknown = raw;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (list && !Array.isArray(list) && typeof list === 'object') list = (list as { fields?: unknown }).fields;
  if (!Array.isArray(list)) return [];
  return list
    .filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
    .slice(0, MAX_FIELDS)
    .map((f) => {
      const kind = isFieldKind(f.kind) ? f.kind : 'text';
      return {
        id: typeof f.id === 'string' && f.id ? f.id : newFieldId(),
        label: String(f.label ?? ''),
        value: f.value === null || f.value === undefined ? '' : String(f.value),
        kind,
        masked: f.masked === undefined ? maskedByDefault(kind) : f.masked === true,
        show: f.show !== false,
        copy: f.copy !== false,
      };
    });
}

export type FieldsProblem =
  | { code: 'tooMany' }
  | { code: 'labelRequired'; index: number }
  | { code: 'labelTooLong'; index: number }
  | { code: 'valueTooLong'; index: number }
  | { code: 'tooLong' };

/** Trims, drops rows with neither label nor value, and validates like the server. */
export function cleanFields(fields: WalletField[]): { fields: WalletField[]; problem: FieldsProblem | null } {
  const cleaned = fields
    .map((f) => ({ ...f, label: f.label.trim(), value: f.value.trim() }))
    .filter((f) => f.label || f.value);
  if (cleaned.length > MAX_FIELDS) return { fields: cleaned, problem: { code: 'tooMany' } };
  for (let i = 0; i < cleaned.length; i += 1) {
    const f = cleaned[i];
    if (!f.label) return { fields: cleaned, problem: { code: 'labelRequired', index: i } };
    if (f.label.length > MAX_LABEL) return { fields: cleaned, problem: { code: 'labelTooLong', index: i } };
    if (f.value.length > MAX_VALUE) return { fields: cleaned, problem: { code: 'valueTooLong', index: i } };
  }
  if (JSON.stringify({ v: 1, fields: cleaned }).length > MAX_FIELDS_JSON) {
    return { fields: cleaned, problem: { code: 'tooLong' } };
  }
  return { fields: cleaned, problem: null };
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

/** Amex: 34/37 prefix, or the card's network field says so. */
export function isAmex(number: string, network?: string): boolean {
  if (network && /^amex|american express/i.test(network.trim())) return true;
  return /^3[47]/.test(digitsOnly(number));
}

/** 4-4-4-4 (and on), or Amex 4-6-5. */
export function groupCardNumber(value: string, amex = isAmex(value)): string {
  const d = digitsOnly(value).slice(0, 19);
  const sizes = amex ? [4, 6, 5] : [4, 4, 4, 4, 3];
  const parts: string[] = [];
  let at = 0;
  for (const size of sizes) {
    if (at >= d.length) break;
    parts.push(d.slice(at, at + size));
    at += size;
  }
  if (at < d.length) parts.push(d.slice(at));
  return parts.join(' ');
}

/** The Luhn checksum. Only a soft hint: never blocks a save. */
export function luhnValid(value: string): boolean {
  const d = digitsOnly(value);
  if (d.length < 12) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i += 1) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

/** Typing "1230" gives "12/30"; the slash appears after the month. */
export function formatExpiryInput(value: string): string {
  const d = digitsOnly(value).slice(0, 4);
  return d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
}

/** MM/YY → { month, year } (four-digit year), or null. */
export function parseExpiry(value: string): { month: number; year: number } | null {
  const m = /^\s*(\d{1,2})\s*\/\s*(\d{2}|\d{4})\s*$/.exec(value);
  if (!m) return null;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return null;
  const year = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
  return { month, year };
}

/** A card is valid through the last day of its expiry month. */
export function isExpired(value: string, today: Date = new Date()): boolean {
  const exp = parseExpiry(value);
  if (!exp) return false;
  const y = today.getFullYear();
  const mo = today.getMonth() + 1;
  return exp.year < y || (exp.year === y && exp.month < mo);
}

/** What typing into a field turns into, per kind. */
export function formatFieldInput(kind: WalletFieldKind, raw: string, network?: string): string {
  switch (kind) {
    case 'cardNumber':
      return groupCardNumber(raw, isAmex(raw, network));
    case 'expiry':
      return formatExpiryInput(raw);
    case 'cvv':
      return digitsOnly(raw).slice(0, 4);
    default:
      return raw;
  }
}

/**
 * What goes on the clipboard: card and account numbers as bare digits (what
 * banking apps accept on paste; a leading "+" is kept on account and phone
 * numbers), everything else exactly as stored.
 */
export function copyValue(field: Pick<WalletField, 'kind' | 'value'>): string {
  const value = field.value.trim();
  switch (field.kind) {
    case 'cardNumber':
    case 'cvv': {
      const d = digitsOnly(value);
      return d || value;
    }
    /* An account / PromptPay id may be a phone number written "+66 …":
       keep the "+" there too, or the country code reads as part of it. */
    case 'account':
    case 'phone': {
      const d = digitsOnly(value);
      if (!d) return value;
      return value.startsWith('+') ? `+${d}` : d;
    }
    default:
      return value;
  }
}

/** What a field shows when it is masked. A card number keeps its last four. */
export function maskedText(field: Pick<WalletField, 'kind' | 'value'>): string {
  if (field.kind === 'cardNumber') {
    const d = digitsOnly(field.value);
    if (d.length >= 8) return `•••• ${d.slice(-4)}`;
  }
  return MASK;
}

/** Shown text when revealed or never masked. */
export function displayValue(field: Pick<WalletField, 'kind' | 'value'>, network?: string): string {
  if (field.kind === 'cardNumber') return groupCardNumber(field.value, isAmex(field.value, network));
  return field.value;
}

/** Keyboard hints. None of these use the in-app number pad: it is for amounts. */
export function inputModeFor(kind: WalletFieldKind): 'numeric' | 'tel' | 'text' {
  switch (kind) {
    case 'cardNumber':
    case 'expiry':
    case 'cvv':
      return 'numeric';
    case 'account':
    case 'phone':
      return 'tel';
    default:
      return 'text';
  }
}

export function maxLengthFor(kind: WalletFieldKind): number {
  switch (kind) {
    case 'cardNumber':
      return 23; // 19 digits + spaces
    case 'expiry':
      return 5;
    case 'cvv':
      return 4;
    default:
      return MAX_VALUE;
  }
}

/** The quick presets "Add field" offers. Labels come from the locale. */
export const FIELD_PRESETS = [
  { id: 'account', kind: 'account', labelKey: 'walletFields.presetAccount' },
  { id: 'accountName', kind: 'name', labelKey: 'walletFields.presetAccountName' },
  { id: 'promptpay', kind: 'account', labelKey: 'walletFields.presetPromptPay' },
  { id: 'branch', kind: 'text', labelKey: 'walletFields.presetBranch' },
  { id: 'custom', kind: 'text', labelKey: 'walletFields.presetCustom' },
] as const;

/** For the old-server check: the reply has no `fields` at all. */
export function serverDroppedFields(sent: WalletField[], reply: unknown): boolean {
  if (!sent.length) return false;
  return !reply || typeof reply !== 'object' || !Array.isArray((reply as { fields?: unknown }).fields);
}

/* ------------------------------------------------------------------ */
/* Credit cards                                                        */
/* ------------------------------------------------------------------ */

/** What the card face shows, taken from the fields (first of each kind, shown, with a value). */
export interface CardFace {
  /** A card number with at least 8 digits. */
  number?: WalletField;
  name?: WalletField;
  expiry?: WalletField;
  network?: string;
}

export function cardFaceFields(fields: WalletField[] | undefined): CardFace {
  const list = normalizeFields(fields);
  const first = (kind: WalletFieldKind, ok: (f: WalletField) => boolean = () => true) =>
    list.find((f) => f.kind === kind && f.show && f.value.trim() !== '' && ok(f));
  return {
    number: first('cardNumber', (f) => digitsOnly(f.value).length >= 8),
    name: first('name'),
    expiry: first('expiry'),
    network: list.find((f) => f.kind === 'network' && f.value.trim())?.value.trim(),
  };
}

/** Ids the card face already shows, so the detail rows do not repeat them. */
export function cardFaceIds(face: CardFace): Set<string> {
  return new Set([face.number?.id, face.name?.id, face.expiry?.id].filter((id): id is string => !!id));
}

/** The face's masked number: only the last four digits, in the card's own grouping. */
export function maskedCardNumber(value: string, network?: string): string {
  const d = digitsOnly(value);
  const last4 = d.slice(-4);
  return isAmex(d, network) ? `•••• •••••• •${last4}` : `•••• •••• •••• ${last4}`;
}

export type CardTemplateKey = 'cardNumber' | 'nameOnCard' | 'expiry' | 'cvv' | 'network' | 'bank' | 'phone';

const CARD_TEMPLATE: { key: CardTemplateKey; kind: WalletFieldKind }[] = [
  { key: 'cardNumber', kind: 'cardNumber' },
  { key: 'nameOnCard', kind: 'name' },
  { key: 'expiry', kind: 'expiry' },
  { key: 'cvv', kind: 'cvv' },
  { key: 'network', kind: 'network' },
  { key: 'bank', kind: 'text' },
  { key: 'phone', kind: 'phone' },
];

/**
 * The fields "Add card details" appends: the card template minus what the
 * wallet already has (same kind, or for the bank the same label), and minus
 * the issuing bank when the wallet's icon is already a bank logo. Limit,
 * statement day, due day and cashback are columns, never fields.
 */
export function cardTemplateFields(
  existing: WalletField[],
  labels: Record<CardTemplateKey, string>,
  options: { iconIsBank: boolean },
): WalletField[] {
  const kinds = new Set(existing.map((f) => f.kind));
  const names = new Set(existing.map((f) => f.label.trim().toLowerCase()));
  const room = MAX_FIELDS - existing.length;
  return CARD_TEMPLATE.filter(({ key, kind }) => {
    if (key === 'bank') return !options.iconIsBank && !names.has(labels.bank.trim().toLowerCase());
    return !kinds.has(kind);
  })
    .slice(0, Math.max(0, room))
    .map(({ key, kind }) => makeField(kind, labels[key]));
}
