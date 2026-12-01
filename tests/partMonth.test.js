// Part-of-month payments: the club's closure (holidays in the settings) or a part chosen by hand. The month is paid
// in full for its open part, and the ՀԴՄ receipt prints the monthly fee × the part (30000.00 × 0.500) under 85.60.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed, columns } = require('./helpers');
const hdm = require('../electron/hdm');

const line = { name: 'Ուսումնամարզական ծառայություն', code: '1.7.6', unit: 'ամիս' };
const item = (i, settings = hdm.DEFAULTS) => hdm.receiptItem(settings, line, 1, i);
const monthly = (service, studentId, period) =>
  ok(service.call('charges.list', { studentId, kind: 'monthly' })).find((c) => c.period === period);

test('a whole month prints as before: quantity 1, code 85.51', () => {
  const it = item({ amount: 30000 });
  assert.equal(it.qty, 1);
  assert.equal(it.price, 30000);
  assert.equal(it.adgCode, '85.51');
  assert.equal(it.discount, undefined);
});

test('half of a holiday month prints as the monthly fee × 0.500 under 85.60, no discount', () => {
  const it = item({ amount: 15000, part: 0.5, monthPrice: 30000, holiday: true });
  assert.equal(it.qty, 0.5);
  assert.equal(it.price, 30000);
  assert.equal(it.adgCode, '85.60');
  assert.equal(it.discount, undefined);
  assert.equal(it.productCode, '1.7.6');
});

test('half of a month that is not a holiday month (joining late, chosen by hand) stays on 85.51', () => {
  const it = item({ amount: 15000, part: 0.5, monthPrice: 30000 });
  assert.equal(it.qty, 0.5);
  assert.equal(it.price, 30000);
  assert.equal(it.adgCode, '85.51');
});

test('half a holiday month with a 50% discount: 30000 × 0.500, discount 50%, 85.60', () => {
  const it = item({ amount: 7500, part: 0.5, monthPrice: 30000, fullPrice: 15000, holiday: true });
  assert.equal(it.qty, 0.5);
  assert.equal(it.price, 30000);
  assert.equal(it.discount, 50);
  assert.equal(it.discountType, 1);
  assert.equal(it.adgCode, '85.60');
});

test('the holiday code can be changed in the ՀԴՄ settings', () => {
  assert.equal(item({ amount: 15000, part: 0.5, monthPrice: 30000, holiday: true }, { ...hdm.DEFAULTS, partAdgCode: '85.59' }).adgCode, '85.59');
});

test('a whole holiday month (paid in full) is a normal line', () => {
  const it = item({ amount: 30000, holiday: true });
  assert.equal(it.qty, 1);
  assert.equal(it.adgCode, '85.51');
});

// What the line comes to on the ՀԴՄ: price × quantity, less the discount (per unit %, or the amount off).
const finalOf = (it) => {
  const gross = Math.round(it.price * it.qty * 100) / 100;
  if (it.discountType === 1) return Math.ceil(Math.round((gross - (gross * it.discount) / 100) * 1000) / 10) / 100;
  if (it.discountType === 4) return Math.round((gross - it.discount) * 100) / 100;
  return gross;
};

test('an odd amount over the share: quantity rounded up, the rest as an amount discount, total exact', () => {
  const it = item({ amount: 15001, part: 0.5, monthPrice: 30000 });
  assert.equal(it.price, 30000);
  assert.equal(it.qty, 0.501);
  assert.equal(it.discountType, 4);
  assert.equal(finalOf(it), 15001);
});

// The club's rule (2026-12): a month's fee is always the monthly fee × the share, then the discount.
test('a regular month: 30000.00 × 1.000, code 85.51', () => {
  const it = item({ amount: 30000, part: 1, monthPrice: 30000 });
  assert.deepEqual([it.price, it.qty, it.discount, it.adgCode], [30000, 1, undefined, '85.51']);
});

test('a regular month with a 50% discount: 35000.00 × 1.000, Զեղչ 50.00 %, 17500', () => {
  const it = item({ amount: 17500, part: 1, monthPrice: 35000 });
  assert.deepEqual([it.price, it.qty, it.discount, it.discountType, it.adgCode], [35000, 1, 50, 1, '85.51']);
  assert.equal(finalOf(it), 17500);
});

test('an absence application (1–15 Nov, not a holiday month): 30000.00 × 0.500, code 85.51', () => {
  const it = item({ amount: 15000, part: 0.5, monthPrice: 30000 });
  assert.deepEqual([it.price, it.qty, it.discount, it.adgCode], [30000, 0.5, undefined, '85.51']);
});

test('a contract from 22 Nov, 2 trainings: 30000.00 × 0.200 = 6000', () => {
  const it = item({ amount: 6000, part: 6000 / 30000, monthPrice: 30000 });
  assert.deepEqual([it.price, it.qty, it.discount], [30000, 0.2, undefined]);
});

test('a share that is not a clean ratio (7000 / 30000): × 0.234, 20 dram as the discount, total exactly 7000', () => {
  const it = item({ amount: 7000, part: 7000 / 30000, monthPrice: 30000 });
  assert.equal(it.qty, 0.234);
  assert.equal(it.discountType, 4);
  assert.equal(it.discount, 20);
  assert.equal(finalOf(it), 7000);
});

