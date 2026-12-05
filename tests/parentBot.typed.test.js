// BL-18 addendum: a parent may type the phone number; every phone link (typed or shared) is confirmed with full names.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeService, ok, seed } = require('./helpers');
const { openDatabase } = require('../electron/db');
const { T, BUTTONS } = require('../electron/parentBotText');
const { keyboardFor } = require('../electron/parentBotPoller');

const NOW = new Date('2026-12-05T10:00:00Z');
const minutes = (n) => new Date(NOW.getTime() + n * 60000);
const CLUB = T('hy', 'contactClub', { phone: '' });

let uid = 1000;
const msg = (chatId, { text, contact } = {}, from = chatId) => ({
  update_id: ++uid,
  message: { chat: { id: chatId, type: 'private' }, from: { id: from }, ...(text != null ? { text } : {}), ...(contact ? { contact } : {}) },
});
const share = (chatId, phone, userId = chatId) => msg(chatId, { contact: { phone_number: phone, user_id: userId } });

function setup() {
  const { service, db } = makeService({});
  const { regular } = seed(service);
  db.prepare('DELETE FROM students').run();
  const add = (first, f = {}) => {
    const id = ok(
      service.call('students.save', { first_name: first, last_name: f.last || 'Տեստյան', group_id: regular, monthly_fee: 30000, status: 'active', join_date: '2026-01-01', birth_date: f.birth_date || null })
    ).id;
    db.prepare('UPDATE students SET parent_phone = ?, parent_name = ? WHERE id = ?').run(f.phone || null, f.parent ?? null, id);
    return id;
  };
  const say = (chatId, text, now = NOW) => service.parentBot.handle(msg(chatId, { text }), now).replies;
  const handle = (u, now = NOW) => service.parentBot.handle(u, now).replies;
  return { service, db, add, say, handle };
}
const rows = (db) => db.prepare('SELECT * FROM parent_chats ORDER BY chat_id').all();
const state = (db, chat = '1') => db.prepare('SELECT * FROM parent_bot_state WHERE chat_id = ?').get(chat);
const YES = BUTTONS.hy.yes;
const NO = BUTTONS.hy.no;

test('typed number: confirm message has full child name and parent name, Yes links as typed', () => {
  const { db, add, say } = setup();
  const id = add('Արա', { phone: '091 23 45 67', parent: 'Գևորգ Տեստյան', last: 'Սարգսյան' });
  const [c] = say(1, '091 23 45 67');
  assert.equal(c.keyboard, 'confirm');
  assert.match(c.text, /Արա Սարգսյան — ծնող՝ Գևորգ Տեստյան/);
  assert.equal(rows(db).length, 0);
  assert.equal(state(db).awaiting, 'confirm');
  const [done] = say(1, YES);
  assert.equal(done.keyboard, 'main');
  assert.deepEqual(rows(db).map((r) => [r.student_id, r.linked_by, r.phone]), [[id, 'typed', '37491234567']]);
  assert.match(done.text, /Արա/);
  assert.doesNotMatch(done.text, /Սարգսյան/);
  assert.equal(state(db).awaiting, null);
  // answers after linking: first name only
  const debts = say(1, BUTTONS.hy.last)[0].text;
  assert.doesNotMatch(debts, /Սարգսյան/);
});

test('confirm line omits the parent part when the name is empty; english wording', () => {
  const { add, say, db } = setup();
  add('Արա', { phone: '091 23 45 67' });
  assert.equal(say(1, '091234567')[0].text.includes('ծնող'), false);
  db.prepare('UPDATE students SET parent_name = ?').run('Ann');
  db.prepare(`INSERT INTO parent_bot_state (chat_id, lang) VALUES ('2', 'en')`).run();
  const en = say(2, '091234567')[0].text;
  assert.match(en, /Արա Տեստյան — parent: Ann/);
  assert.match(en, /Is this correct\?/);
});

test('shared contact goes through the same confirm step and is linked as phone', () => {
  const { db, add, handle, say } = setup();
  const id = add('Արա', { phone: '091 23 45 67' });
  assert.equal(handle(share(1, '+37491234567', 999))[0].text, CLUB); // someone else's contact
  const [c] = handle(share(1, '+37491234567'));
  assert.equal(c.keyboard, 'confirm');
  assert.equal(rows(db).length, 0);
  say(1, YES);
  assert.deepEqual(rows(db).map((r) => [r.student_id, r.linked_by]), [[id, 'phone']]);
});

