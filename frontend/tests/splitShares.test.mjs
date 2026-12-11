import './support/register.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { shareState, billTotals, planPayment, shareWith, withTotals, sharePayments } = await import('../src/lib/splitShares.ts');

const share = (extra = {}) => ({ personName: 'A', amount: 50, isPaid: false, repaymentTxId: '', ...extra });
const pay = (s, txId, amount) => shareWith(s, [...shareState(s).payments, { txId, amount, date: '2026-12-12' }], shareState(s).writtenOff);

test('unpaid share', () => {
  const st = shareState(share());
  assert.equal(st.status, 'unpaid');
  assert.equal(st.remaining, 50);
  assert.equal(st.settled, false);
});

test('old-format paid share reads as one full payment', () => {
  const st = shareState(share({ isPaid: true, repaymentTxId: 'tx-old' }));
  assert.equal(st.status, 'paid');
  assert.deepEqual(sharePayments(share({ isPaid: true, repaymentTxId: 'tx-old' })), [{ txId: 'tx-old', amount: 50, date: '' }]);
  assert.equal(st.remaining, 0);
  const totals = billTotals([share({ isPaid: true, repaymentTxId: 'x' }), share({ personName: 'B' })]);
  assert.deepEqual(totals, { owed: 100, collected: 50, writtenOff: 0, outstanding: 50, settled: false, peopleOwing: 1 });
});

test('partial then a second payment settles it', () => {
  let s = pay(share({ futureKey: 1 }), 't1', 30);
  let st = shareState(s);
  assert.equal(st.status, 'partial');
  assert.equal(st.paid, 30);
  assert.equal(st.remaining, 20);
  assert.equal(s.isPaid, false);
  assert.equal(s.repaymentTxId, 't1');
  assert.equal(s.futureKey, 1, 'unknown keys survive');
  s = pay(s, 't2', 20);
  st = shareState(s);
  assert.equal(st.status, 'paid');
  assert.equal(s.isPaid, true);
  assert.equal(s.repaymentTxId, 't2');
  assert.equal(st.payments.length, 2);
});

test('planPayment: partial, exact, overpay on the last payment', () => {
  const partly = pay(share(), 't1', 30);
  assert.deepEqual(planPayment(share(), 30), { applied: 30, extra: 0, leftAfter: 20, partial: true });
  assert.deepEqual(planPayment(partly, null), { applied: 20, extra: 0, leftAfter: 0, partial: false });
  assert.deepEqual(planPayment(partly, 25), { applied: 20, extra: 5, leftAfter: 0, partial: false });
  assert.deepEqual(planPayment(share({ amount: 33.33 }), 40), { applied: 33.33, extra: 6.67, leftAfter: 0, partial: false });
});

test('write-off of the remainder closes the share and the bill', () => {
  const partly = pay(share(), 't1', 30);
  const off = shareWith(partly, shareState(partly).payments, shareState(partly).remaining);
  const st = shareState(off);
  assert.equal(st.status, 'partialWrittenOff');
  assert.equal(st.settled, true);
  assert.equal(off.isPaid, false);
  assert.equal(shareState(shareWith(share(), [], 50)).status, 'writtenOff');
  const totals = billTotals([off, share({ personName: 'B', isPaid: true, repaymentTxId: 'b' })]);
  assert.deepEqual(totals, { owed: 100, collected: 80, writtenOff: 20, outstanding: 0, settled: true, peopleOwing: 0 });
});

test('undo a write-off and undo the last payment', () => {
  const partly = pay(pay(share(), 't1', 30), 't2', 10);
  const off = shareWith(partly, shareState(partly).payments, 10);
  const back = shareWith(off, shareState(off).payments, 0);
  assert.equal(shareState(back).status, 'partial');
  assert.equal(shareState(back).remaining, 10);
  const undone = shareWith(back, shareState(back).payments.slice(0, -1), 0);
  assert.equal(shareState(undone).paid, 30);
  assert.equal(undone.repaymentTxId, 't1');
  const none = shareWith(undone, [], 0);
  assert.equal(shareState(none).status, 'unpaid');
  assert.equal(none.repaymentTxId, '');
});

test('withTotals recomputes the bill like the server', () => {
  const bill = { id: 'b', title: 'x', totalAmount: 150, owedTotal: 100, recovered: 0, outstanding: 100, ownShare: 50, recoveredPercent: 0, status: 'open', splits: [] };
  const next = withTotals(bill, [pay(share(), 't1', 30), shareWith(share({ personName: 'B' }), [], 50)]);
  assert.equal(next.recovered, 30);
  assert.equal(next.writtenOff, 50);
  assert.equal(next.outstanding, 20);
  assert.equal(next.status, 'open');
  assert.equal(next.recoveredPercent, 30);
});
