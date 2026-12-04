const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createCopyUploader } = require('../electron/copies/uploader');
const format = require('../electron/copies/format');
const config = require('../electron/copies/config');
const ref = require('./helpers/copiesDecrypt');

const FIX = path.join(__dirname, 'fixtures', 'copies-v1');
const masterPub = fs.readFileSync(path.join(FIX, 'master.pub')); // the published TEST key: explicit parameter only
const KID = format.kidOf(masterPub);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-uploader-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

// ---- a local server that follows the real contract (src/apps/copies.js of the server repo) -----------
async function startServer() {
  const s = {
    reqs: [], keys: new Map(), copies: [], uploadHooks: [], keyHooks: [],
    token: 'tok-secret-123', events: null,
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    const log = (e) => { if (s.events) s.events.push(e); };
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const h = req.headers;
    const rec = { method: req.method, url: req.url, headers: h };
    s.reqs.push(rec);
    log(`req ${req.method} ${req.url}`);
    if (h.authorization !== `Bearer ${s.token}`) { req.resume(); return reply(401, { error: 'UNAUTHORIZED' }); }
    req.on('data', (c) => chunks.push(c));
    req.on('close', () => { rec.closedEarly = !req.complete; });
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      rec.body = body;
      if (req.url === '/v1/copies/key') {
        const hook = s.keyHooks.shift();
        if (hook && (await hook(req, res, reply))) return;
        const j = JSON.parse(body.toString());
        s.keys.set(j.dkId, j);
        return reply(200, { ok: true });
      }
      if (req.url === '/v1/copies') {
        const hook = s.uploadHooks.shift();
        if (hook && (await hook(req, res, reply, rec))) return;
        if (!s.keys.has(h['x-copy-dk-id'])) return reply(422, { error: 'KEY_UNKNOWN' });
        if (sha(body) !== h['x-copy-sha256']) return reply(400, { error: 'BAD_REQUEST' });
        if (String(body.length) !== h['content-length']) return reply(400, { error: 'BAD_REQUEST' });
        s.copies.push({ body, headers: h });
        return reply(200, { ok: true, id: s.copies.length });
      }
      reply(404, { error: 'NOT_FOUND' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  s.url = `http://127.0.0.1:${server.address().port}`;
  s.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  s.uploads = () => s.reqs.filter((r) => r.url === '/v1/copies');
  s.keyReqs = () => s.reqs.filter((r) => r.url === '/v1/copies/key');
  return s;
}

// ---- one uploader under test with an injected clock and manual timers ----------------------------
let n = 0;
async function setup(opts = {}) {
  const server = opts.server || await startServer();
  const home = path.join(root, `case-${n++}`);
  const dir = path.join(home, 'copies-tmp');
  fs.mkdirSync(home, { recursive: true });
  const db = path.join(home, 'live.db');
  fs.writeFileSync(db, crypto.randomBytes(opts.dbBytes || 20000));
  const clock = { t: opts.t0 ?? 1_800_000_000_000 };
  const timers = [];
  const store = { ...(opts.copies || {}) };
  const events = [];
  server.events = events;
  const ctx = {
    server, dir, db, clock, store, events, snapshots: 0, token: server.token, blocked: false,
    snapshotImpl: (file) => fs.copyFileSync(db, file),
  };
  ctx.make = (extra = {}) => createCopyUploader({
    url: server.url, dir, masterPublic: masterPub, allowTestKey: true,
    getToken: () => ctx.token,
    loadCopies: () => store,
    saveCopies: (patch) => { events.push('save'); Object.assign(store, patch); },
    snapshot: (file) => { ctx.snapshots++; ctx.snapshotImpl(file); },
    isBlocked: () => ctx.blocked,
    now: () => clock.t,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    ...extra,
  });
  ctx.up = ctx.make();
  // advances the clock by `ms` and runs the pending tick to its end
  ctx.tick = async (ms = 30000) => {
    clock.t += ms;
    const t = timers.shift();
    assert.ok(t, 'a tick is scheduled');
    await t.fn();
  };
  ctx.timers = timers;
  ctx.files = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  ctx.plainSha = () => sha(fs.readFileSync(db));
  if (!opts.noStart) { ctx.up.start(); ctx.up.setPolicy({ enabled: true }); }
  return ctx;
}

async function decryptCopy(ctx, copy) {
  const file = path.join(ctx.dir, '..', `got-${crypto.randomBytes(4).toString('hex')}.fcmbak`);
  fs.writeFileSync(file, copy.body);
  const parts = [];
  for await (const p of ref.decryptCopy(fs.createReadStream(file), Buffer.from(ctx.store.dataKey, 'base64'))) parts.push(p);
  return Buffer.concat(parts);
}

// first successful upload, then the clock is moved past the minimum interval
async function firstUpload(ctx) {
  ctx.up.markChanged();
  await ctx.tick(30000);
  assert.equal(ctx.server.copies.length, 1);
}

test('dormant without masterPublic: no files, no requests; also for the test key and a bad url', async () => {
  const c = await setup({ noStart: true });
  const none = c.make({ masterPublic: null });
  none.start(); none.setPolicy({ enabled: true }); none.markChanged();
  assert.equal(c.timers.length, 0);
  assert.equal(none.state().enabled, false);
  const emptyUrl = c.make({ url: '' });
  emptyUrl.start(); assert.equal(c.timers.length, 0);
  // the published TEST kid is refused unless a test passes it explicitly
  const test_ = c.make({ allowTestKey: false });
  test_.start(); test_.setPolicy({ enabled: true }); test_.markChanged();
  assert.equal(test_.state().lastError, 'KID');
  assert.equal(c.timers.length, 0);
  assert.equal(kidOfTest(), config.TEST_KID);
  assert.equal(c.server.reqs.length, 0);
  assert.equal(fs.existsSync(c.dir), false);
  await c.server.close();
});
const kidOfTest = () => KID;

test('http to a non-local address is dormant with lastError URL', async () => {
  const c = await setup({ noStart: true });
  const up = c.make({ url: 'http://example.com' });
  up.start(); up.setPolicy({ enabled: true }); up.markChanged();
  assert.equal(up.state().lastError, 'URL');
  assert.equal(c.timers.length, 0);
  assert.equal(c.server.reqs.length, 0);
  await c.server.close();
});

test('first run: data key saved BEFORE any request, key then copy uploaded, the copy decrypts to the snapshot', async () => {
  const c = await setup();
  assert.equal(c.timers[0].ms, 30000); // first check is >= 30 s after start
  c.up.markChanged();
  await c.tick(30000);
  const first = c.events.findIndex((e) => e.startsWith('req'));
  assert.ok(c.events.slice(0, first).includes('save'), 'saveCopies before the first request');
  assert.ok(c.store.dataKey && c.store.wrappedDk && c.store.dkId);
  assert.deepEqual(c.server.reqs.map((r) => `${r.method} ${r.url}`), ['PUT /v1/copies/key', 'PUT /v1/copies']);
  const key = JSON.parse(c.server.keyReqs()[0].body.toString());
  assert.deepEqual(Object.keys(key).sort(), ['dkId', 'kid', 'wrappedDk']);
  assert.equal(key.kid, KID);
  assert.equal(key.dkId, c.store.dkId);
  assert.equal(c.store.keySent, true);
  const copy = c.server.copies[0];
  assert.equal(sha(await decryptCopy(c, copy)), c.plainSha());
  const h = copy.headers;
  assert.equal(h['content-type'], 'application/octet-stream');
  assert.equal(h['content-length'], String(copy.body.length));
  assert.equal(h['x-copy-sha256'], sha(copy.body));
  assert.equal(h['x-copy-dk-id'], c.store.dkId);
  assert.equal(h['x-copy-plain-bytes'], '20000');
  assert.match(h['x-copy-created'], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  assert.equal(h['x-copy-shrunk'], undefined);
  assert.equal(h.authorization, `Bearer ${c.server.token}`);
  assert.deepEqual(c.files(), []); // plaintext and ciphertext temp files gone
  const st = c.up.state();
  assert.equal(st.lastBytes, copy.body.length);
  assert.equal(st.lastError, null);
  assert.equal(st.changedSinceAt, null);
  assert.equal(st.dkId, c.store.dkId);
  assert.equal(c.store.lastPlainBytes, 20000);
  await c.up.stop();
  await c.server.close();
});

test('an existing data key without a wrapped key is wrapped again (same key) and its key is sent first', async () => {
  const dk = format.makeDataKey();
  const c = await setup({ copies: { dataKey: dk.toString('base64'), keySent: true, dkId: 'deadbeefdeadbeef', wrappedDk: 'AAAA' } });
  await firstUpload(c);
  assert.equal(c.store.dataKey, dk.toString('base64'));
  assert.equal(c.server.keyReqs().length, 1);
  assert.notEqual(c.store.dkId, 'deadbeefdeadbeef');
  await c.server.close();
});

test('nothing uploaded when nothing changed; markChanged -> upload only after the minimum interval', async () => {
  const c = await setup();
  await c.tick(30000);
  await c.tick(3600000);
  assert.equal(c.server.reqs.length, 0);
  await firstUpload(c);
  c.up.markChanged();
  await c.tick(299000);
  assert.equal(c.server.copies.length, 1, 'too early');
  await c.tick(2000);
  assert.equal(c.server.copies.length, 2);
  // policy can raise the interval (applies from the next successful upload)
  c.up.setPolicy({ enabled: true, minIntervalSec: 900 });
  c.up.markChanged();
  await c.tick(301000);
  assert.equal(c.server.copies.length, 3);
  c.up.markChanged();
  await c.tick(600000);
  assert.equal(c.server.copies.length, 3);
  await c.tick(301000);
  assert.equal(c.server.copies.length, 4);
  await c.server.close();
});

test('changes during an upload keep changedSinceAt set -> another upload follows', async () => {
  const c = await setup();
  c.server.uploadHooks.push(async () => { c.up.markChanged(); return false; }); // a write lands mid-upload
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.server.copies.length, 1);
  assert.notEqual(c.up.state().changedSinceAt, null);
  await c.tick(301000);
  assert.equal(c.server.copies.length, 2);
  assert.equal(c.up.state().changedSinceAt, null);
  await c.server.close();
});

test('isBlocked() (damaged database): no snapshot, no request, lastError DAMAGED', async () => {
  const c = await setup();
  c.blocked = true;
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.snapshots, 0);
  assert.equal(c.server.reqs.length, 0);
  assert.equal(c.up.state().lastError, 'DAMAGED');
  assert.deepEqual(c.files(), []);
  // a snapshot that refuses with DB_DAMAGED is the same
  c.blocked = false;
  c.snapshotImpl = () => { throw new Error('DB_DAMAGED'); };
  await c.tick(30000);
  assert.equal(c.up.state().lastError, 'DAMAGED');
  assert.equal(c.server.uploads().length, 0);
  await c.server.close();
});

test('snapshot larger than 150 MB: no upload, lastError TOO_BIG, temp file removed', async () => {
  const c = await setup();
  c.snapshotImpl = (file) => { fs.writeFileSync(file, ''); fs.truncateSync(file, config.MAX_SNAPSHOT_BYTES + 1); };
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.up.state().lastError, 'TOO_BIG');
  assert.equal(c.server.uploads().length, 0);
  assert.deepEqual(c.files(), []);
  await c.server.close();
});

test('policy enabled:false -> no uploads; turned off mid-upload -> aborted quietly, temp files removed, no error', async () => {
  const c = await setup();
  c.up.setPolicy({ enabled: false });
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.server.reqs.length, 0);
  c.up.setPolicy({ enabled: true });
  let hung = null;
  c.server.uploadHooks.push((req, res) => { hung = res; return new Promise(() => {}); }); // never answers
  c.tick(30000).catch(() => {});
  await waitFor(() => c.server.uploads().length === 1);
  const before = c.up.state();
  c.up.setPolicy({ enabled: false });
  await waitFor(() => c.timers.length === 1); // the run finished and the next tick is scheduled
  assert.equal(c.up.state().lastError, null);
  assert.equal(before.lastError, null);
  assert.deepEqual(c.files(), []);
  assert.equal(c.server.copies.length, 0);
  assert.notEqual(c.up.state().changedSinceAt, null, 'still changed: nothing was lost');
  if (hung) hung.destroy();
  await c.server.close();
});

