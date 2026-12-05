const test = require('node:test');
const assert = require('node:assert/strict');
const { startParentBot } = require('../electron/parentBotPoller');
const { BUTTONS } = require('../electron/parentBotText');
const { makeService } = require('./helpers');

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 1500) => {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await wait(5);
  return fn();
};

// Fake Telegram: getUpdates answers come from a queue; when empty it waits until aborted.
function fakeTelegram({ batches = [], getUpdatesFail, sendFail } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const method = url.split('/').pop();
    const body = JSON.parse(opts.body);
    calls.push({ method, body });
    const json = (status, data) => ({ ok: status === 200, status, json: async () => data });
    if (method === 'getUpdates') {
      if (getUpdatesFail) return getUpdatesFail(json);
      if (batches.length) return json(200, { ok: true, result: batches.shift() });
      return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    if (method === 'sendMessage' && sendFail) return json(500, { ok: false });
    return json(200, { ok: true, result: {} });
  };
  return { calls, fetchImpl, of: (m) => calls.filter((c) => c.method === m) };
}

function fakeService({ last = 0, handle } = {}) {
  const handled = [];
  const skipped = [];
  const parentBot = {
    lastUpdateId: () => last,
    langOf: () => 'en',
    handle: (u) => {
      handled.push(u.update_id);
      if (handle) return handle(u);
      last = u.update_id;
      return { replies: [{ chatId: String(u.update_id), text: `r${u.update_id}`, keyboard: null }] };
    },
    skipUpdate: (id) => { skipped.push(id); last = id; },
  };
  return { parentBot, handled, skipped };
}

const start = (svc, tg, extra = {}) =>
  startParentBot({
    getConfig: () => ({ parentBot: { enabled: true, token: 'TKN' } }),
    getService: () => ({ parentBot: svc.parentBot }),
    fetchImpl: tg.fetchImpl,
    logger: { error() {}, warn() {}, info() {} },
    retryMs: 20,
    ...extra,
  });

test('resumes from the stored offset', async () => {
  const svc = fakeService({ last: 41 });
  const tg = fakeTelegram();
  const bot = start(svc, tg);
  assert.ok(await until(() => tg.of('getUpdates').length >= 1));
  assert.equal(tg.of('getUpdates')[0].body.offset, 42);
  assert.equal(tg.of('getUpdates')[0].body.timeout, 25);
  assert.deepEqual(tg.of('getUpdates')[0].body.allowed_updates, ['message']);
  bot.stop();
});

test('handles updates in order and sends each reply to its chat; onHandled fires per update', async () => {
  const svc = fakeService();
  const tg = fakeTelegram({ batches: [[{ update_id: 1 }, { update_id: 2 }]] });
  let handledCb = 0;
  const bot = start(svc, tg, { onHandled: () => handledCb++ });
  assert.ok(await until(() => tg.of('sendMessage').length === 2));
  assert.deepEqual(svc.handled, [1, 2]);
  assert.deepEqual(tg.of('sendMessage').map((c) => c.body.chat_id), ['1', '2']);
  assert.equal(handledCb, 2);
  assert.equal(tg.of('sendMessage')[0].body.reply_markup, undefined);
  bot.stop();
});

test('keyboards: main is 3 rows (2-2-1), link has only the contact button, pick is one per row', async () => {
  const replies = { 1: 'main', 2: 'link', 3: { pick: ['A', 'B'] } };
  const svc = fakeService({ handle: (u) => ({ replies: [{ chatId: 'c', text: 't', keyboard: replies[u.update_id] }] }) });
  const tg = fakeTelegram({ batches: [[{ update_id: 1 }, { update_id: 2 }, { update_id: 3 }]] });
  const bot = start(svc, tg);
  assert.ok(await until(() => tg.of('sendMessage').length === 3));
  const [main, link, pick] = tg.of('sendMessage').map((c) => c.body.reply_markup);
  assert.deepEqual(main.keyboard.map((r) => r.length), [2, 2, 1]);
  assert.equal(main.resize_keyboard, true);
  assert.equal(link.keyboard[0][0].request_contact, true);
  assert.equal(link.keyboard.flat().length, 1);
  assert.deepEqual(pick.keyboard, [[{ text: 'A' }], [{ text: 'B' }], [{ text: BUTTONS.en.none }]]);
  bot.stop();
});

