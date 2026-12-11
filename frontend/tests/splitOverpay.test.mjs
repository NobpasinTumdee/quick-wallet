import './support/register.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { extraRef, extraCategory } = await import('../src/lib/splitOverpay.ts');

test('ref comes from the repayment id (same rule as Code.gs shortRef_)', () => {
  assert.equal(extraRef('1A2b3c4d-5e6f-7890-abcd-ef1234567890'), 'ref 1a2b3c4d');
  assert.equal(extraRef(''), '');
});

test("category: the user's Other when listed, else Reimbursement", () => {
  assert.equal(extraCategory(['Salary', 'other ', 'Dining']), 'other');
  assert.equal(extraCategory(['Salary', 'Other']), 'Other');
  assert.equal(extraCategory(['Salary', 'Others']), 'Reimbursement');
  assert.equal(extraCategory(undefined), 'Reimbursement');
});
