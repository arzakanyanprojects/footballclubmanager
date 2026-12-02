const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFileQueue } = require('../electron/telemetry/queue');
const { createSender } = require('../electron/telemetry/sender');
const cfg = require('../electron/telemetry/config');

const SECRET = 'S'.repeat(40);
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Fake server mirroring the contract of fcmanager-server (register.js / ingest.js).
function startServer() {
  const s = {
    calls: [], registers: [], statuses: [], events: [], pcs: new Map(), removed: new Set(),
    override: null, // (path, req) => { status, body } | 'close' | 'hang' | 'garbage' | undefined
    tokenN: 0,
    clubSecret: null,
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString() || 'null'); } catch { body = '__bad__'; }
      const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1] || null;
      const call = { path: req.url, method: req.method, body, bearer, headers: req.headers, size: Buffer.concat(chunks).length };
      s.calls.push(call);
      const send = (status, obj, headers) => { call.status = status; res.writeHead(status, { 'content-type': 'application/json', ...(headers || {}) }); res.end(JSON.stringify(obj)); };
      const ov = s.override && s.override(req.url, call);
      if (ov === 'close') { req.socket.destroy(); return; }
      if (ov === 'hang') return;
      if (ov === 'garbage') { res.writeHead(200); res.end('<<<not json>>>'); return; }
      if (ov === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>captive portal</html>'); return; }
      if (ov && ov.status) return send(ov.status, ov.body || {}, ov.headers);
      const afterStore = ov && ov.closeAfterStore;
      if (req.url === '/v1/register') {
        s.registers.push(body);
        const ex = s.pcs.get(body.pcId);
        if (s.removed.has(body.pcId)) return send(403, { error: 'REMOVED' });
        if (ex && ex.role !== body.role) return send(409, { error: 'ROLE_CHANGE' });
        const proven = ex && ((bearer && bearer === ex.token) || (body.installSecret && body.installSecret === ex.installSecret));
        if (ex && !proven) return send(409, { error: 'PC_EXISTS' });
        const token = `tok${++s.tokenN}`;
        const rec = { token, role: body.role, installSecret: ex?.installSecret || body.installSecret };
        s.pcs.set(body.pcId, rec);
        const out = { token };
        if (body.role === 'host' && !s.noJoinSecret) { s.clubSecret = `join${s.tokenN}`; out.joinSecret = s.clubSecret; }
        if (afterStore) { req.socket.destroy(); return; } // reply lost after storing
        return send(200, out);
      }
      const pc = [...s.pcs.entries()].find(([, v]) => v.token === bearer);
      if (!pc) return send(401, { error: 'TOKEN' });
      if (s.removed.has(pc[0])) return send(403, { error: 'REMOVED' });
      if (req.url === '/v1/status') {
        s.statuses.push(body);
        if (afterStore) { req.socket.destroy(); return; }
        return send(200, { ok: true });
      }
      if (req.url === '/v1/events') {
        s.events.push(body);
        if (afterStore) { req.socket.destroy(); return; }
        const accepted = body.events.map((e) => e.uuid);
        return send(200, { accepted: ov && ov.acceptOnly ? accepted.slice(0, ov.acceptOnly) : accepted });
      }
      return send(404, {});
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    s.url = `http://127.0.0.1:${server.address().port}`;
    s.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
    resolve(s);
  }));
}

function makeEnv(srv, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-snd-'));
  const queue = over.queue || createFileQueue(path.join(dir, 'q.json'));
  const id = {
    pcId: 'pc-1', role: 'host', clubHostId: 'club-1', clubName: 'Club', pcName: 'PC', appVersion: '1.0.0',
    token: null, joinSecret: null, installSecret: 'I'.repeat(43), ...(over.identity || {}),
  };
  const clock = { t: 1_000_000 };
  const timers = [];
  const saves = [];
  const sender = createSender({
    url: srv ? srv.url : '',
    queue,
    getIdentity: () => ({ ...id }),
    saveIdentity: (patch) => { saves.push(patch); Object.assign(id, patch); },
    collect: () => ({ appVersion: '1.0.0', role: id.role, queueSize: 0 }),
    now: () => clock.t,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.cleared = true; },
    timeoutMs: 400,
    ...over.deps,
  });
  return { sender, queue, id, clock, timers, saves, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const pushEvent = (q, msg = 'm') => q.push('event', { at: new Date().toISOString(), level: 'error', area: 'x', message: msg, stack: null, appVersion: '1.0.0' }, 'error');

async function withServer(fn) {
  const srv = await startServer();
  try { await fn(srv); } finally { await srv.close(); }
}

test('first tick registers then sends status', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  assert.deepStrictEqual(srv.calls.map((c) => c.path), ['/v1/register', '/v1/status']);
  assert.strictEqual(srv.calls[1].bearer, e.id.token);
  assert.ok(e.id.token);
  assert.strictEqual(srv.statuses[0].appVersion, '1.0.0');
  assert.ok(e.sender.state().lastSentAt);
  assert.strictEqual(e.sender.state().lastError, null);
  e.cleanup();
}));

