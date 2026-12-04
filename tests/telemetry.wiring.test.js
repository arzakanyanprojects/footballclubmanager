const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { EventEmitter } = require('events');
const { ensureIdentity } = require('../electron/telemetry/identity');
const { createTelemetry, installCrashHooks } = require('../electron/telemetry/runtime');
const { fetchJoinSecret } = require('../electron/telemetry/hostSecret');

const gen = () => {
  let n = 0;
  return { uuid: () => `uuid-${++n}`, secret: () => `secret-${'x'.repeat(40)}-${++n}` };
};

// ---------------------------------------------------------------- identity
test('pcId is created once and kept', () => {
  const g = gen();
  const cfg = {};
  const p1 = ensureIdentity(cfg, g);
  assert.ok(p1.pcId);
  Object.assign(cfg, p1);
  assert.strictEqual(ensureIdentity(cfg, g), null);
  assert.strictEqual(cfg.pcId, p1.pcId);
});

test('installSecret is created once and never regenerated', () => {
  const g = gen();
  const cfg = {};
  Object.assign(cfg, ensureIdentity(cfg, g));
  const first = cfg.telemetry.installSecret;
  assert.ok(first && first.length >= 32);
  assert.strictEqual(ensureIdentity(cfg, g), null);
  cfg.telemetry = { ...cfg.telemetry, token: 'T' };
  assert.strictEqual(ensureIdentity(cfg, g), null);
  assert.strictEqual(cfg.telemetry.installSecret, first);
});

test('config defaults merge keeps existing values', () => {
  const cfg = { pcId: 'mine', telemetry: { enabled: false, token: 'tok', installSecret: 'keepme' } };
  const p = ensureIdentity(cfg, gen());
  assert.strictEqual(p.pcId, undefined);
  assert.deepStrictEqual(p.telemetry, { enabled: false, token: 'tok', joinSecret: null, installSecret: 'keepme' });
});

test('fresh config gets the documented defaults', () => {
  const p = ensureIdentity({}, gen());
  assert.strictEqual(p.telemetry.enabled, true);
  assert.strictEqual(p.telemetry.token, null);
  assert.strictEqual(p.telemetry.joinSecret, null);
});

// ---------------------------------------------------------------- runtime
function fakeQueue(log = []) {
  const q = { rows: [], calls: log };
  q.push = (...a) => { q.rows.push(a); return 'u'; };
  q.size = () => ({ rows: q.rows.length, bytes: 0 });
  q.clear = () => { log.push('queue.clear'); q.rows = []; };
  q.flush = () => { log.push('queue.flush'); };
  return q;
}
function fakeSender(log, over = {}) {
  return (deps) => {
    const s = {
      deps,
      started: 0,
      start() { s.started++; log.push('sender.start'); },
      async stop() { log.push('sender.stop.begin'); await new Promise((r) => setImmediate(r)); log.push('sender.stop.end'); },
      state: () => ({ lastSentAt: 'T', lastError: null, waiting: false }),
      ...over,
    };
    s.deps = deps;
    fakeSender.last = s;
    return s;
  };
}
const timers = () => {
  const list = [];
  return { list, setTimer: (fn, ms) => { const t = { fn, ms }; list.push(t); return t; }, clearTimer: (t) => { t.cleared = true; } };
};

function make(over = {}) {
  const log = [];
  const config = over.config || {};
  const saves = [];
  const tm = timers();
  const queue = fakeQueue(log);
  const t = createTelemetry({
    appVersion: '1.0.0', url: 'https://x.example', getConfig: () => config,
    saveConfig: () => { saves.push(JSON.stringify(config)); if (over.saveThrows) throw new Error('disk'); },
    createSender: fakeSender(log, over.senderOver),
    createLogger: over.createLogger,
    setTimer: tm.setTimer, clearTimer: tm.clearTimer, gen: gen(),
    ...(over.deps || {}),
  });
  const ctx = {
    role: 'host', makeQueue: () => queue,
    identityExtra: () => ({ clubHostId: 'club-1', clubName: 'C', pcName: 'PC' }),
    ...(over.ctx || {}),
  };
  return { t, log, config, saves, tm, queue, ctx };
}

