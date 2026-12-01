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
  for (const k of ['oldDaily', 'oldHourly', 'oldAuto', 'oldManual', 'oldRestore']) old(path.join(bdir, names[k]), 31);
  b.prune();
  const left = fs.readdirSync(bdir);
  assert.ok(!left.includes(names.oldDaily) && !left.includes(names.oldHourly) && !left.includes(names.oldAuto));
  assert.ok(left.includes(names.oldManual) && left.includes(names.oldRestore) && left.includes(names.newDaily));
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
