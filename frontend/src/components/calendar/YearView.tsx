import {
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { cx } from '../../lib/format';
import { type DateKey, type WeekStart, addDays, daysInMonth, keyOf, weekdayOf } from '../../lib/calendar/dates';
import type { DayIndex } from '../../lib/calendar/dayIndex';
import { type Heatmap, type YearMetric, buildHeatmap } from '../../lib/calendar/heatmap';
import { type CellFormat, dayAriaLabel, dayMoney } from './MonthView';
import type { CalendarSource } from '../../lib/calendar/items';
import { visibleItems } from '../../lib/calendar/dayIndex';

const MONTHS = Array.from({ length: 12 }, (_, month) => month);

/**
 * The year as twelve small months of plain cells, shaded by the chosen
 * metric (quartiles of the year, see lib/calendar/heatmap).
 *
 * Cheap by construction: the cells are plain buttons with a data attribute
 * and a level class, built once per data version; one tooltip follows the
 * pointer or the keyboard focus (event delegation on the grid, no listener
 * per cell). A click or tap opens the day sheet; a month's name opens Month.
 *
 * Keyboard: one tab stop (roving); ←/→ a day, ↑/↓ a week, Home/End the
 * year's ends, PageUp/PageDown a month, Enter opens the day.
 */
export function YearView({
  year,
  index,
  on,
  today,
  locale,
  weekStart,
  metric,
  format,
  focusKey,
  loading,
  onFocusKey,
  onOpen,
  onOpenMonth,
  onNavigate,
}: {
  year: number;
  index: DayIndex;
  on: Readonly<Record<CalendarSource, boolean>>;
  today: DateKey;
  locale: string;
  weekStart: WeekStart;
  metric: YearMetric;
  format: CellFormat;
  focusKey: DateKey;
  loading: boolean;
  onFocusKey: (key: DateKey) => void;
  onOpen: (key: DateKey) => void;
  onOpenMonth: (key: DateKey) => void;
  onNavigate: (key: DateKey) => void;
}) {
  const { t } = useTranslation();
  const gridRef = useRef<HTMLDivElement>(null);
  const tip = useRef<TipHandle>(null);
  const tipKey = useRef<DateKey | null>(null);
  const wantFocus = useRef(false);

  const range = useMemo(() => ({ start: `${year}-01-01`, end: `${year}-12-31` }), [year]);
  const heat = useMemo(() => buildHeatmap(index, range, metric), [index, range, metric]);

  const monthNames = useMemo(() => {
    const name = new Intl.DateTimeFormat(locale, { month: 'long' });
    return MONTHS.map((month) => name.format(new Date(year, month, 1)));
  }, [locale, year]);
  const weekdayInitials = useMemo(() => {
    const narrow = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
    /* 2023-01-01 was a Sunday. */
    return Array.from({ length: 7 }, (_, i) => narrow.format(new Date(2023, 0, 1 + ((weekStart + i) % 7))));
  }, [locale, weekStart]);

  const tabKey = focusKey.startsWith(`${year}-`) ? focusKey : `${year}-01-01`;

  useEffect(() => {
    if (!wantFocus.current) return;
    wantFocus.current = false;
    gridRef.current?.querySelector<HTMLElement>(`[data-day="${tabKey}"]`)?.focus();
  }, [tabKey]);

  const cellOf = (target: EventTarget | null) => (target as HTMLElement | null)?.closest<HTMLElement>('[data-day]') ?? null;

  /* Hover and focus only move the tooltip: the grid itself never re-renders for them. */
  function show(cell: HTMLElement | null) {
    const key = cell?.dataset.day ?? null;
    if (key === tipKey.current) return;
    tipKey.current = key;
    tip.current?.show(key, cell);
  }
  function onPointerOver(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === 'touch') return;
    show(cellOf(event.target));
  }
  function onFocus(event: FocusEvent<HTMLDivElement>) {
    show(cellOf(event.target));
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    let next: DateKey | null = null;
    if (event.key === 'ArrowRight') next = addDays(tabKey, 1);
    else if (event.key === 'ArrowLeft') next = addDays(tabKey, -1);
    else if (event.key === 'ArrowDown') next = addDays(tabKey, 7);
    else if (event.key === 'ArrowUp') next = addDays(tabKey, -7);
    else if (event.key === 'Home') next = range.start;
    else if (event.key === 'End') next = range.end;
    else if (event.key === 'PageDown' || event.key === 'PageUp') {
      const [y, m, d] = tabKey.split('-').map(Number);
      const month = m - 1 + (event.key === 'PageDown' ? 1 : -1);
      const target = new Date(y, month, 1);
      next = keyOf(target.getFullYear(), target.getMonth(), Math.min(d, daysInMonth(target.getFullYear(), target.getMonth() + 1)));
    }
    if (!next) return;
    event.preventDefault();
    wantFocus.current = true;
    if (next.startsWith(`${year}-`)) onFocusKey(next);
    else onNavigate(next);
  }

  const label = useCallback(
    (key: DateKey) => dayAriaLabel(t, key, index.get(key), on, key === today, format),
    [t, index, on, today, format],
  );

  return (
    <div className="cal-yr" aria-busy={loading || undefined}>
      <div
        className={cx('cal-yr-grid', `is-${metric}`)}
        ref={gridRef}
        onPointerOver={onPointerOver}
        onPointerLeave={() => show(null)}
        onFocus={onFocus}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) show(null);
        }}
        onKeyDown={onKey}
      >
        {MONTHS.map((month) => (
          <MonthBlock
            key={month}
            year={year}
            month={month}
            name={monthNames[month]}
            initials={weekdayInitials}
            weekStart={weekStart}
            heat={heat}
            index={index}
            on={on}
            today={today}
            tabKey={tabKey.slice(5, 7) === String(month + 1).padStart(2, '0') ? tabKey : null}
            loading={loading}
            label={label}
            onOpen={onOpen}
            onFocusKey={onFocusKey}
            onOpenMonth={onOpenMonth}
            openMonthLabel={t('calendar.openMonth', { month: monthNames[month] })}
          />
        ))}
      </div>

      <YearTip ref={tip} index={index} on={on} format={format} />
    </div>
  );
}

