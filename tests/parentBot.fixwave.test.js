// BL-18 final fix wave: phone-only linking, one try per reminder, limits and recovery.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');
const { T, BUTTONS, clip } = require('../electron/parentBotText');
const notify = require('../electron/notify.js');
const { keyboardFor, checkParentBot, startParentBot } = require('../electron/parentBotPoller');

const NOW = new Date('2026-12-05T10:00:00Z');
let uid = 0;
const msg = (chatId, text) => ({ update_id: ++uid, message: { chat: { id: chatId, type: 'private' }, from: { id: chatId }, text } });
const share = (chatId, phone) => ({ update_id: ++uid, message: { chat: { id: chatId, type: 'private' }, from: { id: chatId }, contact: { phone_number: phone, user_id: chatId } } });

function setup() {
  const { service, db } = makeService({});
  const { regular } = seed(service);
  db.prepare('DELETE FROM students').run();
  const add = (first, phone) => {
    const id = ok(service.call('students.save', { first_name: first, last_name: 'Տեստյան', group_id: regular, monthly_fee: 30000, status: 'active', join_date: '2026-01-01' })).id;
    db.prepare('UPDATE students SET parent_phone = ?, contract_no = ? WHERE id = ?').run(phone || null, `C-${id}`, id);
    db.prepare('DELETE FROM charges WHERE student_id = ?').run(id);
    return id;
  };
  const handle = (u) => service.parentBot.handle(u, NOW);
  return { service, db, add, handle, bot: service.parentBot };
}
const CLUB = T('hy', 'contactClub', { phone: '' });

// ---- 1. phone only
test('the not-linked keyboard is the share-phone button only', () => {
  for (const kb of ['link', 'contact']) {
    for (const lang of ['hy', 'en']) {
      assert.deepEqual(keyboardFor(kb, lang).keyboard, [[{ text: BUTTONS[lang].share, request_contact: true }]]);
    }
  }
  assert.equal(BUTTONS.hy.contract, undefined);
  assert.equal(T('hy', 'askContract'), 'askContract'); // the message is gone
});