test('installSecret is sent on every register', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  assert.strictEqual(srv.registers[0].installSecret, 'I'.repeat(43));
  assert.strictEqual(srv.registers[0].pcId, 'pc-1');
  assert.strictEqual(srv.registers[0].clubHostId, 'club-1');
  // 401 -> re-register also carries it
  srv.pcs.get('pc-1').token = 'rotated-elsewhere';
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.ok(srv.registers.length >= 2);
  for (const r of srv.registers) assert.strictEqual(r.installSecret, 'I'.repeat(43));
  e.cleanup();
}));

test('host stores the joinSecret returned by the server', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  assert.strictEqual(e.id.joinSecret, srv.clubSecret);
  assert.ok(e.saves.some((p) => p.joinSecret && p.token));
  e.cleanup();
}));

test('client gets joinSecret from host and sends it', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { identity: { role: 'client', pcId: 'pc-c' }, deps: { getJoinSecretFromHost: async () => SECRET } });
  await e.sender.flushNow();
  assert.strictEqual(srv.registers[0].joinSecret, SECRET);
  e.cleanup();
}));

test('old host 404 on /club-join (or unreachable host) -> client registers without secret', async () => withServer(async (srv) => {
  for (const getter of [async () => null, async () => { throw new Error('ECONNREFUSED'); }]) {
    srv.registers.length = 0; srv.pcs.clear();
    const e = makeEnv(srv, { identity: { role: 'client', pcId: 'pc-c' }, deps: { getJoinSecretFromHost: getter } });
    await e.sender.flushNow();
    assert.strictEqual(srv.registers.length, 1);
    assert.ok(!('joinSecret' in srv.registers[0]));
    assert.ok(e.id.token);
    e.cleanup();
  }
}));

test('events acked are removed, not-acked kept', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  for (let i = 0; i < 3; i++) pushEvent(e.queue, `e${i}`);
  srv.override = (p) => (p === '/v1/events' ? { acceptOnly: 2 } : undefined);
  await e.sender.flushNow();
  const sent = srv.events[0].events;
  assert.strictEqual(sent.length, 3);
  for (const ev of sent) assert.match(ev.uuid, UUID_RE);
  const left = e.queue.take(100).filter((r) => r.kind === 'event');
  assert.strictEqual(left.length, 1);
  assert.strictEqual(left[0].uuid, sent[2].uuid);
  e.cleanup();
}));

test('event payload carries at/level/area/message/stack/appVersion and the real at', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  e.queue.push('event', { at: '2026-12-01T10:00:00.000Z', level: 'warn', area: 'db', message: 'boom', stack: 'st', appVersion: '1.0.0', junk: 'x' }, 'warn');
  await e.sender.flushNow();
  const ev = srv.events[0].events[0];
  assert.deepStrictEqual(Object.keys(ev).sort(), ['appVersion', 'area', 'at', 'level', 'message', 'stack', 'uuid']);
  assert.strictEqual(ev.at, '2026-12-01T10:00:00.000Z');
  assert.strictEqual(ev.level, 'warn');
  e.cleanup();
}));

test('more than 100 events go out in several batches, each <= 100', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  for (let i = 0; i < 230; i++) pushEvent(e.queue, `e${i}`);
  await e.sender.flushNow();
  assert.deepStrictEqual(srv.events.map((b) => b.events.length), [100, 100, 30]);
  assert.strictEqual(e.queue.size().rows, 0);
  e.cleanup();
}));

test('server down -> nothing removed, retry only after backoff, backoff grows then resets', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow(); // registered
  pushEvent(e.queue);
  srv.override = () => ({ status: 503, body: { error: 'BUSY' } });
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.ok(e.queue.size().rows >= 1);
  assert.ok(e.sender.state().waiting);
  const n = srv.calls.length;
  await e.sender.flushNow(); // inside backoff window -> no call
  assert.strictEqual(srv.calls.length, n);
  e.clock.t += cfg.BACKOFF_MS[0] + 1;
  await e.sender.flushNow(); // second failure
  assert.ok(srv.calls.length > n);
  const n2 = srv.calls.length;
  e.clock.t += cfg.BACKOFF_MS[0] + 1; // 2nd failure -> 5 min wait, 1 min is not enough
  await e.sender.flushNow();
  assert.strictEqual(srv.calls.length, n2);
  e.clock.t += cfg.BACKOFF_MS[1];
  srv.override = null;
  await e.sender.flushNow();
  assert.strictEqual(e.queue.size().rows, 0);
  assert.strictEqual(e.sender.state().waiting, false);
  assert.strictEqual(e.sender.state().lastError, null);
  e.cleanup();
}));