test('403 COPIES_OFF stops quietly until the policy says enabled again', async () => {
  const c = await setup();
  c.server.uploadHooks.push((req, res, reply) => { reply(403, { error: 'COPIES_OFF' }); return true; });
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.up.state().enabled, false);
  assert.equal(c.up.state().lastError, null);
  const n0 = c.server.reqs.length;
  await c.tick(30000);
  await c.tick(3600000);
  assert.equal(c.server.reqs.length, n0, 'no retry storm');
  c.up.setPolicy({ enabled: true });
  await c.tick(30000);
  assert.equal(c.server.copies.length, 1);
  await c.server.close();
});

test('key is uploaded before the first copy; 422 KEY_UNKNOWN uploads it again and retries once', async () => {
  const c = await setup();
  await firstUpload(c);
  c.server.keys.clear(); // the server lost the key
  c.server.reqs.length = 0;
  c.up.markChanged();
  await c.tick(301000);
  assert.deepEqual(c.server.reqs.map((r) => `${r.method} ${r.url}`), ['PUT /v1/copies', 'PUT /v1/copies/key', 'PUT /v1/copies']);
  assert.equal(c.server.copies.length, 2);
  // still unknown after the retry: stop for this run (no loop), fixed code, backoff
  c.server.uploadHooks.push((req, res, reply) => { reply(422, { error: 'KEY_UNKNOWN' }); return true; }, (req, res, reply) => { reply(422, { error: 'KEY_UNKNOWN' }); return true; });
  c.server.reqs.length = 0;
  c.up.markChanged();
  await c.tick(301000);
  assert.equal(c.server.reqs.length, 3);
  assert.equal(c.up.state().lastError, 'HTTP 422');
  assert.deepEqual(c.files(), []);
  await c.server.close();
});

