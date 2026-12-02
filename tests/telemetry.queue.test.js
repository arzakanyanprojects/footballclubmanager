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

// ---- hardening (round 1) ----
test('db queue: uuids are unique; push without level works; unknown kind rejected', () => {
  const t = kinds.db();
  try {
    const us = new Set();
    for (let i = 0; i < 50; i++) us.add(t.q.push('event', { i }));
    assert.strictEqual(us.size, 50);
    assert.strictEqual(t.q.push('bogus', {}), null);
    assert.strictEqual(t.q.size().rows, 50);
  } finally { t.cleanup(); }
});

test('file queue: unknown kind and oversized body are rejected, nothing stored', () => {
  const t = kinds.file({ maxBytes: 200 });
  try {
    t.q.push('event', { n: 1 }, 'error');
    assert.strictEqual(t.q.push('bogus', {}), null);
    assert.strictEqual(t.q.push('event', { pad: 'x'.repeat(500) }, 'error'), null);
    assert.strictEqual(t.q.size().rows, 1);
  } finally { t.cleanup(); }
});

test('db queue: oversized body is rejected without dropping the rest', () => {
  const t = kinds.db({ maxBytes: 200 });
  try {
    t.q.push('event', { n: 1 }, 'error');
    assert.strictEqual(t.q.push('event', { pad: 'x'.repeat(500) }, 'error'), null);
    assert.strictEqual(t.q.size().rows, 1);
  } finally { t.cleanup(); }
});

test('bytes are real UTF-8 bytes (Armenian text)', () => {
  const body = { m: 'Սխալ' };
  const expected = Buffer.byteLength(JSON.stringify(body));
  for (const make of [kinds.db, kinds.file]) {
    const t = make();
    try {
      t.q.push('event', body, 'error');
      assert.strictEqual(t.q.size().bytes, expected);
    } finally { t.cleanup(); }
  }
});

test('db queue: an unreadable row is dropped and warned once, the rest is returned', () => {
  const dir = tmp();
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const db = openDatabase(path.join(dir, 't.db'));
    const q = createDbQueue(db);
    const a = q.push('event', { n: 1 }, 'error');
    db.prepare("INSERT INTO telemetry_queue (uuid, kind, level, body, created_at) VALUES ('bad','event','error','{oops',1)").run();
    const c = q.push('event', { n: 3 }, 'error');
    assert.deepStrictEqual(q.take(10).map((r) => r.uuid), [a, c]);
    assert.strictEqual(q.size().rows, 2);
    db.prepare("INSERT INTO telemetry_queue (uuid, kind, level, body, created_at) VALUES ('bad2','event','error','{oops',1)").run();
    q.take(10);
    assert.strictEqual(warns.length, 1);
    db.close();
  } finally { console.warn = orig; rm(dir); }
});

test('file queue: an unreadable row is dropped and warned once, the rest is returned', () => {
  const dir = tmp();
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const file = path.join(dir, 'q.json');
    const rows = [
      { uuid: 'a', kind: 'event', level: 'error', body: '{"n":1}', created_at: 1 },
      { uuid: 'b', kind: 'event', level: 'error', body: '{oops', created_at: 2 },
      { uuid: 'c', kind: 'event', level: 'error', body: '{"n":3}', created_at: 3 },
    ];
    fs.writeFileSync(file, JSON.stringify({ rows }));
    const q = createFileQueue(file);
    assert.deepStrictEqual(q.take(10).map((r) => r.uuid), ['a', 'c']);
    assert.strictEqual(q.size().rows, 2);
    assert.strictEqual(warns.length, 1);
    assert.strictEqual(createFileQueue(file).size().rows, 2); // the cleanup was saved
  } finally { console.warn = orig; rm(dir); }
});

test('file queue debounce: saves are merged, flushed by take/ack/clear/flush; compact JSON', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'q.json');
    const timers = [];
    const q = createFileQueue(file, { debounceMs: 1000, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} });
    const a = q.push('event', { n: 1 }, 'error');
    q.push('event', { n: 2 }, 'error');
    assert.strictEqual(timers.length, 1); // one scheduled save for both pushes
    assert.strictEqual(timers[0].ms, 1000);
    assert.ok(!fs.existsSync(file));
    timers[0].fn();
    assert.strictEqual(createFileQueue(file).size().rows, 2);
    assert.ok(!fs.readFileSync(file, 'utf8').includes('\n')); // compact
    q.push('event', { n: 3 }, 'error');
    assert.strictEqual(createFileQueue(file).size().rows, 2); // not yet saved
    q.take(10); // take flushes
    assert.strictEqual(createFileQueue(file).size().rows, 3);
    q.push('event', { n: 4 }, 'error');
    q.ack([a]); // ack flushes
    assert.strictEqual(createFileQueue(file).size().rows, 3);
    q.push('event', { n: 5 }, 'error');
    q.flush();
    assert.strictEqual(createFileQueue(file).size().rows, 4);
    q.push('event', { n: 6 }, 'error');
    q.clear(); // clear flushes
    assert.strictEqual(createFileQueue(file).size().rows, 0);
  } finally { rm(dir); }
});

test('file queue burst: 500 pushes with debounce are quick and the file ends valid', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'q.json');
    const q = createFileQueue(file, { debounceMs: 1000, setTimer: () => 1, clearTimer: () => {} });
    const t0 = Date.now();
    for (let i = 0; i < 500; i++) q.push('event', { i, msg: 'something failed' }, 'error');
    assert.ok(Date.now() - t0 < 1000);
    q.flush();
    const r = readJsonSafe(file);
    assert.strictEqual(r.from, 'main');
    assert.strictEqual(r.data.rows.length, 500);
    assert.strictEqual(createFileQueue(file).size().rows, 500);
  } finally { rm(dir); }
});

test('db queue burst over the cap trims in one go and stays within caps', () => {
  const t = kinds.db({ maxRows: 100 });
  try {
    for (let i = 0; i < 300; i++) t.q.push('event', { i }, i % 2 ? 'error' : 'warn');
    assert.ok(t.q.size().rows <= 100);
  } finally { t.cleanup(); }
});