const MonthBlock = memo(function MonthBlock({
  year,
  month,
  name,
  initials,
  weekStart,
  heat,
  index,
  on,
  today,
  tabKey,
  loading,
  label,
  onOpen,
  onFocusKey,
  onOpenMonth,
  openMonthLabel,
}: {
  year: number;
  month: number;
  name: string;
  initials: readonly string[];
  weekStart: WeekStart;
  heat: Heatmap;
  index: DayIndex;
  on: Readonly<Record<CalendarSource, boolean>>;
  today: DateKey;
  /** The year's tab stop, when it falls in this month. */
  tabKey: DateKey | null;
  loading: boolean;
  label: (key: DateKey) => string;
  onOpen: (key: DateKey) => void;
  onFocusKey: (key: DateKey) => void;
  onOpenMonth: (key: DateKey) => void;
  openMonthLabel: string;
}) {
  const first = keyOf(year, month, 1);
  const lead = (weekdayOf(first) - weekStart + 7) % 7;
  const count = daysInMonth(year, month + 1);
  const keys = Array.from({ length: count }, (_, i) => keyOf(year, month, i + 1));
  /* Sources other than money: a dot under the shading when the day has items. */
  const hasItems = (key: DateKey) => {
    const day = index.get(key);
    return Boolean(day && visibleItems(day, on).some((entry) => entry.ref.kind !== 'transaction'));
  };

  return (
    <section className="cal-yr-month">
      <button type="button" className="cal-yr-name" onClick={() => onOpenMonth(first)} aria-label={openMonthLabel}>
        {name}
      </button>
      <div className="cal-yr-days" aria-hidden="true">
        {initials.map((initial, i) => (
          <span key={i} className="cal-yr-initial">
            {initial}
          </span>
        ))}
      </div>
      <div className="cal-yr-cells" style={{ '--lead': lead } as CSSProperties}>
        {keys.map((key) => {
          const cell = heat.days.get(key);
          return (
            <button
              key={key}
              type="button"
              className={cx(
                'cal-yr-cell',
                !loading && cell && `is-l${cell.level}`,
                cell?.negative && 'is-neg',
                key === today && 'is-today',
                !loading && hasItems(key) && 'has-items',
              )}
              data-day={key}
              tabIndex={key === tabKey ? 0 : -1}
              aria-label={label(key)}
              aria-current={key === today ? 'date' : undefined}
              onClick={() => {
                onFocusKey(key);
                onOpen(key);
              }}
            />
          );
        })}
      </div>
    </section>
  );
});

interface TipHandle {
  show: (key: DateKey | null, cell: HTMLElement | null) => void;
}

/** The one tooltip: its own state, so showing it re-renders only itself. Placed beside the cell, kept on screen. */
const YearTip = forwardRef<TipHandle, { index: DayIndex; on: Readonly<Record<CalendarSource, boolean>>; format: CellFormat }>(
  function YearTip({ index, on, format }, ref) {
    const { t } = useTranslation();
    const box = useRef<HTMLDivElement>(null);
    const [shown, setShown] = useState<{ key: DateKey; cell: HTMLElement } | null>(null);

    useImperativeHandle(ref, () => ({
      show: (key, cell) => setShown(key && cell ? { key, cell } : null),
    }));

    useLayoutEffect(() => place(box, shown?.cell ?? null), [shown]);

    const day = shown ? index.get(shown.key) : undefined;
    const money = dayMoney(day, on);
    const items = day ? visibleItems(day, on).length : 0;
    return (
      <div className="cal-yr-tip" ref={box} aria-hidden="true" hidden={!shown}>
        {shown && (
          <>
            <strong>{format.longDate(shown.key)}</strong>
            {money.income ? <span className="cal-in">{t('calendar.dayAriaIncome', { amount: format.full(money.income) })}</span> : null}
            {money.expense ? <span className="cal-out">{t('calendar.dayAriaExpense', { amount: format.full(money.expense) })}</span> : null}
            {money.income && money.expense ? (
              <span>
                {t('calendar.monthNet')} {format.full(money.income - money.expense)}
              </span>
            ) : null}
            {items ? <span>{t('calendar.dayAriaItems', { count: items })}</span> : null}
            {!money.income && !money.expense && !items ? <span>{t('calendar.dayEmpty')}</span> : null}
          </>
        )}
      </div>
    );
  },
);

function place(box: RefObject<HTMLDivElement>, cell: HTMLElement | null) {
  const tip = box.current;
  if (!tip || !cell) return;
  const rect = cell.getBoundingClientRect();
  const width = tip.offsetWidth;
  const height = tip.offsetHeight;
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
  const above = rect.top - height - 6;
  const top = above >= 8 ? above : rect.bottom + 6;
  tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}
