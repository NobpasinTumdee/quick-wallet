import { ChevronLeft, ChevronRight, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import '../components/calendar/calendar.css';
import { DaySheet } from '../components/calendar/DaySheet';
import { EventForm } from '../components/calendar/EventForm';
import { FilterSheet } from '../components/calendar/FilterSheet';
import { YearView } from '../components/calendar/YearView';
import { type CellFormat, MonthView } from '../components/calendar/MonthView';
import { TimeGrid } from '../components/calendar/TimeGrid';
import { TxEditor } from '../components/calendar/TxEditor';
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
  lastOfPeriod,
  localeWeekStart,
  monthGrid,
  periodOf,
  periodsIn,
  weekRange,
  yearRange,
} from '../lib/calendar/dates';
import { dayOf, monthSummary, rangeCounts, rangeSummary } from '../lib/calendar/dayIndex';
import { CALENDAR_SOURCES, type CalendarSource, DEFAULT_SOURCE_ON } from '../lib/calendar/items';
import {
  CALENDAR_SYNC_FORMAT,
  type CalendarView,
  type WeekStartPref,
  type YearMetric,
  isCalendarView,
  readLocalView,
  sourcesOn,
  withSource,
  writeLocalView,
} from '../lib/calendar/prefs';
import { hashParam } from '../lib/router';
import { registerCalendarStrings } from '../locales/calendar';
import { useAuth } from '../state/AuthContext';
import { useMoneyFormatter, useSettings } from '../state/SettingsContext';
import type { InboxItem, Transaction } from '../types';

registerCalendarStrings();

