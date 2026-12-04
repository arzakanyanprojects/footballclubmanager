const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { collectStatus, createClientTracker } = require('../electron/telemetry/status');

const NOW = Date.UTC(2026, 11, 2, 10, 0, 0);
const SERVER_KEYS = new Set([
  'appVersion', 'role', 'clubName', 'pcName', 'windows', 'startedAt', 'uptimeSec', 'lastStartAfterPowerCut',
  'dbSizeBytes', 'lastLocalBackupAt', 'lastCloudBackupAt', 'lastBackupError', 'clientsConnected', 'hostReachable',
  'diskFreeBytes', 'queueSize', 'localIps', 'hostAddress',
]);

function tmpDb(dbBytes, walBytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-status-'));
  const dbFile = path.join(dir, 'fcmanager.db');
  fs.writeFileSync(dbFile, Buffer.alloc(dbBytes));
  if (walBytes) fs.writeFileSync(dbFile + '-wal', Buffer.alloc(walBytes));
  return dbFile;
}

const base = {
  appVersion: '1.2.3',
  config: { clubName: 'Ararat FC', pcId: 'abcd1234-0000', pcName: 'ANI-PC' },
  runMarkerInfo: { startedAt: NOW - 90000, lastStop: null },
  queueSize: 3,
  now: () => NOW,
  statfs: () => ({ bavail: 1000, bsize: 4096 }),
  windows: 'Windows 11 Pro 10.0.26100',
};

test('host status has dbSizeBytes incl. wal and clientsConnected count', () => {
  const dbFile = tmpDb(1000, 234);
  const tracker = createClientTracker({ now: () => NOW });
  tracker.seen({ pcId: 'a', pcName: 'PC-A', appVersion: '1.2.3', at: NOW - 60000 }); // a name, if given, is dropped
  tracker.seen({ pcId: 'b', pcName: 'PC-B', appVersion: '1.2.2', at: NOW - 20 * 60000 }); // too old
  tracker.seen({ pcId: 'a', pcName: 'PC-A', appVersion: '1.2.3', at: NOW - 1000 });
  const s = collectStatus({
    ...base, role: 'host', dbFile, clients: tracker.list(),
    backups: { status: () => ({ lastLocalAt: NOW - 5000, lastError: null, lastCloudAt: NOW - 9000, lastCloudError: null }) },
  });
  assert.equal(s.role, 'host');
  assert.equal(s.dbSizeBytes, 1234);
  assert.equal(s.clientsConnected.length, 1);
  assert.deepEqual(s.clientsConnected[0], { pcId: 'a', pcName: 'Secondary PC a', appVersion: '1.2.3', lastSeenAt: new Date(NOW - 1000).toISOString() });
  assert.equal(s.lastLocalBackupAt, new Date(NOW - 5000).toISOString());
  assert.equal(s.lastCloudBackupAt, new Date(NOW - 9000).toISOString());
  assert.equal(s.lastBackupError, null);
  assert.equal(s.diskFreeBytes, 1000 * 4096);
  assert.equal(s.uptimeSec, 90);
  assert.equal(s.startedAt, new Date(NOW - 90000).toISOString());
  assert.equal(s.queueSize, 3);
  assert.equal(s.clubName, 'Ararat FC');
  assert.equal(s.pcName, 'Main PC'); assert.ok(!JSON.stringify(s).includes('ANI-PC'));
  assert.equal(s.lastStartAfterPowerCut, null);
  assert.equal('hostReachable' in s, false);
});

test('clientsConnected filters stale rows even when the list is passed raw', () => {
  const s = collectStatus({
    ...base, role: 'host', dbFile: tmpDb(1, 0),
    clients: [{ pcId: 'a', at: NOW - 1000 }, { pcId: 'old', at: NOW - 11 * 60000 }],
  });
  assert.deepEqual(s.clientsConnected.map((c) => c.pcId), ['a']);
});

test('db without wal, missing db file and unclean stop', () => {
  const dbFile = tmpDb(500, 0);
  const s = collectStatus({ ...base, role: 'host', dbFile, runMarkerInfo: { startedAt: NOW - 1000, lastStop: { unclean: true, at: NOW - 99999 } } });
  assert.equal(s.dbSizeBytes, 500);
  assert.equal(s.lastStartAfterPowerCut, new Date(NOW - 1000).toISOString());
  const none = collectStatus({ ...base, role: 'host', dbFile: path.join(os.tmpdir(), 'nope-' + Date.now(), 'x.db') });
  assert.equal(none.dbSizeBytes, null);
});

