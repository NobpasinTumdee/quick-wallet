/**
 * Where timed items sit in a day column (Week and Day views). Pure, so the
 * tests and the benchmark can load it directly.
 *
 * Overlapping items share the column in lanes: a cluster of items that
 * overlap one another (directly or through a chain) splits the width into as
 * many lanes as it needs at most, and each item takes the first free lane.
 */

import { minutesOf } from './dates';
import type { CalendarItem } from './items';

/** An item without an end is drawn this long (it still reads as a point in time). */
export const DEFAULT_MINUTES = 30;
const DAY_MINUTES = 24 * 60;

export interface PlacedItem {
  item: CalendarItem;
  /** Minutes from midnight. */
  start: number;
  end: number;
  lane: number;
  lanes: number;
}

export function placeTimed(items: readonly CalendarItem[]): PlacedItem[] {
  const timed = items
    .map((item) => {
      const start = minutesOf(item.start);
      if (start === null) return null;
      const endRaw = minutesOf(item.end);
      const end = endRaw !== null && endRaw > start ? endRaw : Math.min(DAY_MINUTES, start + DEFAULT_MINUTES);
      return { item, start, end, lane: 0, lanes: 1 };
    })
    .filter((each): each is PlacedItem => each !== null)
    .sort((a, b) => a.start - b.start || b.end - a.end || a.item.id.localeCompare(b.item.id));

  let cluster: PlacedItem[] = [];
  let laneEnds: number[] = [];
  let clusterEnd = -1;
  const close = () => {
    for (const each of cluster) each.lanes = laneEnds.length;
    cluster = [];
    laneEnds = [];
  };

  for (const each of timed) {
    if (each.start >= clusterEnd) close();
    let lane = laneEnds.findIndex((end) => end <= each.start);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(each.end);
    } else {
      laneEnds[lane] = each.end;
    }
    each.lane = lane;
    cluster.push(each);
    clusterEnd = Math.max(clusterEnd, each.end);
  }
  close();
  return timed;
}

/** Minutes since local midnight, for the now-line. */
export function minutesNow(date: Date = new Date()): number {
  return date.getHours() * 60 + date.getMinutes();
}
