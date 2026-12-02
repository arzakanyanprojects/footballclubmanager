const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { makeService, ok } = require('./helpers');
const { createBackups, copyReplace } = require('../electron/backups');

function setup(now) {
  const { service, db, dir } = makeService();
  const bdir = path.join(dir, 'backups');
  const b = createBackups({ getDb: () => db, dir: bdir, ...(now ? { now } : {}) });
  const addGroup = (name) => ok(service.call('groups.save', { name, monthly_fee: 1000, championship: 0 }));
  const groupNames = (file) => {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(file);
    try {
      return d.prepare('SELECT name FROM groups ORDER BY name').all().map((r) => r.name);
    } finally {
      d.close();
    }
  };
  return { b, bdir, addGroup, groupNames };
}

const leftovers = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
const old = (file, days) => {
  const t = new Date(Date.now() - days * 24 * 3600 * 1000);
  fs.utimesSync(file, t, t);
};

test('daily file is rewritten under the same name after a change, with no .tmp left', () => {
  const { b, bdir, addGroup, groupNames } = setup();
  addGroup('A');
  const first = b.writeDaily();
  assert.match(path.basename(first), /^fcmanager-\d{4}-\d{2}-\d{2}-daily\.db$/);
  assert.deepEqual(groupNames(first), ['A']);
  addGroup('B');
  b.markChanged();
  assert.equal(b.flush(), first);
  assert.deepEqual(groupNames(first), ['A', 'B']);
  assert.equal(fs.readdirSync(bdir).filter((f) => f.endsWith('-daily.db')).length, 1);
  assert.deepEqual(leftovers(bdir), []);
  b.stop();
});

test('stop() writes a pending daily file; latest() writes one when none exists', () => {
  const { b, bdir, addGroup, groupNames } = setup();
  const l = b.latest();
  assert.ok(fs.existsSync(l));
  addGroup('X');
  b.markChanged();
  b.stop();
  assert.deepEqual(groupNames(l), ['X']);
  assert.deepEqual(leftovers(bdir), []);
});

test('a stale .tmp is replaced and the real file is never half-written', () => {
  const { b, bdir } = setup();
  fs.mkdirSync(bdir, { recursive: true });
  const file = path.join(bdir, 'fcmanager-test-manual.db');
  fs.writeFileSync(file + '.tmp', 'garbage');
  b.snapshot(file);
  assert.deepEqual(leftovers(bdir), []);
  assert.ok(fs.readFileSync(file).subarray(0, 15).toString() === 'SQLite format 3');
});

test('hourly only when data changed', () => {
  const { b, bdir } = setup();
  assert.ok(b.hourly(), 'the first hour after a (re)start gets a restore point');
  assert.equal(b.hourly(), null);
  b.markChanged();
  const f = b.hourly();
  assert.match(path.basename(f), /^fcmanager-\d{4}-\d{2}-\d{2}-\d{2}-hourly\.db$/);
  assert.ok(fs.existsSync(f));
  assert.equal(b.hourly(), null);
  assert.deepEqual(leftovers(bdir), []);
  b.stop();
  b.flush();
});

test('prune deletes old daily/hourly/auto, keeps recent files and manual backups', () => {
  const { b, bdir } = setup();
  fs.mkdirSync(bdir, { recursive: true });
  const mk = (n) => fs.writeFileSync(path.join(bdir, n), 'x');
  const names = {
    oldDaily: 'fcmanager-2020-01-01-daily.db',
    oldHourly: 'fcmanager-2020-01-01-05-hourly.db',
    oldAuto: 'fcmanager-2020-01-01-00-00-00-auto.db',
    oldManual: 'fcmanager-2020-01-01-00-00-00-manual.db',
    oldRestore: 'fcmanager-2020-01-01-00-00-00-before-restore.db',
    newDaily: 'fcmanager-2026-01-01-daily.db',
  };
  Object.values(names).forEach(mk);
  // The newest 30 daily / 48 hourly files stay whatever their age, so enough recent ones push the old ones beyond the minimum.
  for (let i = 0; i < 30; i++) mk(`fcmanager-2026-02-${String(i + 1).padStart(2, '0')}-daily.db`);
  for (let i = 0; i < 48; i++) mk(`fcmanager-2026-03-01-${String(i).padStart(2, '0')}-${i}-hourly.db`);
  for (const k of ['oldDaily', 'oldHourly', 'oldAuto', 'oldManual', 'oldRestore']) old(path.join(bdir, names[k]), 31);
  b.prune();
  const left = fs.readdirSync(bdir);
  assert.ok(!left.includes(names.oldDaily) && !left.includes(names.oldHourly) && !left.includes(names.oldAuto));
  assert.ok(left.includes(names.oldManual) && left.includes(names.oldRestore) && left.includes(names.newDaily));
});

