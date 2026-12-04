const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('../electron/copies/format');
const config = require('../electron/copies/config');
const ref = require('./helpers/copiesDecrypt');

const FIX = path.join(__dirname, 'fixtures', 'copies-v1');
const manifest = JSON.parse(fs.readFileSync(path.join(FIX, 'vectors.json'), 'utf8'));
const masterPub = fs.readFileSync(path.join(FIX, 'master.pub'));
const wrappedDk = fs.readFileSync(path.join(FIX, 'wrappedDk.bin'));
const dataKey = Buffer.from(manifest.dataKeyHex, 'hex');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-copies-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function decryptAll(file, key = dataKey, opts) {
  const parts = [];
  for await (const p of ref.decryptCopy(fs.createReadStream(file), key, opts)) parts.push(p);
  return Buffer.concat(parts);
}
const rejectsCode = (p, code) => assert.rejects(p, (e) => e.code === code);

// Encrypts `plain` to a fresh file with the test key family.
async function encryptBytes(plain, name, chunkSize) {
  const src = path.join(tmp, name + '.src');
  const dst = path.join(tmp, name + '.fcmbak');
  fs.writeFileSync(src, plain);
  const r = await F.encryptDatabaseFile({
    srcFile: src, dstFile: dst, dataKey, kid: F.kidOf(masterPub), dkId: F.dkIdOf(wrappedDk), chunkSize,
  });
  return { src, dst, r };
}

test('every server-repo vector decrypts with the app test helper to the expected sha256', async () => {
  for (const v of manifest.vectors) {
    const out = await decryptAll(path.join(FIX, v.file));
    assert.equal(sha(out), v.plaintextSha256, v.name);
    assert.equal(out.length, v.plaintextBytes, v.name);
  }
});

test('a file written by encryptDatabaseFile decrypts with the reference decrypt (empty, 1-chunk, multi-chunk, Armenian)', async () => {
  const armenian = Buffer.from('Ֆուտբոլային ակումբ — տվյալների բազա '.repeat(300), 'utf8');
  const random = crypto.randomBytes(300 * 1024);
  const cases = [
    ['empty', Buffer.alloc(0), undefined],
    ['one', Buffer.from('SQLite format 3\0'.repeat(50)), undefined],
    ['multi', random, 4096],
    ['armenian', armenian, 1024],
  ];
  for (const [name, plain, chunk] of cases) {
    const { dst, r } = await encryptBytes(plain, name, chunk);
    const out = await decryptAll(dst);
    assert.ok(out.equals(plain), name);
    assert.equal(r.plainBytes, plain.length);
    assert.equal(r.plainSha256, sha(plain));
    const file = fs.readFileSync(dst);
    assert.equal(r.size, file.length);
    assert.equal(r.sha256, sha(file));
  }
});

test('framing: every data frame is chunkSize except the last (1..chunkSize); one trailer frame closes the file', async () => {
  for (const n of [0, 1, 700, 1500, 3000, 3049, 9000]) {
    const { dst } = await encryptBytes(crypto.randomBytes(n), 'frames' + n, 1024);
    const f = fs.readFileSync(dst);
    const lens = [];
    for (let off = 100; off < f.length; ) {
      const len = f.readUInt32BE(off + 5);
      lens.push([f.readUInt32BE(off), f[off + 4], len]);
      off += 9 + len + 16;
    }
    const data = lens.slice(0, -1);
    assert.deepEqual(lens.map((l) => l[0]), lens.map((_, i) => i));
    assert.deepEqual(lens.at(-1).slice(1), [1, 40]);
    data.slice(0, -1).forEach((l) => assert.deepEqual(l.slice(1), [0, 1024]));
    assert.ok(data.at(-1)[2] >= 1 && data.at(-1)[2] <= 1024);
  }
});

test('wrapDataKey output has the documented layout; dkIdOf/kidOf match the vector values', () => {
  assert.equal(F.kidOf(masterPub), manifest.master.kid);
  assert.equal(F.dkIdOf(wrappedDk), manifest.dkId);
  assert.equal(F.kcvOf(dataKey).toString('hex'), manifest.kcvHex);
  const w = F.wrapDataKey(dataKey, masterPub);
  assert.equal(w.length, 101);
  assert.equal(w[0], 1);
  assert.equal(w.subarray(1, 9).toString('hex'), manifest.master.kid);
  assert.equal(F.dkIdOf(w).length, 16);
  const priv = ref.privateKeyFromRaw(Buffer.from(fs.readFileSync(path.join(FIX, 'master.TEST-ONLY.private.hex'), 'utf8').trim(), 'hex'));
  assert.ok(ref.unwrapDataKey(w, priv).equals(dataKey));
  assert.ok(!w.equals(F.wrapDataKey(dataKey, masterPub)), 'fresh ephemeral key and nonce every time');
  assert.equal(F.makeDataKey().length, 32);
  assert.ok(!F.makeDataKey().equals(F.makeDataKey()));
  assert.throws(() => F.wrapDataKey(dataKey, Buffer.alloc(32))); // low-order point: never wraps
});

