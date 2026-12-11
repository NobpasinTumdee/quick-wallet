import './support/register.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { splitReceived, extraRef, extraNote, extraCategory, NOTE_MAX } = await import('../src/lib/splitOverpay.ts');

test('owed 50, received 55: repayment 50 and extra 5', () => {
  assert.deepEqual(splitReceived(50, 55), { repayment: 50, extra: 5, short: false });
});

test('received equal, empty or zero: just the repayment', () => {
  assert.deepEqual(splitReceived(50, 50), { repayment: 50, extra: 0, short: false });
  assert.deepEqual(splitReceived(50, null), { repayment: 50, extra: 0, short: false });
  assert.deepEqual(splitReceived(50, 0), { repayment: 50, extra: 0, short: false });
  assert.deepEqual(splitReceived(50, Number.NaN), { repayment: 50, extra: 0, short: false });
});

test('received less: full share still recorded, flagged short', () => {
  assert.deepEqual(splitReceived(50, 45), { repayment: 50, extra: 0, short: true });
});

test('cent arithmetic never drifts', () => {
  assert.equal(splitReceived(33.33, 40).extra, 6.67);
  assert.equal(splitReceived(0.1 + 0.2, 0.5).extra, 0.2);
  assert.equal(splitReceived(1234.56, 1234.57).extra, 0.01);
  assert.equal(splitReceived(10, 10.004).extra, 0, 'below half a cent is not an extra');
});

test('ref comes from the repayment id', () => {
  assert.equal(extraRef('1A2b3c4d-5e6f-7890-abcd-ef1234567890'), 'ref 1a2b3c4d');
  assert.equal(extraRef(''), '');
});

test('note keeps the ref even when the bill title is long', () => {
  assert.equal(extraNote('Extra from A – Dinner', 'ref 1a2b3c4d'), 'Extra from A – Dinner · ref 1a2b3c4d');
  const long = extraNote('เงินโอนเกินจาก A – ' + 'ก'.repeat(400), 'ref 1a2b3c4d');
  assert.ok(long.length <= NOTE_MAX);
  assert.ok(long.endsWith(' · ref 1a2b3c4d'));
  assert.ok(long.includes('…'));
});

test('category: the user\'s Other when listed, else Reimbursement', () => {
  assert.equal(extraCategory(['Salary', 'other ', 'Dining']), 'other');
  assert.equal(extraCategory(['Salary', 'Other']), 'Other');
  assert.equal(extraCategory(['Salary', 'Others']), 'Reimbursement');
  assert.equal(extraCategory(undefined), 'Reimbursement');
});
