// ENCRYPT side of the .fcmbak v1 format. Contract: docs/copies-format.md in the fcmanager-server repo; the owner's
// restore tool must open every file written here. Only node:crypto / zlib / fs; streams everything (about one
// chunk plus the gzip window in memory). Never logs key material.
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');
const { pipeline, Readable } = require('stream');
const { TEST_KID } = require('./config');

const MAGIC = Buffer.from('FCMBAK', 'ascii');
const WRAP_VERSION = 1;
const HEADER_LEN = 100;
const DEFAULT_CHUNK = 1024 * 1024;
const MIN_CHUNK = 1024;
const MAX_CHUNK = 16 * 1024 * 1024;
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));

const makeDataKey = () => crypto.randomBytes(32);
const kidOf = (masterPublicRaw) => sha256(masterPublicRaw).subarray(0, 8).toString('hex');
const dkIdOf = (wrappedDk) => sha256(wrappedDk).subarray(0, 8).toString('hex');
const kcvOf = (dataKey) => crypto.createHmac('sha256', dataKey).update('fcm-kcv').digest();

function checkKey32(buf, what) {
  if (!Buffer.isBuffer(buf) || buf.length !== 32) throw new TypeError(`${what} must be a 32-byte Buffer`);
}

// The published TEST master key has a public private half: nothing real may be encrypted to it.
function refuseTestKid(kid, allowTestKey) {
  if (kid === TEST_KID && !allowTestKey) throw new Error('the test master key must not be used in production');
}

// 101-byte wrapped data key (format section 4): fresh ephemeral X25519 key and nonce for every call.
function wrapDataKey(dataKey, masterPublicRaw, { allowTestKey = false } = {}) {
  checkKey32(dataKey, 'dataKey');
  checkKey32(masterPublicRaw, 'masterPublicRaw');
  refuseTestKid(kidOf(masterPublicRaw), allowTestKey);
  const eph = crypto.generateKeyPairSync('x25519');
  const ephPub = Buffer.from(eph.publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
  const masterKey = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, masterPublicRaw]), format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: masterKey });
  // explicit check, not left to the library: an all-zero secret means a low-order master key
  if (crypto.timingSafeEqual(shared, Buffer.alloc(shared.length))) throw new Error('zero shared secret');
  const wrapKey = hkdf(shared, Buffer.concat([ephPub, masterPublicRaw]), 'fcm-v1-wrap-key');
  const nonce = crypto.randomBytes(12);
  const head = Buffer.concat([Buffer.from([WRAP_VERSION]), sha256(masterPublicRaw).subarray(0, 8), ephPub]); // 41 bytes
  const c = crypto.createCipheriv('aes-256-gcm', wrapKey, nonce, { authTagLength: 16 });
  c.setAAD(head);
  const ct = Buffer.concat([c.update(dataKey), c.final()]);
  return Buffer.concat([head, nonce, ct, c.getAuthTag()]);
}

function buildHeader({ dataKey, kid, dkId, salt, noncePrefix, chunkSize }) {
  const h = Buffer.alloc(HEADER_LEN);
  MAGIC.copy(h, 0);
  h[6] = 1; // version
  h[7] = 0; // flags
  Buffer.from(kid, 'hex').copy(h, 8);
  Buffer.from(dkId, 'hex').copy(h, 16);
  salt.copy(h, 24);
  noncePrefix.copy(h, 56);
  h.writeUInt32BE(chunkSize, 64);
  kcvOf(dataKey).copy(h, 68);
  return h;
}

// One authenticated frame: index(4) flag(1) len(4) ct tag(16).
function sealFrame(chunkKey, header, noncePrefix, index, flag, piece) {
  const nonce = Buffer.alloc(12);
  noncePrefix.copy(nonce, 0);
  nonce.writeUInt32BE(index, 8);
  const aad = Buffer.alloc(HEADER_LEN + 5);
  header.copy(aad, 0);
  aad.writeUInt32BE(index, HEADER_LEN);
  aad[HEADER_LEN + 4] = flag;
  const c = crypto.createCipheriv('aes-256-gcm', chunkKey, nonce, { authTagLength: 16 });
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(piece), c.final()]);
  const head = Buffer.alloc(9);
  head.writeUInt32BE(index, 0);
  head[4] = flag;
  head.writeUInt32BE(ct.length, 5);
  return Buffer.concat([head, ct, c.getAuthTag()]);
}

