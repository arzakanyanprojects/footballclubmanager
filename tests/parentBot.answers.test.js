const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');
const { T, BUTTONS } = require('../electron/parentBotText');

const NOW = new Date('2026-12-20T10:00:00Z');
let uid = 0;
const msg = (chatId, text) => ({ update_id: ++uid, message: { chat: { id: chatId, type: 'private' }, from: { id: chatId }, text } });

function setup(notify = {}) {
  const { service, db } = makeService(notify);
  const { regular } = seed(service);
  db.prepare('DELETE FROM students').run();
  const add = (first, phone) => {
    const id = ok(service.call('students.save', { first_name: first, last_name: 'Պետրոսյան', group_id: regular, monthly_fee: 30000, status: 'active', join_date: '2026-01-01' })).id;
    db.prepare('UPDATE students SET parent_phone = ? WHERE id = ?').run(phone || null, id);
    db.prepare('DELETE FROM charges WHERE student_id = ?').run(id); // tests seed their own charges
    return id;
  };
  const charge = (studentId, f) =>
    db.prepare(`INSERT INTO charges (student_id, kind, period, description, amount, due_date, status, paid_at, month_part, hdm_receipt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(studentId, f.kind || 'monthly', f.period || null, f.description || null, f.amount, f.due || null, f.status || 'unpaid', f.paid_at || null, f.part ?? null, f.receipt || null);
  const linkChat = (chatId, studentId) => db.prepare(`INSERT INTO parent_chats (chat_id, student_id, linked_by) VALUES (?, ?, 'phone')`).run(String(chatId), studentId);
  const press = (chatId, label) => service.parentBot.handle(msg(chatId, label), NOW).replies;
  return { service, db, add, charge, linkChat, press };
}

test('debts: lines, overdue mark on the late month only, total', () => {
  const { add, charge, linkChat, press } = setup();
  const id = add('Արա');
  charge(id, { period: '2026-12', amount: 15000, due: '2026-12-15', part: 0.5 });
  charge(id, { period: '2027-01', amount: 30000, due: '2027-01-15' });
  linkChat(1, id);
  const [r] = press(1, BUTTONS.hy.debts);
  assert.equal(r.keyboard, 'main');
  assert.ok(r.text.startsWith('Արա'));
  assert.ok(r.text.includes('Դեկտեմբեր 2026 — 15 000 ֏ (½ ամիս)'));
  assert.ok(r.text.includes('Հունվար 2027 — 30 000 ֏'));
  const dec = r.text.split('\n').find((l) => l.includes('Դեկտեմբեր'));
  const jan = r.text.split('\n').find((l) => l.includes('Հունվար'));
  assert.ok(dec.includes('⚠ ժամկետանց'));
  assert.ok(!jan.includes('⚠'));
  assert.ok(r.text.includes('45 000 ֏'));
  assert.ok(!r.text.includes('Պետրոսյան'));
});

test('debts: other charges use the description; nothing owed says so', () => {
  const { add, charge, linkChat, press } = setup();
  const id = add('Արա');
  linkChat(1, id);
  assert.equal(press(1, BUTTONS.hy.debts)[0].text, T('hy', 'noDebt'));
  charge(id, { kind: 'other', description: 'Ձև', amount: 5000, due: '2026-12-25' });
  assert.ok(press(1, BUTTONS.hy.debts)[0].text.includes('Ձև — 5 000 ֏'));
});

test('last payment: newest day, receipt number, no surname', () => {
  const { add, charge, linkChat, press } = setup();
  const id = add('Արա');
  linkChat(1, id);
  assert.equal(press(1, BUTTONS.hy.last)[0].text, T('hy', 'noPayments'));
  charge(id, { period: '2026-10', amount: 30000, status: 'paid', paid_at: '2026-10-05 11:00:00' });
  charge(id, { period: '2026-11', amount: 30000, status: 'paid', paid_at: '2026-11-07 12:00:00', receipt: '123' });
  const [r] = press(1, BUTTONS.hy.last);
  assert.ok(r.text.includes('30 000 ֏'));
  assert.ok(r.text.includes('Նոյեմբեր 2026'));
  assert.ok(r.text.includes('07.11.2026'));
  assert.ok(r.text.includes('00000123'));
  assert.ok(!r.text.includes('Հոկտեմբեր'));
  assert.ok(!r.text.includes('Պետրոսյան'));
});

test('last payment: months paid together are listed one per line', () => {
  const { add, charge, linkChat, press } = setup();
  const id = add('Արա');
  linkChat(1, id);
  charge(id, { period: '2026-10', amount: 30000, status: 'paid', paid_at: '2026-11-07 12:00:00' });
  charge(id, { period: '2026-11', amount: 30000, status: 'paid', paid_at: '2026-11-07 12:00:00' });
  const t = press(1, BUTTONS.hy.last)[0].text;
  assert.ok(t.includes('Հոկտեմբեր 2026') && t.includes('Նոյեմբեր 2026'));
});

test('how to pay and contact', () => {
  const notify = { parentBot: { howToPay: 'Քարտ 1234' } };
  const { db, add, linkChat, press } = setup(notify);
  const id = add('Արա');
  linkChat(1, id);
  assert.equal(press(1, BUTTONS.hy.howToPay)[0].text, 'Քարտ 1234');
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('club_phone', '010 123456')`).run();
  assert.ok(press(1, BUTTONS.hy.contact)[0].text.includes('010 123456'));
});

test('how to pay empty falls back to the default message', () => {
  const { add, linkChat, press } = setup();
  linkChat(1, add('Արա'));
  assert.equal(press(1, BUTTONS.hy.howToPay)[0].text, T('hy', 'howToPayEmpty'));
});

test('related set follows links; a deleted student means not linked', () => {
  const { service, db, add, charge, linkChat, press } = setup();
  const a = add('Արա');
  const b = add('Բաբկեն');
  charge(a, { period: '2026-12', amount: 1000, due: '2026-12-15' });
  charge(b, { period: '2026-12', amount: 2000, due: '2026-12-15' });
  linkChat(1, a);
  assert.equal(press(1, BUTTONS.hy.debts).length, 1);
  ok(service.call('students.link', { id: a, otherId: b, relation: 'sibling' }));
  assert.equal(press(1, BUTTONS.hy.debts).length, 2);
  assert.deepEqual(service.parentBot.studentsOf('1').map((s) => s.id), [a, b]);
  db.prepare('DELETE FROM students WHERE id = ?').run(a);
  assert.deepEqual(service.parentBot.studentsOf('1'), []);
});
