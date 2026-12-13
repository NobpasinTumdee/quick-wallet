import { type CSSProperties, type KeyboardEvent, type MouseEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cx } from '../../lib/format';
import { type DateKey, addDays, minutesOf, timeOfMinutes, weekdayOf } from '../../lib/calendar/dates';
import { type DayData, type DayIndex, visibleItems } from '../../lib/calendar/dayIndex';
import type { CalendarSource } from '../../lib/calendar/items';
import { type PlacedItem, minutesNow, placeTimed } from '../../lib/calendar/timeGrid';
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

  /* Open on the hour before now (today shown) or on the morning; again whenever the days change. */
  const firstDay = days[0];
  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    const at = showsToday ? Math.max(0, minutesNow() - 60) : OPEN_AT_MINUTES;
    box.scrollTop = (at / 60) * HOUR;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstDay, days.length]);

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
          <AllDayCell key={key} dayKey={key} day={index.get(key)} on={on} detailed={detailed} onOpen={onOpen} />
        ))}
      </div>

      <div className="cal-tg-scroll" ref={scrollRef}>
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
              onOpen={onOpen}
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
  onOpen,
}: {
  dayKey: DateKey;
  day: DayData | undefined;
  on: Readonly<Record<CalendarSource, boolean>>;
  detailed: boolean;
  onOpen: (key: DateKey) => void;
}) {
  const { t } = useTranslation();
  const items = day ? visibleItems(day, on).filter((entry) => !entry.start && !MONEY_SOURCES.has(entry.source)) : [];
  const shown = detailed ? items : items.slice(0, MAX_ALL_DAY);
  if (items.length === 0) return <span className="cal-tg-allday-cell" />;
  return (
    <button type="button" className="cal-tg-allday-cell" tabIndex={-1} aria-hidden="true" onClick={() => onOpen(dayKey)}>
      {shown.map((entry) => (
        <Chip key={entry.id} entry={entry} />
      ))}
      {items.length > shown.length && <span className="cal-more">{t('calendar.more', { count: items.length - shown.length })}</span>}
    </button>
  );
});

const DayColumn = memo(function DayColumn({
  dayKey,
  day,
  on,
  detailed,
  now,
  onOpen,
  onAddAt,
}: {
  dayKey: DateKey;
  day: DayData | undefined;
  on: Readonly<Record<CalendarSource, boolean>>;
  detailed: boolean;
  /** Minutes since midnight when this column is today, else null. */
  now: number | null;
  onOpen: (key: DateKey) => void;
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
  const placed = useMemo(() => (day ? placeTimed(visibleItems(day, on).filter((entry) => entry.start)) : []), [day, on]);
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
      {placed.map((each) => (
        <TimedEvent key={each.item.id} placed={each} detailed={detailed} onOpen={() => onOpen(dayKey)} />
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