test('429, 503 DISK_FULL, 500, garbage reply keep the queue and back off', async () => withServer(async (srv) => {
  for (const ov of [{ status: 429 }, { status: 503, body: { error: 'DISK_FULL' } }, { status: 500 }, 'garbage', 'close']) {
    const e = makeEnv(srv);
    await e.sender.flushNow();
    for (let i = 0; i < 5; i++) pushEvent(e.queue);
    srv.override = () => ov;
    e.clock.t += 400000;
    await e.sender.flushNow();
    assert.strictEqual(e.queue.take(100).filter((r) => r.kind === 'event').length, 5, JSON.stringify(ov));
    assert.ok(e.sender.state().waiting);
    assert.ok(e.sender.state().lastError);
    srv.override = null;
    e.cleanup();
  }
}));

test('ack lost (server closes after storing) -> resent next tick with the same uuids', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  for (let i = 0; i < 3; i++) pushEvent(e.queue, `e${i}`);
  srv.override = (p) => (p === '/v1/events' ? { closeAfterStore: true } : undefined);
  e.clock.t += 400000;
  await e.sender.flushNow();
  const first = srv.events[0].events.map((x) => x.uuid);
  assert.strictEqual(e.queue.take(100).filter((r) => r.kind === 'event').length, 3);
  srv.override = null;
  e.clock.t += cfg.BACKOFF_MS[0] + 1;
  await e.sender.flushNow();
  assert.deepStrictEqual(srv.events[1].events.map((x) => x.uuid), first);
  assert.strictEqual(e.queue.size().rows, 0);
  e.cleanup();
}));

test('401 -> drops token and re-registers with the same pcId and installSecret', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  const old = e.id.token;
  srv.pcs.get('pc-1').token = 'other'; // server rotated, our token is dead
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.strictEqual(srv.registers.length, 2);
  assert.strictEqual(srv.registers[1].pcId, 'pc-1');
  assert.strictEqual(srv.registers[1].installSecret, 'I'.repeat(43));
  assert.notStrictEqual(e.id.token, old);
  assert.strictEqual(srv.statuses.length, 2); // status delivered in the same tick after re-register
  e.cleanup();
}));

test('lost register reply (power cut) -> re-register with same pcId+installSecret succeeds', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  srv.override = (p) => (p === '/v1/register' ? { closeAfterStore: true } : undefined);
  await e.sender.flushNow();
  assert.ok(!e.id.token);
  assert.strictEqual(srv.pcs.size, 1);
  srv.override = null;
  e.clock.t += cfg.BACKOFF_MS[0] + 1;
  await e.sender.flushNow();
  assert.ok(e.id.token);
  assert.strictEqual(srv.registers.length, 2);
  assert.strictEqual(srv.registers[1].pcId, srv.registers[0].pcId);
  assert.strictEqual(srv.statuses.length, 1);
  e.cleanup();
}));

test('409 PC_EXISTS -> fresh pcId + installSecret saved, registered once more; no endless loop', async () => withServer(async (srv) => {
  srv.pcs.set('pc-1', { token: 'x', role: 'host', installSecret: 'someone-else' });
  const e = makeEnv(srv);
  await e.sender.flushNow();
  assert.strictEqual(srv.registers.length, 2);
  assert.notStrictEqual(e.id.pcId, 'pc-1');
  assert.notStrictEqual(e.id.installSecret, 'I'.repeat(43));
  assert.ok(e.id.installSecret.length >= 32);
  assert.ok(e.saves.some((p) => p.pcId && p.installSecret));
  assert.ok(e.id.token);
  assert.strictEqual(srv.registers[1].pcId, e.id.pcId);
  assert.strictEqual(srv.registers[1].installSecret, e.id.installSecret);
  // persistent 409 for the fresh id must not make yet another id
  const e2 = makeEnv(srv);
  srv.override = (p) => (p === '/v1/register' ? { status: 409, body: { error: 'PC_EXISTS' } } : undefined);
  await e2.sender.flushNow();
  const idsSeen = srv.registers.slice(2).map((r) => r.pcId);
  assert.ok(new Set(idsSeen).size <= 2);
  e2.clock.t += cfg.BACKOFF_MS[0] + 1;
  await e2.sender.flushNow();
  assert.ok(new Set(srv.registers.slice(2).map((r) => r.pcId)).size <= 2);
  assert.ok(e2.sender.state().waiting);
  e.cleanup(); e2.cleanup();
}));

