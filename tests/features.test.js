// Settings → Features: the timetable (Դասացուցակ) switched off for the whole club, its data kept.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

const slot = (groupId) => ({ groupId, weekday: 1, start: '17:00', end: '18:30', pitch: 'Դաշտ 1', note: '' });

test('the timetable is on by default', () => {
  const { service } = makeService();
  const { regular } = seed(service);
  assert.equal(ok(service.call('settings.get')).feature_schedule, undefined);
  ok(service.call('schedule.saveBase', slot(regular)));
});

test('switched off: its methods are refused, its data is kept and comes back', () => {
  const { service } = makeService();
  const { regular, studentId } = seed(service);
  ok(service.call('schedule.saveBase', slot(regular)));
  assert.equal(ok(service.call('students.get', { id: studentId })).training.length, 1);

  ok(service.call('features.set', { id: 'schedule', on: false }));
  assert.equal(ok(service.call('settings.get')).feature_schedule, '0');
  assert.equal(service.call('schedule.get', { dates: ['2026-12-07'] }).error, 'FEATURE_OFF');
  assert.equal(service.call('schedule.saveBase', slot(regular)).error, 'FEATURE_OFF');
  assert.deepEqual(ok(service.call('students.get', { id: studentId })).training, []);

  ok(service.call('features.set', { id: 'schedule', on: true }));
  const back = ok(service.call('schedule.get', { dates: ['2026-12-07'] }));
  assert.equal(back.base.length, 1);
  assert.equal(back.base[0].start, '17:00');
});

test('switched off: the timetable actions leave the activity log until it is back on', () => {
  const { service } = makeService();
  const { regular } = seed(service);
  ok(service.call('schedule.saveBase', slot(regular)));
  const actions = () => ok(service.call('activity.list', { limit: 100 })).rows.map((r) => r.action);
  const feed = () => ok(service.call('dashboard.summary')).activity.map((r) => r.action);
  assert.ok(actions().includes('schedule.base'));
  assert.ok(feed().includes('schedule.base'));
  ok(service.call('features.set', { id: 'schedule', on: false }));
  assert.ok(!actions().includes('schedule.base'));
  assert.ok(!feed().includes('schedule.base'));
  assert.ok(actions().includes('feature.off'));
  ok(service.call('features.set', { id: 'schedule', on: true }));
  assert.ok(actions().includes('schedule.base'));
  assert.ok(feed().includes('schedule.base'));
});

test('only an admin may switch a feature; an unknown one is refused', () => {
  const { service } = makeService();
  ok(service.call('users.save', { username: 'admin', password: 'admin1', perms: [] }));
  const admin = ok(service.call('auth.login', { username: 'admin', password: 'admin1' })).token;
  ok(service.call('users.save', { username: 'boss', password: 'boss12', perms: ['settings.club', 'schedule.view'] }, { token: admin }));
  const boss = ok(service.call('auth.login', { username: 'boss', password: 'boss12' })).token;
  assert.equal(service.call('features.set', { id: 'schedule', on: false }, { token: boss }).error, 'FORBIDDEN');
  // settings.update can't switch it either (not one of the club settings it saves).
  ok(service.call('settings.update', { feature_schedule: '0' }, { token: boss }));
  assert.notEqual(ok(service.call('settings.get')).feature_schedule, '0');
  assert.equal(service.call('features.set', { id: 'nope', on: false }, { token: admin }).error, 'NOT_FOUND');
  ok(service.call('features.set', { id: 'schedule', on: false }, { token: admin }));
  assert.equal(service.call('schedule.get', { dates: [] }, { token: boss }).error, 'FEATURE_OFF');
});
