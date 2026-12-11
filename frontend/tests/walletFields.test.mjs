import './support/register.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

const wf = await import('../src/lib/walletFields.ts');

test('normalizeFields never throws and reads every shape the server may send', () => {
  assert.deepEqual(wf.normalizeFields(undefined), []);
  assert.deepEqual(wf.normalizeFields(''), []);
  assert.deepEqual(wf.normalizeFields('{broken'), []);
  assert.deepEqual(wf.normalizeFields({}), []);
  assert.deepEqual(wf.normalizeFields(42), []);
  const fromObject = wf.normalizeFields({ v: 1, fields: [{ id: 'f_abcd', label: 'A', value: '007', kind: 'account' }] });
  assert.equal(fromObject.length, 1);
  assert.equal(fromObject[0].value, '007');
  assert.equal(fromObject[0].show, true);
  assert.equal(fromObject[0].copy, true);
  assert.equal(fromObject[0].masked, false);
  const fromString = wf.normalizeFields('[{"label":"CVV","value":123,"kind":"cvv"},null,"x"]');
  assert.equal(fromString.length, 1);
  assert.equal(fromString[0].value, '123');
  assert.equal(fromString[0].masked, true, 'cvv is masked by default');
  assert.match(fromString[0].id, /^f_[a-z0-9]{8}$/);
  assert.equal(wf.normalizeFields([{ label: 'x', kind: 'weird' }])[0].kind, 'text');
  assert.equal(wf.normalizeFields(Array.from({ length: 30 }, (_, i) => ({ label: 'L' + i }))).length, wf.MAX_FIELDS);
});

test('makeField masks card number and cvv by default only', () => {
  assert.equal(wf.makeField('cardNumber', 'Card').masked, true);
  assert.equal(wf.makeField('cvv', 'CVV').masked, true);
  assert.equal(wf.makeField('account', 'Acc').masked, false);
  const ids = new Set(Array.from({ length: 200 }, () => wf.newFieldId()));
  assert.equal(ids.size, 200);
});

test('cleanFields trims, drops empty rows and validates like the server', () => {
  const f = (label, value) => ({ id: wf.newFieldId(), label, value, kind: 'text', masked: false, show: true, copy: true });
  const ok = wf.cleanFields([f(' Branch ', ' Siam '), f('', ''), f('PromptPay', '0812345678')]);
  assert.equal(ok.problem, null);
  assert.deepEqual(ok.fields.map((x) => [x.label, x.value]), [['Branch', 'Siam'], ['PromptPay', '0812345678']]);
  assert.deepEqual(wf.cleanFields([f('', 'value only')]).problem, { code: 'labelRequired', index: 0 });
  assert.deepEqual(wf.cleanFields([f('x'.repeat(41), 'v')]).problem, { code: 'labelTooLong', index: 0 });
  assert.deepEqual(wf.cleanFields([f('ok', 'v'.repeat(201))]).problem, { code: 'valueTooLong', index: 0 });
  assert.deepEqual(wf.cleanFields(Array.from({ length: 21 }, () => f('a', 'b'))).problem, { code: 'tooMany' });
  assert.equal(wf.cleanFields(Array.from({ length: 20 }, () => f('a'.repeat(40), '"'.repeat(200)))).problem.code, 'tooLong');
});

test('copy values: digits for card and account numbers, + kept on phones, text as is', () => {
  assert.equal(wf.copyValue({ kind: 'cardNumber', value: '4111 1111 1111 1111' }), '4111111111111111');
  assert.equal(wf.copyValue({ kind: 'account', value: '123-4-56789-0' }), '1234567890');
  assert.equal(wf.copyValue({ kind: 'account', value: '+66 81-234-5678' }), '+66812345678', 'PromptPay as +66 keeps the +');
  assert.equal(wf.copyValue({ kind: 'phone', value: '+66 81-234-5678' }), '+66812345678');
  assert.equal(wf.copyValue({ kind: 'phone', value: '081 234 5678' }), '0812345678');
  assert.equal(wf.copyValue({ kind: 'text', value: '=1+1' }), '=1+1');
  assert.equal(wf.copyValue({ kind: 'name', value: 'สมชาย ใจดี' }), 'สมชาย ใจดี');
  assert.equal(wf.copyValue({ kind: 'account', value: 'abc@bank' }), 'abc@bank', 'no digits: copied as typed');
});

test('card number grouping, Amex 4-6-5, and masking keeps the last four', () => {
  assert.equal(wf.groupCardNumber('4111111111111111'), '4111 1111 1111 1111');
  assert.equal(wf.groupCardNumber('378282246310005'), '3782 822463 10005');
  assert.equal(wf.groupCardNumber('4111111111111111', true), '4111 111111 11111 1', 'never drops a digit');
  assert.equal(wf.isAmex('5555', 'Amex'), true);
  assert.equal(wf.formatFieldInput('cardNumber', '4111-1111a1111'), '4111 1111 1111');
  assert.equal(wf.maskedText({ kind: 'cardNumber', value: '4111 1111 1111 1234' }), '•••• 1234');
  assert.equal(wf.maskedText({ kind: 'cvv', value: '123' }), wf.MASK);
  assert.equal(wf.maskedText({ kind: 'cardNumber', value: '12' }), wf.MASK);
});