test('409 ROLE_CHANGE -> logged, paused, role untouched', async () => withServer(async (srv) => {
  srv.pcs.set('pc-1', { token: 'x', role: 'client', installSecret: 'I'.repeat(43) });
  const logs = [];
  const e = makeEnv(srv, { deps: { logger: { error: (...a) => logs.push(a), warn: (...a) => logs.push(a) } } });
  await e.sender.flushNow();
  assert.strictEqual(srv.registers.length, 1);
  assert.strictEqual(e.id.role, 'host');
  assert.strictEqual(e.id.pcId, 'pc-1');
  assert.ok(e.sender.state().paused);
  assert.ok(logs.length >= 1);
  e.cleanup();
}));

test('host with a token but no joinSecret re-registers with its token to receive one', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  e.id.joinSecret = null; // e.g. lost
  const tok = e.id.token;
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.strictEqual(srv.registers.length, 2);
  assert.strictEqual(srv.calls.filter((c) => c.path === '/v1/register')[1].bearer, tok);
  assert.ok(e.id.joinSecret);
  assert.strictEqual(srv.statuses.length, 2);
  e.cleanup();
}));

test('host that gets no joinSecret back does not hammer /v1/register every tick', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { identity: { token: 'tok-old', joinSecret: null } });
  srv.pcs.set('pc-1', { token: 'tok-old', role: 'host', installSecret: 'I'.repeat(43) });
  srv.noJoinSecret = true;
  await e.sender.flushNow();
  assert.strictEqual(srv.registers.length, 1);
  for (let i = 0; i < 4; i++) { e.clock.t += 300000; await e.sender.flushNow(); }
  assert.strictEqual(srv.registers.length, 1);
  e.cleanup();
}));

test('403 REMOVED -> no calls for 24 h, then tries again', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  srv.removed.add('pc-1');
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.ok(e.sender.state().paused);
  const n = srv.calls.length;
  e.clock.t += 23 * 3600 * 1000;
  await e.sender.flushNow();
  assert.strictEqual(srv.calls.length, n);
  e.clock.t += 1 * 3600 * 1000 + 1000;
  await e.sender.flushNow();
  assert.ok(srv.calls.length > n);
  e.cleanup();
}));

test('403 REMOVED on register also pauses 24 h and keeps queue', async () => withServer(async (srv) => {
  srv.removed.add('pc-1');
  const e = makeEnv(srv);
  pushEvent(e.queue);
  await e.sender.flushNow();
  assert.ok(e.sender.state().paused);
  assert.ok(e.queue.size().rows >= 1);
  const n = srv.calls.length;
  await e.sender.flushNow();
  assert.strictEqual(srv.calls.length, n);
  e.cleanup();
}));

test('URL empty -> sender does nothing', async () => {
  const e = makeEnv(null);
  pushEvent(e.queue);
  e.sender.start();
  await e.sender.flushNow();
  assert.strictEqual(e.queue.size().rows, 1);
  assert.strictEqual(e.saves.length, 0);
  e.sender.stop();
  e.cleanup();
});

test('never throws on garbage replies, bad collect, bad queue, bad identity', async () => withServer(async (srv) => {
  const bad = [
    { deps: { collect: () => { throw new Error('x'); } } },
    { deps: { collect: () => null } },
    { deps: { getIdentity: () => { throw new Error('x'); } } },
    { deps: { saveIdentity: () => { throw new Error('disk'); } } },
    { deps: { queue: { push() { throw new Error('q'); }, take() { throw new Error('q'); }, ack() { throw new Error('q'); }, size: () => ({ rows: 0, bytes: 0 }) } } },
  ];
  for (const b of bad) {
    const e = makeEnv(srv, b);
    await assert.doesNotReject(e.sender.flushNow());
    e.cleanup();
  }
  // garbage JSON on every route
  srv.override = () => 'garbage';
  const e = makeEnv(srv);
  await assert.doesNotReject(e.sender.flushNow());
  assert.ok(!e.id.token);
  srv.override = () => ({ status: 200, body: { token: { evil: 1 } } });
  e.clock.t += cfg.BACKOFF_MS[0] + 1;
  await assert.doesNotReject(e.sender.flushNow());
  assert.ok(!e.id.token);
  e.cleanup();
}));

test('offline for hours: queue untouched, no growth from the sender, then everything is delivered', async () => {
  const srv = await startServer();
  const e = makeEnv(srv);
  await e.sender.flushNow();
  for (let i = 0; i < 20; i++) pushEvent(e.queue, `e${i}`);
  const url = srv.url;
  await srv.close(); // internet gone
  const before = e.queue.size();
  for (let h = 0; h < 12; h++) { e.clock.t += 3600 * 1000; await e.sender.flushNow(); }
  assert.strictEqual(e.queue.take(1000).filter((r) => r.kind === 'event').length, 20);
  assert.ok(e.queue.size().rows <= before.rows + 1); // at most the newest status
  // back online on the same port is not guaranteed; use a new server and a fresh sender with same queue
  const srv2 = await startServer();
  try {
    const e2 = makeEnv(srv2, { queue: e.queue });
    await e2.sender.flushNow();
    assert.strictEqual(srv2.events.flatMap((b) => b.events).length, 20);
    assert.strictEqual(e2.queue.size().rows, 0);
    e2.cleanup();
  } finally { await srv2.close(); }
  assert.ok(url);
  e.cleanup();
});

