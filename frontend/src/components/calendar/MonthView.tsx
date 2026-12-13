import { KeyboardEvent, memo, useCallback, useEffect, useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { cx } from '../../lib/format';
import { type DateKey, type WeekStart, addDays, addMonths, periodOf, weekdayOf } from '../../lib/calendar/dates';
import { type DayData, type DayIndex, visibleItems, visibleSources } from '../../lib/calendar/dayIndex';
import type { CalendarItem, CalendarSource } from '../../lib/calendar/items';
import { Icon } from '../Icon';
import { KIND_LABEL, MONEY_SOURCES, SOURCE_ICON, SOURCE_LABEL } from './sourceMeta';

/** Chips a desktop cell draws before "+N more". */
const MAX_CHIPS = 3;
/** Dots a phone cell draws before "+". */
const MAX_DOTS = 4;

export interface CellFormat {
  /** Short amount for a cell: 1.2k, 45k (display currency, no symbol). */
  compact: (value: number) => string;
  /** Full amount for labels and the day sheet. */
  full: (value: number) => string;
  /** "13 December 2026, Sunday". */
  longDate: (key: DateKey) => string;
}

/**
 * The month grid: 4 to 6 weeks, outside days dimmed, today marked. Each day
 * is one button (roving tabindex: arrows move, Enter opens). The money line
 * is the day's Activity totals; chips (desktop) or dots (phone, by container
 * width) show what else falls on it.
 */
export function MonthView({
  period,
  start,
  weeks,
  weekStart,
  index,
  on,
  today,
  locale,
  focusKey,
  format,
  onFocusKey,
  onOpen,
  onNavigate,
  loading = false,
}: {
  period: string;
  start: DateKey;
  weeks: number;
  weekStart: WeekStart;
  index: DayIndex;
  on: Readonly<Record<CalendarSource, boolean>>;
  today: DateKey;
  locale: string;
  /** The day holding the tab stop. */
  focusKey: DateKey;
  format: CellFormat;
  onFocusKey: (key: DateKey) => void;
  onOpen: (key: DateKey) => void;
  /** A key outside this month was reached with the keyboard. */
  onNavigate: (key: DateKey) => void;
  /** Nothing cached for the month yet: the cells stay (focus and size kept) with loading blocks. */
  loading?: boolean;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const wantFocus = useRef(false);

  const weekdayNames = useMemo(() => {
    /* 4 January 2026 was a Sunday. */
    return Array.from({ length: 7 }, (_, i) => {
      const day = new Date(2026, 0, 4 + ((i + weekStart) % 7));
      return {
        short: day.toLocaleDateString(locale, { weekday: 'short' }),
        narrow: day.toLocaleDateString(locale, { weekday: 'narrow' }),
        long: day.toLocaleDateString(locale, { weekday: 'long' }),
      };
    });
  }, [locale, weekStart]);

  /* After a keyboard move, the new tab stop takes focus once it is drawn. */
  useEffect(() => {
    if (!wantFocus.current) return;
    wantFocus.current = false;
    gridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${focusKey}"]`)?.focus();
  }, [focusKey, start]);

  const move = useCallback(
    (to: DateKey) => {
      wantFocus.current = true;
      if (periodOf(to) !== period) onNavigate(to);
      onFocusKey(to);
    },
    [period, onNavigate, onFocusKey],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const key = (event.target as HTMLElement).dataset.day;
    if (!key) return;
    let to: DateKey | null = null;
    switch (event.key) {
      case 'ArrowLeft':
        to = addDays(key, document.dir === 'rtl' ? 1 : -1);
        break;
      case 'ArrowRight':
        to = addDays(key, document.dir === 'rtl' ? -1 : 1);
        break;
      case 'ArrowUp':
        to = addDays(key, -7);
        break;
      case 'ArrowDown':
        to = addDays(key, 7);
        break;
      case 'Home':
        to = addDays(key, -((weekdayOf(key) - weekStart + 7) % 7));
        break;
      case 'End':
        to = addDays(key, 6 - ((weekdayOf(key) - weekStart + 7) % 7));
        break;
      case 'PageUp':
        to = addMonths(key, -1);
        break;
      case 'PageDown':
        to = addMonths(key, 1);
        break;
      default:
        return;
    }
    event.preventDefault();
    move(to);
  };

  const rows = Array.from({ length: weeks }, (_, w) => Array.from({ length: 7 }, (_, d) => addDays(start, w * 7 + d)));

  return (
    <div className="cal-month" role="grid" aria-readonly="true" aria-busy={loading || undefined} ref={gridRef} onKeyDown={onKeyDown} style={{ ['--cal-weeks' as string]: weeks }}>
      <div className="cal-weekdays" role="row">
        {weekdayNames.map((name) => (
          <span key={name.long} className="cal-weekday" role="columnheader" aria-label={name.long}>
            <span className="cal-weekday-short" aria-hidden="true">{name.short}</span>
            <span className="cal-weekday-narrow" aria-hidden="true">{name.narrow}</span>
          </span>
        ))}
      </div>
      {rows.map((week) => (
        <div key={week[0]} className="cal-week" role="row">
          {week.map((key) => (
            <DayCell
              key={key}
              dayKey={key}
              day={index.get(key)}
              on={on}
              inMonth={periodOf(key) === period}
              isToday={key === today}
              tabbable={key === focusKey}
              loading={loading}
              format={format}
              onOpen={onOpen}
              onFocusKey={onFocusKey}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/** The day's money as the views draw it: only the money sources that are on. */
export function dayMoney(day: DayData | undefined, on: Readonly<Record<CalendarSource, boolean>>) {
  const totals = day?.totals;
  const show = Boolean(totals) && (on.income || on.expense || on.transfer);
  const income = on.income && totals ? totals.income : 0;
  const expense = on.expense && totals ? totals.expense : 0;
  const transfersOnly = on.transfer && totals && !income && !expense ? totals.transfers : 0;
  return { show, income, expense, transfersOnly };
}

/** "Sunday 13 December 2026, today, income ฿1,200, expense ฿450, 3 items" — every view's day button. */
export function dayAriaLabel(
  t: TFunction,
  dayKey: DateKey,
  day: DayData | undefined,
  on: Readonly<Record<CalendarSource, boolean>>,
  isToday: boolean,
  format: CellFormat,
): string {
  const { income, expense } = dayMoney(day, on);
  const itemCount = day ? visibleItems(day, on).length : 0;
  return [
    format.longDate(dayKey),
    isToday ? t('calendar.dayAriaToday') : '',
    income ? t('calendar.dayAriaIncome', { amount: format.full(income) }) : '',
    expense ? t('calendar.dayAriaExpense', { amount: format.full(expense) }) : '',
    itemCount ? t('calendar.dayAriaItems', { count: itemCount }) : '',
  ]
    .filter(Boolean)
    .join(', ');
}

const DayCell = memo(function DayCell({
  dayKey,
  day,
  on,
  inMonth,
  isToday,
  tabbable,
  loading,
  format,
  onOpen,
  onFocusKey,
}: {
  dayKey: DateKey;
  day: DayData | undefined;
  on: Readonly<Record<CalendarSource, boolean>>;
  inMonth: boolean;
  isToday: boolean;
  tabbable: boolean;
  loading: boolean;
  format: CellFormat;
  onOpen: (key: DateKey) => void;
  onFocusKey: (key: DateKey) => void;
}) {
  const { t } = useTranslation();
  const dayNumber = Number(dayKey.slice(8));
  const { show: showMoney, income, expense, transfersOnly } = dayMoney(day, on);
  const chips: CalendarItem[] = day ? visibleItems(day, on).filter((entry) => !MONEY_SOURCES.has(entry.source)) : [];
  const sources = day ? visibleSources(day, on) : [];
  const label = dayAriaLabel(t, dayKey, day, on, isToday, format);

  return (
    <div className={cx('cal-cell', !inMonth && 'is-outside', isToday && 'is-today')} role="gridcell">
      <button
        type="button"
        className="cal-day"
        data-day={dayKey}
        tabIndex={tabbable ? 0 : -1}
        aria-label={label}
        aria-current={isToday ? 'date' : undefined}
        onClick={() => {
          onFocusKey(dayKey);
          onOpen(dayKey);
        }}
      >
        <span className="cal-day-num" aria-hidden="true">
          {dayNumber}
        </span>
        <span className="cal-day-body" aria-hidden="true">
          {loading && <span className="sk cal-day-sk" />}
          {!loading && showMoney && (income || expense) ? (
            <span className="cal-money">
              {income ? <span className="cal-in">+{format.compact(income)}</span> : null}
              {expense ? <span className="cal-out">−{format.compact(expense)}</span> : null}
              {income && expense ? (
                <span className="cal-net">
                  ={income - expense < 0 ? '−' : '+'}
                  {format.compact(Math.abs(income - expense))}
                </span>
              ) : null}
            </span>
          ) : showMoney && transfersOnly ? (
            <span className="cal-money cal-money--transfers">⇄ {transfersOnly}</span>
          ) : null}
          {chips.length > 0 && (
            <span className="cal-chips">
              {chips.slice(0, MAX_CHIPS).map((entry) => (
                <Chip key={entry.id} entry={entry} />
              ))}
              {chips.length > MAX_CHIPS && (
                <span className="cal-more">{t('calendar.more', { count: chips.length - MAX_CHIPS })}</span>
              )}
            </span>
          )}
          {sources.length > 0 && (
            <span className="cal-dots">
              {sources.slice(0, MAX_DOTS).map((source) => (
                <span key={source} className={cx('cal-dot', `cal-src-${source}`)} />
              ))}
              {sources.length > MAX_DOTS && <span className="cal-dot-more">+</span>}
            </span>
          )}
        </span>
      </button>
    </div>
  );
});

export function Chip({ entry }: { entry: CalendarItem }) {
  const { t } = useTranslation();
  return (
    <span
      className={cx(
        'cal-chip',
        `cal-src-${entry.source}`,
        entry.planned && 'is-planned',
        entry.done && 'is-done',
        entry.overdue && 'is-overdue',
      )}
    >
      <Icon icon={SOURCE_ICON[entry.source]} size="sm" />
      {entry.overdue && <span className="cal-chip-flag">{t('calendar.overdue')}</span>}
      {entry.start && <span className="cal-chip-time">{entry.start}</span>}
      <span className="cal-chip-text">
        {entry.title || t(SOURCE_LABEL[entry.source])}
        {entry.kindLabel ? ` · ${t(KIND_LABEL[entry.kindLabel])}` : ''}
      </span>
    </span>
  );
}