test('No: not linked, notConfirmed with the club phone, typing again works', () => {
  const { db, add, say } = setup();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('club_phone', '010 111 222')`).run();
  add('Արա', { phone: '091 23 45 67' });
  say(1, '091234567');
  const [r] = say(1, NO);
  assert.equal(rows(db).length, 0);
  assert.equal(r.keyboard, 'link');
  assert.match(r.text, /^Լավ, երեխան չի կապվել/);
  assert.match(r.text, /010 111 222$/);
  assert.equal(state(db).awaiting, null);
  assert.equal(say(1, '091234567')[0].keyboard, 'confirm');
});

test('other text while confirming shows the confirm message again', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  const first = say(1, '091234567')[0];
  const again = say(1, 'maybe')[0];
  assert.equal(again.text, first.text);
  assert.equal(again.keyboard, 'confirm');
  assert.equal(rows(db).length, 0);
});

test('Yes after the club changed the phone does not link', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  say(1, '091234567');
  db.prepare('UPDATE students SET parent_phone = ?').run('099 00 00 00');
  assert.equal(say(1, YES)[0].text, CLUB);
  assert.equal(rows(db).length, 0);
});

test('5 typed numbers in 10 minutes lock the chat; the 6th is refused even if right; later it works', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  for (let i = 0; i < 4; i++) assert.equal(say(1, `0990000${i}0`)[0].text, CLUB);
  assert.equal(say(1, '091234567')[0].keyboard, 'confirm'); // the 5th still works, then the lock starts
  assert.ok(state(db).locked_until);
  assert.equal(state(db).wrong, 0);
  say(1, NO);
  const locked = say(1, '091234567', minutes(1))[0];
  assert.equal(locked.text, CLUB);
  assert.equal(state(db).wrong, 0); // refused ones are not counted
  assert.equal(say(1, '091234567', minutes(11))[0].keyboard, 'confirm');
});

test('non-phone text is the welcome and is not counted', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  for (let i = 0; i < 8; i++) assert.equal(say(1, 'hello 12')[0].keyboard, 'link');
  assert.equal(state(db)?.wrong ?? 0, 0);
  assert.equal(say(1, '091234567')[0].keyboard, 'confirm');
});

test('welcome mentions typing the number', () => {
  const { say } = setup();
  assert.match(say(1, '/start')[0].text, /091 234567/);
});

test('several families: pick labels carry full name and parent, picking links, other text does not', () => {
  const { db, add, say } = setup();
  add('Արամ', { phone: '091 23 45 67', parent: 'Պողոս', last: 'Ա' });
  const anna = add('Աննա', { phone: '091 23 45 67', parent: 'Մարիամ', last: 'Բ' });
  const [p] = say(1, '091234567');
  assert.deepEqual(p.keyboard, { pick: ['Արամ Ա (Պողոս)', 'Աննա Բ (Մարիամ)'] });
  assert.equal(p.text, T('hy', 'pick'));
  assert.equal(say(1, 'Աննա')[0].keyboard.pick.length, 2);
  assert.equal(rows(db).length, 0);
  assert.equal(say(1, 'Աննա Բ (Մարիամ)')[0].keyboard, 'main');
  assert.deepEqual(rows(db).map((r) => [r.student_id, r.linked_by]), [[anna, 'typed']]);
});

test('pick labels that still clash get the birth year', () => {
  const { add, say } = setup();
  add('Արամ', { phone: '091 23 45 67', parent: 'Պ', birth_date: '2014-03-01' });
  add('Արամ', { phone: '091 23 45 67', parent: 'Պ', birth_date: '2016-03-01' });
  assert.deepEqual(say(1, '091234567')[0].keyboard, { pick: ['Արամ Տեստյան (Պ) (2014)', 'Արամ Տեստյան (Պ) (2016)'] });
});

test('a linked chat typing another number gets alreadyLinked', () => {
  const { db, add, say } = setup();
  const a = add('Արա', { phone: '091 23 45 67' });
  add('Բաբկեն', { phone: '099 11 22 33' });
  say(1, '091234567');
  say(1, YES);
  assert.equal(say(1, '099112233')[0].text, T('hy', 'alreadyLinked'));
  assert.deepEqual(rows(db).map((r) => r.student_id), [a]);
});

test('broken confirm state resets to the welcome', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  db.prepare(`INSERT INTO parent_bot_state (chat_id, awaiting, candidates) VALUES ('1', 'confirm', '[1]')`).run();
  assert.equal(say(1, 'x')[0].keyboard, 'link');
  assert.equal(state(db).awaiting, null);
});

test('confirm keyboard is Yes / No in one row; yes/no exist in both languages', () => {
  assert.deepEqual(keyboardFor('confirm', 'hy').keyboard, [[{ text: BUTTONS.hy.yes }, { text: BUTTONS.hy.no }]]);
  assert.equal(BUTTONS.en.yes, '✅ Yes');
  assert.equal(BUTTONS.hy.no, '❌ Ոչ');
});

test('migration v46 keeps rows and accepts typed / confirm', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-v46-'));
  const file = path.join(dir, 't.db');
  const db = openDatabase(file);
  const sid = db.prepare(`INSERT INTO students (first_name, last_name, join_date) VALUES ('A', 'B', '2026-01-01') RETURNING id`).get().id;
  // v45 shape: narrow CHECKs
  db.exec('DROP TABLE parent_chats; DROP TABLE parent_bot_state;');
  db.exec(`CREATE TABLE parent_chats (chat_id TEXT PRIMARY KEY, student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    linked_by TEXT NOT NULL CHECK (linked_by IN ('phone', 'contract')), phone TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')));
    CREATE INDEX idx_parent_chats_student ON parent_chats(student_id);
    CREATE TABLE parent_bot_state (chat_id TEXT PRIMARY KEY, lang TEXT NOT NULL DEFAULT 'hy',
    awaiting TEXT CHECK (awaiting IS NULL OR awaiting IN ('contract', 'pick')), candidates TEXT, wrong INTEGER NOT NULL DEFAULT 0, locked_until TEXT);`);
  db.prepare(`INSERT INTO parent_chats (chat_id, student_id, linked_by, phone, created_at) VALUES ('7', ?, 'phone', '37491234567', '2026-01-02 03:04:05')`).run(sid);
  db.prepare(`INSERT INTO parent_bot_state (chat_id, lang, awaiting, candidates, wrong, locked_until) VALUES ('7', 'en', 'pick', '{}', 2, 'x')`).run();
  assert.throws(() => db.prepare(`INSERT INTO parent_chats (chat_id, student_id, linked_by) VALUES ('8', ?, 'typed')`).run(sid));
  db.exec('PRAGMA foreign_keys = OFF'); // an orphan from an old crash
  db.prepare(`INSERT INTO parent_chats (chat_id, student_id, linked_by) VALUES ('9', 9999, 'phone')`).run();
  db.exec('PRAGMA user_version = 45');
  db.close();
  const db2 = openDatabase(file);
  assert.deepEqual(db2.prepare('SELECT chat_id FROM parent_chats').all().map((r) => r.chat_id), ['7']); // the orphan is dropped
  assert.deepEqual({ ...db2.prepare('SELECT * FROM parent_chats').get() }, { chat_id: '7', student_id: sid, linked_by: 'phone', phone: '37491234567', created_at: '2026-01-02 03:04:05' });
  assert.deepEqual({ ...db2.prepare('SELECT * FROM parent_bot_state').get() }, { chat_id: '7', lang: 'en', awaiting: 'pick', candidates: '{}', wrong: 2, locked_until: 'x', tries_since: null });
  db2.prepare(`INSERT INTO parent_chats (chat_id, student_id, linked_by) VALUES ('8', ?, 'typed')`).run(sid);
  db2.prepare(`INSERT INTO parent_bot_state (chat_id, awaiting) VALUES ('8', 'confirm')`).run();
  assert.ok(db2.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'idx_parent_chats_student'`).get());
  db2.prepare('DELETE FROM students WHERE id = ?').run(sid); // cascade still there
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM parent_chats').get().n, 0);
  assert.equal(db2.prepare('PRAGMA user_version').get().user_version >= 46, true);
  db2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('new bot texts and the staff labels exist in hy and en', async () => {
  const { dictionaries } = await import('../electron/locales.mjs');
  for (const lang of ['hy', 'en']) {
    for (const k of ['notify.pb.linkedBy.phone', 'notify.pb.linkedBy.typed']) assert.ok(String(dictionaries[lang][k] || '').trim(), `${lang} ${k}`);
  }
  const { MESSAGES } = require('../electron/parentBotText');
  assert.deepEqual(Object.keys(MESSAGES.hy).sort(), Object.keys(MESSAGES.en).sort());
  for (const k of ['confirm', 'confirmLine', 'confirmLineNoParent', 'notConfirmed']) assert.ok(MESSAGES.hy[k] && MESSAGES.en[k], k);
});

// ---- review fixes
const NONE = BUTTONS.hy.none;

test('pick has a «none of these» button: it clears the step and the parent can start again', () => {
  const { db, add, say } = setup();
  add('Արամ', { phone: '091 23 45 67', parent: 'Պ', last: 'Ա' });
  add('Աննա', { phone: '091 23 45 67', parent: 'Մ', last: 'Բ' });
  assert.equal(say(1, '091234567')[0].keyboard.pick.length, 2);
  const r = say(1, NONE)[0];
  assert.match(r.text, /^Լավ, երեխան չի կապվել/);
  assert.equal(r.keyboard, 'link');
  assert.equal(state(db).awaiting, null);
  assert.equal(rows(db).length, 0);
  assert.equal(BUTTONS.en.none, '❌ None of these');
});

test('a new number or /start inside the pick step restarts it (the number is counted)', () => {
  const { db, add, say } = setup();
  add('Արամ', { phone: '091 23 45 67', parent: 'Պ', last: 'Ա' });
  add('Աննա', { phone: '091 23 45 67', parent: 'Մ', last: 'Բ' });
  const gor = add('Գոռ', { phone: '099 11 22 33' });
  say(1, '091234567');
  assert.equal(say(1, '099 11 22 33')[0].keyboard, 'confirm');
  assert.equal(state(db).awaiting, 'confirm');
  assert.equal(state(db).wrong, 2);
  assert.equal(say(1, '/start')[0].keyboard, 'link');
  assert.equal(state(db).awaiting, null);
  say(1, '091234567');
  assert.equal(say(1, '/start')[0].keyboard, 'link');
  void gor;
});

test('a new number inside the confirm step restarts it; Yes still links the new one', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  const b = add('Բաբկեն', { phone: '099 11 22 33' });
  say(1, '091234567');
  const [c] = say(1, '099112233');
  assert.match(c.text, /Բաբկեն/);
  say(1, YES);
  assert.deepEqual(rows(db).map((r) => r.student_id), [b]);
});