test('429 with Retry-After waits (<= 1 h) without an error state; 503 BUSY likewise', async () => {
  const c = await setup();
  c.server.uploadHooks.push((req, res, reply) => { reply(429, { error: 'RATE' }, { 'retry-after': '120' }); return true; });
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.up.state().lastError, null);
  assert.equal(c.server.uploads().length, 1);
  await c.tick(90000); // 90 s < 120 s
  assert.equal(c.server.uploads().length, 1);
  await c.tick(31000);
  assert.equal(c.server.copies.length, 1);
  // absurd Retry-After is capped at one hour
  c.server.uploadHooks.push((req, res, reply) => { reply(503, { error: 'BUSY' }, { 'retry-after': '999999' }); return true; });
  c.up.markChanged();
  await c.tick(301000);
  assert.equal(c.up.state().lastError, null);
  const n1 = c.server.uploads().length;
  await c.tick(3500000);
  assert.equal(c.server.uploads().length, n1);
  await c.tick(101000);
  assert.equal(c.server.copies.length, 2);
  await c.server.close();
});

test('503 / 507 / network error: backoff 1 -> 5 -> 15 -> 60 min with a fixed error code', async () => {
  const c = await setup();
  const fail = (status, error) => (req, res, reply) => { reply(status, { error }); return true; };
  c.up.markChanged();
  for (let i = 0; i < 6; i++) c.server.uploadHooks.push(fail(503, 'DISK_FULL'));
  const waits = [60, 300, 900, 3600, 3600];
  await c.tick(30000);
  assert.equal(c.up.state().lastError, 'HTTP 503');
  for (const w of waits) {
    const before = c.server.uploads().length;
    await c.tick((w - 1) * 1000);
    assert.equal(c.server.uploads().length, before, `still waiting (${w}s)`);
    await c.tick(1000);
    assert.equal(c.server.uploads().length, before + 1, `retried after ${w}s`);
  }
  assert.deepEqual(c.files(), []);
  // 507 -> QUOTA
  c.server.uploadHooks.length = 0;
  c.server.uploadHooks.push(fail(507, 'QUOTA'));
  await c.tick(3600000);
  assert.equal(c.up.state().lastError, 'QUOTA');
  // success resets the ladder and the error
  await c.tick(3600000);
  assert.equal(c.up.state().lastError, null);
  assert.equal(c.server.copies.length, 1);
  await c.server.close();
});