test('a whole holiday month paid in full stays 85.51; less than a whole one is 85.60', () => {
  assert.equal(item({ amount: 30000, part: 1, monthPrice: 30000, holiday: true }).adgCode, '85.51');
  assert.equal(item({ amount: 15000, part: 0.5, monthPrice: 30000, holiday: true }).adgCode, '85.60');
});

test('products and other payments keep their own line', () => {
  const it = item({ amount: 5000 });
  assert.deepEqual([it.price, it.qty], [5000, 1]);
});

test('part 1, 0 or a missing monthly fee is a whole-month line', () => {
  for (const i of [{ amount: 30000, part: 1, monthPrice: 30000 }, { amount: 30000, part: 0, monthPrice: 30000 }, { amount: 15000, part: 0.5 }]) {
    const it = item(i);
    assert.equal(it.qty, 1);
    assert.equal(it.adgCode, '85.51');
  }
});

test('the charges table gets month_part', () => {
  const { db } = makeService();
  assert.ok(columns(db, 'charges').includes('month_part'));
});

test('December by the default holidays (15.12 – 15.01): 15 000, paid, month_part 0.5', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  const r = ok(service.call('charges.payMonths', { studentId, periods: ['2026-12'], amount: 30000, method: 'card' }));
  assert.equal(r.total, 15000);
  const c = monthly(service, studentId, '2026-12');
  assert.equal(c.status, 'paid');
  assert.equal(c.amount, 15000);
  assert.equal(c.month_part, 0.5);
  // The month is paid: nothing is owed for December.
  assert.ok(!ok(service.call('charges.list', { studentId, kind: 'monthly' })).some((x) => x.period === '2026-12' && x.status === 'unpaid'));
});

test('a whole month (no holidays) keeps month_part empty', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('charges.payMonths', { studentId, periods: ['2026-11'], amount: 30000, method: 'card' }));
  const c = monthly(service, studentId, '2026-11');
  assert.equal(c.amount, 30000);
  assert.equal(c.month_part, null);
});

test('a part chosen by hand: half of November → 15 000 paid, month_part 0.5', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  const r = ok(service.call('charges.payMonths', { studentId, periods: ['2026-11'], amount: 30000, method: 'card', part: 0.5 }));
  assert.equal(r.total, 15000);
  const c = monthly(service, studentId, '2026-11');
  assert.equal(c.status, 'paid');
  assert.equal(c.amount, 15000);
  assert.equal(c.month_part, 0.5);
});

test('"whole month" chosen by hand over a holiday month: the full fee, no part', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('charges.payMonths', { studentId, periods: ['2026-12'], amount: 30000, method: 'card', part: 1 }));
  const c = monthly(service, studentId, '2026-12');
  assert.equal(c.amount, 30000);
  assert.equal(c.month_part, null);
});

test('follows the holidays in Settings: with none, December is a whole month', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('settings.update', { holidays: JSON.stringify([]) }));
  ok(service.call('charges.payMonths', { studentId, periods: ['2026-12'], amount: 30000, method: 'card' }));
  const c = monthly(service, studentId, '2026-12');
  assert.equal(c.amount, 30000);
  assert.equal(c.month_part, null);
});

test('a part chosen by hand needs «payments.waive» (it takes less than the fee)', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('users.save', { username: 'admin', password: 'admin1', perms: [] }));
  const admin = ok(service.call('auth.login', { username: 'admin', password: 'admin1' })).token;
  ok(service.call('users.save', { username: 'cash', password: 'cash11', perms: ['payments.view', 'payments.take'] }, { token: admin }));
  const token = ok(service.call('auth.login', { username: 'cash', password: 'cash11' })).token;
  const pay = (period, part) => service.call('charges.payMonths', { studentId, periods: [period], amount: 30000, method: 'card', part }, { token });
  assert.equal(pay('2026-11', 0.5).error, 'FORBIDDEN');
  // By the holidays (no part chosen) is still allowed: December comes to 15 000 by itself.
  assert.equal(ok(pay('2026-12', null)).total, 15000);
});

test('un-paying or changing the amount clears month_part (a later full payment must not print × 0.500)', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('charges.payMonths', { studentId, periods: ['2026-12'], amount: 30000, method: 'card' }));
  let c = monthly(service, studentId, '2026-12');
  ok(service.call('charges.markUnpaid', { id: c.id }));
  assert.equal(monthly(service, studentId, '2026-12').month_part ?? null, null);
  ok(service.call('charges.payMonths', { studentId, periods: ['2026-12'], amount: 30000, method: 'card' }));
  c = monthly(service, studentId, '2026-12');
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: 30000 }));
  assert.equal(monthly(service, studentId, '2026-12').month_part ?? null, null);
});

test('ՀԴՄ receipt numbers (ԿՀ) go to the report Excel with leading zeros, as text', async () => {
  const { khNo } = await import('../electron/reportSheets.mjs');
  assert.equal(khNo('1211'), '00001211');
  assert.equal(khNo(1211), '00001211');
  assert.equal(khNo('T-000012'), 'T-000012');
  assert.equal(khNo(null), '');
});

test('an overpayment (more than the monthly fee) is a plain line of what was paid, never a share above 1', () => {
  for (const amount of [35000, 60000]) {
    const it = item({ amount, part: 1, monthPrice: 30000 });
    assert.equal(it.qty, 1);
    assert.equal(Math.round(it.price * it.qty * 100) / 100 - (it.discountType === 4 ? it.discount : 0), amount);
  }
});
