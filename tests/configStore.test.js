const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createConfigStore } = require('../electron/configStore');
const { readJsonSafe, writeJsonSafe } = require('../electron/safeFile');

const defaults = { mode: null, accessKey: '', port: 47800 };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-cfg-'));

test('safe file: a save keeps the previous good version as .bak and leaves no .tmp', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.json');
  writeJsonSafe(f, { a: 1 });
  writeJsonSafe(f, { a: 2 });
  assert.deepStrictEqual(readJsonSafe(f), { data: { a: 2 }, from: 'main', broken: false });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8')), { a: 1 });
  assert.ok(!fs.existsSync(f + '.tmp'));
});

test('safe file: a file saved by hand with a BOM is still read, not replaced by the older .bak', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.json');
  writeJsonSafe(f, { a: 1 });
  writeJsonSafe(f, { a: 1 }); // a good .bak exists
  fs.writeFileSync(f, '﻿' + JSON.stringify({ a: 2, name: 'Փյունիկ' }), 'utf8');
  assert.deepStrictEqual(readJsonSafe(f), { data: { a: 2, name: 'Փյունիկ' }, from: 'main', broken: false });
});

test('safe file: a broken file never overwrites a good backup', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.json');
  writeJsonSafe(f, { a: 1 });
  writeJsonSafe(f, { a: 2 }); // .bak = {a:1}
  fs.writeFileSync(f, '\0\0\0\0'); // power cut: zero-filled file
  writeJsonSafe(f, { a: 3 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8')), { a: 1 });
});

test('config: the host keeps its mode and code when config.json is zero-filled by a power cut', () => {
  const dir = tmp();
  const store = createConfigStore({ dir, defaults, hasDatabase: () => true });
  store.save({ ...defaults, mode: 'host', accessKey: 'ABC234' });
  store.save({ ...defaults, mode: 'host', accessKey: 'ABC234', language: 'hy' });
  fs.writeFileSync(store.file, Buffer.alloc(300)); // broken main file
  const { config, recovered } = store.load();
  assert.strictEqual(config.mode, 'host');
  assert.strictEqual(config.accessKey, 'ABC234');
  assert.deepStrictEqual(recovered, ['config-bak']);
});

test('config: with config.json and its backup both lost, the saved code and host mode come back', () => {
  const dir = tmp();
  const store = createConfigStore({ dir, defaults, hasDatabase: () => true });
  store.saveKey('XYZ789');
  fs.writeFileSync(store.file, ''); // empty file, no backup
  const { config, recovered } = store.load();
  assert.strictEqual(config.mode, 'host');
  assert.strictEqual(config.accessKey, 'XYZ789');
  assert.deepStrictEqual(recovered, ['mode', 'accessKey']);
});

test('config: a stale backup does not bring back the code from before «new code»', () => {
  const dir = tmp();
  const store = createConfigStore({ dir, defaults, hasDatabase: () => true });
  store.save({ ...defaults, mode: 'host', accessKey: 'OLD234' });
  store.saveKey('OLD234');
  store.save({ ...defaults, mode: 'host', accessKey: 'NEW567' }); // .bak still holds OLD234
  store.saveKey('NEW567');
  fs.writeFileSync(store.file, '');
  assert.strictEqual(store.load().config.accessKey, 'NEW567');
});

test('config: config.json and its backup deleted, database + code file present → still the main computer', () => {
  const dir = tmp();
  const store = createConfigStore({ dir, defaults, hasDatabase: () => true });
  store.saveKey('KEEP89');
  const { config } = store.load();
  assert.strictEqual(config.mode, 'host');
  assert.strictEqual(config.accessKey, 'KEEP89');
});

test('config: a PC without the database is not turned into the main computer', () => {
  const dir = tmp();
  const store = createConfigStore({ dir, defaults, hasDatabase: () => false });
  fs.writeFileSync(store.file, '{"mode":"cli');
  const { config } = store.load();
  assert.strictEqual(config.mode, null);
});

test('config: a retired host key is not used to recover as host, but can be restored', () => {
  const dir = tmp();
  const store = createConfigStore({ dir, defaults, hasDatabase: () => true });
  store.saveKey('OLD123', 'id-1');
  store.saveKey('OLD124'); // leaves host-key.json.bak behind
  assert.strictEqual(store.retireKey(), true);
  assert.strictEqual(store.readKey(), null);
  assert.strictEqual(store.readRetiredKey(), 'OLD124');
  // config.json and its backup gone, database present: without an active code file this is not the main computer
  const { config } = store.load();
  assert.strictEqual(config.mode, null);
  assert.strictEqual(store.restoreRetiredKey(), true);
  assert.strictEqual(store.readKey(), 'OLD124');
  assert.strictEqual(store.readHostId(), 'id-1');
  assert.strictEqual(store.readRetiredKey(), null);
});

test('config: a first run (no file at all) is a normal first run', () => {
  const store = createConfigStore({ dir: tmp(), defaults, hasDatabase: () => true });
  assert.deepStrictEqual(store.load(), { config: defaults, recovered: [] });
});