test('network errors and connection resets (early refusal) are transient: NETWORK, then backoff', async () => {
  const c = await setup();
  c.server.uploadHooks.push((req, res) => { res.socket.destroy(); return true; }); // ECONNRESET-like
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.up.state().lastError, 'NETWORK');
  assert.equal(c.server.uploads().length, 1);
  await c.tick(59000);
  assert.equal(c.server.uploads().length, 1);
  await c.tick(1000);
  assert.equal(c.server.copies.length, 1);
  assert.equal(c.up.state().lastError, null);
  // fetch itself failing
  const c2 = await setup({ server: await startServer() });
  await c2.up.stop();
  const up2 = c2.make({ fetchImpl: async () => { throw Object.assign(new Error('EPIPE secret-token'), { code: 'EPIPE' }); } });
  up2.start(); up2.setPolicy({ enabled: true }); up2.markChanged();
  await c2.tick(30000);
  assert.equal(up2.state().lastError, 'NETWORK');
  await c.server.close();
  await c2.server.close();
});

test('400 on the upload = REJECTED with backoff', async () => {
  const c = await setup();
  c.server.uploadHooks.push((req, res, reply) => { reply(400, { error: 'BAD_REQUEST' }); return true; });
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.up.state().lastError, 'REJECTED');
  await c.tick(59000);
  assert.equal(c.server.uploads().length, 1);
  await c.tick(1000);
  assert.equal(c.server.copies.length, 1);
  await c.server.close();
});