test('409 -> conflict, then it looks again after the conflict wait', async () => {
  const tg = fakeTelegram({ getUpdatesFail: (json) => json(409, { ok: false, error_code: 409 }) });
  const bot = start(fakeService(), tg, { conflictRetryMs: 40 });
  assert.ok(await until(() => bot.status().state === 'conflict'));
  assert.ok(await until(() => tg.of('getUpdates').length >= 2));
  bot.stop();
});

test('stop() cancels the conflict wait at once', async () => {
  const tg = fakeTelegram({ getUpdatesFail: (json) => json(409, { ok: false, error_code: 409 }) });
  const bot = start(fakeService(), tg, { conflictRetryMs: 60000 });
  assert.ok(await until(() => bot.status().state === 'conflict'));
  bot.stop();
  await wait(60);
  assert.equal(tg.of('getUpdates').length, 1);
  assert.equal(bot.status().state, 'off');
});

test('401 -> badToken, also when only the JSON carries the code', async () => {
  const tg = fakeTelegram({ getUpdatesFail: () => ({ ok: true, status: 200, json: async () => ({ ok: false, error_code: 401 }) }) });
  const bot = start(fakeService(), tg);
  assert.ok(await until(() => bot.status().state === 'badToken'));
  await wait(60);
  assert.equal(tg.of('getUpdates').length, 1);
  bot.stop();
});

test('network error -> offline, then it retries', async () => {
  let n = 0;
  const tg = fakeTelegram({ getUpdatesFail: () => { n++; throw new Error('ENOTFOUND'); } });
  const bot = start(fakeService(), tg);
  assert.ok(await until(() => bot.status().state === 'offline'));
  assert.ok(await until(() => n >= 2));
  bot.stop();
});

test('a failed send is skipped and the update is never handled twice', async () => {
  const svc = fakeService();
  const tg = fakeTelegram({ batches: [[{ update_id: 5 }]], sendFail: true });
  const bot = start(svc, tg);
  assert.ok(await until(() => tg.of('sendMessage').length >= 1));
  await wait(60);
  assert.deepEqual(svc.handled, [5]);
  bot.stop();
});

test('a poisoned update is skipped after 3 failures and polling continues', async () => {
  const svc = fakeService({ handle: (u) => { if (u.update_id === 7) throw new Error('boom'); return { replies: [] }; } });
  const tg = fakeTelegram({ batches: [[{ update_id: 7 }, { update_id: 8 }]] });
  const bot = start(svc, tg);
  assert.ok(await until(() => svc.skipped.includes(7)));
  assert.equal(svc.handled.filter((id) => id === 7).length, 3);
  assert.ok(await until(() => svc.handled.includes(8)));
  bot.stop();
});

test('stop() aborts the long poll and nothing runs afterwards', async () => {
  const tg = fakeTelegram();
  const bot = start(fakeService(), tg);
  assert.ok(await until(() => tg.of('getUpdates').length === 1));
  bot.stop();
  await wait(60);
  assert.equal(tg.of('getUpdates').length, 1);
  assert.equal(bot.status().state, 'off');
});

test('off when the bot is disabled or has no token', async () => {
  const tg = fakeTelegram();
  const bot = start(fakeService(), tg, { getConfig: () => ({ parentBot: { enabled: false, token: 'x' } }) });
  await wait(40);
  assert.equal(bot.status().state, 'off');
  assert.equal(tg.calls.length, 0);
  bot.stop();
});

test('service: lastUpdateId, skipUpdate and langOf', () => {
  const { service } = makeService({});
  const pb = service.parentBot;
  assert.equal(pb.lastUpdateId(), 0);
  pb.skipUpdate(12);
  assert.equal(pb.lastUpdateId(), 12);
  assert.equal(pb.langOf('999'), 'hy');
  // handle() ignores ids already passed.
  assert.deepEqual(pb.handle({ update_id: 12 }).replies, []);
});
