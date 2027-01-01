import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The search runs in the browser; load the same plain script here.
const ctx: any = { window: {} };
vm.runInNewContext(readFileSync(new URL('../../services/receipt-search.js', import.meta.url), 'utf8'), ctx);
const S = ctx.window.ReceiptSearch;

const rows = [
  { id: 'apple', vendor_name: 'Apple Distribution International Ltd.', invoice_number: '762237224613', date: '2026-12-21T00:00:00.000Z', total: 1190, total_thb: 1190, category: 'Software' },
  { id: 'ptt', vendor_name: 'บริษัท ปตท.น้ำมันและการค้าปลีก จำกัด (มหาชน)', vendor_taxid: '0107561000013', invoice_number: '1101411S202612210002', date: '2026-12-21', total: '1200.00', total_thb: 1200, category: 'Transport', notes: 'Pickup fuel' },
  { id: 'github', vendor_name: 'GitHub, Inc.', invoice_number: 'INV173237647', date: '2026-11-19', total: 48, currency: 'USD', total_thb: 1687.56, category: 'Software', attachments: [{ filename: 'card-slip.pdf' }] },
  { id: 'undated', vendor_name: 'Shop', date: null, total: 5, category: '' },
];
const find = (s: object) => [...S.filter(rows, { ...S.empty(), ...s })].map((e: any) => e.id).join(',');

test('receipt search: text', () => {
  assert.equal(find({}), 'apple,ptt,github,undated');
  assert.equal(find({ q: '  GITHUB ' }), 'github');
  assert.equal(find({ q: 'inv1732' }), 'github');
  assert.equal(find({ q: 'pickup' }), 'ptt');
  assert.equal(find({ q: 'card-slip' }), 'github');
  assert.equal(find({ q: 'apple software' }), 'apple'); // every word must match
  assert.equal(find({ q: 'apple transport' }), '');
});

test('receipt search: Thai text in either encoding, tax ID as printed', () => {
  assert.equal(find({ q: 'น้ำมัน' }), 'ptt');
  assert.equal(find({ q: 'น้ำมัน'.normalize('NFKC') }), 'ptt');
  assert.equal(find({ q: '0-1075-61000-01-3' }), 'ptt');
});

test('receipt search: amounts and dates', () => {
  assert.equal(find({ q: '1,190' }), 'apple');
  assert.equal(find({ q: '฿1,200.00' }), 'ptt');
  assert.equal(find({ q: '1687.56' }), 'github'); // THB value of a foreign receipt
  assert.equal(find({ q: '48.00' }), 'github');
  assert.equal(find({ q: '190' }), '');
  assert.equal(find({ q: '21/12/2026' }), 'apple,ptt');
  assert.equal(find({ q: 'nov 2026' }), 'github');
});

test('receipt search: category and date range', () => {
  assert.equal(find({ category: 'Software' }), 'apple,github');
  assert.equal(find({ from: '2026-11-19', to: '2026-12-20' }), 'github');
  assert.equal(find({ from: '2026-12-21' }), 'apple,ptt'); // inclusive; undated records drop out
  assert.equal(find({ category: 'Software', from: '2026-12-01', q: '1190' }), 'apple');
  assert.equal(S.isActive(S.empty()), false);
  assert.equal(S.isActive({ ...S.empty(), q: '  ' }), false);
  assert.equal(S.isActive({ ...S.empty(), to: '2026-12-31' }), true);
});