test('installSecret is SAVED before the sender is created or started', () => {
  const { t, config, saves, ctx, tm } = make();
  assert.strictEqual(t.start(ctx), true);
  assert.ok(config.telemetry.installSecret);
  assert.strictEqual(saves.length, 1);
  assert.ok(JSON.parse(saves[0]).telemetry.installSecret);
  assert.strictEqual(fakeSender.last.started, 0, 'not started yet');
  assert.ok(tm.list[0].ms >= 10000, 'start is delayed');
  tm.list[0].fn();
  assert.strictEqual(fakeSender.last.started, 1);
});

test('failing to save the identity: sender does not start', () => {
  const { t, ctx, tm } = make({ saveThrows: true });
  assert.strictEqual(t.start(ctx), false);
  assert.strictEqual(tm.list.length, 0);
});

test('empty URL: nothing is built or started', () => {
  let built = 0;
  const { t, ctx, config } = make({ deps: { url: '' }, ctx: { makeQueue: () => { built++; return fakeQueue(); } } });
  assert.strictEqual(t.start(ctx), false);
  assert.strictEqual(built, 0);
  assert.strictEqual(config.telemetry, undefined);
  assert.strictEqual(t.diagnosticsGet().available, false);
});

test('turning diagnostics off stops the sender FIRST, then clears the queue', async () => {
  const { t, log, ctx, tm, config, queue } = make();
  t.start(ctx);
  tm.list[0].fn();
  log.length = 0;
  const r = await t.diagnosticsSet({ enabled: false });
  assert.deepStrictEqual(log.filter((x) => x !== 'queue.flush'), ['sender.stop.begin', 'sender.stop.end', 'queue.clear']);
  assert.strictEqual(config.telemetry.enabled, false);
  assert.strictEqual(r.enabled, false);
  assert.deepStrictEqual(queue.rows, []);
});

test('turning diagnostics on again starts a sender', async () => {
  const { t, ctx, tm, config } = make();
  t.start(ctx);
  await t.diagnosticsSet({ enabled: false });
  const n = tm.list.length;
  const r = await t.diagnosticsSet({ enabled: true });
  assert.strictEqual(config.telemetry.enabled, true);
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(tm.list.length, n + 1);
});

test('start with diagnostics already off empties a leftover queue and sends nothing', () => {
  const { t, ctx, tm, log } = make({ config: { pcId: 'p', telemetry: { enabled: false, installSecret: 'S'.repeat(40) } } });
  assert.strictEqual(t.start(ctx), false);
  assert.ok(log.includes('queue.clear'));
  assert.strictEqual(tm.list.length, 0);
});

test('diagnosticsGet reports the sender state', () => {
  const { t, ctx } = make();
  t.start(ctx);
  assert.deepStrictEqual(t.diagnosticsGet(), { enabled: true, available: true, lastSentAt: 'T', lastError: null, waiting: false });
});

test('quit: flush writes the queue; stop is bounded even if the sender never stops', async () => {
  const { t, ctx, log, tm } = make({ senderOver: { stop: () => new Promise(() => {}) } });
  t.start(ctx);
  tm.list[0].fn();
  log.length = 0;
  const p = t.stop();
  assert.ok(log.includes('queue.flush'), 'queue flushed synchronously');
  const budget = tm.list[tm.list.length - 1];
  assert.strictEqual(budget.ms, 500);
  budget.fn(); // the budget runs out
  await p; // resolves, never hangs
});

test('telemetry failures never propagate', async () => {
  const boom = () => { throw new Error('boom'); };
  const { t, ctx } = make({
    ctx: { makeQueue: boom },
    deps: { getConfig: boom, saveConfig: boom, createSender: boom, createLogger: undefined },
  });
  assert.strictEqual(t.start(ctx), false);
  t.flush();
  t.clientSeen(null);
  t.uiError({ message: 5 });
  t.joinSecret();
  await t.stop();
  await t.diagnosticsSet({ enabled: false });
  t.diagnosticsGet();
  assert.doesNotThrow(() => t.logger.error('a', 'b', new Error('x')));
});

