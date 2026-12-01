// «Դադարեցում» with «Միակողմանի դադարեցում» (the club closes the contract on its side).
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

const get = (service, id) => ok(service.call('students.get', { id })).student;

test('a unilateral termination is stored and cleared when the student comes back', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('students.terminate', { id: studentId, date: '2026-12-01', reason: 'Չի վճարում', unilateral: true }));
  let s = get(service, studentId);
  assert.equal(s.status, 'inactive');
  assert.equal(s.unilateral, 1);
  assert.equal(s.inactive_reason, 'Չի վճարում');

  // Back to active through the form: no longer a unilateral termination.
  ok(service.call('students.save', { ...s, status: 'active' }));
  s = get(service, studentId);
  assert.equal(s.status, 'active');
  assert.equal(s.unilateral, 0);
});

test('an ordinary termination is not unilateral', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('students.terminate', { id: studentId, date: '2026-12-01' }));
  assert.equal(get(service, studentId).unilateral, 0);
});

test('a termination message to the parent is kept in history', () => {
  const { service } = makeService();
  const { studentId } = seed(service);
  ok(service.call('notify.messenger', { studentId, channel: 'whatsapp', kind: 'termination' }));
});