test('plain size < 50 % of the last upload -> X-Copy-Shrunk: 1', async () => {
  const c = await setup({ dbBytes: 40000 });
  await firstUpload(c);
  assert.equal(c.server.copies[0].headers['x-copy-shrunk'], undefined);
  fs.writeFileSync(c.db, crypto.randomBytes(15000)); // 37 %
  c.up.markChanged();
  await c.tick(301000);
  assert.equal(c.server.copies[1].headers['x-copy-shrunk'], '1');
  assert.equal(c.server.copies[1].headers['x-copy-plain-bytes'], '15000');
  fs.writeFileSync(c.db, crypto.randomBytes(10000)); // 67 % of 15000: not shrunk
  c.up.markChanged();
  await c.tick(301000);
  assert.equal(c.server.copies[2].headers['x-copy-shrunk'], undefined);
  await c.server.close();
});

test('hard kill simulation: every leftover is swept at start, live db untouched', async () => {
  const c = await setup({ noStart: true });
  fs.mkdirSync(c.dir, { recursive: true });
  const old = path.join(c.dir, 'copy-1-aaaa.db');
  const oldEnc = path.join(c.dir, 'copy-1-aaaa.fcmbak');
  const oldTmp = path.join(c.dir, 'copy-1-bbbb.db.tmp');
  const fresh = path.join(c.dir, 'copy-2-cccc.fcmbak');
  for (const f of [old, oldEnc, oldTmp, fresh]) fs.writeFileSync(f, 'partial');
  const longAgo = new Date(c.clock.t - 2 * 3600 * 1000);
  for (const f of [old, oldEnc, oldTmp]) fs.utimesSync(f, longAgo, longAgo);
  const fresh30 = new Date(c.clock.t - 1800 * 1000);
  fs.utimesSync(fresh, fresh30, fresh30);
  const dbBefore = c.plainSha();
  c.up.start();
  assert.deepEqual(c.files(), []);
  c.up.setPolicy({ enabled: true });
  await firstUpload(c);
  assert.equal(c.plainSha(), dbBefore);
  assert.equal(sha(await decryptCopy(c, c.server.copies[0])), dbBefore);
  assert.deepEqual(c.files(), []);
  await c.server.close();
});

test('clock jumps back 9 days: no upload storm, uploads continue at the normal rhythm', async () => {
  const c = await setup();
  await firstUpload(c);
  c.up.markChanged();
  await c.tick(-9 * 86400 * 1000); // wrong clock
  // the wait is re-based on the new clock: one more upload after ~5 min, not one per tick
  for (let i = 0; i < 11; i++) await c.tick(30000);
  assert.equal(c.server.copies.length, 2);
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.server.copies.length, 2, 'interval is kept');
  // and a wrong clock in the other direction (far future) does not upload faster than the interval either
  await c.tick(8 * 86400 * 1000);
  const n1 = c.server.copies.length;
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.server.copies.length, n1);
  await c.server.close();
});