test('timeout: a server that never answers does not hang the sender', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  srv.override = () => 'hang';
  pushEvent(e.queue);
  e.clock.t += 400000;
  const t0 = Date.now();
  await e.sender.flushNow();
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(e.sender.state().waiting);
  assert.ok(e.queue.size().rows >= 1);
  e.cleanup();
}));

test('ticks never overlap: concurrent flushNow shares one run', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await Promise.all([e.sender.flushNow(), e.sender.flushNow(), e.sender.flushNow()]);
  assert.strictEqual(srv.registers.length, 1);
  assert.strictEqual(srv.statuses.length, 1);
  e.cleanup();
}));

test('start schedules a first tick soon, then every STATUS_EVERY_MS; stop cancels', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  e.sender.start();
  assert.strictEqual(e.timers.length, 1);
  assert.ok(e.timers[0].ms <= 30000);
  await e.timers[0].fn();
  await e.sender.flushNow(); // waits for any in-flight work
  assert.ok(srv.statuses.length >= 1);
  const next = e.timers.filter((t) => !t.cleared).pop();
  assert.strictEqual(next.ms, cfg.STATUS_EVERY_MS);
  e.sender.stop();
  assert.ok(e.timers[e.timers.length - 1].cleared);
  const n = srv.calls.length;
  await e.sender.flushNow();
  assert.strictEqual(srv.calls.length, n); // stopped: nothing more
  e.cleanup();
}));

test('after a failure the next tick is scheduled at the backoff delay', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  srv.override = () => ({ status: 500 });
  e.sender.start();
  await e.timers[0].fn();
  const next = e.timers.filter((t) => !t.cleared).pop();
  assert.strictEqual(next.ms, cfg.BACKOFF_MS[0]);
  e.sender.stop();
  e.cleanup();
}));

test('stop() while a request hangs aborts it and settles', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { deps: { timeoutMs: 60000 } });
  srv.override = () => 'hang';
  const p = e.sender.flushNow();
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  await e.sender.stop();
  await p;
  assert.ok(Date.now() - t0 < 2000);
  e.cleanup();
}));

test('requests are JSON, tokens/secrets never reach the logger', async () => withServer(async (srv) => {
  const logs = [];
  const logger = { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const e = makeEnv(srv, { deps: { logger } });
  await e.sender.flushNow();
  assert.match(srv.calls[0].headers['content-type'], /application\/json/);
  srv.removed.add('pc-1');
  e.clock.t += 400000;
  await e.sender.flushNow();
  const all = JSON.stringify(logs) + JSON.stringify(e.sender.state());
  assert.ok(!all.includes(e.id.token || 'zzz'));
  assert.ok(!all.includes('I'.repeat(43)));
  e.cleanup();
}));

test('400 on an events batch: rows that can never be accepted are dropped one by one, rest delivered', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  const u1 = pushEvent(e.queue, 'good1');
  const u2 = pushEvent(e.queue, 'POISON');
  srv.override = (p, call) => {
    if (p === '/v1/events' && call.body.events.some((x) => x.message === 'POISON')) return { status: 400, body: { error: 'BAD' } };
    return undefined;
  };
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.strictEqual(e.queue.take(100).filter((r) => r.kind === 'event').length, 0);
  assert.ok(u1 && u2);
  e.cleanup();
}));

// ---- hardening (AR9) ----

const evCalls = (srv) => srv.calls.filter((c) => c.path === '/v1/events');
const memQueue = () => createFileQueue(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-snd-')), 'q.json'), { debounceMs: 3600000, setTimer: () => 0, clearTimer: () => {}, maxRows: 100000, maxBytes: 100 * 1024 * 1024 });
const events = (q) => q.take(100000).filter((r) => r.kind === 'event');

test('server returns 400 for EVERY event -> nothing is deleted', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  for (let i = 0; i < 20; i++) pushEvent(e.queue, `e${i}`);
  srv.override = (p) => (p === '/v1/events' ? { status: 400, body: { error: 'BAD' } } : undefined);
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.strictEqual(events(e.queue).length, 20);
  assert.ok(evCalls(srv).length <= 45);
  assert.ok(e.sender.state().waiting);
  e.cleanup();
}));

test('bisect: one bad row among 100 costs few calls, only that row is dropped', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  await e.sender.flushNow();
  for (let i = 0; i < 100; i++) pushEvent(e.queue, i === 57 ? 'POISON' : `e${i}`);
  srv.override = (p, c) => (p === '/v1/events' && c.body.events.some((x) => x.message === 'POISON') ? { status: 400, body: {} } : undefined);
  e.clock.t += 400000;
  const before = evCalls(srv).length;
  await e.sender.flushNow();
  assert.ok(evCalls(srv).length - before <= 16);
  assert.strictEqual(events(e.queue).length, 0);
  e.cleanup();
}));

