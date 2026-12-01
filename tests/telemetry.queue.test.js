const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDatabase } = require('../electron/db');
const { createDbQueue, createFileQueue } = require('../electron/telemetry/queue');
const { readJsonSafe } = require('../electron/safeFile');
const cfg = require('../electron/telemetry/config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-tq-'));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

const kinds = {
  db: (opts) => {
    const dir = tmp();
    const db = openDatabase(path.join(dir, 't.db'));
    return { q: createDbQueue(db, opts), reopen: () => createDbQueue(db, opts), cleanup: () => { db.close(); rm(dir); } };
  },
  file: (opts) => {
    const dir = tmp();
    const file = path.join(dir, 'q.json');
    return { q: createFileQueue(file, opts), reopen: () => createFileQueue(file, opts), cleanup: () => rm(dir), file };
  },
};

for (const [name, make] of Object.entries(kinds)) {
  test(`${name} queue: push then take returns it`, () => {
    const t = make();
    try {
      const u = t.q.push('event', { a: 1 }, 'error');
      assert.deepStrictEqual(t.q.take(10), [{ uuid: u, kind: 'event', body: { a: 1 } }]);
      assert.strictEqual(t.q.size().rows, 1);
      assert.ok(t.q.size().bytes > 0);
    } finally { t.cleanup(); }
  });

  test(`${name} queue: ack removes only acked uuids`, () => {
    const t = make();
    try {
      const a = t.q.push('event', { n: 1 }, 'error');
      const b = t.q.push('event', { n: 2 }, 'warn');
      const c = t.q.push('event', { n: 3 }, 'error');
      t.q.ack([a, c]);
      assert.deepStrictEqual(t.q.take(10).map((r) => r.uuid), [b]);
      t.q.clear();
      assert.deepStrictEqual(t.q.size(), { rows: 0, bytes: 0 });
    } finally { t.cleanup(); }
  });

  test(`${name} queue: take without ack keeps rows (resend after power cut)`, () => {
    const t = make();
    try {
      const a = t.q.push('event', { n: 1 }, 'error');
      assert.strictEqual(t.q.take(10)[0].uuid, a);
      assert.strictEqual(t.q.take(10)[0].uuid, a);
      assert.strictEqual(t.q.size().rows, 1);
    } finally { t.cleanup(); }
  });

  test(`${name} queue: over MAX_ROWS drops oldest status first, then warn, keeps errors`, () => {
    const t = make({ maxRows: 4 });
    try {
      const e1 = t.q.push('event', { n: 1 }, 'error');
      const w1 = t.q.push('event', { n: 2 }, 'warn');
      const s1 = t.q.push('status', { n: 3 });
      const e2 = t.q.push('event', { n: 4 }, 'error');
      const s2 = t.q.push('status', { n: 5 });
      assert.strictEqual(t.q.size().rows, 4);
      assert.deepStrictEqual(t.q.take(10).map((r) => r.uuid), [e1, w1, e2, s2]); // s1 (oldest status) dropped
      const e3 = t.q.push('event', { n: 6 }, 'error');
      assert.deepStrictEqual(t.q.take(10).map((r) => r.uuid), [e1, w1, e2, e3]); // s2 (the only status) goes next
      t.q.push('event', { n: 7 }, 'error');
      assert.ok(!t.q.take(10).some((r) => r.uuid === w1)); // then the warn
    } finally { t.cleanup(); }
  });

  test(`${name} queue: errors are dropped last, oldest first`, () => {
    const t = make({ maxRows: 2 });
    try {
      const e1 = t.q.push('event', { n: 1 }, 'error');
      const e2 = t.q.push('event', { n: 2 }, 'error');
      const e3 = t.q.push('event', { n: 3 }, 'error');
      assert.deepStrictEqual(t.q.take(10).map((r) => r.uuid), [e2, e3]);
      assert.ok(e1);
    } finally { t.cleanup(); }
  });

  test(`${name} queue: over MAX_BYTES drops too`, () => {
    const t = make({ maxBytes: 300 });
    try {
      for (let i = 0; i < 20; i++) t.q.push('event', { pad: 'x'.repeat(50), i }, 'warn');
      assert.ok(t.q.size().bytes <= 300);
      assert.ok(t.q.size().rows > 0);
    } finally { t.cleanup(); }
  });

  test(`${name} queue: three statuses -> take returns only the newest; ack clears the older ones`, () => {
    const t = make();
    try {
      t.q.push('status', { n: 1 });
      t.q.push('status', { n: 2 });
      const s3 = t.q.push('status', { n: 3 });
      const ev = t.q.push('event', { n: 4 }, 'error');
      const got = t.q.take(10);
      assert.deepStrictEqual(got.map((r) => r.uuid), [s3, ev]);
      t.q.ack([s3]);
      assert.deepStrictEqual(t.q.take(10).map((r) => r.uuid), [ev]);
      assert.strictEqual(t.q.size().rows, 1);
    } finally { t.cleanup(); }
  });

  test(`${name} queue: take respects limit, oldest first`, () => {
    const t = make();
    try {
      const us = [1, 2, 3].map((n) => t.q.push('event', { n }, 'error'));
      assert.deepStrictEqual(t.q.take(2).map((r) => r.uuid), us.slice(0, 2));
    } finally { t.cleanup(); }
  });
}