test('Luhn and expiry are soft checks', () => {
  assert.equal(wf.luhnValid('4111 1111 1111 1111'), true);
  assert.equal(wf.luhnValid('4111 1111 1111 1112'), false);
  assert.equal(wf.luhnValid('123'), false);
  assert.equal(wf.formatExpiryInput('1230'), '12/30');
  assert.equal(wf.formatExpiryInput('1'), '1');
  assert.deepEqual(wf.parseExpiry('12/30'), { month: 12, year: 2030 });
  assert.equal(wf.parseExpiry('13/30'), null);
  const today = new Date(2026, 11, 12);
  assert.equal(wf.isExpired('11/26', today), true);
  assert.equal(wf.isExpired('12/26', today), false, 'valid through the end of its month');
  assert.equal(wf.isExpired('12/30', today), false);
  assert.equal(wf.isExpired('junk', today), false);
  assert.equal(wf.formatFieldInput('cvv', '12a345'), '1234');
});

test('keyboards: numeric for card bits, tel for account/phone, text otherwise', () => {
  assert.equal(wf.inputModeFor('cardNumber'), 'numeric');
  assert.equal(wf.inputModeFor('account'), 'tel');
  assert.equal(wf.inputModeFor('name'), 'text');
});

test('old-server detection only when fields were sent', () => {
  const field = wf.makeField('text', 'a', 'b');
  assert.equal(wf.serverDroppedFields([], { id: 'w' }), false);
  assert.equal(wf.serverDroppedFields([field], { id: 'w' }), true);
  assert.equal(wf.serverDroppedFields([field], { id: 'w', fields: [] }), false);
});

const LABELS = {
  cardNumber: 'Card number', nameOnCard: 'Name on card', expiry: 'Expiry (MM/YY)', cvv: 'CVV',
  network: 'Card network', bank: 'Issuing bank', phone: 'Customer service',
};

test('card template: all seven on a bare card, kinds already present skipped', () => {
  const all = wf.cardTemplateFields([], LABELS, { iconIsBank: false });
  assert.deepEqual(all.map((f) => f.kind), ['cardNumber', 'name', 'expiry', 'cvv', 'network', 'text', 'phone']);
  assert.equal(all.find((f) => f.kind === 'cardNumber').masked, true);
  assert.equal(all.find((f) => f.kind === 'cvv').masked, true);
  assert.equal(all.find((f) => f.kind === 'name').masked, false);
  assert.ok(all.every((f) => f.value === '' && f.show && f.copy));

  const existing = [wf.makeField('cardNumber', 'My card', '4111111111111111'), wf.makeField('text', 'issuing BANK ')];
  const rest = wf.cardTemplateFields(existing, LABELS, { iconIsBank: false });
  assert.deepEqual(rest.map((f) => f.kind), ['name', 'expiry', 'cvv', 'network', 'phone']);
});

test('card template: no issuing bank when the icon is a bank logo; respects the field limit', () => {
  assert.ok(!wf.cardTemplateFields([], LABELS, { iconIsBank: true }).some((f) => f.label === 'Issuing bank'));
  const eighteen = Array.from({ length: 18 }, (_, i) => wf.makeField('text', 'F' + i));
  assert.equal(wf.cardTemplateFields(eighteen, LABELS, { iconIsBank: false }).length, 2);
  const full = Array.from({ length: 20 }, (_, i) => wf.makeField('text', 'F' + i));
  assert.equal(wf.cardTemplateFields(full, LABELS, { iconIsBank: false }).length, 0);
});

test('card face: real last four, name and expiry only when shown; CVV never', () => {
  const number = { ...wf.makeField('cardNumber', 'Card', '4111 1111 1111 1234') };
  const name = { ...wf.makeField('name', 'Name', 'SOMCHAI J') };
  const expiry = { ...wf.makeField('expiry', 'Exp', '12/30'), show: false };
  const cvv = wf.makeField('cvv', 'CVV', '123');
  const face = wf.cardFaceFields([cvv, number, name, expiry]);
  assert.equal(face.number.id, number.id);
  assert.equal(face.name.value, 'SOMCHAI J');
  assert.equal(face.expiry, undefined, 'hidden expiry stays off the face');
  assert.deepEqual([...wf.cardFaceIds(face)].sort(), [number.id, name.id].sort());
  assert.ok(!wf.cardFaceIds(face).has(cvv.id), 'CVV stays in the rows');
  assert.equal(wf.maskedCardNumber(number.value), '•••• •••• •••• 1234');
  assert.equal(wf.maskedCardNumber('378282246310005'), '•••• •••••• •0005');
  assert.deepEqual(wf.cardFaceFields([wf.makeField('cardNumber', 'short', '1234')]).number, undefined);
  assert.deepEqual(wf.cardFaceFields(undefined), { number: undefined, name: undefined, expiry: undefined, network: undefined });
  assert.equal(wf.cardFaceFields([wf.makeField('network', 'Net', 'Amex')]).network, 'Amex');
});