/** Views built so far; anything else stored falls back to Month. */
const READY_VIEWS: readonly CalendarView[] = ['month', 'week', 'day', 'year'];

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

  const { layout: prefs, save: savePrefs } = useSyncedLayout(CALENDAR_SYNC_FORMAT, user?.id);
  const metric = prefs.yearMetric;
  const setMetric = useCallback((next: YearMetric) => savePrefs({ ...prefs, yearMetric: next }), [prefs, savePrefs]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const toggleSource = useCallback(
    (source: CalendarSource, value: boolean) => savePrefs(withSource(prefs, source, value)),
    [prefs, savePrefs],
  );
  const resetSources = useCallback(() => savePrefs({ ...prefs, sources: {} }), [prefs, savePrefs]);
  const setWeekStartPref = useCallback((value: WeekStartPref) => savePrefs({ ...prefs, weekStart: value }), [prefs, savePrefs]);
  const byRecorded = prefs.placeByRecordedTime;
  const setByRecorded = useCallback((value: boolean) => savePrefs({ ...prefs, placeByRecordedTime: value }), [prefs, savePrefs]);
  /* A click on an empty half-hour in Week or Day: a new event there. */
  const [slotAdd, setSlotAdd] = useState<{ date: DateKey; start: string } | null>(null);
  const weekStart: WeekStart = prefs.weekStart === 'auto' ? localeWeekStart(locale) : prefs.weekStart;
  const sourcesKey = JSON.stringify(prefs.sources);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const on = useMemo(() => sourcesOn(prefs), [sourcesKey]);

  const today = todayKey();
  const shownPeriod = periodOf(anchor);
  const grid = useMemo(() => monthGrid(shownPeriod, weekStart), [shownPeriod, weekStart]);
  const week = useMemo(() => weekRange(anchor, weekStart), [anchor, weekStart]);
  const year = Number(anchor.slice(0, 4));

  const range = useMemo<DateRange>(() => {
    if (view === 'week') return week;
    if (view === 'day') return { start: anchor, end: anchor };
    if (view === 'year') return yearRange(year);
    return { start: grid.start, end: grid.end };
  }, [view, week, anchor, year, grid.start, grid.end]);
  const days = useMemo(() => (view === 'week' || view === 'day' ? daysIn(range) : []), [view, range]);

  /* Quietly warm the months either side (Month view only, when not cached). */
  const neighbours = useMemo(() => {
    if (view !== 'month') return [];
    const shown = new Set(periodsIn(range));
    return [addMonths(firstOfPeriod(shownPeriod), -1), addMonths(firstOfPeriod(shownPeriod), 1)]
      .map(periodOf)
      .filter((each) => !shown.has(each));
  }, [view, range, shownPeriod]);

  const data = useCalendarData({ range, on, today, neighbours, inboxStatus, year: view === 'year' ? year : null });
  const summary = useMemo(
    () => (view === 'month' ? monthSummary(data.index, shownPeriod, today) : rangeSummary(data.index, range, today)),
    [view, data.index, shownPeriod, range, today],
  );
  /* The counts cover what the title names: the month itself in Month view, not the grid's spill-over days. */
  const countRange = useMemo<DateRange>(
    () => (view === 'month' ? { start: firstOfPeriod(shownPeriod), end: lastOfPeriod(shownPeriod) } : range),
    [view, shownPeriod, range],
  );
  const counts = useMemo(() => rangeCounts(data.index, countRange), [data.index, countRange]);
  const shownSources = CALENDAR_SOURCES.filter((source) => on[source]).length;
  const filtersChanged = CALENDAR_SOURCES.some((source) => on[source] !== DEFAULT_SOURCE_ON[source]);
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
      if (forView === 'year') {
        /* The year as the month titles write it ("2569" in Thai, not "พ.ศ. 2569"). */
        const parts = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).formatToParts(toDate(`${key.slice(0, 4)}-01-01`));
        return parts.find((part) => part.type === 'year')?.value ?? key.slice(0, 4);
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
      else if (view === 'year') goTo(`${year + delta}${anchor.slice(4)}`.replace(/-02-29$/, '-02-28'));
      else goTo(addMonths(firstOfPeriod(shownPeriod), delta));
    },
    [goTo, view, anchor, shownPeriod, year],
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
      else if (key === 'y') setView('year');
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
  const addAt = useCallback((date: DateKey, start: string) => setSlotAdd({ date, start }), []);

  /* A transaction block in Week or Day: straight to its form (the day sheet is one click away in the header). */
  const [editing, setEditing] = useState<{ tx: Transaction; opener: HTMLElement | null } | null>(null);
  const rangeTx = data.transactions;
  const openTx = useCallback(
    (id: string) => {
      const tx = rangeTx.find((row) => row.id === id);
      if (tx) setEditing({ tx, opener: document.activeElement instanceof HTMLElement ? document.activeElement : null });
    },
    [rangeTx],
  );
  /* Year → a month's name: that month in Month view. */
  const openMonth = useCallback(
    (first: DateKey) => {
      const target = periodOf(today) === periodOf(first) ? today : first;
      setChosenView('month');
      writeLocalView('month');
      setAnchor(target);
      setFocusKey(target);
      setAnnouncement(t('calendar.periodChanged', { period: titleOf('month', target) }));
    },
    [today, t, titleOf],
  );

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
        { value: 'year' as const, label: t('calendar.viewYear') },
      ] satisfies { value: CalendarView; label: string }[],
    [t, desktop],
  );

  const showsToday = inRange(today, view === 'month' ? { start: firstOfPeriod(shownPeriod), end: grid.end } : range);
  const metricOptions = useMemo(
    () => [
      { value: 'expense' as const, label: t('calendar.metricExpense') },
      { value: 'income' as const, label: t('calendar.metricIncome') },
      { value: 'net' as const, label: t('calendar.metricNet') },
    ],
    [t],
  );
  const net = summary.totals.net;
  const stepLabels =
    view === 'year'
      ? [t('calendar.previousYear'), t('calendar.nextYear')]
      : view === 'week'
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
          <button
            type="button"
            className={cx('cal-filter-button', filtersChanged && 'is-changed')}
            aria-haspopup="dialog"
            aria-label={
              t('calendar.filtersButton', { shown: shownSources, total: CALENDAR_SOURCES.length }) +
              (filtersChanged ? `, ${t('calendar.filtersChanged')}` : '')
            }
            title={t('calendar.filters')}
            onClick={() => setFiltersOpen(true)}
          >
            <Icon icon={SlidersHorizontal} size="sm" />
          </button>
        </div>
      </div>

      <dl
        className="cal-summary"
        aria-label={t(
          view === 'year'
            ? 'calendar.yearSummary'
            : view === 'week'
              ? 'calendar.weekSummary'
              : view === 'day'
                ? 'calendar.daySummary'
                : 'calendar.monthSummary',
        )}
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

      {view === 'year' && (
        <div className="cal-yr-bar">
          <Segmented<YearMetric> value={metric} options={metricOptions} onChange={setMetric} ariaLabel={t('calendar.yearMetric')} />
          <span className={cx('cal-yr-legend', `is-${metric}`)} aria-hidden="true">
            {metric === 'net' ? (
              <>
                <span>{t('calendar.legendNetOut')}</span>
                <i className="cal-yr-cell is-l4 is-neg" />
                <i className="cal-yr-cell is-l2 is-neg" />
                <i className="cal-yr-cell" />
                <i className="cal-yr-cell is-l2" />
                <i className="cal-yr-cell is-l4" />
                <span>{t('calendar.legendNetIn')}</span>
              </>
            ) : (
              <>
                <span>{t('calendar.legendLess')}</span>
                <i className="cal-yr-cell" />
                <i className="cal-yr-cell is-l1" />
                <i className="cal-yr-cell is-l2" />
                <i className="cal-yr-cell is-l3" />
                <i className="cal-yr-cell is-l4" />
                <span>{t('calendar.legendMore')}</span>
              </>
            )}
          </span>
        </div>
      )}

      {view === 'year' && data.yearFallback && <p className="cal-truncated">{t('calendar.yearFallback')}</p>}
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

      {view === 'year' ? (
        <YearView
          year={year}
          index={data.index}
          on={on}
          today={today}
          locale={locale}
          weekStart={weekStart}
          metric={metric}
          format={format}
          focusKey={focusKey}
          loading={data.initialLoading}
          onFocusKey={setFocusKey}
          onOpen={openDay}
          onOpenMonth={openMonth}
          onNavigate={onNavigate}
        />
      ) : view === 'month' ? (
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
          onAddAt={addAt}
          onOpenTx={openTx}
          byRecorded={byRecorded}
          walletNames={data.walletNames}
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
          byRecorded={byRecorded}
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
        byRecorded={byRecorded}
      />

      <TxEditor tx={editing?.tx ?? null} opener={editing?.opener ?? null} onClose={() => setEditing(null)} />

      <EventForm
        open={slotAdd !== null}
        event={null}
        date={slotAdd?.date ?? today}
        startAt={slotAdd?.start ?? null}
        onClose={() => setSlotAdd(null)}
        onSave={(saved) => {
          setSlotAdd(null);
          inboxWrites.create({ text: saved.text, amount: 0, dueDate: saved.dueDate, type: 'note' }).catch(() => undefined);
        }}
      />

      <FilterSheet
        open={filtersOpen}
        on={on}
        counts={counts}
        rangeLabel={t(
          view === 'year' ? 'calendar.rangeYear' : view === 'week' ? 'calendar.rangeWeek' : view === 'day' ? 'calendar.rangeDay' : 'calendar.rangeMonth',
        )}
        weekStart={prefs.weekStart}
        onToggle={toggleSource}
        onReset={resetSources}
        onWeekStart={setWeekStartPref}
        byRecorded={byRecorded}
        onByRecorded={setByRecorded}
        onClose={() => setFiltersOpen(false)}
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
