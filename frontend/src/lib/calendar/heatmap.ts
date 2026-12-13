/**
 * The Year view's heat levels. Pure, so the tests and the benchmark load it
 * directly.
 *
 * Each day's value is its income, its expense, or its net (income − expense),
 * from the same totals as every other view. Levels 1–4 are the quartiles of
 * the year's non-zero values (by size), so one huge day does not wash the
 * rest of the year out; 0 is a day with nothing. Net also carries a sign.
 */

import type { DateKey, DateRange } from './dates';
import { inRange } from './dates';
import type { DayIndex } from './dayIndex';
import type { YearMetric } from './prefs';

export type { YearMetric };

export interface HeatDay {
  value: number;
  /** 0 (nothing) to 4 (top quarter of the year). */
  level: 0 | 1 | 2 | 3 | 4;
  /** Net only: whether the day came out ahead. */
  negative: boolean;
}

export interface Heatmap {
  days: Map<DateKey, HeatDay>;
  /** Upper bounds of levels 1–3 (level 4 is everything above), by size. */
  thresholds: [number, number, number];
  /** The largest day by size, for the legend. */
  max: number;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

export function metricOf(totals: { income: number; expense: number }, metric: YearMetric): number {
  if (metric === 'income') return totals.income;
  if (metric === 'expense') return totals.expense;
  return totals.income - totals.expense;
}

export function buildHeatmap(index: DayIndex, range: DateRange, metric: YearMetric): Heatmap {
  const values: [DateKey, number][] = [];
  for (const [key, day] of index) {
    if (!inRange(key, range)) continue;
    const value = metricOf(day.totals, metric);
    if (value !== 0) values.push([key, value]);
  }
  const sizes = values.map(([, value]) => Math.abs(value)).sort((a, b) => a - b);
  const thresholds: [number, number, number] = [quantile(sizes, 0.25), quantile(sizes, 0.5), quantile(sizes, 0.75)];
  const days = new Map<DateKey, HeatDay>();
  for (const [key, value] of values) {
    const size = Math.abs(value);
    const level = size <= thresholds[0] ? 1 : size <= thresholds[1] ? 2 : size <= thresholds[2] ? 3 : 4;
    days.set(key, { value, level, negative: value < 0 });
  }
  return { days, thresholds, max: sizes.length ? sizes[sizes.length - 1] : 0 };
}
