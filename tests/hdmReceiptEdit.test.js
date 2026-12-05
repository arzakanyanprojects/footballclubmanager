// Payment edit: the ՀԴՄ receipt number typed by hand (a receipt printed from ՀԾ, or a corrected number).
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

function paidCharge(service, studentId) {
  const id = ok(service.call('charges.create', { studentId, kind: 'other', amount: 30000, description: 'x', paid: true, method: 'card' })).id;
  return ok(service.call('charges.list', { studentId })).find((c) => c.id === id);
}
const reload = (service, c) => ok(service.call('charges.list', { studentId: c.student_id })).find((x) => x.id === c.id);

test('a receipt printed by FC Manager (register / fiscal number) can\'t be changed or emptied here', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  let c = paidCharge(service, studentId);
  ok(service.call('charges.setReceipt', { ids: [c.id], receipt: '1211', crn: '52469372', fiscal: '777', line: { code: '1.7.6', name: 'x', unit: 'ամիս' } }));
  c = reload(service, c);
  assert.equal(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, hdmReceipt: '1215' }).error, 'HDM_RECEIPT_PRINTED');
  assert.equal(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, hdmReceipt: '' }).error, 'HDM_RECEIPT_PRINTED');
  const after = reload(service, c);
  assert.equal(after.hdm_receipt, '1211');
  assert.equal(after.hdm_crn, '52469372');
  // Saving other fields (the same number sent back) still works.
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, note: 'n', hdmReceipt: '1211' }));
});

test('a receipt number typed on a paid payment is saved (on the payment\'s day), and shows in the history', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  const c = paidCharge(service, studentId);
  assert.equal(c.hdm_receipt ?? null, null);
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, hdmReceipt: ' 00012345 ' }));
  const after = reload(service, c);
  assert.equal(after.hdm_receipt, '00012345');
  assert.equal(after.hdm_at ?? null, null); // reports use the payment's day
  assert.equal(after.amount, 30000);
});

test('emptying the number clears the receipt; leaving it out changes nothing', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  let c = paidCharge(service, studentId);
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, hdmReceipt: '77' }));
  c = reload(service, c);
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, note: 'n' }));
  c = reload(service, c);
  assert.equal(c.hdm_receipt, '77');
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, hdmReceipt: '' }));
  c = reload(service, c);
  assert.equal(c.hdm_receipt ?? null, null);
  assert.equal(c.hdm_at ?? null, null);
});

test('an unpaid fee gets no receipt number', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  const id = ok(service.call('charges.create', { studentId, kind: 'other', amount: 5000, description: 'y' })).id;
  const c = ok(service.call('charges.list', { studentId })).find((x) => x.id === id);
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, hdmReceipt: '55' }));
  assert.equal(reload(service, c).hdm_receipt ?? null, null);
});

test('changing the number needs payments.take or payments.hdm besides payments.edit', () => {
  const { service } = makeService();
  const { studentId } = seed(service); // before the first account: no sign-in needed yet
  const c = paidCharge(service, studentId);
  ok(service.call('users.save', { username: 'admin', password: 'admin1', perms: [] }));
  const admin = ok(service.call('auth.login', { username: 'admin', password: 'admin1' })).token;
  const reload = (service, c) => ok(service.call('charges.list', { studentId: c.student_id }, { token: admin })).find((x) => x.id === c.id);
  ok(service.call('users.save', { username: 'ed', password: 'edit12', perms: ['payments.view', 'payments.edit', 'payments.past'] }, { token: admin }));
  ok(service.call('users.save', { username: 'hd', password: 'hdm123', perms: ['payments.view', 'payments.edit', 'payments.past', 'payments.hdm'] }, { token: admin }));
  const ed = ok(service.call('auth.login', { username: 'ed', password: 'edit12' })).token;
  const hd = ok(service.call('auth.login', { username: 'hd', password: 'hdm123' })).token;
  assert.equal(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, hdmReceipt: '9' }, { token: ed }).error, 'FORBIDDEN');
  ok(service.call('charges.update', { id: c.id, version: c.version, amount: c.amount, note: 'ok' }, { token: ed }));
  const c2 = reload(service, c);
  ok(service.call('charges.update', { id: c2.id, version: c2.version, amount: c2.amount, hdmReceipt: '9' }, { token: hd }));
  assert.equal(reload(service, c).hdm_receipt, '9');
});