test('throwing queue / sender deps do not break flush or stop', async () => {
  const { t, ctx, queue, tm } = make({ senderOver: { stop: () => { throw new Error('s'); }, state: () => { throw new Error('st'); } } });
  t.start(ctx);
  queue.flush = () => { throw new Error('q'); };
  queue.clear = () => { throw new Error('q'); };
  t.flush();
  assert.doesNotThrow(() => t.diagnosticsGet());
  await t.diagnosticsSet({ enabled: false });
  await t.stop();
  void tm;
});

test('sender gets identity with installSecret; saveIdentity persists token and reverts on failure', () => {
  const { t, ctx, config } = make();
  t.start(ctx);
  const d = fakeSender.last.deps;
  const id = d.getIdentity();
  assert.strictEqual(id.pcId, config.pcId);
  assert.strictEqual(id.installSecret, config.telemetry.installSecret);
  assert.strictEqual(id.clubHostId, 'club-1');
  assert.strictEqual(id.role, 'host');
  d.saveIdentity({ token: 'TOK', joinSecret: 'JS' });
  assert.strictEqual(config.telemetry.token, 'TOK');
  assert.strictEqual(t.joinSecret(), 'JS');
  d.saveIdentity({ pcId: 'fresh', installSecret: 'fresh-secret', token: null });
  assert.strictEqual(config.pcId, 'fresh');
  assert.strictEqual(config.telemetry.installSecret, 'fresh-secret');
});

test('saveIdentity failure restores the previous values and throws', () => {
  let fail = false;
  const { t, ctx, config } = make({ deps: { saveConfig: () => { if (fail) throw new Error('disk'); } } });
  t.start(ctx);
  const d = fakeSender.last.deps;
  const before = JSON.stringify(config);
  fail = true;
  assert.throws(() => d.saveIdentity({ token: 'X', pcId: 'new' }));
  assert.strictEqual(JSON.stringify(config), before);
});

test('client without a known club id: identity not ready (sender backs off)', () => {
  const { t, ctx } = make({ ctx: { role: 'client', identityExtra: () => ({ clubHostId: '', clubName: '', pcName: 'PC' }) } });
  t.start(ctx);
  assert.throws(() => fakeSender.last.deps.getIdentity());
});

test('host hands out the join secret; client asks the host, host never asks itself', () => {
  const host = make();
  host.t.start(host.ctx);
  assert.strictEqual(fakeSender.last.deps.getJoinSecretFromHost, undefined);
  const fn = async () => 's';
  const client = make({ ctx: { role: 'client', getJoinSecretFromHost: fn } });
  client.t.start(client.ctx);
  assert.strictEqual(fakeSender.last.deps.getJoinSecretFromHost, fn);
});

test('status collection uses queue size, clients and run info', () => {
  let got;
  const { t, ctx, queue } = make({
    deps: { collectStatus: (a) => { got = a; return { ok: 1 }; }, createClientTracker: () => ({ seen() {}, list: () => [{ pcId: 'c' }] }) },
    ctx: { runInfo: () => ({ startedAt: 5, lastStop: null }), statusExtra: () => ({ dbFile: 'x.db' }) },
  });
  queue.rows.push(1, 2, 3);
  t.start(ctx);
  fakeSender.last.deps.collect();
  assert.strictEqual(got.queueSize, 3);
  assert.deepStrictEqual(got.clients, [{ pcId: 'c' }]);
  assert.strictEqual(got.dbFile, 'x.db');
  assert.deepStrictEqual(got.runMarkerInfo, { startedAt: 5, lastStop: null });
  assert.strictEqual(got.role, 'host');
});