test('flipped byte gives AUTH, truncated gives TRUNCATED (reference decrypt)', async () => {
  const { dst } = await encryptBytes(crypto.randomBytes(20000), 'tamper', 4096);
  const good = fs.readFileSync(dst);
  const flipped = Buffer.from(good);
  flipped[100 + 9 + 5] ^= 0x01; // inside the first frame's ciphertext
  fs.writeFileSync(dst + '.flip', flipped);
  await rejectsCode(decryptAll(dst + '.flip'), 'AUTH');
  fs.writeFileSync(dst + '.cut', good.subarray(0, good.length - (9 + 40 + 16))); // trailer frame removed
  await rejectsCode(decryptAll(dst + '.cut'), 'TRUNCATED');
});

test('two encryptions of the same file differ (random salt/nonce) but both decrypt', async () => {
  const plain = crypto.randomBytes(5000);
  const a = await encryptBytes(plain, 'twin-a');
  const b = await encryptBytes(plain, 'twin-a2');
  assert.notEqual(a.r.sha256, b.r.sha256);
  assert.ok(!fs.readFileSync(a.dst).subarray(24, 56).equals(fs.readFileSync(b.dst).subarray(24, 56)), 'salt differs');
  assert.ok((await decryptAll(a.dst)).equals(plain));
  assert.ok((await decryptAll(b.dst)).equals(plain));
});

test('the source file is never modified', async () => {
  const { src } = await encryptBytes(crypto.randomBytes(9000), 'ro');
  const before = fs.readFileSync(src);
  const st = fs.statSync(src);
  await F.encryptDatabaseFile({
    srcFile: src, dstFile: path.join(tmp, 'ro2.fcmbak'), dataKey, kid: F.kidOf(masterPub), dkId: F.dkIdOf(wrappedDk),
  });
  assert.ok(fs.readFileSync(src).equals(before));
  assert.equal(fs.statSync(src).mtimeMs, st.mtimeMs);
});

test('dstFile is removed when src is missing', async () => {
  const dst = path.join(tmp, 'missing.fcmbak');
  await assert.rejects(F.encryptDatabaseFile({
    srcFile: path.join(tmp, 'nope.db'), dstFile: dst, dataKey, kid: F.kidOf(masterPub), dkId: F.dkIdOf(wrappedDk),
  }), /ENOENT/);
  assert.ok(!fs.existsSync(dst));
});

test('config: dormant by default; the test master key is refused', () => {
  assert.equal(config.MASTER_PUBLIC_KEY, '');
  assert.equal(config.masterPublicRaw(), null);
  assert.throws(() => config.masterPublicRaw(masterPub.toString('base64')), /test master key/);
  assert.throws(() => config.masterPublicRaw('AAAA'), /32-byte/);
  const other = crypto.randomBytes(32).toString('base64');
  assert.equal(config.masterPublicRaw(other).length, 32);
});

test('memory stays flat for a 100 MB source', { timeout: 300000 }, async () => {
  const src = path.join(tmp, 'big.db');
  const dst = path.join(tmp, 'big.fcmbak');
  const block = crypto.randomBytes(1024 * 1024);
  const fd = fs.openSync(src, 'w');
  for (let i = 0; i < 100; i++) fs.writeSync(fd, block);
  fs.closeSync(fd);

  const base = process.memoryUsage();
  let peak = 0;
  const timer = setInterval(() => {
    const m = process.memoryUsage();
    peak = Math.max(peak, m.heapUsed - base.heapUsed);
  }, 50);
  let r;
  try {
    r = await F.encryptDatabaseFile({ srcFile: src, dstFile: dst, dataKey, kid: F.kidOf(masterPub), dkId: F.dkIdOf(wrappedDk) });
  } finally {
    clearInterval(timer);
  }
  assert.ok(peak < 50 * 1024 * 1024, `heap grew by ${Math.round(peak / 1048576)} MB`);
  assert.equal(r.plainBytes, 100 * 1024 * 1024);

  // the reference decrypt streams too: hash the output without holding it
  const h = crypto.createHash('sha256');
  let n = 0;
  for await (const p of ref.decryptCopy(fs.createReadStream(dst), dataKey)) {
    h.update(p);
    n += p.length;
  }
  assert.equal(n, r.plainBytes);
  assert.equal(h.digest('hex'), r.plainSha256);
});
