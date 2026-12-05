// Staff side of the parents' bot: list of linked chats, unlink, permissions, locale keys.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');
const { BUTTONS } = require('../electron/parentBotText');

const NOW = new Date('2026-12-05T10:00:00Z');
let uid = 0;
const msg = (chatId, text) => ({ update_id: ++uid, message: { chat: { id: chatId, type: 'private' }, from: { id: chatId }, text } });
const share = (chatId, phone) => ({ update_id: ++uid, message: { chat: { id: chatId, type: 'private' }, from: { id: chatId }, contact: { phone_number: phone, user_id: chatId } } });

function setup() {
  const { service, db } = makeService();
  const { regular } = seed(service);
  db.prepare('DELETE FROM students').run();
  const id = ok(service.call('students.save', { first_name: 'Արա', last_name: 'Տեստյան', group_id: regular, monthly_fee: 30000, status: 'active', join_date: '2026-01-01' })).id;
  db.prepare('UPDATE students SET parent_phone = ?, contract_no = ? WHERE id = ?').run('091 23 45 67', '26-08-15', id);
  return { service, db, id };
}

function clerk(service, perms) {
  ok(service.call('users.save', { username: 'admin', password: 'admin1', perms: [] }));
  const boss = ok(service.call('auth.login', { username: 'admin', password: 'admin1' })).token;
  ok(service.call('users.save', { username: 'clerk', password: 'clerk1', perms }, { token: boss }));
  return ok(service.call('auth.login', { username: 'clerk', password: 'clerk1' })).token;
}

test('links lists a linked chat with the full name and how it was linked', () => {
  const { service, id } = setup();
  service.parentBot.handle(share(1, '+37491234567'), NOW);
  service.parentBot.handle(msg(1, BUTTONS.hy.yes), NOW);
  const rows = ok(service.call('parentBot.links'));
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0].chat_id, rows[0].student_id, rows[0].first_name, rows[0].last_name, rows[0].linked_by],
    ['1', id, 'Արա', 'Տեստյան', 'phone']
  );
  assert.equal('phone' in rows[0], false); // staff list never carries the parent's number
  assert.ok(rows[0].created_at);
});

test('unlink removes the chat, resets its state and the next press is the welcome', () => {
  const { service, db } = setup();
  service.parentBot.handle(share(1, '+37491234567'), NOW);
  service.parentBot.handle(msg(1, BUTTONS.hy.yes), NOW);
  service.parentBot.handle(msg(1, BUTTONS.hy.debts), NOW);
  assert.equal(ok(service.call('parentBot.unlink', { chatId: '1' })), true);
  assert.equal(ok(service.call('parentBot.links')).length, 0);
  const st = db.prepare('SELECT awaiting FROM parent_bot_state WHERE chat_id = ?').get('1');
  assert.equal(st.awaiting, null);
  assert.equal(service.parentBot.handle(msg(1, BUTTONS.hy.debts), NOW).replies[0].keyboard, 'link');
  const log = ok(service.call('activity.list', { limit: 20 })).rows.find((r) => r.action === 'parentBot.unlink');
  assert.match(log.details, /Արա Տեստյան/);
});

test('unlink of an unknown chat is harmless', () => {
  const { service } = setup();
  assert.equal(ok(service.call('parentBot.unlink', { chatId: '999' })), true);
});

test('both methods need settings.notify', () => {
  const { service } = setup();
  const token = clerk(service, ['students.view']);
  assert.equal(service.call('parentBot.links', {}, { token }).error, 'FORBIDDEN');
  assert.equal(service.call('parentBot.unlink', { chatId: '1' }, { token }).error, 'FORBIDDEN');
  const allowed = clerk2(service);
  assert.equal(service.call('parentBot.links', {}, { token: allowed }).ok, true);
});

function clerk2(service) {
  const boss = ok(service.call('auth.login', { username: 'admin', password: 'admin1' })).token;
  ok(service.call('users.save', { username: 'notif', password: 'notif1', perms: ['settings.notify'] }, { token: boss }));
  return ok(service.call('auth.login', { username: 'notif', password: 'notif1' })).token;
}

const KEYS = [
  'title', 'text', 'step1', 'step2', 'step3', 'token', 'check', 'checked',
  'status.running', 'status.conflict', 'status.badToken', 'status.offline', 'status.off',
  'howToPay', 'howToPayHint', 'reminder16', 'links', 'sameToken', 'noLinks', 'unlink', 'unlinkConfirm', 'unlinked',
];

test('every notify.pb.* key exists in hy and en', async () => {
  const { dictionaries } = await import('../electron/locales.mjs');
  for (const lang of ['hy', 'en']) {
    for (const k of KEYS) assert.ok(String(dictionaries[lang][`notify.pb.${k}`] || '').trim(), `${lang} notify.pb.${k}`);
  }
  assert.ok(dictionaries.hy['activity.parentBot.unlink'] && dictionaries.en['activity.parentBot.unlink']);
});
