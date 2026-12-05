const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');
const { T, BUTTONS } = require('../electron/parentBotText');

const NOTIFY_ON = { telegram: { enabled: true, token: 't', chats: [{ id: 555, name: 'Staff', on: true }] } };
const NOW = new Date('2026-12-05T10:00:00Z');
const minutes = (n) => new Date(NOW.getTime() + n * 60000);
const CLUB = T('hy', 'contactClub', { phone: '' });

let uid = 0;
const msg = (chatId, { text, contact, type = 'private' } = {}, updateId = ++uid, from = chatId) => ({
  update_id: updateId,
  message: { chat: { id: chatId, type }, from: { id: from }, ...(text != null ? { text } : {}), ...(contact ? { contact } : {}) },
});
const share = (chatId, phone, userId = chatId) => msg(chatId, { contact: { phone_number: phone, user_id: userId } });

function setup(notify = {}) {
  const { service, db } = makeService(notify);
  const { regular } = seed(service);
  db.prepare('DELETE FROM students').run(); // the seeded student is not wanted here
  const add = (first, f = {}) => {
    const id = ok(
      service.call('students.save', { first_name: first, last_name: 'Տեստյան', group_id: regular, monthly_fee: 30000, status: 'active', join_date: '2026-01-01', birth_date: f.birth_date || null })
    ).id;
    db.prepare('UPDATE students SET parent_phone = ?, contract_no = ? WHERE id = ?').run(f.phone || null, f.contract || null, id);
    return id;
  };
  const say = (chatId, text, now = NOW) => service.parentBot.handle(msg(chatId, { text }), now);
  const press = (chatId, label, now = NOW) => say(chatId, label, now);
  const handle = (u, now = NOW) => service.parentBot.handle(u, now);
  return { service, db, add, say, press, handle };
}
const rows = (db) => db.prepare('SELECT * FROM parent_chats ORDER BY chat_id').all();
const alerts = (db) => db.prepare(`SELECT * FROM outbox WHERE kind = 'parent-bot'`).all();
const stored = (db) => db.prepare(`SELECT value FROM settings WHERE key = 'parent_bot_update_id'`).get();

test('phone links the matching child', () => {
  const { db, add, handle } = setup();
  const id = add('Արա', { phone: '091 23 45 67' });
  const { replies } = handle(share(1, '+37491234567'));
  assert.deepEqual(rows(db).map((r) => [r.chat_id, r.student_id, r.linked_by]), [['1', id, 'phone']]);
  assert.equal(replies[0].keyboard, 'main');
  assert.equal(replies[0].chatId, '1');
});

test("someone else's contact is refused", () => {
  const { db, add, handle } = setup();
  add('Արա', { phone: '091 23 45 67' });
  const { replies } = handle(share(1, '+37491234567', 999));
  assert.equal(rows(db).length, 0);
  assert.equal(replies[0].text, CLUB);
});

test('unknown phone: contact the club', () => {
  const { db, add, handle } = setup();
  add('Արա', { phone: '091 23 45 67' });
  assert.equal(handle(share(1, '+37499000000')).replies[0].text, CLUB);
  assert.equal(rows(db).length, 0);
});

