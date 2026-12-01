const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeService, ok } = require('./helpers');
const { checkIntegrity } = require('../electron/db');
const runMarker = require('../electron/runMarker');
const network = require('../electron/network');

const student = { first_name: 'A', last_name: 'B', status: 'active', join_date: '2026-01-01', monthly_fee: 1000 };
const count = (db) => db.prepare('SELECT COUNT(*) AS n FROM students').get().n;

test('the same rid runs a write once and returns the same result', () => {
  const { service, db } = makeService();
  const a = service.call('students.save', student, { rid: 'r1' });
  const b = service.call('students.save', student, { rid: 'r1' });
  assert.deepStrictEqual(b, { ok: true, result: a.result });
  assert.strictEqual(count(db), 1);
  service.call('students.save', student, { rid: 'r2' });
  service.call('students.save', student); // no rid: not deduplicated
  assert.strictEqual(count(db), 3);
});

test('a failed write leaves no rid behind, so the repeat runs again', () => {
  const { service, db } = makeService();
  const bad = service.call('students.save', { ...student, first_name: '' }, { rid: 'bad' });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM rpc_requests').get().n, 0);
  assert.strictEqual(service.call('students.save', student, { rid: 'bad' }).ok, true);
});

test('reads are not recorded; old rids are purged', () => {
  const { service, db } = makeService();
  service.call('students.list', {}, { rid: 'read' });
  service.call('students.save', student, { rid: 'w' });
  assert.deepStrictEqual(db.prepare('SELECT rid FROM rpc_requests').all().map((r) => r.rid), ['w']);
  db.prepare('UPDATE rpc_requests SET at = ?').run(Date.now() - 25 * 3600 * 1000);
  assert.strictEqual(service.purgeRpc(), 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM rpc_requests').get().n, 0);
});

test('lastAction is the newest entry of the activity log', () => {
  const { service } = makeService();
  assert.strictEqual(service.lastAction(), null);
  service.call('students.save', student, { user: 'Anna' });
  const last = service.lastAction();
  assert.strictEqual(last.user, 'Anna');
  assert.ok(last.action && last.label && last.at);
});

test('integrity check of a good database is ok', () => {
  const { db } = makeService();
  assert.strictEqual(checkIntegrity(db), 'ok');
});

test('run marker: unclean after a start without a clean quit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-marker-'));
  assert.strictEqual(runMarker.begin(dir, { version: '1', now: 100 }), null); // first start
  const prev = runMarker.begin(dir, { version: '2', now: 200 }); // the first run never quit
  assert.strictEqual(prev.startedAt, 100);
  assert.strictEqual(runMarker.describeStop(prev, { dbCheck: 'ok' }).unclean, true);
  runMarker.clear(dir);
  assert.strictEqual(runMarker.begin(dir, { version: '3' }), null); // clean quit before
  runMarker.clear(dir);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(runMarker.describeStop(null), null);
});

test('run marker: a half-written marker still counts as an unclean stop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-marker-'));
  fs.writeFileSync(runMarker.markerFile(dir), '{"startedAt": 1');
  assert.ok(runMarker.begin(dir, { version: '1' }));
});

test('LAN: a reply lost after the host saved does not save twice', async () => {
  const { service, db } = makeService();
  const port = 40000 + Math.floor(Math.random() * 20000);
  const host = await network.startHost({ service, port, getKey: () => 'k', getVersion: () => 1, getInfo: () => ({}) });
  const realFetch = global.fetch;
  let dropped = false;
  global.fetch = async (url, opts) => {
    const res = await realFetch(url, opts);
    if (String(url).endsWith('/rpc') && !dropped) {
      dropped = true;
      await res.text();
      throw new Error('connection lost'); // the host handled it; the answer never arrives
    }
    return res;
  };
  const remote = network.createRemote({ host: '127.0.0.1', port, key: 'k', getUser: () => 'pc', owner: 'o', retryDelays: [10, 10] });
  try {
    const r = await remote.call('students.save', student);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(count(db), 1);
    assert.ok(dropped);
    // with no host at all: after the repeats the answer is HOST_UNREACHABLE
    global.fetch = async () => {
      throw new Error('down');
    };
    assert.deepStrictEqual(await remote.call('students.save', student), { ok: false, error: 'HOST_UNREACHABLE' });
  } finally {
    global.fetch = realFetch;
    remote.stop();
    host.close();
  }
});