// ---------------------------------------------------------------- logger + ui errors
test('uiError: fixed message, text cut, scrubbed; no UI', () => {
  const rows = [];
  const { t, ctx } = make({ ctx: { makeQueue: () => ({ ...fakeQueue(), push: (...a) => rows.push(a) }) } });
  t.start(ctx);
  t.uiError({ message: 'x'.repeat(5000) + ' mail me@example.com', stack: 'at Foo (a.js:1:1)\n'.repeat(1000) });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][1].message, 'React render error');
  assert.ok(rows[0][1].stack.length <= 4000);
  assert.ok(!/me@example\.com/.test(JSON.stringify(rows[0])));
});

test('logger still prints to the console', () => {
  const { t } = make();
  const seen = [];
  const orig = console.error;
  console.error = (...a) => seen.push(a);
  try {
    t.logger.error('backup', 'failed', new Error('x'));
  } finally {
    console.error = orig;
  }
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0][0], '[backup] failed');
});

test('logger queues nothing while diagnostics are off or the URL is empty', () => {
  const off = make({ config: { pcId: 'p', telemetry: { enabled: false, installSecret: 'S'.repeat(40) } } });
  const rows = [];
  off.ctx.makeQueue = () => ({ ...fakeQueue(), push: (...a) => rows.push(a) });
  off.t.start(off.ctx);
  const orig = console.error; console.error = () => {};
  try { off.t.logger.error('a', 'b'); } finally { console.error = orig; }
  assert.strictEqual(rows.length, 0);
});

// ---------------------------------------------------------------- crash hooks
test('crash hooks log through the logger and register only observers', () => {
  const proc = new EventEmitter();
  const seen = [];
  const logger = { error: (...a) => seen.push(a) };
  const off = installCrashHooks(proc, logger);
  assert.strictEqual(proc.listenerCount('uncaughtException'), 0, 'Electron keeps its own uncaught-exception dialog');
  proc.emit('uncaughtExceptionMonitor', new Error('e'), 'uncaughtException');
  proc.emit('uncaughtExceptionMonitor', new Error('r'), 'unhandledRejection'); // not double-reported
  proc.emit('unhandledRejection', new Error('rej'));
  assert.deepStrictEqual(seen.map((a) => a[1]), ['Uncaught exception', 'Unhandled rejection']);
  off();
  assert.strictEqual(proc.listenerCount('unhandledRejection'), 0);
});

test('crash hooks never throw even if the logger does', () => {
  const proc = new EventEmitter();
  installCrashHooks(proc, { error: () => { throw new Error('x'); } });
  assert.doesNotThrow(() => proc.emit('unhandledRejection', 1));
  assert.doesNotThrow(() => proc.emit('uncaughtExceptionMonitor', new Error('e'), 'uncaughtException'));
});

// ---------------------------------------------------------------- client asks the host for the join secret
function hostServer(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

test('fetchJoinSecret: 200 gives the secret, sends the key header', async () => {
  let key;
  const s = await hostServer((req, res) => { key = req.headers['x-fc-key']; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ joinSecret: 'JS' })); });
  try {
    assert.strictEqual(await fetchJoinSecret({ host: '127.0.0.1', port: s.address().port, key: 'KEY' }), 'JS');
    assert.strictEqual(key, 'KEY');
  } finally { s.close(); }
});

test('fetchJoinSecret: 404 (old host), garbage, and unreachable all give null without throwing', async () => {
  const s404 = await hostServer((req, res) => { res.statusCode = 404; res.end('{}'); });
  const sBad = await hostServer((req, res) => { res.end('<<<'); });
  try {
    assert.strictEqual(await fetchJoinSecret({ host: '127.0.0.1', port: s404.address().port, key: 'K' }), null);
    assert.strictEqual(await fetchJoinSecret({ host: '127.0.0.1', port: sBad.address().port, key: 'K' }), null);
    assert.strictEqual(await fetchJoinSecret({ host: '127.0.0.1', port: 1, key: 'K' }), null);
    assert.strictEqual(await fetchJoinSecret({}), null);
  } finally { s404.close(); sBad.close(); }
});

