const test = require('node:test');
const assert = require('node:assert');
const notify = require('../electron/notify.js');

const cfgWith = (parentBot) => ({
  ...notify.DEFAULTS,
  telegram: { enabled: true, token: 'STAFF_TOKEN', chats: [] },
  parentBot: { ...notify.DEFAULTS.parentBot, ...parentBot },
});

async function runWorker(cfg) {
  const urls = [];
  const calls = { sent: [], failed: [] };
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    urls.push(String(url));
    return { status: 200, json: async () => ({ ok: true, result: {} }) };
  };
  const service = {
    automations: { tick() {} },
    outbox: {
      pending: () => [{ id: 7, channel: 'telegram-parent', recipient: '123', body: 'hi', attempts: 0 }],
      claim: (id) => (calls.failed.push([id, 'interrupted', true]), true),
      requeue() {},
      sent: (id) => calls.sent.push(id),
      failed: (id, msg, final) => calls.failed.push([id, msg, final]),
    },
  };
  const worker = notify.startWorker({ getConfig: () => cfg, saveState() {}, getService: () => service });
  try {
    await worker.sendNow();
  } finally {
    worker.stop();
    global.fetch = realFetch;
  }
  return { urls, calls };
}

test('parent rows go out with the parents bot token', async () => {
  const { urls, calls } = await runWorker(cfgWith({ enabled: true, token: 'PARENT_TOKEN' }));
  assert.strictEqual(urls.length, 1);
  assert.ok(urls[0].includes('/botPARENT_TOKEN/sendMessage'));
  assert.ok(!urls[0].includes('STAFF_TOKEN'));
  assert.deepStrictEqual(calls.sent, [7]);
});

test('parent rows fail when the parents bot is off', async () => {
  const { urls, calls } = await runWorker(cfgWith({ enabled: false, token: 'PARENT_TOKEN' }));
  assert.strictEqual(urls.length, 0);
  assert.strictEqual(calls.sent.length, 0);
  // The row is marked before the send (one try only), then again with the real reason.
  assert.deepStrictEqual(calls.failed[0], [7, 'interrupted', true]);
  assert.match(calls.failed[1][1], /Parents bot is not set up/);
  assert.strictEqual(calls.failed[1][2], true);
});

test('reminderFrom: this month before the 16th 12:00, else next', () => {
  assert.strictEqual(notify.reminderFrom(new Date(2026, 11, 16, 11, 59)), '2026-12');
  assert.strictEqual(notify.reminderFrom(new Date(2026, 11, 16, 12, 0)), '2027-01');
  assert.strictEqual(notify.reminderFrom(new Date(2026, 11, 3)), '2026-12');
  assert.strictEqual(notify.reminderFrom(new Date(2026, 5, 20)), '2026-07');
});