test('local IPs (IPv4, no loopback) and, for a client, the main computer address it connects to', () => {
  const interfaces = {
    Ethernet: [{ family: 'IPv4', address: '192.168.1.23', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }],
    'Wi-Fi': [{ family: 4, address: '10.0.0.5', internal: false }, { family: 'IPv4', address: '192.168.1.23', internal: false }],
    Loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  };
  const c = collectStatus({ ...base, role: 'client', hostAddress: '192.168.1.10', interfaces });
  assert.deepEqual(c.localIps, ['192.168.1.23', '10.0.0.5']);
  assert.equal(c.hostAddress, '192.168.1.10');
  const h = collectStatus({ ...base, role: 'host', interfaces });
  assert.deepEqual(h.localIps, ['192.168.1.23', '10.0.0.5']);
  assert.equal('hostAddress' in h, false);
  // A broken network list never stops the status.
  assert.deepEqual(collectStatus({ ...base, role: 'client', interfaces: { x: null } }).localIps, []);
});

test('client status has hostReachable and no db fields', () => {
  const s = collectStatus({ ...base, role: 'client', hostReachable: false });
  assert.equal(s.role, 'client');
  assert.equal(s.hostReachable, false);
  for (const k of ['dbSizeBytes', 'lastLocalBackupAt', 'lastCloudBackupAt', 'lastBackupError', 'clientsConnected', 'diskFreeBytes']) {
    assert.equal(k in s, false, k);
  }
});

test('status contains no club user names or student data (keys whitelist)', () => {
  const dbFile = tmpDb(10, 0);
  const s = collectStatus({
    ...base, role: 'host', dbFile,
    config: { clubName: 'Ararat FC', pcName: 'MAIN-PC', operator: 'Aram Petrosyan', accessKey: 'SECRET', owner: 'x' },
    clients: [{ pcId: 'a', pcName: 'PC', appVersion: '1', at: NOW, user: 'Aram', phone: '091' }],
    backups: { status: () => ({ lastLocalAt: null, lastError: 'ENOENT: no such file C:\\Users\\Aram Petrosyan\\x.db', lastCloudAt: null, lastCloudError: null }) },
    student: { name: 'Aram' },
  });
  for (const k of Object.keys(s)) assert.ok(SERVER_KEYS.has(k), `unexpected key ${k}`);
  for (const c of s.clientsConnected) assert.deepEqual(Object.keys(c).sort(), ['appVersion', 'lastSeenAt', 'pcId', 'pcName']);
  const text = JSON.stringify(s);
  for (const bad of ['Petrosyan', 'SECRET', '091']) assert.ok(!text.includes(bad), bad);
});

test('types match the server schema and a failed statfs does not throw', () => {
  const s = collectStatus({ ...base, role: 'host', dbFile: tmpDb(1, 0), statfs: () => { throw new Error('no'); }, config: {} });
  assert.equal(s.diskFreeBytes, null);
  assert.equal(s.clubName, null);
  assert.ok(typeof s.appVersion === 'string' && s.appVersion.length <= 50);
  assert.ok(Number.isInteger(s.queueSize));
});

test('local error wins over cloud error in lastBackupError', () => {
  const mk = (st) => collectStatus({ ...base, role: 'host', dbFile: tmpDb(1, 0), backups: { status: () => st } });
  assert.equal(mk({ lastLocalAt: null, lastError: 'DB_DAMAGED', lastCloudAt: null, lastCloudError: 'NO_ONEDRIVE' }).lastBackupError, 'DB_DAMAGED');
  assert.equal(mk({ lastLocalAt: 1, lastError: null, lastCloudAt: null, lastCloudError: 'NO_ONEDRIVE' }).lastBackupError, 'NO_ONEDRIVE');
});

// ---------------------------------------------------------------- AR7 fixes
test('createClientTracker: memory is capped at 500 entries, expired dropped first, then the oldest', () => {
  let t = NOW;
  const tracker = createClientTracker({ now: () => t });
  for (let i = 0; i < 1000; i++) tracker.seen({ pcId: `pc-${i}`, at: NOW + i }); // all within the 10 min window
  t = NOW + 1000;
  const list = tracker.list();
  assert.equal(list.length, 500);
  assert.ok(list.some((c) => c.pcId === 'pc-999'));
  assert.ok(!list.some((c) => c.pcId === 'pc-0'));
  // expired entries go first when the cap is reached
  const t2 = createClientTracker({ now: () => t });
  for (let i = 0; i < 500; i++) t2.seen({ pcId: `old-${i}`, at: t - 20 * 60000 });
  t2.seen({ pcId: 'fresh', at: t });
  assert.deepEqual(t2.list().map((c) => c.pcId), ['fresh']);
});

test('a missing startedAt stays null (not 1970)', () => {
  for (const rm of [null, {}, { startedAt: null, lastStop: { unclean: true, at: 1 } }]) {
    const s = collectStatus({ ...base, role: 'host', dbFile: tmpDb(1, 0), runMarkerInfo: rm });
    assert.equal(s.startedAt, null);
    assert.equal(s.uptimeSec, null);
    assert.equal(s.lastStartAfterPowerCut, null);
  }
});