test('fetchJoinSecret: a host that hangs is given up on after its own short timeout', async () => {
  const sockets = new Set();
  const s = await hostServer(() => {});
  s.on('connection', (c) => sockets.add(c));
  try {
    const t0 = Date.now();
    assert.strictEqual(await fetchJoinSecret({ host: '127.0.0.1', port: s.address().port, key: 'K', timeoutMs: 200 }), null);
    assert.ok(Date.now() - t0 < 2000);
  } finally { for (const c of sockets) c.destroy(); s.close(); }
});

// ---------------------------------------------------------------- fresh identity on role / club change (AR13)
function registered(role, club) {
  return { pcId: 'old-pc', telemetry: { enabled: true, token: 'tok', joinSecret: 'js', installSecret: 'old-secret'.padEnd(40, 'x'), role, clubHostId: club } };
}

test('role change host -> client: new pcId + installSecret, token null, saved BEFORE the sender is created', () => {
  const order = [];
  const config = registered('host', 'club-1');
  const { t, ctx, queue } = make({
    config,
    deps: { saveConfig: () => order.push('save'), createSender: (d) => { order.push('sender'); return fakeSender([])(d); } },
    ctx: { role: 'client' },
  });
  queue.rows.push(['old']);
  assert.strictEqual(t.start(ctx), true);
  assert.notStrictEqual(config.pcId, 'old-pc');
  assert.notStrictEqual(config.telemetry.installSecret, registered().telemetry.installSecret);
  assert.strictEqual(config.telemetry.token, null);
  assert.strictEqual(config.telemetry.joinSecret, null);
  assert.strictEqual(config.telemetry.role, 'client');
  assert.ok(order.indexOf('save') < order.indexOf('sender'));
  assert.deepStrictEqual(queue.rows, [], 'old identity queue dropped');
});

test('club (hostId) change: new identity; unchanged role and club keep it', () => {
  const moved = registered('client', 'club-OLD');
  const a = make({ config: moved, ctx: { role: 'client' } });
  a.t.start(a.ctx);
  assert.notStrictEqual(moved.pcId, 'old-pc');
  assert.strictEqual(moved.telemetry.token, null);
  assert.strictEqual(moved.telemetry.clubHostId, 'club-1');

  const same = registered('host', 'club-1');
  const b = make({ config: same });
  b.t.start(b.ctx);
  assert.strictEqual(same.pcId, 'old-pc');
  assert.strictEqual(same.telemetry.token, 'tok');
});

test('no rotation while the club id is still unknown (client before first contact)', () => {
  const cfg = registered('client', 'club-1');
  const { t, ctx } = make({ config: cfg, ctx: { role: 'client', identityExtra: () => ({ clubHostId: '', clubName: '', pcName: 'P' }) } });
  t.start(ctx);
  assert.strictEqual(cfg.pcId, 'old-pc');
});

test('rotation whose save fails: nothing changes and the sender does not start', () => {
  const cfg = registered('host', 'club-1');
  let n = 0;
  const { t, ctx, tm } = make({ config: cfg, deps: { saveConfig: () => { n++; throw new Error('disk'); } }, ctx: { role: 'client' } });
  assert.strictEqual(t.start(ctx), false);
  assert.strictEqual(cfg.pcId, 'old-pc');
  assert.strictEqual(cfg.telemetry.token, 'tok');
  assert.strictEqual(tm.list.length, 0);
});

test('a saved token records the role and club it was issued for', () => {
  const { t, ctx, config } = make();
  t.start(ctx);
  fakeSender.last.deps.saveIdentity({ token: 'TOK' });
  assert.strictEqual(config.telemetry.role, 'host');
  assert.strictEqual(config.telemetry.clubHostId, 'club-1');
});

