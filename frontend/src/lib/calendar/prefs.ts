/**
 * What the calendar remembers.
 *
 *  - The view (month, week, year, day) is per device, in localStorage: a
 *    phone and a desktop want different ones.
 *  - Week start, filters and the year metric are the person's, synced through
 *    UiPrefs as `layout.calendar`. UiPrefs only takes `layout.*` keys holding
 *    `{ v: 1, cards: [] }`, so they ride in that envelope marked
 *    `kind: "calendar"` (see layoutSync.ts) — no Code.gs change.
 */

import type { RemotePref } from '../layout/layoutSync';
import type { SyncedLayoutFormat } from '../layout/layoutFormats';
import { CALENDAR_SOURCES, type CalendarSource, DEFAULT_SOURCE_ON } from './items';

export const CALENDAR_VIEWS = ['month', 'week', 'year', 'day'] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];

export function isCalendarView(value: unknown): value is CalendarView {
  return typeof value === 'string' && (CALENDAR_VIEWS as readonly string[]).includes(value);
}

const VIEW_KEY = 'qw.calendar.view';

export function readLocalView(): CalendarView {
  try {
    const stored = window.localStorage.getItem(VIEW_KEY);
    return isCalendarView(stored) ? stored : 'month';
  } catch {
    return 'month';
  }
}

export function writeLocalView(view: CalendarView): void {
  try {
    window.localStorage.setItem(VIEW_KEY, view);
  } catch {
    /* private mode or quota */
  }
}

export type YearMetric = 'expense' | 'income' | 'net';
export type WeekStartPref = 'auto' | 0 | 1;

export interface CalendarPrefs {
  weekStart: WeekStartPref;
  /** Only the sources the person changed; the rest follow DEFAULT_SOURCE_ON. */
  sources: Partial<Record<CalendarSource, boolean>>;
  yearMetric: YearMetric;
  /** Week and Day: transactions at their recorded time when it can be believed (else all-day). On unless turned off. */
  placeByRecordedTime: boolean;
  updatedAt: number;
}

export const CALENDAR_PAGE = 'calendar';
export const CALENDAR_KIND = 'calendar';
export const CALENDAR_FORMAT_VERSION = 1;

export function defaultCalendarPrefs(): CalendarPrefs {
  return { weekStart: 'auto', sources: {}, yearMetric: 'expense', placeByRecordedTime: true, updatedAt: 0 };
}

export function sourcesOn(prefs: CalendarPrefs): Record<CalendarSource, boolean> {
  const out = { ...DEFAULT_SOURCE_ON };
  for (const source of CALENDAR_SOURCES) {
    const value = prefs.sources[source];
    if (typeof value === 'boolean') out[source] = value;
  }
  return out;
}

export function sanitizeCalendarPrefs(raw: unknown): CalendarPrefs {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return defaultCalendarPrefs();
    }
  }
  if (!value || typeof value !== 'object') return defaultCalendarPrefs();
  const o = value as Record<string, unknown>;
  if (o.kind !== CALENDAR_KIND || o.format !== CALENDAR_FORMAT_VERSION) return defaultCalendarPrefs();
  const sources: Partial<Record<CalendarSource, boolean>> = {};
  if (o.sources && typeof o.sources === 'object') {
    for (const source of CALENDAR_SOURCES) {
      const flag = (o.sources as Record<string, unknown>)[source];
      if (typeof flag === 'boolean') sources[source] = flag;
    }
  }
  return {
    weekStart: o.weekStart === 0 || o.weekStart === 1 ? o.weekStart : 'auto',
    sources,
    yearMetric: o.yearMetric === 'income' || o.yearMetric === 'net' ? o.yearMetric : 'expense',
    /* Saved before the switch existed: on. */
    placeByRecordedTime: o.placeByRecordedTime !== false,
    updatedAt: typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) && o.updatedAt > 0 ? o.updatedAt : 0,
  };
}

export function serializeCalendarPrefs(prefs: CalendarPrefs): string {
  return JSON.stringify({
    v: 1,
    cards: [],
    kind: CALENDAR_KIND,
    format: CALENDAR_FORMAT_VERSION,
    updatedAt: prefs.updatedAt,
    weekStart: prefs.weekStart,
    sources: prefs.sources,
    yearMetric: prefs.yearMetric,
    placeByRecordedTime: prefs.placeByRecordedTime,
  });
}

/** `qw.layout.calendar.<user>` here, `layout.calendar` on the server. */
export const CALENDAR_SYNC_FORMAT: SyncedLayoutFormat<CalendarPrefs> = {
  page: CALENDAR_PAGE,
  readLocal: (stored) => sanitizeCalendarPrefs(stored[CALENDAR_PAGE] ?? null),
  fromRemote: (pref: RemotePref) => ({ ...sanitizeCalendarPrefs(pref.value), updatedAt: pref.updatedAt }),
  serialize: serializeCalendarPrefs,
};

/** A source switched on or off. Only differences from the defaults are kept, so a new default reaches whoever never changed it. */
export function withSource(prefs: CalendarPrefs, source: CalendarSource, value: boolean): CalendarPrefs {
  const sources = { ...prefs.sources };
  if (value === DEFAULT_SOURCE_ON[source]) delete sources[source];
  else sources[source] = value;
  return { ...prefs, sources };
}
