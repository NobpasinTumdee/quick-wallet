import './support/register.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

/* The Expense breakdown donut: a real category named "Other" and the tail
   bucket must be two rows with different ids and labels, the rows must add up
   to the total in the hole, and every arc must point at its own slice. */
const { categoryComposition, REST_SLICE_ID } = await import('../src/lib/analyticsMath.ts');
const { donutArcs } = await import('../src/lib/donut.ts');

const tx = (category, amount, type = 'expense') => ({ type, category, amount });
/* What the app passes: "Other categories", or with the count when a category already has that name. */
const rest = (count, numbered) => (numbered ? `Other categories (${count})` : 'Other categories');
const sum = (slices) => Math.round(slices.reduce((s, x) => s + x.total, 0) * 100) / 100;

/* September 2026 as reported: 9 categories, THB 41,123, one of them called "Other". */
const september = [
  tx('Goal', 31000),
  tx('Food', 1500), tx('Food', 1421),
  tx('Transport', 2880),
  tx('Other', 2074),
  tx('Subscription', 924),
  tx('Shopping', 874),
  tx('Game', 230),
  tx('Skincare', 170),
  tx('Needs', 50),
  tx('Salary', 50000, 'income'),
];

/* Another month, with a different set of categories (the stale rows came from one like it). */
const august = [
  tx('Rent', 12000),
  tx('Other', 4389.28),
  tx('Food', 3100),
  tx('', 1500),
  tx('Travel', 900),
  tx('Gifts', 450),
  tx('Books', 300),
  tx('Coffee', 120),
  tx('Parking', 80),
];

test('a category named "Other" and the tail bucket are two rows with distinct ids and labels', () => {
  const { slices, total } = categoryComposition(september, 7, 'Other', rest);
  assert.equal(total, 41123);
  assert.equal(slices.length, 8);
  const ids = slices.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  const labels = slices.map((s) => s.category);
  assert.equal(new Set(labels).size, labels.length, 'labels are unique');

  const own = slices.find((s) => s.id === 'cat:Other');
  assert.deepEqual([own.category, own.total, own.isOther], ['Other', 2074, false]);

  const tail = slices.at(-1);
  assert.equal(tail.id, REST_SLICE_ID);
  assert.equal(tail.category, 'Other categories');
  assert.equal(tail.total, 220);
  assert.deepEqual(tail.members, ['Skincare', 'Needs']);
  assert.equal(tail.isOther, true);
});

test('rows add up to the total in the hole, and every share is of that total', () => {
  for (const rows of [september, august]) {
    const { slices, total } = categoryComposition(rows, 7, 'Other', rest);
    assert.equal(sum(slices), total);
    for (const s of slices) assert.equal(s.share, Math.round((s.total / total) * 10000) / 100);
  }
  const { slices } = categoryComposition(september, 7, 'Other', rest);
  assert.deepEqual(
    slices.map((s) => [s.category, s.total, Math.round(s.share)]),
    [
      ['Goal', 31000, 75],
      ['Food', 2921, 7],
      ['Transport', 2880, 7],
      ['Other', 2074, 5],
      ['Subscription', 924, 2],
      ['Shopping', 874, 2],
      ['Game', 230, 1],
      ['Other categories', 220, 1],
    ],
  );
});

test('the tail takes what the rounded rows leave, so cents never go missing', () => {
  const rows = [1, 2, 3, 4, 5, 6, 7].map((n) => tx(`C${n}`, 10.005)).concat([tx('T1', 0.333), tx('T2', 0.333)]);
  const { slices, total } = categoryComposition(rows, 7, 'Other', rest);
  assert.equal(sum(slices), total);
});

test('blank categories are one slice under the Other label, merged with a category called Other', () => {
  const { slices } = categoryComposition(august, 7, 'Other', rest);
  const other = slices.filter((s) => s.id === 'cat:Other');
  assert.equal(other.length, 1);
  assert.equal(other[0].total, 5889.28);
  assert.equal(other[0].count, 2);
});

test('switching months: ids stay unique in each, and the new month carries nothing of the old', () => {
  const a = categoryComposition(august, 7, 'Other', rest).slices;
  const b = categoryComposition(september, 7, 'Other', rest).slices;
  for (const slices of [a, b]) assert.equal(new Set(slices.map((s) => s.id)).size, slices.length);
  /* The tail keeps its id across months, with its new amount and label. */
  assert.equal(a.at(-1).id, REST_SLICE_ID);
  assert.equal(b.at(-1).id, REST_SLICE_ID);
  assert.equal(b.at(-1).total, 220);
  assert.ok(!b.some((s) => s.category === 'Rent' || s.total === 4389.28 || s.total === 1500));
});

/* Category names in a composition, and the bucket's label, compared as the user reads them. */
const clashes = (slices) => {
  const tail = slices.find((s) => s.isOther);
  const names = slices.filter((s) => !s.isOther).map((s) => s.category).concat(tail?.members ?? []);
  return Boolean(tail) && names.some((n) => n.toLocaleLowerCase() === tail.category.toLocaleLowerCase());
};

test('the bucket label never equals a real category name', () => {
  for (const rows of [september, august]) assert.equal(clashes(categoryComposition(rows, 7, 'Other', rest).slices), false);

  /* A real category called "Other categories", in the top seven or in the tail itself. */
  for (const amount of [5000, 1]) {
    const rows = [...september, tx('Other categories', amount)];
    const { slices } = categoryComposition(rows, 7, 'Other', rest);
    const tail = slices.at(-1);
    assert.equal(tail.id, '__rest__');
    assert.match(tail.category, /^Other categories \(\d+\)$/);
    assert.equal(clashes(slices), false);
  }
  const { slices } = categoryComposition([...september, tx('Other categories', 5000)], 7, 'Other', rest);
  assert.equal(slices.at(-1).category, 'Other categories (3)');
  assert.ok(slices.some((s) => s.id === 'cat:Other categories' && s.category === 'Other categories'));

  /* Case does not make it a different name. */
  assert.equal(categoryComposition([...september, tx('other CATEGORIES', 5000)], 7, 'Other', rest).slices.at(-1).category, 'Other categories (3)');

  /* Even a category named like the numbered form. */
  const both = [...september, tx('Other categories', 5000), tx('Other categories (3)', 4000)];
  assert.equal(clashes(categoryComposition(both, 7, 'Other', rest).slices), false);
});

test('without a rest label the bucket still never reads as the Other category', () => {
  const { slices } = categoryComposition(september, 7, 'Other');
  assert.equal(slices.at(-1).category, 'Other (2)');
  assert.notEqual(slices.at(-1).id, slices.find((s) => !s.isOther && s.category === 'Other').id);
  assert.equal(clashes(slices), false);
});

test('every arc says which value it draws, even past a value with no arc', () => {
  const arcs = donutArcs([5, 0, 3, 2], { cx: 0, cy: 0, outerRadius: 10, innerRadius: 5 });
  assert.deepEqual(arcs.map((a) => a.index), [0, 2, 3]);
});
