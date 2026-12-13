import { History } from 'lucide-react';
import { type KeyboardEvent, memo, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { cx } from '../../lib/format';
import { type DateKey, addDays } from '../../lib/calendar/dates';
import { type DayData, type DayIndex, visibleItems } from '../../lib/calendar/dayIndex';
import { type CalendarSource, inTimeOrder, startOf } from '../../lib/calendar/items';
import { Icon } from '../Icon';
import { type CellFormat, dayAriaLabel, dayMoney } from './MonthView';
import { KIND_LABEL, SOURCE_ICON, SOURCE_LABEL } from './sourceMeta';

/** Items a day card lists before "+N more" (the sheet has the rest). */
const MAX_ITEMS = 4;

/**
 * Week on a phone: the seven days as a vertical list of cards, each with its
 * money and its first few items in time order — timed ones first (events, and
 * transactions at their recorded time when that switch is on), then the rest —
 * with the time, or "All day", on the left. A card is one button that opens
 * the day sheet.
 *
 * Keyboard: ↑/↓ move between days (past the ends into the next or previous
 * week), Enter opens the day.
 */
export function WeekList({
  days,
  index,
  on,
  today,
  format,
  focusKey,
  onFocusKey,
  onOpen,
  onNavigate,
  byRecorded,
  loading,
}: {
  days: readonly DateKey[];
  index: DayIndex;
  on: Readonly<Record<CalendarSource, boolean>>;
  today: DateKey;
  format: CellFormat;
  focusKey: DateKey;
  onFocusKey: (key: DateKey) => void;
  onOpen: (key: DateKey) => void;
  onNavigate: (key: DateKey) => void;
  byRecorded: boolean;
  loading: boolean;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const wantFocus = useRef(false);
  const tabKey = days.includes(focusKey) ? focusKey : days[0];

  useEffect(() => {
    if (!wantFocus.current) return;
    wantFocus.current = false;
    listRef.current?.querySelector<HTMLElement>(`[data-day="${focusKey}"]`)?.focus();
  }, [focusKey, days]);

  function onKey(event: KeyboardEvent<HTMLOListElement>) {
    let next: DateKey | null = null;
    if (event.key === 'ArrowDown') next = addDays(tabKey, 1);
    else if (event.key === 'ArrowUp') next = addDays(tabKey, -1);
    if (!next) return;
    event.preventDefault();
    wantFocus.current = true;
    if (days.includes(next)) onFocusKey(next);
    else onNavigate(next);
  }

  return (
    <ol className="cal-wl" ref={listRef} onKeyDown={onKey} aria-busy={loading || undefined}>
      {days.map((key) => (
        <WeekDay
          key={key}
          dayKey={key}
          day={index.get(key)}
          on={on}
          isToday={key === today}
          tabbable={key === tabKey}
          loading={loading}
          format={format}
          byRecorded={byRecorded}
          onFocusKey={onFocusKey}
          onOpen={onOpen}
        />
      ))}
    </ol>
  );
}

const WeekDay = memo(function WeekDay({
  dayKey,
  day,
  on,
  isToday,
  tabbable,
  loading,
  format,
  byRecorded,
  onFocusKey,
  onOpen,
}: {
  dayKey: DateKey;
  day: DayData | undefined;
  on: Readonly<Record<CalendarSource, boolean>>;
  isToday: boolean;
  tabbable: boolean;
  loading: boolean;
  format: CellFormat;
  byRecorded: boolean;
  onFocusKey: (key: DateKey) => void;
  onOpen: (key: DateKey) => void;
}) {
  const { t } = useTranslation();
  const { income, expense, transfersOnly } = dayMoney(day, on);
  const items = useMemo(() => (day ? inTimeOrder(visibleItems(day, on), byRecorded) : []), [day, on, byRecorded]);
  const net = income - expense;

  return (
    <li className={cx('cal-wl-day', isToday && 'is-today')}>
      <button
        type="button"
        className="cal-wl-button"
        data-day={dayKey}
        tabIndex={tabbable ? 0 : -1}
        aria-current={isToday ? 'date' : undefined}
        aria-label={dayAriaLabel(t, dayKey, day, on, isToday, format)}
        onClick={() => {
          onFocusKey(dayKey);
          onOpen(dayKey);
        }}
      >
        <span className="cal-wl-head" aria-hidden="true">
          <span className="cal-wl-date">{format.longDate(dayKey)}</span>
          <span className="cal-wl-money">
            {loading ? (
              <span className="sk cal-day-sk" />
            ) : income || expense ? (
              <>
                {income ? <span className="cal-in">+{format.compact(income)}</span> : null}
                {expense ? <span className="cal-out">−{format.compact(expense)}</span> : null}
                {income && expense ? (
                  <span className={net < 0 ? 'cal-out' : 'cal-in'}>
                    ={net < 0 ? '−' : '+'}
                    {format.compact(Math.abs(net))}
                  </span>
                ) : null}
              </>
            ) : transfersOnly ? (
              <span>⇄ {transfersOnly}</span>
            ) : null}
          </span>
        </span>
        {items.length > 0 && (
          <span className="cal-wl-items" aria-hidden="true">
            {items.slice(0, MAX_ITEMS).map((entry) => {
              const at = startOf(entry, byRecorded);
              const recorded = at !== null && entry.start === null;
              return (
              <span
                key={entry.id}
                className={cx('cal-wl-item', `cal-src-${entry.source}`, entry.done && 'is-done', entry.planned && 'is-planned')}
              >
                <span className={cx('cal-wl-time', !at && 'is-allday', recorded && 'is-recorded')}>
                  {at ?? t('calendar.allDay')}
                  {recorded && <Icon icon={History} size="sm" />}
                </span>
                <Icon icon={SOURCE_ICON[entry.source]} size="sm" />
                {entry.overdue && <span className="cal-chip-flag">{t('calendar.overdue')}</span>}
                <span className="cal-wl-title">
                  {entry.title || t(SOURCE_LABEL[entry.source])}
                  {entry.kindLabel ? ` · ${t(KIND_LABEL[entry.kindLabel])}` : ''}
                </span>
                {entry.amount ? (
                  <span className={cx('cal-wl-amount', entry.amount > 0 ? 'cal-in' : 'cal-out')}>
                    {entry.amount > 0 ? '+' : '−'}
                    {format.compact(Math.abs(entry.amount))}
                  </span>
                ) : null}
              </span>
              );
            })}
            {items.length > MAX_ITEMS && (
              <span className="cal-more">{t('calendar.more', { count: items.length - MAX_ITEMS })}</span>
            )}
          </span>
        )}
      </button>
    </li>
  );
});