// fs.write may write less than asked; loop until everything is out.
async function writeAll(fh, buf) {
  let off = 0;
  while (off < buf.length) off += (await fh.write(buf, off, buf.length - off)).bytesWritten;
}

// Streams srcFile -> gzip (one member) -> authenticated frames -> dstFile, fsyncs dstFile and does NOT rename it
// (the caller does). dstFile is removed on any error. Resolves with the ciphertext size / sha256 and the plaintext
// size / sha256 (what the trailer records). An optional AbortSignal ends it with code ABORTED (dstFile removed).
async function encryptDatabaseFile({ srcFile, dstFile, dataKey, kid, dkId, chunkSize = DEFAULT_CHUNK, allowTestKey = false, signal = null }) {
  let fh = null;
  // checked between frames: a stop() must really end a long encryption run
  const checkAbort = () => {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
  };
  try {
    // inside the try: a bad argument must not leave an old dstFile behind either
    checkKey32(dataKey, 'dataKey');
    if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK || chunkSize > MAX_CHUNK) throw new RangeError('chunkSize out of range');
    if (!/^[0-9a-f]{16}$/.test(kid) || !/^[0-9a-f]{16}$/.test(dkId)) throw new TypeError('kid and dkId must be 16 hex chars');
    refuseTestKid(kid, allowTestKey);
    const salt = crypto.randomBytes(32); // fresh per file: a fresh chunkKey, so (key, nonce) never repeats
    const noncePrefix = crypto.randomBytes(8);
    const header = buildHeader({ dataKey, kid, dkId, salt, noncePrefix, chunkSize });
    const chunkKey = hkdf(dataKey, salt, 'fcm-v1-chunk-key');

    fh = await fs.promises.open(dstFile, 'w');
    let size = 0;
    const cipherSha = crypto.createHash('sha256');
    const emit = async (buf) => {
      cipherSha.update(buf);
      size += buf.length;
      await writeAll(fh, buf);
    };
    checkAbort();
    await emit(header);

    const plainSha = crypto.createHash('sha256');
    let plainBytes = 0;
    async function* source() {
      for await (const part of fs.createReadStream(srcFile)) {
        checkAbort();
        plainSha.update(part);
        plainBytes += part.length;
        yield part;
      }
    }
    const gz = zlib.createGzip();
    pipeline(Readable.from(source()), gz, () => {}); // errors surface through the gz iterator below

    let index = 0;
    const frame = async (flag, piece) => {
      checkAbort();
      if (index >= 0xffffffff) throw new Error('too many frames');
      await emit(sealFrame(chunkKey, header, noncePrefix, index, flag, piece));
      index += 1;
    };
    // Cut the gzip stream into exactly chunkSize pieces. A full piece goes out only when MORE bytes are held, so
    // the last data frame is always 1..chunkSize and never empty.
    // Parts are collected with a running length and joined once per emitted frame (no quadratic re-copying).
    let parts = [];
    let held = 0;
    for await (const part of gz) {
      checkAbort();
      parts.push(part);
      held += part.length;
      if (held <= chunkSize) continue;
      let buf = Buffer.concat(parts, held);
      while (buf.length > chunkSize) {
        await frame(0, buf.subarray(0, chunkSize));
        buf = buf.subarray(chunkSize);
      }
      parts = [buf];
      held = buf.length;
    }
    await frame(0, Buffer.concat(parts, held)); // a gzip stream is never empty
    const trailer = Buffer.alloc(40);
    plainSha.digest().copy(trailer, 0);
    trailer.writeBigUInt64BE(BigInt(plainBytes), 32);
    const plainSha256 = trailer.subarray(0, 32).toString('hex');
    await frame(1, trailer);

    await fh.sync(); // power cut: the bytes must be on disk before the caller renames
    await fh.close();
    fh = null;
    return { size, sha256: cipherSha.digest('hex'), plainBytes, plainSha256 };
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.promises.rm(dstFile, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = { makeDataKey, kidOf, dkIdOf, kcvOf, wrapDataKey, encryptDatabaseFile, DEFAULT_CHUNK, MIN_CHUNK, MAX_CHUNK };