test('a throwing snapshot or fetch never propagates', async () => {
  const c = await setup();
  c.snapshotImpl = () => { throw new Error('boom /secret/path'); };
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.up.state().lastError, 'SNAPSHOT');
  assert.equal(c.server.uploads().length, 0);
  c.snapshotImpl = (f) => fs.copyFileSync(c.db, f);
  await c.up.stop();
  const up = c.make({ fetchImpl: () => { throw new Error('sync throw'); } });
  up.start(); up.setPolicy({ enabled: true }); up.markChanged();
  await c.tick(3600000);
  assert.equal(up.state().lastError, 'NETWORK');
  await up.stop();
  const up2 = c.make({ loadCopies: () => { throw new Error('config unreadable'); } });
  up2.start(); up2.setPolicy({ enabled: true }); up2.markChanged();
  await c.tick(3600000);
  assert.equal(up2.state().lastError, 'INTERNAL');
  assert.doesNotThrow(() => { up.markChanged(); up.setPolicy(null); up.setPolicy({ enabled: 'x' }); });
  await c.server.close();
});

test('server unreachable for days: temp files never accumulate', async () => {
  const c = await setup();
  await c.up.stop();
  const up = c.make({ url: 'http://127.0.0.1:1' }); // nobody listens
  up.start(); up.setPolicy({ enabled: true }); up.markChanged();
  for (let i = 0; i < 40; i++) {
    await c.tick(3600000 + 30000);
    assert.deepEqual(c.files(), [], `tick ${i}`);
  }
  assert.equal(up.state().lastError, 'NETWORK');
  assert.equal(c.snapshots, 0); // the key could not be sent, so no snapshot was made
  // the server takes the key but every upload dies half way: still no leftovers
  await up.stop();
  const up3 = c.make();
  up3.start(); up3.setPolicy({ enabled: true }); up3.markChanged();
  for (let i = 0; i < 40; i++) c.server.uploadHooks.push((req, res) => { res.socket.destroy(); return true; });
  for (let i = 0; i < 40; i++) {
    await c.tick(3600000 + 30000);
    assert.deepEqual(c.files(), [], 'tick ' + i);
  }
  assert.equal(c.snapshots, 40);
  assert.equal(up3.state().lastError, 'NETWORK');
  await c.server.close();
});

test('no token: waits without snapshot or request; works once the token appears', async () => {
  const c = await setup();
  c.token = null;
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.snapshots, 0);
  assert.equal(c.server.reqs.length, 0);
  assert.equal(c.up.state().lastError, null);
  c.token = c.server.token;
  await c.tick(30000);
  assert.equal(c.server.copies.length, 1);
  await c.server.close();
});

test('401 from the server: fixed code AUTH, backoff', async () => {
  const c = await setup();
  c.token = 'wrong';
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.up.state().lastError, 'AUTH');
  assert.equal(c.server.uploads().length, 0); // the key request was refused first
  await c.server.close();
});

test('stop() aborts an upload in flight and resolves; later calls are harmless', async () => {
  const c = await setup();
  c.server.uploadHooks.push((req, res) => { c.hung = res; return new Promise(() => {}); });
  c.up.markChanged();
  c.tick(30000).catch(() => {});
  await waitFor(() => c.server.uploads().length === 1);
  await c.up.stop();
  assert.deepEqual(c.files(), []);
  assert.equal(c.up.state().lastError, null);
  assert.equal(c.timers.length, 0);
  c.up.markChanged();
  c.up.setPolicy({ enabled: true });
  if (c.hung) c.hung.destroy();
  await c.server.close();
});

test('secrets (token, data key, wrapped key) never appear in state() or errors', async () => {
  const c = await setup();
  await firstUpload(c);
  const dump = JSON.stringify(c.up.state());
  for (const secret of [c.server.token, c.store.dataKey, c.store.wrappedDk]) assert.ok(!dump.includes(secret));
  c.server.uploadHooks.push((req, res, reply) => { reply(500, { error: 'x', detail: c.server.token }); return true; });
  c.up.markChanged();
  await c.tick(301000);
  const dump2 = JSON.stringify(c.up.state());
  assert.ok(!dump2.includes(c.server.token));
  assert.match(c.up.state().lastError, /^[A-Z_ 0-9]{1,20}$/);
  await c.server.close();
});