test('rows failing local schema validation are dropped without a network call', async () => withServer(async (srv) => {
  const acked = [];
  const good = '11111111-1111-4111-8111-111111111111';
  const rows = [
    { uuid: 'not-a-uuid', kind: 'event', body: { level: 'error', message: 'x' } },
    { uuid: good, kind: 'event', body: { level: 'error', message: 'y' } },
  ];
  const queue = { push: () => 's1', take: () => rows.filter((r) => !acked.includes(r.uuid)), ack: (u) => acked.push(...u), size: () => ({ rows: 0, bytes: 0 }) };
  const e = makeEnv(srv, { deps: { queue } });
  await e.sender.flushNow();
  assert.ok(acked.includes('not-a-uuid'));
  assert.deepStrictEqual(evCalls(srv)[0].body.events.map((x) => x.uuid), [good]);
  e.cleanup();
}));

test('429 during the bisect search stops it without raising the failure count', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  for (let i = 0; i < 4; i++) pushEvent(e.queue, `e${i}`);
  srv.override = (p, c) => (p === '/v1/events' ? (c.body.events.length > 2 ? { status: 400, body: {} } : { status: 429, body: {} }) : undefined);
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.strictEqual(events(e.queue).length, 4);
  for (let i = 0; i < 3; i++) {
    const n = srv.calls.length;
    e.clock.t += cfg.BACKOFF_MS[0] - 1000;
    await e.sender.flushNow();
    assert.strictEqual(srv.calls.length, n); // still waiting
    e.clock.t += 2000;
    await e.sender.flushNow();
    assert.ok(srv.calls.length > n); // 1 min again, not 5 / 15 / 60
  }
  e.cleanup();
}));

test('batches are measured in bytes: Armenian text stays under 48 KB per request', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  await e.sender.flushNow();
  const text = 'ա'.repeat(1900); // 2 bytes each in UTF-8
  for (let i = 0; i < 40; i++) e.queue.push('event', { at: 'a', level: 'error', area: 'x', message: text, stack: 'բ'.repeat(2000), appVersion: '1' }, 'error');
  await e.sender.flushNow();
  e.clock.t += 400000; await e.sender.flushNow();
  e.clock.t += 400000; await e.sender.flushNow();
  const ec = evCalls(srv);
  assert.ok(ec.length > 1);
  for (const c of ec) assert.ok(c.size <= 49000, `size ${c.size}`);
  assert.strictEqual(ec.reduce((n, c) => n + c.body.events.length, 0), 40);
  e.cleanup();
}));

test('drain pace: 3200 queued events, <= 30 /v1/events calls per 10 min, never a 429', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  await e.sender.flushNow();
  for (let i = 0; i < 3200; i++) pushEvent(e.queue, `e${i}`);
  const times = [];
  let tooMany = 0;
  srv.override = (p) => {
    if (p !== '/v1/events') return undefined;
    times.push(e.clock.t);
    if (times.filter((t) => t > e.clock.t - 600000).length > 30) { tooMany++; return { status: 429, body: {} }; }
    return undefined;
  };
  for (let i = 0; i < 400 && events(e.queue).length; i++) {
    e.clock.t += 61000;
    await e.sender.flushNow();
  }
  assert.strictEqual(events(e.queue).length, 0);
  assert.strictEqual(tooMany, 0);
  for (const t of times) assert.ok(times.filter((x) => x > t - 600000 && x <= t).length <= 30);
  e.cleanup();
}));

test('plain http to a non-local host is refused: sender stays off, lastError URL', async () => {
  const fetchCalls = [];
  const e = makeEnv({ url: 'http://api.example.com' }, { deps: { fetchImpl: async (...a) => { fetchCalls.push(a); throw new Error('no'); } } });
  pushEvent(e.queue);
  e.sender.start();
  await e.sender.flushNow();
  assert.strictEqual(fetchCalls.length, 0);
  assert.strictEqual(e.sender.state().lastError, 'URL');
  assert.strictEqual(e.queue.size().rows, 1);
  e.sender.stop();
  e.cleanup();
});

test('https and local http are accepted', async () => {
  for (const u of ['https://api.example.com', 'http://localhost:1', 'http://127.0.0.1:1', 'http://[::1]:1']) {
    let n = 0;
    const e = makeEnv({ url: u }, { deps: { fetchImpl: async () => { n++; throw new Error('no'); } } });
    await e.sender.flushNow();
    assert.ok(n > 0, u);
    assert.notStrictEqual(e.sender.state().lastError, 'URL');
    e.cleanup();
  }
});