test('typing a contract number does nothing: the welcome with the phone hint comes back', () => {
  const { db, add, handle } = setup();
  const id = add('Արա', '091 23 45 67');
  for (const text of [`C-${id}`, '/start', 'hello']) {
    const r = handle(msg(1, text)).replies[0];
    assert.equal(r.keyboard, 'link');
    assert.match(r.text, /📱/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM parent_chats').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0); // no staff alerts any more
});

test('welcome names the share button in both languages', () => {
  assert.ok(T('hy', 'welcome', { club: 'X' }).includes(BUTTONS.hy.share));
  assert.ok(T('en', 'welcome', { club: 'X' }).includes(BUTTONS.en.share));
});

test('an unknown phone answers contact the club', () => {
  const { add, handle } = setup();
  add('Արա', '091 23 45 67');
  assert.equal(handle(share(1, '+37499000000')).replies[0].text, CLUB);
});

// ---- 4. inactive linked student
test('linked chat whose student is inactive gets contact-the-club on all info buttons', () => {
  const { db, add, handle } = setup();
  const id = add('Արա', '091 23 45 67');
  handle(share(1, '091234567'));
  handle(msg(1, BUTTONS.hy.yes));
  db.prepare(`UPDATE students SET status = 'archived' WHERE id = ?`).run(id);
  for (const b of [BUTTONS.hy.debts, BUTTONS.hy.last, BUTTONS.hy.howToPay, BUTTONS.hy.contact]) {
    const replies = handle(msg(1, b)).replies;
    assert.equal(replies.length, 1, b);
    assert.equal(replies[0].text, CLUB, b);
  }
});

// ---- 11. pick re-check
test('pick: a phone changed since the share no longer links the child', () => {
  const { db, add, handle } = setup();
  add('Արամ', '091 23 45 67');
  const anna = add('Աննա', '091 23 45 67');
  handle(share(1, '091234567'));
  db.prepare('UPDATE students SET parent_phone = ? WHERE id = ?').run('099 00 00 00', anna);
  assert.equal(handle(msg(1, 'Աննա Տեստյան')).replies[0].text, CLUB);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM parent_chats').get().n, 0);
});

test('pick: an unchanged phone links as before', () => {
  const { db, add, handle } = setup();
  add('Արամ', '091 23 45 67');
  const anna = add('Աննա', '091 23 45 67');
  handle(share(1, '091234567'));
  assert.equal(handle(msg(1, 'Աննա Տեստյան')).replies[0].keyboard, 'main');
  assert.equal(db.prepare('SELECT student_id FROM parent_chats').get().student_id, anna);
});

test('links no longer returns the phone', () => {
  const { add, handle, bot } = setup();
  add('Արա', '091 23 45 67');
  handle(share(1, '091234567'));
  handle(msg(1, BUTTONS.hy.yes));
  assert.equal('phone' in bot.links()[0], false);
});

// ---- 9. unlink cancels queued reminders
test('unlink fails only this chat pending reminders', () => {
  const { db, add, handle, bot } = setup();
  const a = add('Արա', '091 23 45 67');
  const b = add('Բաբկեն', '099 11 22 33');
  handle(share(1, '091234567'));
  handle(msg(1, BUTTONS.hy.yes));
  handle(share(2, '099112233'));
  handle(msg(2, BUTTONS.hy.yes));
  const ins = db.prepare(`INSERT INTO outbox (channel, recipient, body, kind, student_id, period, created_by) VALUES ('telegram-parent', ?, 'x', 'reminder-tg', ?, '2026-12', 'FC Manager')`);
  ins.run('1', a);
  ins.run('2', b);
  bot.unlink('1');
  const st = (chat) => db.prepare('SELECT status, error FROM outbox WHERE recipient = ?').get(chat);
  assert.deepEqual({ ...st('1') }, { status: 'failed', error: 'unlinked' });
  assert.equal(st('2').status, 'pending');
});

// ---- 7. 4096 limit
test('clip keeps texts under 4000 characters and ends with an ellipsis', () => {
  assert.equal(clip('short'), 'short');
  const c = clip('ա'.repeat(5000));
  assert.equal(c.length, 4000);
  assert.ok(c.endsWith('…'));
});

test('poller replies are clipped', async () => {
  const sent = [];
  let last = 0;
  const batches = [[{ update_id: 1 }]];
  const fetchImpl = async (url, opts) => {
    if (url.endsWith('/getUpdates')) {
      if (batches.length) return { status: 200, json: async () => ({ ok: true, result: batches.shift() }) };
      return new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    }
    sent.push(JSON.parse(opts.body).text);
    return { status: 200, json: async () => ({ ok: true, result: {} }) };
  };
  const parentBot = {
    lastUpdateId: () => last,
    langOf: () => 'hy',
    handle: (u) => { last = u.update_id; return { replies: [{ chatId: '1', text: 'x'.repeat(6000), keyboard: null }] }; },
    skipUpdate() {},
  };
  const bot = startParentBot({ getConfig: () => ({ parentBot: { enabled: true, token: 'T' } }), getService: () => ({ parentBot }), fetchImpl, logger: { error() {} } });
  const end = Date.now() + 1500;
  while (!sent.length && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  bot.stop();
  assert.equal(sent[0].length, 4000);
});

// ---- 10. check reasons
test('checkParentBot says badToken for 401 and offline when the network is down', async () => {
  const json = (status, data) => async () => ({ status, json: async () => data });
  assert.deepEqual(await checkParentBot(json(401, { ok: false, error_code: 401 }), 'T'), { ok: false, reason: 'badToken' });
  assert.equal((await checkParentBot(async () => { throw new Error('ENOTFOUND'); }, 'T')).reason, 'offline');
  assert.equal((await checkParentBot(json(500, null), 'T')).reason, 'failed');
  assert.deepEqual(await checkParentBot(json(200, { ok: true, result: { username: 'bot' } }), 'T'), { ok: true, username: 'bot' });
});

// ---- 2. one try per reminder
const realWorker = (service, cfg, extra = {}) => notify.startWorker({ getConfig: () => cfg, saveState() {}, getService: () => service, ...extra });
const PB_CFG = { ...notify.DEFAULTS, parentBot: { ...notify.DEFAULTS.parentBot, enabled: true, token: 'PT' } };
const reminderRow = (db, body = 'hi') =>
  db.prepare(`INSERT INTO outbox (channel, recipient, body, kind, created_by) VALUES ('telegram-parent', '1', ?, 'reminder-tg', 'FC Manager')`).run(body).lastInsertRowid;
const rowOf = (db, id) => db.prepare('SELECT status, error, attempts FROM outbox WHERE id = ?').get(id);
const okFetch = async () => ({ status: 200, json: async () => ({ ok: true, result: {} }) });

// Runs fn with global.fetch replaced, always restoring it.
async function withFetch(fake, fn) {
  const real = global.fetch;
  global.fetch = fake;
  try { return await fn(); } finally { global.fetch = real; }
}

test('a reminder whose send throws stays failed and is never re-sent', async () => {
  const { service, db } = setup();
  const id = reminderRow(db);
  let n = 0;
  await withFetch(async () => { n++; throw new Error('boom'); }, async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    await w.sendNow();
    w.stop();
  });
  assert.equal(n, 1);
  const r = rowOf(db, id);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /boom/);
});

test('a power cut during the send leaves the row failed (marked before the send)', async () => {
  const { service, db } = setup();
  const id = reminderRow(db);
  let release;
  await withFetch(() => new Promise((resolve) => { release = resolve; }), async () => {
    const w = realWorker(service, PB_CFG);
    const p = w.sendNow();
    await new Promise((r) => setTimeout(r, 30));
    // The send is still hanging: this is the state a power cut would leave behind.
    assert.deepEqual({ ...rowOf(db, id) }, { status: 'failed', error: 'interrupted', attempts: 1 });
    assert.equal(service.outbox.pending().length, 0);
    release({ status: 200, json: async () => ({ ok: true, result: {} }) });
    await p;
    w.stop();
  });
  assert.equal(rowOf(db, id).status, 'sent');
});

test('a successful reminder ends as sent', async () => {
  const { service, db } = setup();
  const id = reminderRow(db);
  await withFetch(okFetch, async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    w.stop();
  });
  assert.equal(rowOf(db, id).status, 'sent');
});