test('confirm lists only the phone-matched students; the chat still sees the related set after linking', () => {
  const { service, db, add, say } = setup();
  const a = add('Արա', { phone: '091 23 45 67', parent: 'Գ', last: 'Ա' });
  const cousin = add('Կարեն', { phone: '099 00 00 00', parent: 'Ուրիշ', last: 'Կ' });
  ok(service.call('students.link', { id: a, otherId: cousin, relation: 'other' }));
  const text = say(1, '091234567')[0].text;
  assert.match(text, /Արա Ա/);
  assert.doesNotMatch(text, /Կարեն|Ուրիշ/);
  const linked = say(1, YES)[0].text;
  assert.match(linked, /Արա/);
  assert.match(linked, /Կարեն/);
  assert.equal(rows(db)[0].student_id, a);
});

test('the 5-tries window: tries older than 10 minutes are forgotten', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  for (let i = 0; i < 4; i++) say(1, `0990000${i}0`, minutes(i));
  assert.equal(state(db).wrong, 4);
  assert.ok(state(db).tries_since);
  // 11 minutes after the first try the window is over: this is try 1 of a new window, no lock
  assert.equal(say(1, '099000099', minutes(11))[0].text, CLUB);
  assert.equal(state(db).wrong, 1);
  assert.equal(state(db).locked_until, null);
  assert.equal(say(1, '091234567', minutes(12))[0].keyboard, 'confirm');
});

test('a pending confirm or pick expires after 30 minutes', () => {
  const { db, add, say } = setup();
  add('Արա', { phone: '091 23 45 67' });
  say(1, '091234567');
  // inside 30 minutes Yes works; after it the message is read as a new one
  const r = say(1, YES, minutes(31))[0];
  assert.equal(r.keyboard, 'link');
  assert.equal(rows(db).length, 0);
  assert.equal(state(db).awaiting, null);
  say(1, '091234567', minutes(40));
  assert.equal(say(1, YES, minutes(60))[0].keyboard, 'main');
});
