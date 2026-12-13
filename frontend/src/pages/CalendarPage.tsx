import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import '../components/calendar/calendar.css';
import { DaySheet } from '../components/calendar/DaySheet';
import { type CellFormat, MonthView } from '../components/calendar/MonthView';
import { TimeGrid } from '../components/calendar/TimeGrid';
import { WeekList } from '../components/calendar/WeekList';
import { useCalendarData } from '../components/calendar/useCalendarData';
import { Icon } from '../components/Icon';
import { MonthSheet } from '../components/PeriodPill';
import { Alert, Button, Segmented } from '../components/ui';
import { useExcelDB } from '../hooks/useExcelDB';
import { DESKTOP_QUERY, useMediaQuery } from '../hooks/useMediaQuery';
import { useSyncedLayout } from '../lib/layout/useSyncedLayout';
import { cx, formatCompactAmount, todayKey } from '../lib/format';
import {
  type DateKey,
  type DateRange,
  type WeekStart,
  addDays,
  addMonths,
  daysIn,
  firstOfPeriod,
  inRange,
  isKey,
  localeWeekStart,
  monthGrid,
  periodOf,
  periodsIn,
  weekRange,
} from '../lib/calendar/dates';
import { dayOf, monthSummary, rangeSummary } from '../lib/calendar/dayIndex';
import {
  CALENDAR_SYNC_FORMAT,
  type CalendarView,
  isCalendarView,
  readLocalView,
  sourcesOn,
  writeLocalView,
} from '../lib/calendar/prefs';
import { hashParam } from '../lib/router';
import { registerCalendarStrings } from '../locales/calendar';
import { useAuth } from '../state/AuthContext';
import { useMoneyFormatter, useSettings } from '../state/SettingsContext';
import type { InboxItem } from '../types';

registerCalendarStrings();

/** Views built so far; anything else stored falls back to Month. Year lands in step 4. */
const READY_VIEWS: readonly CalendarView[] = ['month', 'week', 'day'];

function initialView(): CalendarView {
  const fromUrl = hashParam('view');
  const view = isCalendarView(fromUrl) ? fromUrl : readLocalView();
  return READY_VIEWS.includes(view) ? view : 'month';
}

function initialAnchor(period: string): DateKey {
  const fromUrl = hashParam('date');
  if (isKey(fromUrl)) return fromUrl;
  const today = todayKey();
  return periodOf(today) === period ? today : firstOfPeriod(period);
}

/** Keeps the place in the address (Back and reload return to it) without adding history steps. */
function writeAddress(view: CalendarView, anchor: DateKey): void {
  const target = `#/calendar?view=${view}&date=${anchor}`;
  if (window.location.hash === target || !window.location.hash.startsWith('#/calendar')) return;
  window.history.replaceState(window.history.state, '', target);
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

/** A sheet or dialog is open: page shortcuts stand down. */
function overlayOpen(): boolean {
  return Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'));
}

const toDate = (key: DateKey) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
};

