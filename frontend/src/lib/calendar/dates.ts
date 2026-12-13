/**
 * Local date keys for the calendar. Pure, no React.
 *
 * Every day is a `YYYY-MM-DD` built from *local* date parts. `toISOString()`
 * is never used: it is UTC, and in Asia/Bangkok anything before 07:00 would
 * land on the previous day.
 */

export type DateKey = string;
export type WeekStart = 0 | 1;

const pad = (n: number) => String(n).padStart(2, '0');

export function keyOf(year: number, monthIndex: number, day: number): DateKey {
  /* Through Date so day overflow (32, 0, -3) rolls into the right month. */
  const date = new Date(year, monthIndex, day);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function keyOfDate(date: Date): DateKey {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function parseKey(key: string | null | undefined): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ''));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

export function isKey(value: unknown): value is DateKey {
  return typeof value === 'string' && parseKey(value) !== null;
}

/** Days in a month, `month` 1-12. */
export function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

export function addDays(key: DateKey, days: number): DateKey {
  const p = parseKey(key);
  if (!p) return key;
  return keyOf(p.year, p.month - 1, p.day + days);
}

/** Same day `months` later; the 31st becomes the last day of a shorter month. */
export function addMonths(key: DateKey, months: number): DateKey {
  const p = parseKey(key);
  if (!p) return key;
  const target = p.month - 1 + months;
  const year = p.year + Math.floor(target / 12);
  const monthIndex = ((target % 12) + 12) % 12;
  return keyOf(year, monthIndex, Math.min(p.day, daysInMonth(year, monthIndex + 1)));
}

export function addYears(key: DateKey, years: number): DateKey {
  return addMonths(key, years * 12);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekdayOf(key: DateKey): number {
  const p = parseKey(key);
  return p ? new Date(p.year, p.month - 1, p.day).getDay() : 0;
}

/** Whole days from `a` to `b` (negative when `b` is earlier). DST-safe. */
export function diffDays(a: DateKey, b: DateKey): number {
  const pa = parseKey(a);
  const pb = parseKey(b);
  if (!pa || !pb) return 0;
  return Math.round((Date.UTC(pb.year, pb.month - 1, pb.day) - Date.UTC(pa.year, pa.month - 1, pa.day)) / 86_400_000);
}

export function startOfWeek(key: DateKey, weekStart: WeekStart): DateKey {
  const offset = (weekdayOf(key) - weekStart + 7) % 7;
  return addDays(key, -offset);
}

export function periodOf(key: DateKey): string {
  return key.slice(0, 7);
}

export function firstOfPeriod(period: string): DateKey {
  return `${period}-01`;
}

export function lastOfPeriod(period: string): DateKey {
  const [y, m] = period.split('-').map(Number);
  return `${period}-${pad(daysInMonth(y, m))}`;
}

export interface DateRange {
  start: DateKey;
  end: DateKey;
}

/** Every key from start to end inclusive. */
export function daysIn(range: DateRange): DateKey[] {
  const out: DateKey[] = [];
  const n = diffDays(range.start, range.end);
  for (let i = 0; i <= n; i += 1) out.push(addDays(range.start, i));
  return out;
}

/** The weeks a month view shows: 4 to 6 full weeks, as few as fit. */
export function monthGrid(period: string, weekStart: WeekStart): DateRange & { weeks: number } {
  const first = firstOfPeriod(period);
  const last = lastOfPeriod(period);
  const start = startOfWeek(first, weekStart);
  const weeks = Math.ceil((diffDays(start, last) + 1) / 7);
  return { start, end: addDays(start, weeks * 7 - 1), weeks };
}

export function weekRange(key: DateKey, weekStart: WeekStart): DateRange {
  const start = startOfWeek(key, weekStart);
  return { start, end: addDays(start, 6) };
}

export function yearRange(year: number): DateRange {
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

/** The `YYYY-MM` periods a range touches, in order. */
export function periodsIn(range: DateRange): string[] {
  const out: string[] = [];
  let period = periodOf(range.start);
  const last = periodOf(range.end);
  while (period <= last && out.length < 240) {
    out.push(period);
    const [y, m] = period.split('-').map(Number);
    period = m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
  }
  return out;
}

export function inRange(key: DateKey, range: DateRange): boolean {
  return key >= range.start && key <= range.end;
}

/** An ISO timestamp (or a date key) as the local day it fell on. */
export function localKeyFromIso(value: string | null | undefined): DateKey | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return parseKey(raw) ? raw : null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : keyOfDate(date);
}

/**
 * The locale's first day of the week: Monday (1) or Sunday (0). Uses
 * `Intl.Locale` week info where the engine has it; Sunday otherwise, which
 * is right for both th-TH and en-US.
 */
export function localeWeekStart(locale: string): WeekStart {
  try {
    const loc = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info && typeof info.firstDay === 'number') return info.firstDay === 1 ? 1 : 0;
  } catch {
    /* fall through */
  }
  return 0;
}

/** `HH:MM` → minutes after midnight, or null. */
export function minutesOf(time: string | null | undefined): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(time ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function timeOfMinutes(minutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(minutes)));
  return `${pad(Math.floor(clamped / 60))}:${pad(clamped % 60)}`;
}