test('ticks never overlap: one upload at a time', async () => {
  const c = await setup();
  let release;
  c.server.uploadHooks.push(() => new Promise((r) => { release = r; }).then(() => false));
  c.up.markChanged();
  const p = c.tick(30000);
  await waitFor(() => c.server.uploads().length === 1);
  assert.equal(c.timers.length, 0, 'no second tick scheduled while a run is active');
  release();
  await p;
  assert.equal(c.server.copies.length, 1);
  await c.server.close();
});

test('live database over 150 MB: TOO_BIG without a snapshot, looked at again only after 6 h (not the retry ladder)', async () => {
  let size = config.MAX_SNAPSHOT_BYTES + 1;
  let asked = 0;
  const c = await setup({ noStart: true });
  await c.up.stop();
  const up = c.make({ liveSize: () => { asked++; return size; } });
  up.start(); up.setPolicy({ enabled: true }); up.markChanged();
  await c.tick(30000);
  assert.equal(up.state().lastError, 'TOO_BIG');
  assert.equal(c.snapshots, 0);
  assert.equal(c.server.reqs.filter((r) => r.url === '/v1/copies').length, 0);
  assert.deepEqual(c.files(), []);
  assert.equal(asked, 1);
  await c.tick(3600 * 1000); // past the whole ladder, still held
  await c.tick(3600 * 1000);
  assert.equal(asked, 1);
  size = 1000;
  await c.tick(4 * 3600 * 1000 + 1000);
  assert.equal(asked, 2);
  assert.equal(c.server.copies.length, 1);
  assert.equal(up.state().lastError, null);
  await c.server.close();
});

test('the key is sent again once per uploader start, and after 2 consecutive NETWORK failures of the upload', async () => {
  const c = await setup();
  await firstUpload(c);
  assert.equal(c.server.keyReqs().length, 1);
  c.clock.t += 400000;
  c.up.markChanged();
  await c.tick(30000);
  assert.equal(c.server.keyReqs().length, 1, 'not again within one start');
  await c.up.stop();
  const up2 = c.make();
  up2.start(); up2.setPolicy({ enabled: true }); up2.markChanged();
  await c.tick(30000);
  assert.equal(c.server.keyReqs().length, 2, 'once per start, before the first upload');
  assert.ok(c.server.reqs.indexOf(c.server.keyReqs()[1]) < c.server.reqs.lastIndexOf(c.server.uploads().at(-1)));
  // two network failures in a row on the upload -> keySent false -> key again
  c.clock.t += 400000;
  up2.markChanged();
  c.server.uploadHooks.push((req, res) => { res.socket.destroy(); return true; });
  c.server.uploadHooks.push((req, res) => { res.socket.destroy(); return true; });
  await c.tick(30000);
  assert.equal(c.store.keySent, true);
  await c.tick(60000);
  assert.equal(c.store.keySent, false);
  await c.tick(300000);
  assert.equal(c.server.keyReqs().length, 3);
  assert.equal(c.store.keySent, true);
  await c.server.close();
});

test('stop() ends an encryption run: no upload, no files, plaintext gone', async () => {
  const c = await setup({ dbBytes: 3_000_000 });
  c.up.markChanged();
  const t = c.tick(30000);
  await waitFor(() => c.snapshots === 1);
  await c.up.stop();
  await t.catch(() => {});
  assert.equal(c.server.uploads().length, 0);
  assert.deepEqual(c.files(), []);
  assert.equal(c.up.state().lastError, null);
  await c.server.close();
});

test('start() sweeps every file in the temp folder, even fresh ones; later sweeps keep the 1 h rule', async () => {
  const c = await setup({ noStart: true });
  fs.mkdirSync(c.dir, { recursive: true });
  fs.writeFileSync(path.join(c.dir, 'copy-9-zzzz.db'), 'x');
  c.up.start();
  assert.deepEqual(c.files(), []);
  c.up.setPolicy({ enabled: true });
  c.up.markChanged();
  const keep = path.join(c.dir, 'copy-9-keep.db');
  fs.writeFileSync(keep, 'x');
  fs.utimesSync(keep, new Date(c.clock.t), new Date(c.clock.t)); // the test clock is not the real one
  await c.tick(30000);
  assert.deepEqual(c.files(), ['copy-9-keep.db'], 'a fresh file is kept by the after-run sweep');
  await c.server.close();
});