test('start removes the leftover queue of the other kind', () => {
  let cleared = 0;
  const { t, ctx } = make({ ctx: { clearOtherQueue: () => { cleared++; } } });
  t.start(ctx);
  assert.strictEqual(cleared, 1);
  const bad = make({ ctx: { clearOtherQueue: () => { throw new Error('x'); } } });
  assert.strictEqual(bad.t.start(bad.ctx), true);
});

test('stop calls sender.stop synchronously (before the database is closed)', () => {
  let called = false;
  const { t, ctx } = make({ senderOver: { stop: () => { called = true; return new Promise(() => {}); } } });
  t.start(ctx);
  t.stop();
  assert.strictEqual(called, true);
});

test('page errors keep distinct fixed messages per kind', () => {
  const rows = [];
  const { t, ctx } = make({ ctx: { makeQueue: () => ({ ...fakeQueue(), push: (...a) => rows.push(a) }) } });
  t.start(ctx);
  const orig = console.error;
  console.error = () => {};
  try {
    for (const kind of ['render', 'window', 'rejection', 'weird', undefined]) t.uiError({ kind, message: 'm', stack: '' });
  } finally {
    console.error = orig;
  }
  assert.deepStrictEqual(rows.map((r) => r[1].message), ['React render error', 'Window error', 'Unhandled rejection in window']);
  // 'weird' and undefined fall back to the render message and are grouped (deduplicated) with the first one
});

test('createRemote reads pcId per call when given a function (and still takes a plain string)', async () => {
  const { createRemote } = require('../electron/network');
  const seen = [];
  const s = await hostServer((req, res) => { seen.push(req.headers['x-fc-pc']); res.setHeader('content-type', 'application/json'); res.end('{"ok":true,"version":1}'); });
  let id = 'pc-A';
  const mk = (pcId) => createRemote({ host: '127.0.0.1', port: s.address().port, key: 'K', pcId, pollMs: 60000, getUser: () => '', getToken: () => null });
  const r1 = mk(() => id);
  const r2 = mk('plain');
  try {
    await r1.call('x', {}); id = 'pc-B'; await r1.call('x', {});
    await r2.call('x', {});
  } finally { r1.stop(); r2.stop(); s.close(); }
  assert.ok(seen.includes('pc-A') && seen.includes('pc-B') && seen.includes('plain'), JSON.stringify(seen));
});

// ---------------------------------------------------------------- pre-start buffer, env override, file queue cost
const quiet = (fn) => { const o = console.error; console.error = () => {}; try { return fn(); } finally { console.error = o; } };

test('events logged before start arrive after start: in order, scrubbed, at most 20 (oldest dropped)', () => {
  const rows = [];
  const { t, ctx } = make({ config: { pcId: 'p', telemetry: { enabled: true, installSecret: 'S'.repeat(40) } }, ctx: { makeQueue: () => ({ ...fakeQueue(), push: (...a) => rows.push(a) }) } });
  quiet(() => {
    for (let i = 0; i < 25; i++) t.logger.error('db', `Failure ${String.fromCharCode(97 + i)}`, new Error(i === 24 ? 'mail me@example.com' : 'x'));
  });
  assert.strictEqual(rows.length, 0, 'nothing queued yet');
  t.start(ctx);
  const ev = rows.filter((r) => r[0] === 'event');
  assert.strictEqual(ev.length, 20);
  assert.strictEqual(ev[0][1].message, 'Failure f');
  assert.strictEqual(ev[19][1].message, 'Failure y');
  assert.ok(!/me@example\.com/.test(JSON.stringify(ev)));
});

test('nothing is buffered while diagnostics are off or the URL is empty; an off start discards the buffer', () => {
  const off = make({ config: { pcId: 'p', telemetry: { enabled: false, installSecret: 'S'.repeat(40) } } });
  quiet(() => off.t.logger.error('a', 'b'));
  const rows = [];
  off.ctx.makeQueue = () => ({ ...fakeQueue(), push: (...a) => rows.push(a) });
  off.t.start(off.ctx);
  assert.strictEqual(rows.length, 0);

  const noUrl = make({ deps: { url: '' } });
  quiet(() => { for (let i = 0; i < 100; i++) noUrl.t.logger.error('a', `m${i}`); });
  const r2 = [];
  noUrl.ctx.makeQueue = () => ({ ...fakeQueue(), push: (...a) => r2.push(a) });
  noUrl.t.start(noUrl.ctx);
  assert.strictEqual(r2.length, 0);
});