test('prune keeps the newest 30 daily and 48 hourly files even when everything is 60 days old', () => {
  const { b, bdir } = setup();
  fs.mkdirSync(bdir, { recursive: true });
  for (let i = 0; i < 35; i++) {
    const f = path.join(bdir, `fcmanager-d${String(i).padStart(2, '0')}-daily.db`);
    fs.writeFileSync(f, 'x');
    old(f, 100 - i); // d00 is the oldest
  }
  for (let i = 0; i < 55; i++) {
    const f = path.join(bdir, `fcmanager-h${String(i).padStart(2, '0')}-hourly.db`);
    fs.writeFileSync(f, 'x');
    old(f, 100 - i);
  }
  b.prune();
  const left = fs.readdirSync(bdir);
  assert.equal(left.filter((n) => n.endsWith('-daily.db')).length, 30);
  assert.equal(left.filter((n) => n.endsWith('-hourly.db')).length, 48);
  assert.ok(!left.includes('fcmanager-d00-daily.db') && left.includes('fcmanager-d34-daily.db'));
  assert.ok(!left.includes('fcmanager-h00-hourly.db') && left.includes('fcmanager-h54-hourly.db'));
});

test('blocked (damaged database): snapshot, daily, hourly, latest and stop copy nothing', () => {
  const { service, db, dir } = makeService();
  const bdir = path.join(dir, 'backups');
  let damaged = false;
  const b = createBackups({ getDb: () => db, dir: bdir, blocked: () => damaged });
  const good = b.writeDaily();
  const before = fs.readFileSync(good);
  ok(service.call('groups.save', { name: 'Z', monthly_fee: 1000, championship: 0 }));
  damaged = true;
  b.markChanged();
  assert.throws(() => b.snapshot(path.join(bdir, 'fcmanager-x-manual.db')), /DB_DAMAGED/);
  assert.throws(() => b.writeDaily(), /DB_DAMAGED/);
  assert.throws(() => b.hourly(), /DB_DAMAGED/);
  assert.throws(() => b.latest(), /DB_DAMAGED/);
  b.stop(); // logs, does not throw
  // (backup-status.json[.bak] only records the refusals; no backup file is touched)
  assert.deepEqual(fs.readdirSync(bdir).filter((f) => !f.startsWith('backup-status.json')), [path.basename(good)]);
  assert.match(b.status().lastError, /DB_DAMAGED/);
  assert.ok(fs.readFileSync(good).equals(before));
  damaged = false;
  assert.ok(b.hourly());
});

test('manual backups: newest 30 kept', () => {
  const { b, bdir } = setup();
  fs.mkdirSync(bdir, { recursive: true });
  for (let i = 0; i < 33; i++) {
    const f = path.join(bdir, `fcmanager-m${String(i).padStart(2, '0')}-manual.db`);
    fs.writeFileSync(f, 'x');
    old(f, 40 - i);
  }
  b.prune();
  assert.equal(fs.readdirSync(bdir).length, 30);
  assert.ok(!fs.existsSync(path.join(bdir, 'fcmanager-m00-manual.db')));
});

test('takeCloudChange returns true once per change', () => {
  const { b } = setup();
  assert.equal(b.takeCloudChange(), true, 'a (re)start sends a fresh cloud copy');
  assert.equal(b.takeCloudChange(), false);
  b.markChanged();
  assert.equal(b.takeCloudChange(), true);
  assert.equal(b.takeCloudChange(), false);
  b.stop();
  b.flush();
});

test('copyReplace replaces the same file name and leaves no .tmp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-copy-'));
  const src = path.join(dir, 'src.db');
  const dest = path.join(dir, 'cloud', 'fcmanager-latest.db');
  fs.mkdirSync(path.dirname(dest));
  fs.writeFileSync(path.join(dir, 'cloud', 'fcmanager-old.db'), 'keep me');
  fs.writeFileSync(src, 'one');
  copyReplace(src, dest);
  fs.writeFileSync(src, 'two');
  copyReplace(src, dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(path.dirname(dest)).sort(), ['fcmanager-latest.db', 'fcmanager-old.db']);
});