test('staff retry gives one more single try', async () => {
  const { service, db } = setup();
  const id = reminderRow(db);
  let n = 0;
  await withFetch(async () => { n++; throw new Error('boom'); }, async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    ok(service.call('notify.retry', { id }));
    await w.sendNow();
    await w.sendNow();
    w.stop();
  });
  assert.equal(n, 2);
  assert.equal(rowOf(db, id).status, 'failed');
});

test('an over-long reminder is cut before it goes to Telegram', async () => {
  const { service, db } = setup();
  reminderRow(db, 'y'.repeat(5000));
  let text;
  await withFetch(async (url, opts) => { text = JSON.parse(opts.body).text; return okFetch(); }, async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    w.stop();
  });
  assert.equal(text.length, 4000);
});

// ---- round 3
const dnsError = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.telegram.org'), { code: 'ENOTFOUND' }) });

test('no internet: the reminder goes back to pending and the batch stops', async () => {
  const { service, db } = setup();
  const a = reminderRow(db);
  const b = reminderRow(db);
  let n = 0;
  await withFetch(async () => { n++; throw dnsError(); }, async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    w.stop();
  });
  assert.equal(n, 1); // stopped after the first
  assert.deepEqual({ ...rowOf(db, a) }, { status: 'pending', error: null, attempts: 0 });
  assert.equal(rowOf(db, b).status, 'pending');
  // Internet is back: it goes out.
  await withFetch(okFetch, async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    w.stop();
  });
  assert.equal(rowOf(db, a).status, 'sent');
  assert.equal(rowOf(db, b).status, 'sent');
});

