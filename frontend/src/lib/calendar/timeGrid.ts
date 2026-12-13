/**
 * Where timed items sit in a day column (Week and Day views). Pure, so the
 * tests and the benchmark can load it directly.
 *
 * Overlapping items share the column in lanes: a cluster of items that
 * overlap one another (directly or through a chain) splits the width into as
 * many lanes as it needs at most, and each item takes the first free lane.
 */

import { minutesOf } from './dates';
import { type CalendarItem, startOf } from './items';

/** An item without an end is drawn this long (it still reads as a point in time). */
export const DEFAULT_MINUTES = 30;
/** A transaction placed at its recorded time has no duration: a short block. */
export const TX_MINUTES = 20;
const DAY_MINUTES = 24 * 60;

export interface PlacedItem {
  item: CalendarItem;
  /** Minutes from midnight. */
  start: number;
  end: number;
  lane: number;
  lanes: number;
  /** Items that overlap one another, directly or through a chain, share a cluster. */
  cluster: number;
  /** Placed by its recorded time (a transaction), not a time of its own. */
  recorded: boolean;
}

/** A "+N" standing in for a cluster's items past the column's last slot. */
export interface FoldedMore {
  start: number;
  end: number;
  lane: number;
  lanes: number;
  items: CalendarItem[];
}

export function placeTimed(items: readonly CalendarItem[], byRecorded = false): PlacedItem[] {
  const timed = items
    .map((item): PlacedItem | null => {
      const at = startOf(item, byRecorded);
      const start = minutesOf(at);
      if (start === null) return null;
      const recorded = item.start === null;
      const endRaw = recorded ? null : minutesOf(item.end);
      const length = recorded ? TX_MINUTES : DEFAULT_MINUTES;
      const end = endRaw !== null && endRaw > start ? endRaw : Math.min(DAY_MINUTES, start + length);
      return { item, start, end, lane: 0, lanes: 1, cluster: 0, recorded };
    })
    .filter((each): each is PlacedItem => each !== null)
    .sort((a, b) => a.start - b.start || b.end - a.end || a.item.id.localeCompare(b.item.id));

  let cluster: PlacedItem[] = [];
  let laneEnds: number[] = [];
  let clusterEnd = -1;
  let clusterId = -1;
  const close = () => {
    for (const each of cluster) each.lanes = laneEnds.length;
    cluster = [];
    laneEnds = [];
    clusterId += 1;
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
    each.cluster = clusterId;
    cluster.push(each);
    clusterEnd = Math.max(clusterEnd, each.end);
  }
  close();
  return timed;
}

/**
 * At most `slots` side by side: a cluster that needs more keeps its first
 * `slots - 1` lanes and folds the rest into one "+N" in the last slot, placed
 * at the earliest folded item (it opens the day sheet, where all of them are).
 */
export function foldLanes(placed: readonly PlacedItem[], slots: number): { shown: PlacedItem[]; more: FoldedMore[] } {
  const shown: PlacedItem[] = [];
  const folded = new Map<number, PlacedItem[]>();
  for (const each of placed) {
    if (each.lanes <= slots) {
      shown.push(each);
    } else if (each.lane < slots - 1) {
      shown.push({ ...each, lanes: slots });
    } else {
      let list = folded.get(each.cluster);
      if (!list) folded.set(each.cluster, (list = []));
      list.push(each);
    }
  }
  const more: FoldedMore[] = [];
  for (const list of folded.values()) {
    const start = Math.min(...list.map((each) => each.start));
    more.push({ start, end: Math.min(DAY_MINUTES, start + TX_MINUTES), lane: slots - 1, lanes: slots, items: list.map((each) => each.item) });
  }
  return { shown, more };
}

/** Minutes since local midnight, for the now-line. */
export function minutesNow(date: Date = new Date()): number {
  return date.getHours() * 60 + date.getMinutes();
}