test('buffer stays bounded even if telemetry never starts', () => {
  const { t, ctx } = make({ config: { pcId: 'p', telemetry: { enabled: true, installSecret: 'S'.repeat(40) } } });
  const rows = [];
  quiet(() => { for (let i = 0; i < 500; i++) t.logger.error('a', `m${i}`); });
  ctx.makeQueue = () => ({ ...fakeQueue(), push: (...a) => rows.push(a) });
  t.start(ctx);
  assert.ok(rows.filter((r) => r[0] === 'event').length <= 20);
});

test('FC_TELEMETRY_URL counts only in an app that is not installed', () => {
  const cfg = require('../electron/telemetry/config');
  const env = { FC_TELEMETRY_URL: 'http://127.0.0.1:1' };
  assert.strictEqual(cfg.TELEMETRY_URL, 'https://api.cortixsoft.com');
  assert.strictEqual(cfg.resolveUrl(true, env), cfg.TELEMETRY_URL);
  assert.strictEqual(cfg.resolveUrl(false, env), 'http://127.0.0.1:1');
  // A copy run from source without the override sends nothing (it must not register on the real server).
  assert.strictEqual(cfg.resolveUrl(false, {}), '');
});

test('file queue: caps hold, an error storm causes few writes, no .bak churn, still atomic', () => {
  const fs2 = require('fs');
  const os2 = require('os');
  const path2 = require('path');
  const { createFileQueue } = require('../electron/telemetry/queue');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'fcm-fq-'));
  const file = path2.join(dir, 'q.json');
  const timersList = [];
  try {
    const q = createFileQueue(file, { debounceMs: 5000, maxRows: 1000, maxBytes: 1024 * 1024, backup: false, setTimer: (fn) => { timersList.push(fn); return fn; }, clearTimer: () => {} });
    for (let i = 0; i < 1500; i++) q.push('event', { n: i, pad: 'x'.repeat(50) }, 'error');
    assert.ok(q.size().rows <= 1000);
    assert.ok(q.size().bytes <= 1024 * 1024);
    assert.strictEqual(timersList.length, 1, 'one pending write for the whole storm');
    assert.strictEqual(fs2.existsSync(file), false, 'nothing written until the debounce fires');
    timersList[0]();
    assert.ok(fs2.existsSync(file));
    q.push('event', { n: 'again' }, 'error');
    q.flush();
    assert.strictEqual(fs2.existsSync(file + '.bak'), false);
    assert.strictEqual(fs2.existsSync(file + '.tmp'), false);
  } finally { fs2.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- no computer names (owner decision)
test('a Windows computer name never appears in the status, the register payload or the identity', () => {
  const os2 = require('os');
  const orig = os2.hostname;
  os2.hostname = () => 'ANI-PC';
  try {
    const { collectStatus } = require('../electron/telemetry/status');
    for (const role of ['host', 'client']) {
      const { t, ctx } = make({ deps: { collectStatus }, ctx: { role, identityExtra: () => ({ clubHostId: 'club-1', clubName: 'Club', pcName: 'ANI-PC' }) } });
      t.start(ctx);
      const d = fakeSender.last.deps;
      const id = d.getIdentity();
      const status = d.collect();
      assert.ok(!JSON.stringify({ id, status }).includes('ANI-PC'));
      assert.strictEqual(id.pcName, role === 'host' ? 'Main PC' : `Secondary PC ${id.pcId.replace(/[^0-9a-z]/gi, '').slice(0, 4).toLowerCase()}`);
      assert.strictEqual(status.pcName, id.pcName);
    }
  } finally {
    os2.hostname = orig;
  }
});