test('a timeout or HTTP error may have reached Telegram: stays failed', async () => {
  const { service, db } = setup();
  const a = reminderRow(db);
  await withFetch(async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }); }, async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    w.stop();
  });
  assert.equal(rowOf(db, a).status, 'failed');
  const b = reminderRow(db);
  await withFetch(async () => ({ status: 500, json: async () => ({ ok: false, description: 'oops' }) }), async () => {
    const w = realWorker(service, PB_CFG);
    await w.sendNow();
    w.stop();
  });
  assert.equal(rowOf(db, b).status, 'failed');
});

test('a row unlinked after it was listed is never sent', async () => {
  const { service, db } = setup();
  const id = reminderRow(db);
  assert.equal(service.outbox.pending().length, 1);
  db.prepare(`UPDATE outbox SET status = 'failed', error = 'unlinked' WHERE id = ?`).run(id);
  assert.equal(service.outbox.claim(id), false);
  assert.equal(rowOf(db, id).error, 'unlinked');
});

test('old pick state (array shape) restarts from the welcome', () => {
  const { db, add, handle } = setup();
  add('Արամ', '091 23 45 67');
  db.prepare(`INSERT INTO parent_bot_state (chat_id, lang, awaiting, candidates, wrong) VALUES ('1', 'hy', 'pick', '[{"id":1,"label":"Արամ"}]', 0)`).run();
  const r = handle(msg(1, 'Արամ')).replies[0];
  assert.equal(r.keyboard, 'link');
  assert.equal(db.prepare("SELECT awaiting FROM parent_bot_state WHERE chat_id = '1'").get().awaiting, null);
});

test('a 404 (malformed token) is a bad token for Check and for the poller', async () => {
  const r404 = async () => ({ status: 404, json: async () => ({ ok: false, error_code: 404 }) });
  assert.equal((await checkParentBot(r404, 'T')).reason, 'badToken');
  const bot = startParentBot({
    getConfig: () => ({ parentBot: { enabled: true, token: 'T' } }),
    getService: () => ({ parentBot: { lastUpdateId: () => 0 } }),
    fetchImpl: r404,
    logger: { error() {} },
  });
  const end = Date.now() + 1500;
  while (bot.status().state !== 'badToken' && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  assert.equal(bot.status().state, 'badToken');
  bot.stop();
});

test('the outbox label for parent reminders exists in both languages', async () => {
  const { dictionaries } = await import('../electron/locales.mjs');
  for (const lang of ['hy', 'en']) assert.ok(dictionaries[lang]['notify.kind_reminder-tg'], lang);
});

// ---- 6. reminders: month remembered, backups told
test('queued reminders are remembered in the config state and announce a change', async (t) => {
  const { service, db, add, handle } = setup();
  const id = add('Արա', '091 23 45 67');
  db.prepare(`INSERT INTO charges (student_id, kind, period, amount, due_date, status) VALUES (?, 'monthly', '2026-12', 30000, '2026-12-10', 'unpaid')`).run(id);
  handle(share(1, '091234567'));
  handle(msg(1, BUTTONS.hy.yes));
  const cfg = { ...PB_CFG, parentBot: { ...PB_CFG.parentBot, reminder16: true }, state: {} };
  const saved = [];
  let changed = 0;
  const count = () => db.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE kind = 'reminder-tg'`).get().n;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 16, 13, 0).getTime() });
  await withFetch(okFetch, async () => {
    const w = realWorker(service, cfg, { saveState: (p) => { saved.push(p); cfg.state = { ...cfg.state, ...p }; }, onChanged: () => changed++ });
    try {
      t.mock.timers.tick(10000);
      assert.deepEqual(saved, [{ parentReminded: '2026-12' }]);
      assert.equal(changed, 1);
      assert.equal(count(), 1);
      // A restored older backup has no outbox row, but the config remembers the month: nothing is queued again.
      db.prepare(`DELETE FROM outbox WHERE kind = 'reminder-tg'`).run();
      t.mock.timers.tick(60000);
      assert.equal(count(), 0);
      assert.equal(changed, 1);
    } finally {
      w.stop();
      t.mock.timers.reset();
    }
  });
});
