import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import '../components/calendar/calendar.css';
import { DaySheet } from '../components/calendar/DaySheet';
import { type CellFormat, MonthView } from '../components/calendar/MonthView';
import { useCalendarData } from '../components/calendar/useCalendarData';
import { Icon } from '../components/Icon';
import { MonthSheet } from '../components/PeriodPill';
import { Alert, Button } from '../components/ui';
import { useSyncedLayout } from '../lib/layout/useSyncedLayout';
import { cx, formatCompactAmount, todayKey } from '../lib/format';
import {
  type DateKey,
  type WeekStart,
  addDays,
  addMonths,
  firstOfPeriod,
  isKey,
  localeWeekStart,
  monthGrid,
  periodOf,
  periodsIn,
} from '../lib/calendar/dates';
import { dayOf, monthSummary } from '../lib/calendar/dayIndex';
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

registerCalendarStrings();

/** Views built so far; anything else stored falls back to Month. */
const READY_VIEWS: readonly CalendarView[] = ['month'];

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

  const [view, setViewState] = useState<CalendarView>(initialView);
  const [anchor, setAnchor] = useState<DateKey>(() => initialAnchor(period));
  const [focusKey, setFocusKey] = useState<DateKey>(anchor);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sheetDay, setSheetDay] = useState<DateKey | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const { layout: prefs } = useSyncedLayout(CALENDAR_SYNC_FORMAT, user?.id);
  const weekStart: WeekStart = prefs.weekStart === 'auto' ? localeWeekStart(locale) : prefs.weekStart;
  const sourcesKey = JSON.stringify(prefs.sources);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const on = useMemo(() => sourcesOn(prefs), [sourcesKey]);

  const today = todayKey();
  const shownPeriod = periodOf(anchor);
  const grid = useMemo(() => monthGrid(shownPeriod, weekStart), [shownPeriod, weekStart]);
  const range = useMemo(() => ({ start: grid.start, end: grid.end }), [grid.start, grid.end]);

  /* Quietly warm the months either side (Month view only, when not cached). */
  const neighbours = useMemo(() => {
    if (view !== 'month') return [];
    const shown = new Set(periodsIn(range));
    return [addMonths(firstOfPeriod(shownPeriod), -1), addMonths(firstOfPeriod(shownPeriod), 1)]
      .map(periodOf)
      .filter((each) => !shown.has(each));
  }, [view, range, shownPeriod]);

  const data = useCalendarData({ range, on, today, neighbours });
  const summary = useMemo(() => monthSummary(data.index, shownPeriod, today), [data.index, shownPeriod, today]);

  useEffect(() => writeAddress(view, anchor), [view, anchor]);

  /* Month view keeps the shell's month in step, so Home and Activity open where the calendar was. */
  useEffect(() => {
    if (view === 'month' && shownPeriod !== period) onPeriodChange(shownPeriod);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, shownPeriod]);

  const periodTitle = useMemo(() => {
    const [y, m] = shownPeriod.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString(locale, { month: 'long', year: 'numeric' });
  }, [shownPeriod, locale]);

  const goTo = useCallback(
    (next: DateKey, announce = true) => {
      setAnchor(next);
      setFocusKey(next);
      if (announce) {
        const [y, m] = periodOf(next).split('-').map(Number);
        setAnnouncement(t('calendar.periodChanged', { period: new Date(y, m - 1, 1).toLocaleDateString(locale, { month: 'long', year: 'numeric' }) }));
      }
    },
    [t, locale],
  );

  const step = useCallback((delta: number) => goTo(addMonths(firstOfPeriod(shownPeriod), delta)), [goTo, shownPeriod]);

  const setView = useCallback((next: CalendarView) => {
    if (!READY_VIEWS.includes(next)) return;
    setViewState(next);
    writeLocalView(next);
  }, []);

  /* Page shortcuts: T today, M month (W, Y and D join as their views land). Never while typing or with a sheet open. */
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTyping(event.target) || overlayOpen()) return;
      const key = event.key.toLowerCase();
      if (key === 't') goTo(today);
      else if (key === 'm') setView('month');
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goTo, today, setView]);

  const format = useMemo<CellFormat>(() => {
    const long = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    return {
      compact: (value) => formatCompactAmount(money.convert(value), locale),
      full: (value) => money(value),
      longDate: (key) => {
        const [y, m, d] = key.split('-').map(Number);
        return long.format(new Date(y, m - 1, d));
      },
    };
  }, [money, locale]);

  const openDay = useCallback((key: DateKey) => {
    setFocusKey(key);
    setSheetDay(key);
  }, []);

  /* ‹ › inside the sheet: the grid follows, so the day's month is loaded and focus lands on it after. */
  const stepDay = useCallback(
    (delta: number) => {
      if (!sheetDay) return;
      const next = addDays(sheetDay, delta);
      setSheetDay(next);
      if (periodOf(next) !== periodOf(sheetDay)) goTo(next);
      else setFocusKey(next);
    },
    [sheetDay, goTo],
  );

  const closeDay = useCallback(() => {
    const key = sheetDay;
    setSheetDay(null);
    /* The dialog hands focus back to the cell that opened it; after ‹ › that is another day, so move it on. */
    if (key) window.setTimeout(() => document.querySelector<HTMLElement>(`.cal-day[data-day="${key}"]`)?.focus(), 0);
  }, [sheetDay]);
  const onNavigate = useCallback((key: DateKey) => goTo(key), [goTo]);

  const isThisMonth = shownPeriod === periodOf(today);
  const net = summary.totals.net;

  return (
    <div className="cal">
      <div className="cal-head">
        <div className="cal-nav">
          <Button variant="secondary" size="sm" className="cal-today" onClick={() => goTo(today)} disabled={isThisMonth && focusKey === today}>
            {t('calendar.today')}
          </Button>
          <button type="button" className="cal-step" aria-label={t('calendar.previousMonth')} onClick={() => step(-1)}>
            <Icon icon={ChevronLeft} size="sm" />
          </button>
          <button type="button" className="cal-step" aria-label={t('calendar.nextMonth')} onClick={() => step(1)}>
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
      </div>

      <dl className="cal-summary" aria-label={t('calendar.monthSummary')}>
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

      {data.truncated.has(shownPeriod) && (
        <p className="cal-truncated">{t('calendar.truncatedMonth')}</p>
      )}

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

      {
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
      }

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
