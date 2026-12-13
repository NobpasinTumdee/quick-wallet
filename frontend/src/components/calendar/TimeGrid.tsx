import { History } from 'lucide-react';
import { type CSSProperties, type KeyboardEvent, type MouseEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { cx } from '../../lib/format';
import { type DateKey, addDays, minutesOf, timeOfMinutes, weekdayOf } from '../../lib/calendar/dates';
import { type DayData, type DayIndex, visibleItems } from '../../lib/calendar/dayIndex';
import { type CalendarItem, type CalendarSource, startOf } from '../../lib/calendar/items';
import { type FoldedMore, type PlacedItem, foldLanes, minutesNow, placeTimed } from '../../lib/calendar/timeGrid';
import { Icon } from '../Icon';
import { type CellFormat, Chip, dayAriaLabel, dayMoney } from './MonthView';
import { MONEY_SOURCES, SOURCE_ICON, SOURCE_LABEL } from './sourceMeta';

/** Pixels per hour in the grid. */
const HOUR = 48;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
/** Where the grid opens when today is not shown: the working morning. */
const OPEN_AT_MINUTES = 7 * 60;
/** All-day chips a week column shows before "+N more" (Day view shows them all). */
const MAX_ALL_DAY = 3;
/** Side-by-side slots before a crowded cluster folds into "+N": week columns are narrow. */
const WEEK_SLOTS = 3;
const DAY_SLOTS = 5;

/** A transaction's money: sign, then the amount (transfers have no sign). */
function signedMoney(entry: CalendarItem, full: (value: number) => string): string {
  const amount = entry.amount ?? 0;
  if (entry.source === 'transfer') return full(Math.abs(amount));
  return `${amount < 0 ? '−' : '+'}${full(Math.abs(amount))}`;
}

/** "Cash" or "Bank → Cash", when the wallet list is cached. */
function walletLabel(entry: CalendarItem, names: ReadonlyMap<string, string>): string {
  const from = entry.walletId ? names.get(entry.walletId) : undefined;
  const to = entry.toWalletId ? names.get(entry.toWalletId) : undefined;
  if (from && to) return `${from} → ${to}`;
  return from ?? '';
}

/** What a screen reader and the tooltip say for a transaction block or row. */
function txLabel(t: TFunction, entry: CalendarItem, names: ReadonlyMap<string, string>, full: (value: number) => string, time: string | null): string {
  return [
    time ? t('calendar.recordedAt', { time }) : t('calendar.allDay'),
    t(SOURCE_LABEL[entry.source]),
    entry.title,
    entry.category && entry.category !== entry.title ? entry.category : '',
    walletLabel(entry, names),
    signedMoney(entry, full),
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * Week (7 columns) and Day (1 column) on a desktop: day headers with the
 * day's money, a row of all-day items, then 24 hours with timed events in
 * lanes and a now-line on today. Every header and event opens the day sheet.
 *
 * Keyboard: the day headers are one tab stop (roving), ←/→ move between
 * days and past the edges into the next or previous week, Home/End jump to
 * the ends, Enter opens the day.
 */
export function TimeGrid({
  days,
  index,
  on,
  today,
  locale,
  format,
  focusKey,
  detailed,
  onFocusKey,
  onOpen,
  onNavigate,
  onAddAt,
  onOpenTx,
  byRecorded,
  walletNames,
  loading,
}: {
  days: readonly DateKey[];
  index: DayIndex;
  on: Readonly<Record<CalendarSource, boolean>>;
  today: DateKey;
  locale: string;
  format: CellFormat;
  focusKey: DateKey;
  /** Day view: more room, so all-day items and event descriptions show in full. */
  detailed: boolean;
  onFocusKey: (key: DateKey) => void;
  onOpen: (key: DateKey) => void;
  onNavigate: (key: DateKey) => void;
  /** A click on an empty half-hour: a new event there (mouse only; the day sheet's Add event is the keyboard way). */
  onAddAt: (key: DateKey, start: string) => void;
  /** A transaction block or row: its edit form. */
  onOpenTx: (id: string) => void;
  /** Transactions at their recorded time (the Filters switch). */
  byRecorded: boolean;
  walletNames: ReadonlyMap<string, string>;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const wantFocus = useRef(false);
  const showsToday = days.includes(today);

  /* The now-line moves once a minute, only while today is on screen. */
  const [now, setNow] = useState(minutesNow);
  useEffect(() => {
    if (!showsToday) return undefined;
    setNow(minutesNow());
    const timer = window.setInterval(() => setNow(minutesNow()), 60_000);
    return () => window.clearInterval(timer);
  }, [showsToday]);

  /* Day view on another day: the hour before its first timed item (events, and transactions when placed). */
  const firstDay = days[0];
  const firstTimed = useMemo(() => {
    if (!detailed || showsToday) return null;
    const day = index.get(firstDay);
    if (!day) return null;
    let first: number | null = null;
    for (const entry of visibleItems(day, on)) {
      const at = minutesOf(startOf(entry, byRecorded));
      if (at !== null && (first === null || at < first)) first = at;
    }
    return first;
  }, [detailed, showsToday, index, firstDay, on, byRecorded]);

  /* Open on the hour before now (today shown), before the first timed item (Day view), or on the morning.
     Again when the days change, and when data arriving moves that spot — unless the person has scrolled. */
  const autoTop = useRef<number | null>(null);
  const openAt = showsToday ? Math.max(0, minutesNow() - 60) : firstTimed !== null ? Math.max(0, firstTimed - 60) : OPEN_AT_MINUTES;
  useLayoutEffect(() => {
    autoTop.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstDay, days.length]);
  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    if (autoTop.current !== null && Math.abs(box.scrollTop - autoTop.current) > 1) return;
    box.scrollTop = (openAt / 60) * HOUR;
    autoTop.current = box.scrollTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstDay, days.length, showsToday ? 'today' : openAt]);

  /* "Now": shown on today's grid while the now-line is scrolled out of sight. */
  const [nowHidden, setNowHidden] = useState(false);
  const checkNow = () => {
    const box = scrollRef.current;
    if (!box || !showsToday) return setNowHidden(false);
    const y = (now / 60) * HOUR;
    setNowHidden(y < box.scrollTop || y > box.scrollTop + box.clientHeight);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(checkNow, [showsToday, now, firstDay]);
  const scrollToNow = () => {
    const box = scrollRef.current;
    if (!box) return;
    box.scrollTop = (Math.max(0, now - 60) / 60) * HOUR;
    checkNow();
  };

  /* Focus follows the key after a keyboard move (also when it crossed into another week). */
  useEffect(() => {
    if (!wantFocus.current) return;
    wantFocus.current = false;
    headRef.current?.querySelector<HTMLElement>(`[data-day="${focusKey}"]`)?.focus();
  }, [focusKey, firstDay]);

  const weekdayFormat = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: detailed ? 'long' : 'short' }), [locale, detailed]);
  const hourLabels = useMemo(() => HOURS.map((hour) => `${String(hour).padStart(2, '0')}:00`), []);

  function onHeadKey(event: KeyboardEvent<HTMLDivElement>) {
    const at = days.indexOf(focusKey);
    if (at === -1) return;
    let next: DateKey | null = null;
    if (event.key === 'ArrowRight') next = addDays(focusKey, 1);
    else if (event.key === 'ArrowLeft') next = addDays(focusKey, -1);
    else if (event.key === 'Home') next = days[0];
    else if (event.key === 'End') next = days[days.length - 1];
    if (!next) return;
    event.preventDefault();
    wantFocus.current = true;
    if (days.includes(next)) onFocusKey(next);
    else onNavigate(next);
  }

  const tabKey = days.includes(focusKey) ? focusKey : days[0];

  return (
    <div className={cx('cal-tg', detailed && 'is-detailed')} style={{ '--tg-cols': days.length } as CSSProperties} aria-busy={loading || undefined}>
      <div className="cal-tg-head" ref={headRef} onKeyDown={onHeadKey}>
        <span className="cal-tg-gutter" aria-hidden="true" />
        {days.map((key) => {
          const day = index.get(key);
          const isToday = key === today;
          const { income, expense } = dayMoney(day, on);
          const [y, m, d] = key.split('-').map(Number);
          return (
            <button
              key={key}
              type="button"
              className={cx('cal-tg-day', isToday && 'is-today', weekdayOf(key) % 6 === 0 && 'is-weekend')}
              data-day={key}
              tabIndex={key === tabKey ? 0 : -1}
              aria-current={isToday ? 'date' : undefined}
              aria-label={dayAriaLabel(t, key, day, on, isToday, format)}
              onClick={() => {
                onFocusKey(key);
                onOpen(key);
              }}
            >
              <span className="cal-tg-weekday" aria-hidden="true">
                {weekdayFormat.format(new Date(y, m - 1, d))}
              </span>
              <span className="cal-tg-date" aria-hidden="true">
                {d}
              </span>
              <span className="cal-tg-money" aria-hidden="true">
                {loading ? (
                  <span className="sk cal-day-sk" />
                ) : (
                  <>
                    {income ? <span className="cal-in">+{format.compact(income)}</span> : null}
                    {expense ? <span className="cal-out">−{format.compact(expense)}</span> : null}
                  </>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div className="cal-tg-allday">
        <span className="cal-tg-gutter cal-tg-gutter-label">{t('calendar.allDay')}</span>
        {days.map((key) => (
          <AllDayCell
            key={key}
            dayKey={key}
            day={index.get(key)}
            on={on}
            detailed={detailed}
            byRecorded={byRecorded}
            walletNames={walletNames}
            format={format}
            onOpen={onOpen}
            onOpenTx={onOpenTx}
          />
        ))}
      </div>

      {nowHidden && (
        <button type="button" className="cal-tg-nowbtn" aria-label={t('calendar.scrollToNow')} onClick={scrollToNow}>
          {t('calendar.now')}
        </button>
      )}

      <div className="cal-tg-scroll" ref={scrollRef} onScroll={showsToday ? checkNow : undefined}>
        <div className="cal-tg-body" style={{ height: HOUR * 24 }}>
          <div className="cal-tg-gutter cal-tg-hours" aria-hidden="true">
            {hourLabels.map((label, hour) => (
              <span key={label} style={{ top: hour * HOUR }}>
                {hour === 0 ? '' : label}
              </span>
            ))}
          </div>
          {days.map((key) => (
            <DayColumn
              key={key}
              dayKey={key}
              day={index.get(key)}
              on={on}
              detailed={detailed}
              now={key === today ? now : null}
              byRecorded={byRecorded}
              walletNames={walletNames}
              format={format}
              onOpen={onOpen}
              onOpenTx={onOpenTx}
              onAddAt={onAddAt}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

const AllDayCell = memo(function AllDayCell({
  dayKey,
  day,
  on,
  detailed,
  byRecorded,
  walletNames,
  format,
  onOpen,
  onOpenTx,
}: {
  dayKey: DateKey;
  day: DayData | undefined;
  on: Readonly<Record<CalendarSource, boolean>>;
  detailed: boolean;
  byRecorded: boolean;
  walletNames: ReadonlyMap<string, string>;
  format: CellFormat;
  onOpen: (key: DateKey) => void;
  onOpenTx: (id: string) => void;
}) {
  const { t } = useTranslation();
  /* Everything without a time of its own; transactions too, unless placed at their recorded time. */
  const items = day ? visibleItems(day, on).filter((entry) => !startOf(entry, byRecorded)) : [];
  if (items.length === 0) return <span className="cal-tg-allday-cell" />;

  if (!detailed) {
    /* Week: a glance (3 chips, "+N more"), as before: money stays in the header's totals. The whole cell
       opens the day sheet. Keyboard: the day header. */
    const glance = items.filter((entry) => !MONEY_SOURCES.has(entry.source));
    if (glance.length === 0) return <span className="cal-tg-allday-cell" />;
    const shown = glance.slice(0, MAX_ALL_DAY);
    return (
      <button type="button" className="cal-tg-allday-cell" tabIndex={-1} aria-hidden="true" onClick={() => onOpen(dayKey)}>
        {shown.map((entry) => (
          <Chip key={entry.id} entry={entry} />
        ))}
        {glance.length > shown.length && <span className="cal-more">{t('calendar.more', { count: glance.length - shown.length })}</span>}
      </button>
    );
  }

  /* Day: every item, scrolling inside the row when long; a transaction opens its form, the rest the day sheet. */
  return (
    <ul className="cal-tg-allday-cell cal-tg-allday-list" aria-label={t('calendar.allDay')}>
      {items.map((entry) =>
        MONEY_SOURCES.has(entry.source) ? (
          <li key={entry.id}>
            <TxRow entry={entry} walletNames={walletNames} format={format} onOpenTx={onOpenTx} />
          </li>
        ) : (
          <li key={entry.id}>
            <button type="button" className="cal-tg-allday-item" onClick={() => onOpen(dayKey)}>
              <Chip entry={entry} />
            </button>
          </li>
        ),
      )}
    </ul>
  );
});

/** A transaction in Day view's all-day row: icon, title, category, wallet, signed amount. */
function TxRow({
  entry,
  walletNames,
  format,
  onOpenTx,
}: {
  entry: CalendarItem;
  walletNames: ReadonlyMap<string, string>;
  format: CellFormat;
  onOpenTx: (id: string) => void;
}) {
  const { t } = useTranslation();
  const label = txLabel(t, entry, walletNames, format.full, null);
  const wallet = walletLabel(entry, walletNames);
  const amountClass = entry.source === 'income' ? 'cal-in' : entry.source === 'expense' ? 'cal-out' : '';
  return (
    <button type="button" className={cx('cal-tg-txrow', `cal-src-${entry.source}`)} aria-label={label} title={label} onClick={() => onOpenTx(entry.ref.id)}>
      <Icon icon={SOURCE_ICON[entry.source]} size="sm" />
      <span className="cal-tg-tx-title">{entry.title || t(SOURCE_LABEL[entry.source])}</span>
      {entry.category && entry.category !== entry.title && <span className="cal-tg-tx-meta">{entry.category}</span>}
      {wallet && <span className="cal-tg-tx-meta">{wallet}</span>}
      <span className={cx('cal-tg-tx-amount', amountClass)}>{signedMoney(entry, format.full)}</span>
    </button>
  );
}

const DayColumn = memo(function DayColumn({
  dayKey,
  day,
  on,
  detailed,
  now,
  byRecorded,
  walletNames,
  format,
  onOpen,
  onOpenTx,
  onAddAt,
}: {
  dayKey: DateKey;
  day: DayData | undefined;
  on: Readonly<Record<CalendarSource, boolean>>;
  detailed: boolean;
  /** Minutes since midnight when this column is today, else null. */
  now: number | null;
  byRecorded: boolean;
  walletNames: ReadonlyMap<string, string>;
  format: CellFormat;
  onOpen: (key: DateKey) => void;
  onOpenTx: (id: string) => void;
  onAddAt: (key: DateKey, start: string) => void;
}) {
  const { t } = useTranslation();
  const [hover, setHover] = useState<number | null>(null);
  const slotAt = (event: MouseEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const minutes = ((event.clientY - box.top) / HOUR) * 60;
    return Math.max(0, Math.min(23 * 60 + 30, Math.floor(minutes / 30) * 30));
  };
  const empty = (event: MouseEvent<HTMLDivElement>) => !(event.target as HTMLElement).closest('.cal-tg-event');
  /* Lanes per day column, only when this day's items, the filters or the switch change. */
  const { shown, more } = useMemo(
    () => foldLanes(day ? placeTimed(visibleItems(day, on), byRecorded) : [], detailed ? DAY_SLOTS : WEEK_SLOTS),
    [day, on, byRecorded, detailed],
  );
  return (
    <div
      className={cx('cal-tg-col', now !== null && 'is-today')}
      onClick={(event) => {
        if (empty(event)) onAddAt(dayKey, timeOfMinutes(slotAt(event)));
      }}
      onMouseMove={(event) => setHover(empty(event) ? slotAt(event) : null)}
      onMouseLeave={() => setHover(null)}
    >
      {hover !== null && (
        <span className="cal-tg-slot" style={{ top: (hover / 60) * HOUR }} aria-hidden="true">
          + {t('calendar.addEventAt', { time: timeOfMinutes(hover) })}
        </span>
      )}
      {shown.map((each) =>
        each.recorded ? (
          <TxEvent key={each.item.id} placed={each} detailed={detailed} walletNames={walletNames} format={format} onOpenTx={onOpenTx} />
        ) : (
          <TimedEvent key={each.item.id} placed={each} detailed={detailed} onOpen={() => onOpen(dayKey)} />
        ),
      )}
      {more.map((fold) => (
        <MoreEvent key={`more:${fold.start}`} fold={fold} onOpen={() => onOpen(dayKey)} />
      ))}
      {now !== null && <span className="cal-tg-now" style={{ top: (now / 60) * HOUR }} aria-hidden="true" />}
    </div>
  );
});

function TimedEvent({ placed, detailed, onOpen }: { placed: PlacedItem; detailed: boolean; onOpen: () => void }) {
  const { t } = useTranslation();
  const { item, start, end, lane, lanes } = placed;
  const height = Math.max(((end - start) / 60) * HOUR, 20);
  const time = item.end ? `${item.start}–${item.end}` : item.start;
  const title = item.title || t(SOURCE_LABEL[item.source]);
  const short = minutesOf(item.end) !== null ? end - start < 45 : true;
  return (
    <button
      type="button"
      className={cx('cal-tg-event', `cal-src-${item.source}`, item.done && 'is-done', short && 'is-short')}
      style={{
        top: (start / 60) * HOUR,
        height,
        left: `calc(${(lane / lanes) * 100}% + 2px)`,
        width: `calc(${100 / lanes}% - 4px)`,
      }}
      aria-label={[time, title, item.done ? t('calendar.done') : ''].filter(Boolean).join(', ')}
      onClick={onOpen}
    >
      <Icon icon={SOURCE_ICON[item.source]} size="sm" />
      <span className="cal-tg-event-time">{time}</span>
      <span className="cal-tg-event-title">{title}</span>
      {detailed && item.detail && !short && <span className="cal-tg-event-desc">{item.detail}</span>}
    </button>
  );
}

/* Late items (23:45…) keep their full height and sit flush with midnight instead of hanging past it. */
const slotStyle = (start: number, end: number, lane: number, lanes: number, minHeight: number): CSSProperties => {
  const height = Math.max(((end - start) / 60) * HOUR, minHeight);
  return {
    top: Math.min((start / 60) * HOUR, HOUR * 24 - height),
    height,
    left: `calc(${(lane / lanes) * 100}% + 2px)`,
    width: `calc(${100 / lanes}% - 4px)`,
  };
};

/**
 * A transaction at its recorded time: a short block with the "recorded" mark
 * (icon, and the word in its label and tooltip) so it never reads as an
 * appointment. Opens the transaction's form.
 */
function TxEvent({
  placed,
  detailed,
  walletNames,
  format,
  onOpenTx,
}: {
  placed: PlacedItem;
  detailed: boolean;
  walletNames: ReadonlyMap<string, string>;
  format: CellFormat;
  onOpenTx: (id: string) => void;
}) {
  const { t } = useTranslation();
  const { item, start, end, lane, lanes } = placed;
  const time = item.recorded ?? '';
  const label = txLabel(t, item, walletNames, format.full, time);
  const wallet = detailed ? walletLabel(item, walletNames) : '';
  const amountClass = item.source === 'income' ? 'cal-in' : item.source === 'expense' ? 'cal-out' : '';
  return (
    <button
      type="button"
      className={cx('cal-tg-event', 'cal-tg-tx', `cal-src-${item.source}`)}
      style={slotStyle(start, end, lane, lanes, 16)}
      aria-label={label}
      title={label}
      onClick={() => onOpenTx(item.ref.id)}
    >
      <span className="cal-tg-tx-mark" aria-hidden="true">
        <Icon icon={History} size="sm" />
        <span className="cal-tg-tx-time">{time}</span>
      </span>
      <span className="cal-tg-tx-src" aria-hidden="true">
        <Icon icon={SOURCE_ICON[item.source]} size="sm" />
      </span>
      <span className="cal-tg-tx-title">{item.title || t(SOURCE_LABEL[item.source])}</span>
      {wallet && <span className="cal-tg-tx-meta">{wallet}</span>}
      <span className={cx('cal-tg-tx-amount', amountClass)}>{signedMoney(item, detailed ? format.full : format.compact)}</span>
    </button>
  );
}

/** "+N": the items a crowded slot could not fit; opens the day sheet, which lists them all. */
function MoreEvent({ fold, onOpen }: { fold: FoldedMore; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="cal-tg-event cal-tg-more"
      style={slotStyle(fold.start, fold.end, fold.lane, fold.lanes, 16)}
      aria-label={t('calendar.moreAtTime', { count: fold.items.length })}
      onClick={onOpen}
    >
      +{fold.items.length}
    </button>
  );
}