test('file queue survives reopen', () => {
  const t = kinds.file();
  try {
    const a = t.q.push('event', { n: 1 }, 'error');
    const again = t.reopen();
    assert.deepStrictEqual(again.take(10).map((r) => r.uuid), [a]);
    again.ack([a]);
    assert.strictEqual(t.reopen().size().rows, 0);
  } finally { t.cleanup(); }
});

test('file queue write is atomic (uses writeJsonSafe)', () => {
  const t = kinds.file();
  try {
    t.q.push('event', { n: 1 }, 'error');
    t.q.push('event', { n: 2 }, 'error');
    assert.ok(!fs.existsSync(t.file + '.tmp'));
    assert.ok(fs.existsSync(t.file + '.bak'));
    assert.strictEqual(readJsonSafe(t.file).from, 'main');
    // a broken main file (cut mid-write) falls back to the backup, not to an empty queue
    fs.writeFileSync(t.file, '{"rows":[');
    assert.strictEqual(t.reopen().size().rows, 1);
  } finally { t.cleanup(); }
});

test('file queue: a missing or broken file starts empty and never throws', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'q.json');
    assert.strictEqual(createFileQueue(file).size().rows, 0);
    fs.writeFileSync(file, 'garbage');
    const q = createFileQueue(file);
    assert.strictEqual(q.size().rows, 0);
    assert.ok(q.push('event', { n: 1 }, 'error'));
  } finally { rm(dir); }
});

test('migration adds telemetry_queue', () => {
  const dir = tmp();
  try {
    const db = openDatabase(path.join(dir, 't.db'));
    const cols = db.prepare('PRAGMA table_info(telemetry_queue)').all().map((c) => c.name);
    assert.deepStrictEqual(cols, ['id', 'uuid', 'kind', 'level', 'body', 'created_at']);
    assert.throws(() => db.prepare("INSERT INTO telemetry_queue (uuid, kind, body, created_at) VALUES ('u','bad','{}',1)").run());
    db.close();
  } finally { rm(dir); }
});

test('config constants', () => {
  assert.strictEqual(cfg.STATUS_EVERY_MS, 300000);
  assert.strictEqual(cfg.BATCH, 100);
  assert.strictEqual(cfg.TIMEOUT_MS, 10000);
  assert.strictEqual(cfg.MAX_ROWS, 5000);
  assert.strictEqual(cfg.MAX_BYTES, 5 * 1024 * 1024);
  assert.deepStrictEqual(cfg.BACKOFF_MS, [60000, 300000, 900000, 3600000]);
  assert.strictEqual(typeof cfg.TELEMETRY_URL, 'string');
});