test('a redirect is not followed and nothing is acked', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  pushEvent(e.queue);
  srv.override = (p) => (p === '/v1/events' ? { status: 302, body: {}, headers: { location: '/other' } } : undefined);
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.ok(!srv.calls.some((c) => c.path === '/other'));
  assert.strictEqual(events(e.queue).length, 1);
  e.cleanup();
}));

test('200 HTML (captive portal) is not a confirmation, for status and events', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  pushEvent(e.queue);
  srv.override = (p) => (p === '/v1/status' || p === '/v1/events' ? 'html' : undefined);
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.strictEqual(events(e.queue).length, 1);
  assert.strictEqual(e.sender.state().lastError, 'BAD_REPLY');
  e.cleanup();
}));

test('Retry-After on 429 is honoured (bounded to 1 h)', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  srv.override = (p) => (p === '/v1/status' ? { status: 429, body: {}, headers: { 'retry-after': '1800' } } : undefined);
  e.clock.t += 400000;
  await e.sender.flushNow();
  const n = srv.calls.length;
  e.clock.t += 1700 * 1000;
  await e.sender.flushNow();
  assert.strictEqual(srv.calls.length, n);
  e.clock.t += 200 * 1000;
  await e.sender.flushNow();
  assert.ok(srv.calls.length > n);
  // absurd value is capped at 1 h
  srv.override = (p) => (p === '/v1/status' ? { status: 429, body: {}, headers: { 'retry-after': '999999' } } : undefined);
  e.clock.t += 3600 * 1000;
  await e.sender.flushNow();
  const m = srv.calls.length;
  e.clock.t += 3601 * 1000;
  await e.sender.flushNow();
  assert.ok(srv.calls.length > m);
  e.cleanup();
}));

test('repeated 401 in one call gives up (backoff), no register storm', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  await e.sender.flushNow();
  srv.override = (p) => (p === '/v1/status' ? { status: 401, body: { error: 'TOKEN' } } : undefined);
  e.clock.t += 400000;
  await e.sender.flushNow();
  assert.ok(srv.registers.length <= 2);
  assert.ok(e.sender.state().waiting);
  e.cleanup();
}));

// ---- round 2 (AR10) ----

test('systematic 400 on every events call: nothing deleted, few calls, backoff escalates 1/5/15/60 min', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  await e.sender.flushNow();
  for (let i = 0; i < 100; i++) pushEvent(e.queue, `e${i}`);
  srv.override = (p) => (p === '/v1/events' ? { status: 400, body: { error: 'BAD' } } : undefined);
  const times = [];
  const waits = [...cfg.BACKOFF_MS, cfg.BACKOFF_MS[3]];
  e.clock.t += 400000;
  for (let k = 0; k < waits.length; k++) {
    const before = evCalls(srv).length;
    await e.sender.flushNow();
    const used = evCalls(srv).length - before;
    assert.ok(used >= 1 && used <= 7, `tick ${k} used ${used}`);
    for (let i = 0; i < used; i++) times.push(e.clock.t);
    const n = srv.calls.length;
    e.clock.t += waits[k] - 1000;
    await e.sender.flushNow();
    assert.strictEqual(srv.calls.length, n, `still waiting after tick ${k}`);
    e.clock.t += 2000;
  }
  assert.strictEqual(events(e.queue).length, 100);
  for (const t of times) assert.ok(times.filter((x) => x > t - 600000 && x <= t).length < 25);
  e.cleanup();
}));

test('capped search with accepted rows drops only the proven rows and never more than 16 search calls', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  await e.sender.flushNow();
  const poison = new Set();
  const all = [];
  for (let i = 0; i < 100; i++) {
    const u = pushEvent(e.queue, i % 7 === 0 ? 'POISON' : `e${i}`);
    all.push(u);
    if (i % 7 === 0) poison.add(u);
  }
  srv.override = (p, c) => (p === '/v1/events' && c.body.events.some((x) => x.message === 'POISON') ? { status: 400, body: {} } : undefined);
  e.clock.t += 400000;
  const before = evCalls(srv).length;
  await e.sender.flushNow();
  const tickCalls = evCalls(srv).slice(before);
  assert.ok(tickCalls.length <= 17, `calls ${tickCalls.length}`);
  const still = new Set(events(e.queue).map((r) => r.uuid));
  const removed = all.filter((u) => !still.has(u));
  const okSent = new Set(tickCalls.filter((c) => c.status === 200).flatMap((c) => c.body.events.map((x) => x.uuid)));
  const refusedAlone = new Set(tickCalls.filter((c) => c.status === 400 && c.body.events.length === 1).map((c) => c.body.events[0].uuid));
  for (const u of removed) {
    if (poison.has(u)) assert.ok(refusedAlone.has(u), 'a poison row is dropped only after being refused alone');
    else assert.ok(okSent.has(u), 'a good row is removed only after a 200 carried it');
  }
  assert.ok(removed.some((u) => poison.has(u)), 'drop path ran');
  assert.ok(still.size >= 1, 'the cap stopped the search');
  e.cleanup();
}));

