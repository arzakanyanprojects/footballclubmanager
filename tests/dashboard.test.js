// Dashboard «Ակտիվ սաներ» card: joined and stopped this month.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const period = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15);
const prevDay = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}-15`;

test('the active students card counts the students terminated this month', () => {
  const { service } = makeService();
  const { regular, studentId } = seed(service);
  const add = (name) =>
    ok(service.call('students.save', { first_name: name, last_name: 'Թեստ', group_id: regular, monthly_fee: 30000, status: 'active', join_date: '2026-01-01' })).id;
  const b = add('Բաբկեն');
  const c = add('Գագիկ');
  add('Դավիթ');

  assert.equal(ok(service.call('dashboard.summary')).leftThisMonth, 0);

  ok(service.call('students.terminate', { id: studentId, date: `${period}-01`, reason: 'տեղափոխվել է' }));
  ok(service.call('students.terminate', { id: b, date: `${period}-02`, unilateral: true }));
  ok(service.call('students.terminate', { id: c, date: prevDay })); // last month: not counted

  const d = ok(service.call('dashboard.summary'));
  assert.equal(d.leftThisMonth, 2);
  assert.equal(d.leftUnilateralThisMonth, 1);
  assert.equal(d.activeStudents, 1);
});
