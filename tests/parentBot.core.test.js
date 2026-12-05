const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService } = require('./helpers');
const notify = require('../electron/notify');
const txt = require('../electron/parentBotText');

test('normalizePhone keeps the last 8 digits with the 374 prefix', () => {
  for (const s of ['+374 91 23-45-67', '091234567', '37491234567', '91 234567']) {
    assert.equal(txt.normalizePhone(s), '37491234567', s);
  }
  assert.equal(txt.normalizePhone('123'), null);
  assert.equal(txt.normalizePhone(''), null);
});

test('money groups thousands and adds the dram sign', () => {
  assert.equal(txt.money(30000), '30 000 ֏');
  assert.equal(txt.money(1250), '1 250 ֏');
});

test('monthName and partLabel in both languages', () => {
  assert.equal(txt.monthName('2026-12', 'hy'), 'Դեկտեմբեր 2026');
  assert.equal(txt.monthName('2027-01', 'en'), 'January 2027');
  assert.equal(txt.partLabel(null, 'hy'), '');
  assert.equal(txt.partLabel(1, 'hy'), '');
  assert.equal(txt.partLabel(0.5, 'hy'), '(½ ամիս)');
  assert.equal(txt.partLabel(0.5, 'en'), '(½ month)');
  assert.equal(txt.partLabel(0.2, 'hy'), '(ամսվա 20%)');
  assert.equal(txt.partLabel(0.2, 'en'), '(20% of month)');
});

test('receiptNo pads to 8 digits', () => {
  assert.equal(txt.receiptNo('123'), '00000123');
  assert.equal(txt.receiptNo(5), '00000005');
});

test('hy and en have the same buttons and messages', () => {
  assert.deepEqual(Object.keys(txt.BUTTONS.hy).sort(), Object.keys(txt.BUTTONS.en).sort());
  for (const k of ['share', 'contract', 'debts', 'last', 'howToPay', 'contact', 'lang']) assert.ok(txt.BUTTONS.hy[k], k);
  assert.deepEqual(Object.keys(txt.MESSAGES.hy).sort(), Object.keys(txt.MESSAGES.en).sort());
  for (const k of ['welcome', 'askContract', 'contactClub', 'alreadyLinked', 'linked', 'pick', 'noDebt', 'total',
    'overdue', 'noPayments', 'reminderHead', 'howToPayEmpty', 'notLinked']) assert.ok(txt.MESSAGES.hy[k], k);
});

test('T fills the variables', () => {
  assert.match(txt.T('hy', 'linked', { names: 'Արամ' }), /Արամ/);
  assert.match(txt.T('en', 'welcome', { club: 'FC Test' }), /FC Test/);
  assert.equal(txt.T('hy', 'contactClub', {}), 'Խնդրում ենք կապվել ակումբի հետ');
  assert.match(txt.T('en', 'contactClub', { phone: ': 091' }), /: 091$/);
});

test('migration creates the parents bot tables', () => {
  const { db } = makeService();
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  assert.ok(names.includes('parent_chats'));
  assert.ok(names.includes('parent_bot_state'));
  const st = db.prepare("INSERT INTO parent_bot_state (chat_id) VALUES ('1') RETURNING lang, wrong").get();
  assert.equal(st.lang, 'hy');
  assert.equal(st.wrong, 0);
});

test('notify defaults include the parents bot', () => {
  assert.deepEqual(notify.DEFAULTS.parentBot, { enabled: false, token: '', howToPay: '', reminder16: false });
});
