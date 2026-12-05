const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

// Local-time dates, like the scheduler uses.
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min);

function setup() {
  const { service, db } = makeService({});
  const { regular } = seed(service);
  db.prepare('DELETE FROM students').run();
  const add = (first) => {
    const id = ok(service.call('students.save', { first_name: first, last_name: 'Պետրոսյան', group_id: regular, monthly_fee: 30000, status: 'active', join_date: '2026-01-01' })).id;
    db.prepare('DELETE FROM charges WHERE student_id = ?').run(id);
    return id;
  };
  const owe = (id, period = '2026-12') =>
    db.prepare(`INSERT INTO charges (student_id, kind, period, amount, due_date, status) VALUES (?, 'monthly', ?, 30000, ?, 'unpaid')`).run(id, period, `${period}-15`);
  const link = (chat, id) => db.prepare(`INSERT INTO parent_chats (chat_id, student_id, linked_by) VALUES (?, ?, 'phone')`).run(String(chat), id);
  const rows = () => db.prepare(`SELECT * FROM outbox WHERE kind = 'reminder-tg' ORDER BY id`).all();
  return { service, db, add, owe, link, rows, q: (now, from) => service.parentBot.queueReminders(now, from) };
}

test('not due before 12:00 on the 16th, due at 12:00 with the head and debt lines', () => {
  const { add, owe, link, rows, q } = setup();
  const id = add('Արամ'); owe(id); link(1, id);
  assert.equal(q(at(2026, 12, 16, 11, 59)), 0);
  assert.equal(q(at(2026, 12, 15, 18)), 0);
  assert.equal(q(at(2026, 12, 16, 12, 0)), 1);
  const [r] = rows();
  assert.equal(r.channel, 'telegram-parent');
  assert.equal(r.recipient, '1');
  assert.equal(r.student_id, id);
  assert.equal(r.period, '2026-12');
  assert.ok(r.body.startsWith('Հիշեցում․ Արամ-ի պարտքը՝\n'));
  assert.ok(r.body.includes('Դեկտեմբեր 2026'));
  assert.ok(!r.body.includes('Պետրոսյան'));
});

test('sent once per month, catch-up later the same month, again next month', () => {
  const { add, owe, link, rows, q } = setup();
  const id = add('Արամ'); owe(id); owe(id, '2027-01'); link(1, id);
  assert.equal(q(at(2026, 12, 16, 12)), 1);
  assert.equal(q(at(2026, 12, 16, 12, 1)), 0);
  assert.equal(q(at(2026, 12, 28)), 0);
  assert.equal(q(at(2027, 1, 16, 12)), 1);
  assert.equal(rows().length, 2);
});

test('catch-up: first seen on the 28th still queues once', () => {
  const { add, owe, link, q } = setup();
  const id = add('Արամ'); owe(id); link(1, id);
  assert.equal(q(at(2026, 12, 28)), 1);
});

test('no debt, no message', () => {
  const { add, link, q } = setup();
  link(1, add('Արամ'));
  assert.equal(q(at(2026, 12, 16, 12)), 0);
});

test('fromPeriod later than this month queues nothing', () => {
  const { add, owe, link, q } = setup();
  const id = add('Արամ'); owe(id); link(1, id);
  assert.equal(q(at(2026, 12, 20), '2027-01'), 0);
  assert.equal(q(at(2027, 1, 20), '2027-01'), 1);
});

test('English chat gets an English body', () => {
  const { db, add, owe, link, rows, q } = setup();
  const id = add('Aram'); owe(id); link(1, id);
  db.prepare(`INSERT INTO parent_bot_state (chat_id, lang) VALUES ('1', 'en')`).run();
  assert.equal(q(at(2026, 12, 16, 12)), 1);
  assert.ok(rows()[0].body.startsWith("Reminder: Aram's debt:\n"));
});

test('two parents linked to one child both get it', () => {
  const { add, owe, link, q } = setup();
  const id = add('Արամ'); owe(id); link(1, id); link(2, id);
  assert.equal(q(at(2026, 12, 16, 12)), 2);
});

test('failure midway leaves nothing queued', () => {
  const { db, add, owe, link, rows, q } = setup();
  const a = add('Արամ'); const b = add('Արա'); owe(a); owe(b); link(1, a); link(2, b);
  db.exec(`CREATE TRIGGER boom BEFORE INSERT ON outbox WHEN NEW.recipient = '2' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  assert.throws(() => q(at(2026, 12, 16, 12)));
  assert.equal(rows().length, 0);
});