test('cloudDailyToDelete: keeps the newest 14 by name, never touches other files', () => {
  const { cloudDailyToDelete, cloudDailyName } = require('../electron/backups');
  const names = [];
  for (let d = 1; d <= 16; d++) names.push(`fcmanager-2026-11-${String(d).padStart(2, '0')}-cloud.db`);
  const others = ['fcmanager-latest.db', 'fcmanager-2026-01-01.db', 'fcmanager-2026-01-01-cloud.db.bak', 'notes.txt', 'my-fcmanager-2026-01-01-cloud.db', 'fcmanager-2026-1-1-cloud.db'];
  const shuffled = [...others, ...names].reverse();
  assert.deepEqual(cloudDailyToDelete(shuffled).sort(), ['fcmanager-2026-11-01-cloud.db', 'fcmanager-2026-11-02-cloud.db']);
  assert.deepEqual(cloudDailyToDelete(names.slice(0, 14)), []);
  assert.deepEqual(cloudDailyToDelete(others), []);
  assert.deepEqual(cloudDailyToDelete([]), []);
  assert.deepEqual(cloudDailyToDelete(names, 15), ['fcmanager-2026-11-01-cloud.db']);
  assert.match(cloudDailyName(new Date(2026, 11, 1)), /^fcmanager-2026-12-01-cloud\.db$/);
});

test('backup success records lastLocalAt, failure records lastError, survives reopen', () => {
  const { b, bdir, addGroup } = setup();
  assert.deepEqual(b.status(), { lastLocalAt: null, lastError: null, lastCloudAt: null, lastCloudError: null });
  addGroup('A');
  const before = Date.now();
  b.writeDaily();
  assert.ok(b.status().lastLocalAt >= before);
  assert.equal(b.status().lastError, null);
  const okAt = b.status().lastLocalAt;

  // a failing snapshot (the target is a directory) records the error and keeps the last success time
  const bad = path.join(bdir, 'blocked.db');
  fs.mkdirSync(bad);
  assert.throws(() => b.snapshot(bad));
  assert.equal(b.status().lastLocalAt, okAt);
  assert.ok(b.status().lastError);
  b.recordCloud(false, 'NO_ONEDRIVE');
  assert.equal(b.status().lastCloudError, 'NO_ONEDRIVE');

  // reopened: same folder, new object, state is read from backup-status.json
  const again = createBackups({ getDb: () => null, dir: bdir });
  assert.equal(again.status().lastLocalAt, okAt);
  assert.ok(again.status().lastError);
  assert.equal(again.status().lastCloudError, 'NO_ONEDRIVE');
  assert.ok(fs.existsSync(path.join(bdir, 'backup-status.json')));

  // the next success clears the errors
  fs.rmSync(bad, { recursive: true });
  b.writeDaily();
  b.recordCloud(true);
  assert.equal(b.status().lastError, null);
  assert.equal(b.status().lastCloudError, null);
  assert.ok(b.status().lastCloudAt);
  assert.equal(leftovers(bdir).length, 0);
});

test('backup status: a broken file is ignored, a missing getDb is not an error, the file is not a backup', () => {
  const { b, bdir } = setup();
  fs.mkdirSync(bdir, { recursive: true });
  fs.writeFileSync(path.join(bdir, 'backup-status.json'), '{"lastLocalAt": 1');
  assert.equal(b.status().lastLocalAt, null);
  const none = createBackups({ getDb: () => null, dir: bdir });
  assert.throws(() => none.snapshot(path.join(bdir, 'x.db')));
  assert.equal(none.status().lastError, null); // "not the host" is not a backup failure
});

test('recordCloud: lastCloudAt is the newest success of any target, errors clear on a later success or when all targets are off', () => {
  let clock = new Date(2026, 11, 2, 10, 0, 0);
  const { b, bdir } = setup(() => clock);
  b.recordCloud(true); // OneDrive ok
  const first = b.status().lastCloudAt;
  clock = new Date(2026, 11, 2, 10, 5, 0);
  b.recordCloud(false, 'GDRIVE_FULL'); // Drive fails: error shown, last success kept
  assert.equal(b.status().lastCloudError, 'GDRIVE_FULL');
  assert.equal(b.status().lastCloudAt, first);
  clock = new Date(2026, 11, 2, 10, 10, 0);
  b.recordCloud(true); // any target succeeding clears it and moves the time
  assert.equal(b.status().lastCloudError, null);
  assert.equal(b.status().lastCloudAt, clock.getTime());
  b.recordCloud(false, new Error('x'));
  assert.ok(b.status().lastCloudError);
  b.clearCloudError(); // every cloud target switched off
  assert.equal(b.status().lastCloudError, null);
  assert.equal(b.status().lastCloudAt, clock.getTime());
  assert.equal(createBackups({ getDb: () => null, dir: bdir }).status().lastCloudError, null); // persisted
});
