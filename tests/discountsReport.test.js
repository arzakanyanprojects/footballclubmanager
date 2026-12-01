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

test('the discounts report ends with the contract details from the student card', async () => {
  const { service, db } = makeService();
  const { studentId } = seed(service, { category: 'siblings', fee: 15000 });
  db.prepare(
    `UPDATE students SET birth_date = '2015-03-04', document_no = 'ԾՎ-123', parent_first_name = 'Արփինե', parent_last_name = 'Պետրոսյան',
       parent_phone = '094000000', parent_doc_no = 'AN0000001', parent_doc_issuer = '010', parent_doc_date = '2020-05-27', parent_ssn = '1234567890'
     WHERE id = ?`
  ).run(studentId);
  db.prepare(`INSERT INTO contracts (number, student_id, title, body, status, contract_date, start_date) VALUES ('old', ?, 'x', '', 'draft', '2026-01-01', '2026-01-01')`).run(studentId);
  db.prepare(`INSERT INTO contracts (number, student_id, title, body, status, contract_date, start_date, end_date) VALUES ('25', ?, 'x', '', 'signed', '2025-09-01', '2025-09-01', '2026-08-31')`).run(studentId);
  const [r] = ok(service.call('reports.sheet', { kind: 'discounts' }));
  assert.equal(r.contract_no, '25'); // the signed one, even though the draft is newer
  assert.equal(r.contract_end, '2026-08-31');
  assert.equal(r.document_no, 'ԾՎ-123');
  assert.equal(r.parent_doc_no, 'AN0000001');

  const { sheetOf } = await import('../electron/reportSheets.mjs');
  const sheet = sheetOf('discounts', [r], (k) => k);
  assert.equal(sheet.rows[0].parent_text, 'Արփինե Պետրոսյան');
  assert.equal(sheet.columns.at(-1).key, 'parent_address');
});
