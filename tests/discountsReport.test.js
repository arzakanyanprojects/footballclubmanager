// Reports → «Զեղչեր և արտոնություններ» Excel: each student's payments in the period.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

test('the discounts report lists the payments in the period with their day and method', async () => {
  const { service, db } = makeService();
  const { studentId } = seed(service, { category: 'siblings', fee: 15000 });
  const ins = db.prepare(
    `INSERT INTO charges (student_id, kind, period, amount, status, paid_at, method, due_date) VALUES (?, 'monthly', ?, ?, 'paid', ?, ?, ?)`
  );
  ins.run(studentId, '2026-10', 15000, '2026-10-10', 'card', '2026-10-15');
  ins.run(studentId, '2026-11', 15000, '2026-11-12', 'easypay', '2026-11-15');
  const rows = ok(service.call('reports.sheet', { kind: 'discounts', from: '2026-11-01', to: '2026-11-30' }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].paid_total, 30000);
  assert.equal(rows[0].paid_in_range, 15000);
  assert.equal(rows[0].payments.length, 1);
  assert.equal(rows[0].payments[0].method, 'easypay');

  const { sheetOf } = await import('../electron/reportSheets.mjs');
  const sheet = sheetOf('discounts', rows, (k) => k);
  assert.match(sheet.rows[0].payments_text, /^12\/11\/2026 · 15,000 · method\.easypay · /);
});
