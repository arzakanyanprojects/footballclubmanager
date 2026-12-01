// The ՀԴՄ month line as the payment windows build it (src/monthLine.mjs) and as the device gets it (hdm.receiptItem).
const test = require('node:test');
const assert = require('node:assert/strict');
const hdm = require('../electron/hdm');

const line = { code: '1.7.6', name: 'Ուսումնամարզական ծառայություն', unit: 'ամիս', adgCode: '85.51' };
const receipt = async (args) => {
  const { monthLine } = await import('../src/monthLine.mjs');
  const it = hdm.receiptItem(hdm.DEFAULTS, line, 1, { amount: args.paid, ...monthLine(args) });
  const gross = Math.round(it.price * it.qty * 100) / 100;
  const total = it.discountType === 1 ? Math.round(gross * (100 - it.discount)) / 100 : gross - (it.discount || 0);
  return { qty: it.qty, price: it.price, discount: it.discount || 0, type: it.discountType, total, code: it.adgCode };
};

test('joined late, paid 3000 of a 30000 month: 30000 × 0.100, no discount (owner, 2026-12-01)', async () => {
  const r = await receipt({ charged: 30000, fee: 30000, paid: 3000, groupFee: 30000 });
  assert.deepEqual([r.qty, r.price, r.discount, r.total, r.code], [0.1, 30000, 0, 3000, '85.51']);
});

test('every tenth of 30000 and 35000 is fee × share with no discount', async () => {
  for (const fee of [30000, 35000])
    for (let k = 1; k <= 10; k++) {
      const r = await receipt({ charged: fee, fee, paid: (fee * k) / 10, groupFee: fee });
      assert.equal(r.qty, k / 10);
      assert.equal(r.discount, 0);
      assert.equal(r.total, (fee * k) / 10);
    }
});

test('a 50% category: the share of its own fee, the discount after it', async () => {
  const r = await receipt({ charged: 15000, fee: 15000, paid: 7500, groupFee: 30000, holiday: true });
  assert.deepEqual([r.qty, r.price, r.discount, r.type, r.total, r.code], [0.5, 30000, 50, 1, 7500, '85.60']);
  const whole = await receipt({ charged: 15000, fee: 15000, paid: 15000, groupFee: 30000 });
  assert.deepEqual([whole.qty, whole.discount, whole.total], [1, 50, 15000]);
});