export default function CalendarPage({
  period,
  onPeriodChange,
}: {
  /** The shell's month (the month pill's). The calendar opens on it and keeps it in step in Month view. */
  period: string;
  onPeriodChange: (period: string) => void;
}) {
  const { t } = useTranslation();
  const { settings } = useSettings();
  const { user } = useAuth();
  const money = useMoneyFormatter();
  const locale = settings.locale;
  const desktop = useMediaQuery(DESKTOP_QUERY);

  const [chosenView, setChosenView] = useState<CalendarView>(initialView);
  /* Day view is a desktop view; a phone shows the week list for it. */
  const view: CalendarView = chosenView === 'day' && !desktop ? 'week' : chosenView;
  const [anchor, setAnchor] = useState<DateKey>(() => initialAnchor(period));
  const [focusKey, setFocusKey] = useState<DateKey>(anchor);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sheetDay, setSheetDay] = useState<DateKey | null>(null);
  const [announcement, setAnnouncement] = useState('');
  /* Done / not done for events, shown at once in every view until the server answers. */
  const [inboxStatus, setInboxStatus] = useState<Record<string, InboxItem['status']>>({});

  const { layout: prefs } = useSyncedLayout(CALENDAR_SYNC_FORMAT, user?.id);
  const weekStart: WeekStart = prefs.weekStart === 'auto' ? localeWeekStart(locale) : prefs.weekStart;
  const sourcesKey = JSON.stringify(prefs.sources);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const on = useMemo(() => sourcesOn(prefs), [sourcesKey]);

  const today = todayKey();
  const shownPeriod = periodOf(anchor);
  const grid = useMemo(() => monthGrid(shownPeriod, weekStart), [shownPeriod, weekStart]);
  const week = useMemo(() => weekRange(anchor, weekStart), [anchor, weekStart]);

  const range = useMemo<DateRange>(() => {
    if (view === 'week') return week;
    if (view === 'day') return { start: anchor, end: anchor };
    return { start: grid.start, end: grid.end };
  }, [view, week, anchor, grid.start, grid.end]);
  const days = useMemo(() => (view === 'month' ? [] : daysIn(range)), [view, range]);

  /* Quietly warm the months either side (Month view only, when not cached). */
  const neighbours = useMemo(() => {
    if (view !== 'month') return [];
    const shown = new Set(periodsIn(range));
    return [addMonths(firstOfPeriod(shownPeriod), -1), addMonths(firstOfPeriod(shownPeriod), 1)]
      .map(periodOf)
      .filter((each) => !shown.has(each));
  }, [view, range, shownPeriod]);

  const data = useCalendarData({ range, on, today, neighbours, inboxStatus });
  const summary = useMemo(
    () => (view === 'month' ? monthSummary(data.index, shownPeriod, today) : rangeSummary(data.index, range, today)),
    [view, data.index, shownPeriod, range, today],
  );
  const truncated = view === 'month' ? data.truncated.has(shownPeriod) : periodsIn(range).some((each) => data.truncated.has(each));

  useEffect(() => writeAddress(view, anchor), [view, anchor]);

  /* Month view keeps the shell's month in step, so Home and Activity open where the calendar was. */
  useEffect(() => {
    if (view === 'month' && shownPeriod !== period) onPeriodChange(shownPeriod);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, shownPeriod]);

  const titleOf = useCallback(
    (forView: CalendarView, key: DateKey) => {
      if (forView === 'day') {
        return toDate(key).toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      }
      if (forView === 'week') {
        const span = weekRange(key, weekStart);
        return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).formatRange(
          toDate(span.start),
          toDate(span.end),
        );
      }
      return toDate(firstOfPeriod(periodOf(key))).toLocaleDateString(locale, { month: 'long', year: 'numeric' });
    },
    [locale, weekStart],
  );
  const periodTitle = titleOf(view, anchor);

  const goTo = useCallback(
    (next: DateKey, announce = true) => {
      setAnchor(next);
      setFocusKey(next);
      if (announce) setAnnouncement(t('calendar.periodChanged', { period: titleOf(view, next) }));
    },
    [t, titleOf, view],
  );

  const step = useCallback(
    (delta: number) => {
      if (view === 'week') goTo(addDays(anchor, 7 * delta));
      else if (view === 'day') goTo(addDays(anchor, delta));
      else goTo(addMonths(firstOfPeriod(shownPeriod), delta));
    },
    [goTo, view, anchor, shownPeriod],
  );

  const setView = useCallback(
    (next: CalendarView) => {
      if (!READY_VIEWS.includes(next)) return;
      if (next === 'day' && !desktop) return;
      setChosenView(next);
      writeLocalView(next);
      /* The focused day carries over: Month → Week opens on the week of the day in focus. */
      setAnchor(focusKey);
      setAnnouncement(t('calendar.periodChanged', { period: titleOf(next, focusKey) }));
    },
    [desktop, focusKey, t, titleOf],
  );

  /* Page shortcuts: T today, M month, W week, D day (desktop). Never while typing or with a sheet open. */
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTyping(event.target) || overlayOpen()) return;
      const key = event.key.toLowerCase();
      if (key === 't') goTo(today);
      else if (key === 'm') setView('month');
      else if (key === 'w') setView('week');
      else if (key === 'd' && desktop) setView('day');
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goTo, today, setView, desktop]);

  const format = useMemo<CellFormat>(() => {
    const long = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    return {
      compact: (value) => formatCompactAmount(money.convert(value), locale),
      full: (value) => money(value),
      longDate: (key) => long.format(toDate(key)),
    };
  }, [money, locale]);

  const openDay = useCallback((key: DateKey) => {
    setFocusKey(key);
    setSheetDay(key);
  }, []);

  /* ‹ › inside the sheet: the view follows when the day leaves it, so the day is loaded and focus lands on it after. */
  const stepDay = useCallback(
    (delta: number) => {
      if (!sheetDay) return;
      const next = addDays(sheetDay, delta);
      setSheetDay(next);
      if (!inRange(next, view === 'month' ? { start: firstOfPeriod(shownPeriod), end: grid.end } : range)) goTo(next);
      else setFocusKey(next);
    },
    [sheetDay, goTo, view, shownPeriod, grid.end, range],
  );

  const closeDay = useCallback(() => {
    const key = sheetDay;
    setSheetDay(null);
    /* The dialog hands focus back to the day that opened it; after ‹ › that is another day, so move it on. */
    if (key) window.setTimeout(() => document.querySelector<HTMLElement>(`.cal [data-day="${key}"]`)?.focus(), 0);
  }, [sheetDay]);

  const onNavigate = useCallback((key: DateKey) => goTo(key), [goTo]);

  /* Writes only (nothing fetched): done / not done from the sheet. */
  const inboxWrites = useExcelDB<InboxItem>('inbox', undefined, { enabled: false });
  const toggleDone = useCallback(
    (event: InboxItem) => {
      const next: InboxItem['status'] = event.status === 'resolved' ? 'pending' : 'resolved';
      setInboxStatus((current) => ({ ...current, [event.id]: next }));
      /* Settled either way: the views then show the server's answer (a failure rolls back with a toast). */
      const clear = () =>
        setInboxStatus((current) => {
          const { [event.id]: _settled, ...rest } = current;
          return rest;
        });
      inboxWrites.action(event.id, next === 'resolved' ? 'resolve' : 'reopen', {}).then(clear, clear);
    },
    [inboxWrites],
  );

  const viewOptions = useMemo(
    () =>
      [
        { value: 'month' as const, label: t('calendar.viewMonth') },
        { value: 'week' as const, label: t('calendar.viewWeek') },
        ...(desktop ? [{ value: 'day' as const, label: t('calendar.viewDay') }] : []),
      ] satisfies { value: CalendarView; label: string }[],
    [t, desktop],
  );

  const showsToday = inRange(today, view === 'month' ? { start: firstOfPeriod(shownPeriod), end: grid.end } : range);
  const net = summary.totals.net;
  const stepLabels =
    view === 'week'
      ? [t('calendar.previousWeek'), t('calendar.nextWeek')]
      : view === 'day'
        ? [t('calendar.previousDay'), t('calendar.nextDay')]
        : [t('calendar.previousMonth'), t('calendar.nextMonth')];

  return (
    <div className={cx('cal', `cal--${view}`)}>
      <div className="cal-head">
        <div className="cal-nav">
          <Button variant="secondary" size="sm" className="cal-today" onClick={() => goTo(today)} disabled={showsToday && focusKey === today}>
            {t('calendar.today')}
          </Button>
          <button type="button" className="cal-step" aria-label={stepLabels[0]} onClick={() => step(-1)}>
            <Icon icon={ChevronLeft} size="sm" />
          </button>
          <button type="button" className="cal-step" aria-label={stepLabels[1]} onClick={() => step(1)}>
            <Icon icon={ChevronRight} size="sm" />
          </button>
          <h1 className="cal-title-text">
            <button
              type="button"
              className="cal-title"
              aria-haspopup="dialog"
              aria-label={t('calendar.jumpTo', { period: periodTitle })}
              onClick={() => setPickerOpen(true)}
            >
              {periodTitle}
            </button>
          </h1>
        </div>
        <div className="cal-views">
          <Segmented<CalendarView> value={view} options={viewOptions} onChange={setView} ariaLabel={t('calendar.views')} />
        </div>
      </div>

      <dl
        className="cal-summary"
        aria-label={t(view === 'week' ? 'calendar.weekSummary' : view === 'day' ? 'calendar.daySummary' : 'calendar.monthSummary')}
      >
        <div className="cal-summary-item">
          <dt>{t('calendar.monthIncome')}</dt>
          <dd className="cal-in">{data.initialLoading ? '—' : money(summary.totals.income)}</dd>
        </div>
        <div className="cal-summary-item">
          <dt>{t('calendar.monthExpense')}</dt>
          <dd className="cal-out">{data.initialLoading ? '—' : money(summary.totals.expense)}</dd>
        </div>
        <div className="cal-summary-item">
          <dt>{t('calendar.monthNet')}</dt>
          <dd className={cx(net < 0 ? 'cal-out' : 'cal-in')}>{data.initialLoading ? '—' : money(net, { signed: true })}</dd>
        </div>
        {on.bill || on.card || on.debt ? (
          <div className="cal-summary-item">
            <dt>{t('calendar.billsDue')}</dt>
            <dd>{money(summary.billsDue)}</dd>
          </div>
        ) : null}
        {on.owed ? (
          <div className="cal-summary-item">
            <dt>{t('calendar.owedToYou')}</dt>
            <dd>{money(summary.owed)}</dd>
          </div>
        ) : null}
      </dl>

      {truncated && <p className="cal-truncated">{t('calendar.truncatedMonth')}</p>}

      {data.error && (
        <Alert tone="error" title={t('calendar.loadFailed')}>
          <Button size="sm" onClick={data.retry}>
            {t('calendar.retry')}
          </Button>
        </Alert>
      )}

      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>

      {view === 'month' ? (
        <MonthView
          period={shownPeriod}
          start={grid.start}
          weeks={grid.weeks}
          weekStart={weekStart}
          index={data.index}
          on={on}
          today={today}
          locale={locale}
          focusKey={periodOf(focusKey) === shownPeriod ? focusKey : firstOfPeriod(shownPeriod)}
          format={format}
          onFocusKey={setFocusKey}
          onOpen={openDay}
          onNavigate={onNavigate}
          loading={data.initialLoading}
        />
      ) : desktop ? (
        <TimeGrid
          days={days}
          index={data.index}
          on={on}
          today={today}
          locale={locale}
          format={format}
          focusKey={focusKey}
          detailed={view === 'day'}
          onFocusKey={setFocusKey}
          onOpen={openDay}
          onNavigate={onNavigate}
          loading={data.initialLoading}
        />
      ) : (
        <WeekList
          days={days}
          index={data.index}
          on={on}
          today={today}
          format={format}
          focusKey={focusKey}
          onFocusKey={setFocusKey}
          onOpen={openDay}
          onNavigate={onNavigate}
          loading={data.initialLoading}
        />
      )}

      <DaySheet
        dayKey={sheetDay}
        day={dayOf(data.index, sheetDay ?? today)}
        on={on}
        truncated={sheetDay !== null && data.truncated.has(periodOf(sheetDay))}
        format={format}
        transactions={data.transactions}
        inbox={data.inbox}
        onClose={closeDay}
        onStep={stepDay}
        onToggleDone={toggleDone}
      />

      <MonthSheet
        open={pickerOpen}
        period={shownPeriod}
        locale={locale}
        onClose={() => setPickerOpen(false)}
        onPick={(next) => {
          setPickerOpen(false);
          goTo(periodOf(today) === next ? today : firstOfPeriod(next));
        }}
      />
    </div>
  );
}