test('club phone is appended to the contact-the-club answer', () => {
  const { db, handle } = setup();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('club_phone', '010 111 222')`).run();
  assert.match(handle(share(1, '+37499000000')).replies[0].text, /010 111 222$/);
});

test('welcome for /start and unknown text', () => {
  const { say } = setup();
  assert.equal(say(1, '/start').replies[0].keyboard, 'link');
  assert.equal(say(1, 'hello').replies[0].keyboard, 'link');
});

test('non-private chats and non-messages are ignored', () => {
  const { db, handle } = setup();
  assert.deepEqual(handle(msg(1, { text: '/start', type: 'group' })).replies, []);
  assert.deepEqual(handle({ update_id: 500, edited_message: {} }).replies, []);
  assert.equal(stored(db).value, '500');
});

test('phone shared by siblings links the lowest id and greets the whole set', () => {
  const { service, db, add, handle } = setup();
  const a = add('Արա', { phone: '091 23 45 67' });
  const b = add('Անի', { phone: '091 23 45 67' });
  ok(service.call('students.link', { id: a, otherId: b, relation: 'sibling' }));
  const { replies } = handle(share(1, '091234567'));
  assert.equal(rows(db).length, 1);
  assert.equal(rows(db)[0].student_id, a);
  assert.match(replies[0].text, /Արա/);
  assert.match(replies[0].text, /Անի/);
});

test('pick only from offered candidates', () => {
  const { db, add, say, handle } = setup();
  add('Արամ', { phone: '091 23 45 67' });
  const anna = add('Աննա', { phone: '091 23 45 67' });
  add('Գոռ', { phone: '099 00 00 00' });
  const first = handle(share(1, '091234567')).replies[0];
  assert.deepEqual(first.keyboard, { pick: ['Արամ', 'Աննա'] });
  assert.equal(first.text, T('hy', 'pick'));
  const again = say(1, 'Գոռ').replies[0];
  assert.equal(rows(db).length, 0);
  assert.deepEqual(again.keyboard, { pick: ['Արամ', 'Աննա'] });
  const done = say(1, 'Աննա').replies[0];
  assert.equal(done.keyboard, 'main');
  assert.deepEqual(rows(db).map((r) => [r.student_id, r.linked_by]), [[anna, 'phone']]);
});

test('same first names get the birth year', () => {
  const { add, handle } = setup();
  add('Արամ', { phone: '091 23 45 67', birth_date: '2014-03-01' });
  add('Արամ', { phone: '091 23 45 67', birth_date: '2016-03-01' });
  assert.deepEqual(handle(share(1, '091234567')).replies[0].keyboard, { pick: ['Արամ (2014)', 'Արամ (2016)'] });
});

test('contract links once', () => {
  const { db, add, say, press } = setup(NOTIFY_ON);
  const id = add('Արա', { contract: '26-08-15' });
  press(1, BUTTONS.hy.contract);
  const r = say(1, ' 26-08-15 ').replies[0];
  assert.equal(r.keyboard, 'main');
  assert.deepEqual(rows(db).map((x) => [x.student_id, x.linked_by]), [[id, 'contract']]);
  press(2, BUTTONS.hy.contract);
  assert.equal(say(2, '26-08-15').replies[0].text, CLUB);
  assert.equal(rows(db).length, 1);
  const a = alerts(db);
  assert.equal(a.length, 1);
  assert.equal(a[0].channel, 'telegram');
  assert.equal(a[0].recipient, '555');
});

test('no staff alert when the staff bot is off', () => {
  const { db, add, say, press } = setup({ telegram: { enabled: false, chats: [{ id: 555 }] } });
  add('Արա', { contract: '26-08-15' });
  press(1, BUTTONS.hy.contract);
  say(1, '26-08-15');
  press(2, BUTTONS.hy.contract);
  say(2, '26-08-15');
  assert.equal(alerts(db).length, 0);
});

test('contract number is case-insensitive', () => {
  const { add, say, press } = setup();
  add('Արա', { contract: 'ab-12' });
  press(1, BUTTONS.hy.contract);
  assert.equal(say(1, 'AB-12').replies[0].keyboard, 'main');
});

test('5 wrong numbers lock for 10 minutes', () => {
  const { db, add, say, press } = setup();
  add('Արա', { contract: '26-08-15' });
  press(1, BUTTONS.hy.contract);
  for (let i = 0; i < 5; i++) say(1, `bad${i}`);
  assert.equal(say(1, '26-08-15', minutes(5)).replies[0].text, CLUB);
  assert.equal(rows(db).length, 0);
  assert.equal(say(1, '26-08-15', minutes(11)).replies[0].keyboard, 'main');
  assert.equal(rows(db).length, 1);
});

test('global pause after 30 wrong in an hour', () => {
  const { db, add, say, press } = setup(NOTIFY_ON);
  add('Արա', { contract: '26-08-15' });
  for (let c = 100; c < 131; c++) {
    press(c, BUTTONS.hy.contract);
    say(c, 'nope');
  }
  press(500, BUTTONS.hy.contract);
  assert.equal(say(500, '26-08-15').replies[0].text, CLUB);
  assert.equal(rows(db).length, 0);
  assert.equal(alerts(db).length, 1);
  assert.equal(say(500, '26-08-15', minutes(61)).replies[0].keyboard, 'main'); // the pause is over
});

test('phone linking still works while contract linking is paused', () => {
  const { add, say, press, handle } = setup();
  add('Արա', { phone: '091 23 45 67' });
  for (let c = 100; c < 131; c++) {
    press(c, BUTTONS.hy.contract);
    say(c, 'nope');
  }
  assert.equal(handle(share(1, '091234567')).replies[0].keyboard, 'main');
});

test('linked chat refuses another child', () => {
  const { db, add, say, press, handle } = setup();
  const a = add('Արա', { phone: '091 23 45 67' });
  add('Բաբկեն', { phone: '099 11 22 33', contract: 'X-1' });
  handle(share(1, '091234567'));
  assert.equal(handle(share(1, '099112233')).replies[0].text, T('hy', 'alreadyLinked'));
  press(1, BUTTONS.hy.contract);
  assert.equal(say(1, 'X-1').replies[0].text, T('hy', 'alreadyLinked'));
  assert.equal(say(2, 'x').replies[0].keyboard, 'link');
  assert.deepEqual(rows(db).map((r) => r.student_id), [a]);
});

test('update_id stored with the change', () => {
  const { db, add, handle } = setup();
  add('Արա', { phone: '091 23 45 67' });
  const u = share(1, '091234567');
  u.update_id = 10;
  handle(u);
  assert.equal(stored(db).value, '10');
  assert.deepEqual(handle(u).replies, []);
  assert.equal(rows(db).length, 1);
});

test('nothing is stored when handling throws', () => {
  const { db, add, handle } = setup();
  add('Արա', { phone: '091 23 45 67' });
  db.exec('DROP TABLE parent_bot_state'); // makes the state write fail after the link insert
  const u = share(1, '091234567');
  u.update_id = 77;
  assert.throws(() => handle(u));
  assert.equal(rows(db).length, 0);
  assert.equal(stored(db), undefined);
});

test('language toggle', () => {
  const { db, add, handle } = setup();
  add('Արա', { phone: '091 23 45 67' });
  handle(share(1, '091234567'));
  const lang = () => db.prepare('SELECT lang FROM parent_bot_state WHERE chat_id = ?').get('1').lang;
  const r = handle(msg(1, { text: BUTTONS.hy.lang })).replies[0];
  assert.equal(lang(), 'en');
  assert.equal(r.keyboard, 'main');
  assert.match(r.text, /Linked/);
  handle(msg(1, { text: BUTTONS.en.lang }));
  assert.equal(lang(), 'hy');
});

test('contract already linked elsewhere looks exactly like a wrong number', () => {
  const { db, add, say, press } = setup(NOTIFY_ON);
  add('Արա', { contract: '26-08-15' });
  press(1, BUTTONS.hy.contract);
  say(1, '26-08-15'); // chat 1 owns the contract link
  press(2, BUTTONS.hy.contract);
  press(3, BUTTONS.hy.contract);
  const elsewhere = say(2, '26-08-15').replies[0];
  const miss = say(3, 'nope').replies[0];
  assert.deepEqual(elsewhere, { ...miss, chatId: '2' });
  const st = (c) => db.prepare('SELECT awaiting, wrong, locked_until FROM parent_bot_state WHERE chat_id = ?').get(c);
  assert.deepEqual(st('2'), st('3'));
  // The next message is treated as another number in both cases, and 5 tries lock the chat.
  assert.deepEqual(say(2, 'x').replies[0], { ...say(3, 'x').replies[0], chatId: '2' });
  for (let i = 0; i < 3; i++) { say(2, '26-08-15'); say(3, 'nope'); }
  assert.deepEqual(st('2'), st('3'));
  assert.ok(st('2').locked_until === null || st('2').wrong === 0);
  const before = alerts(db).length;
  say(2, '26-08-15'); // locked: no count, no alert
  assert.equal(alerts(db).length, before);
  assert.equal(rows(db).length, 1);
});