test('two bad rows in different halves do not jam the queue', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  await e.sender.flushNow();
  const all = [];
  for (let i = 0; i < 100; i++) all.push(pushEvent(e.queue, i === 10 || i === 60 ? 'POISON' : `e${i}`));
  srv.override = (p, c) => (p === '/v1/events' && c.body.events.some((x) => x.message === 'POISON') ? { status: 400, body: {} } : undefined);
  const perTick = [];
  for (let k = 0; k < 15 && events(e.queue).length; k++) {
    e.clock.t += 400000;
    const before = evCalls(srv).length;
    await e.sender.flushNow();
    perTick.push(evCalls(srv).length - before);
  }
  assert.strictEqual(events(e.queue).length, 0);
  for (const n of perTick) assert.ok(n <= 17, `calls ${n}`);
  const okSent = new Set(evCalls(srv).filter((c) => c.status === 200).flatMap((c) => c.body.events.map((x) => x.uuid)));
  const good = all.filter((_, i) => i !== 10 && i !== 60);
  assert.strictEqual(good.filter((u) => okSent.has(u)).length, 98);
  e.cleanup();
}));

test('a small clock step back does not clear a 24 h pause or a 1 h backoff', async () => withServer(async (srv) => {
  const e = makeEnv(srv);
  e.clock.t = 30 * 24 * 3600 * 1000;
  await e.sender.flushNow();
  srv.removed.add('pc-1');
  e.clock.t += 400000;
  await e.sender.flushNow();
  e.clock.t -= 1000;
  assert.strictEqual(e.sender.state().paused, true);
  const n = srv.calls.length;
  await e.sender.flushNow();
  assert.strictEqual(srv.calls.length, n);
  e.clock.t += 25 * 3600 * 1000;
  srv.removed.clear();
  srv.override = () => ({ status: 500 });
  for (let k = 0; k < 4; k++) { e.clock.t += 3601000; await e.sender.flushNow(); }
  e.clock.t -= 1000;
  assert.strictEqual(e.sender.state().waiting, true);
  e.cleanup();
}));

test('clock jumps backwards: rate gate and waits do not freeze the sender', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  e.clock.t = 30 * 24 * 3600 * 1000;
  await e.sender.flushNow();
  for (let i = 0; i < 3000; i++) pushEvent(e.queue, `e${i}`);
  for (let i = 0; i < 6; i++) { e.clock.t += 61000; await e.sender.flushNow(); } // fills the window
  // clock corrected back by 9 days
  e.clock.t -= 9 * 24 * 3600 * 1000;
  const n = evCalls(srv).length;
  e.clock.t += 61000;
  await e.sender.flushNow();
  assert.ok(evCalls(srv).length > n, 'events flow again after the clock jump');
  // a long pause set before the jump back is voided
  srv.removed.add('pc-1');
  e.clock.t += 61000 + 700000;
  await e.sender.flushNow();
  assert.ok(e.sender.state().paused);
  e.clock.t -= 9 * 24 * 3600 * 1000;
  assert.strictEqual(e.sender.state().paused, false);
  assert.strictEqual(e.sender.state().waiting, false);
  // a 1 h backoff set before a jump back is voided as well
  srv.removed.clear();
  srv.override = () => ({ status: 500 });
  for (let k = 0; k < 4; k++) { e.clock.t += 3601000; await e.sender.flushNow(); }
  assert.ok(e.sender.state().waiting);
  e.clock.t -= 5 * 24 * 3600 * 1000;
  assert.strictEqual(e.sender.state().waiting, false);
  e.cleanup();
}));

test('diagnostics during a backlog drain: lastSentAt moves, lastError is never RATE', async () => withServer(async (srv) => {
  const e = makeEnv(srv, { queue: memQueue() });
  await e.sender.flushNow();
  for (let i = 0; i < 3200; i++) pushEvent(e.queue, `e${i}`);
  let sawWaiting = false;
  let last = e.sender.state().lastSentAt;
  for (let i = 0; i < 400 && events(e.queue).length; i++) {
    e.clock.t += 61000;
    await e.sender.flushNow();
    const s = e.sender.state();
    assert.notStrictEqual(s.lastError, 'RATE');
    if (s.waiting && e.clock.t - 61000 >= 0) sawWaiting = true;
    if (s.waiting) assert.ok(e.clock.t - s.lastSentAt < 15 * 60000, 'status still reported recently');
    last = s.lastSentAt;
  }
  assert.ok(sawWaiting);
  assert.ok(last);
  e.cleanup();
}));
