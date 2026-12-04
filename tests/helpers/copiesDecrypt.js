'use strict';
// TEST-ONLY helper: verbatim copy of the server repo's reference DECRYPT (tools/fcm-restore/format.js). The app itself
// never decrypts; tests use this to prove that what electron/copies/format.js writes opens with the owner's tool.
// Contract: docs/copies-format.md in the fcmanager-server repo.
// Only node:crypto and node:zlib. Never logs or prints key material.

const crypto = require('node:crypto');
const zlib = require('node:zlib');

class CopyError extends Error {
  constructor(code, message) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'CopyError';
    this.code = code;
  }
}

const MAGIC = Buffer.from('FCMBAK', 'ascii');
const VERSION = 1;
const WRAP_VERSION = 1;
const HEADER_LEN = 100;
const KCV_MSG = 'fcm-kcv';
const INFO_CHUNK_KEY = 'fcm-v1-chunk-key';
const INFO_WRAP_KEY = 'fcm-v1-wrap-key';
const TAG_LEN = 16;
const FRAME_HEAD_LEN = 9;
const TRAILER_LEN = 40;
const DEFAULT_CHUNK = 1024 * 1024;
const MIN_CHUNK = 1024;
const MAX_CHUNK = 16 * 1024 * 1024;
const WRAPPED_DK_LEN = 101;

const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

// ---- identifiers -----------------------------------------------------------

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

function kidOf(masterPubRaw) {
  return sha256(masterPubRaw).subarray(0, 8).toString('hex');
}
function dkIdOf(wrappedDk) {
  return sha256(wrappedDk).subarray(0, 8).toString('hex');
}
function kcvOf(dataKey) {
  return crypto.createHmac('sha256', dataKey).update(KCV_MSG).digest();
}
function deriveChunkKey(dataKey, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', dataKey, salt, INFO_CHUNK_KEY, 32));
}

// ---- X25519 key helpers (raw 32-byte <-> KeyObject) --------------------------

function publicKeyFromRaw(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new TypeError('public key must be 32 raw bytes');
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}
function privateKeyFromRaw(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new TypeError('private key must be 32 raw bytes');
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
}
function publicRawFromKey(keyObject) {
  const pub = keyObject.type === 'private' ? crypto.createPublicKey(keyObject) : keyObject;
  return Buffer.from(pub.export({ format: 'der', type: 'spki' })).subarray(-32);
}

// ---- header ----------------------------------------------------------------

function parseHeader(buf) {
  if (!Buffer.isBuffer(buf)) throw new TypeError('parseHeader needs a Buffer');
  const m = buf.subarray(0, MAGIC.length);
  if (!m.equals(MAGIC.subarray(0, m.length))) throw new CopyError('BAD_MAGIC', 'not an FC Manager copy');
  if (buf.length < MAGIC.length + 1) throw new CopyError('TRUNCATED', 'header incomplete');
  const version = buf[6];
  if (version !== VERSION) throw new CopyError('BAD_VERSION', `unsupported format version ${version}`);
  if (buf.length < HEADER_LEN) throw new CopyError('TRUNCATED', 'header incomplete');
  if (buf[7] !== 0) throw new CopyError('BAD_VERSION', 'unknown header flags');
  const chunkSize = buf.readUInt32BE(64);
  if (chunkSize < MIN_CHUNK || chunkSize > MAX_CHUNK) {
    throw new CopyError('TOO_LARGE_HEADER', `chunk size ${chunkSize} outside ${MIN_CHUNK}..${MAX_CHUNK}`);
  }
  return {
    version,
    kid: buf.subarray(8, 16).toString('hex'),
    dkId: buf.subarray(16, 24).toString('hex'),
    salt: Buffer.from(buf.subarray(24, 56)),
    noncePrefix: Buffer.from(buf.subarray(56, 64)),
    chunkSize,
    kcv: Buffer.from(buf.subarray(68, 100)),
    headerBytes: Buffer.from(buf.subarray(0, HEADER_LEN)),
  };
}

// ---- wrapped data key ------------------------------------------------------

function unwrapDataKey(wrappedDk, masterPrivateKey) {
  if (!Buffer.isBuffer(wrappedDk)) throw new TypeError('wrappedDk must be a Buffer');
  if (!masterPrivateKey || masterPrivateKey.asymmetricKeyType !== 'x25519' || masterPrivateKey.type !== 'private') {
    throw new TypeError('masterPrivateKey must be an X25519 private KeyObject');
  }
  if (wrappedDk.length >= 1 && wrappedDk[0] !== WRAP_VERSION) {
    throw new CopyError('BAD_VERSION', `unsupported wrapped-key version ${wrappedDk[0]}`);
  }
  if (wrappedDk.length !== WRAPPED_DK_LEN) throw new CopyError('AUTH', 'wrapped key has the wrong length');
  const masterPub = publicRawFromKey(masterPrivateKey);
  if (!wrappedDk.subarray(1, 9).equals(sha256(masterPub).subarray(0, 8))) {
    throw new CopyError('AUTH', 'wrapped key was made for a different master key');
  }
  const ephPub = wrappedDk.subarray(9, 41);
  const nonce = wrappedDk.subarray(41, 53);
  const ct = wrappedDk.subarray(53, 85);
  const tag = wrappedDk.subarray(85, 101);
  try {
    const shared = crypto.diffieHellman({ privateKey: masterPrivateKey, publicKey: publicKeyFromRaw(Buffer.from(ephPub)) });
    // explicit check, not left to the library: an all-zero secret means a low-order ephemeral point
    if (crypto.timingSafeEqual(shared, Buffer.alloc(shared.length))) throw new Error('zero shared secret');
    const wrapKey = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([ephPub, masterPub]), INFO_WRAP_KEY, 32));
    const d = crypto.createDecipheriv('aes-256-gcm', wrapKey, nonce, { authTagLength: TAG_LEN });
    d.setAAD(wrappedDk.subarray(0, 41));
    d.setAuthTag(tag);
    const dk = Buffer.concat([d.update(ct), d.final()]);
    if (dk.length !== 32) throw new Error('bad length');
    return dk;
  } catch {
    throw new CopyError('AUTH', 'wrapped key does not open with this master key');
  }
}

// ---- streaming decrypt -----------------------------------------------------

// Pulls exact byte counts out of a Buffer / Readable / (async) iterable of byte chunks.
class Reader {
  constructor(input) {
    if (input instanceof Uint8Array) input = [input];
    const it = input && (input[Symbol.asyncIterator] || input[Symbol.iterator]);
    if (!it) throw new TypeError('input must be a Buffer, a Readable or an iterable of Buffers');
    this.it = it.call(input);
    this.parts = [];
    this.len = 0;
    this.done = false;
  }

  // Returns exactly n bytes, or fewer only at the end of the input.
  async read(n) {
    while (this.len < n && !this.done) {
      const r = await this.it.next();
      if (r.done) {
        this.done = true;
        break;
      }
      const v = r.value;
      const b = Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      if (b.length) {
        this.parts.push(b);
        this.len += b.length;
      }
    }
    if (this.len === 0) return Buffer.alloc(0);
    const all = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    const take = Math.min(n, all.length);
    this.parts = take < all.length ? [all.subarray(take)] : [];
    this.len = all.length - take;
    return all.subarray(0, take);
  }

  async close() {
    try {
      if (!this.done && this.it.return) await this.it.return();
    } catch {
      /* ignore */
    }
  }
}

const fail = (code, msg) => new CopyError(code, msg);

const GZ_HEADER_LEN = 10;
const GZ_FOOTER_LEN = 8;

// Strict single-member gzip reader (RFC 1952). It parses the 10-byte header itself (only `1f 8b 08 00` is checked:
// mtime, XFL and OS are free and ignored) and the 8-byte footer (CRC-32 + length mod 2^32), and inflates the raw
// deflate body with zlib: everything except the last 8 bytes of the stream is written to `createInflateRaw()`, then
// the inflater is ended. Fail closed: every zlib error, a missing 'end' event, or a deflate stream that did not
// consume exactly the bytes written (`inflate.bytesWritten` != gzip length - 18: junk, zeros or a second member
// after the deflate stream) is a SIZE error.
// Memory: the inflater is read in paused mode ('readable' + read()), so zlib stops producing output while the
// consumer is busy; output buffered here never exceeds a few zlib chunks, however high the compression ratio.
class GzipMember {
  constructor() {
    this.inf = zlib.createInflateRaw();
    this.hdr = Buffer.alloc(0);
    this.hdrDone = false;
    this.hold = Buffer.alloc(0); // last <= 8 bytes seen: the potential footer
    this.fed = 0; // bytes written to the inflater
    this.err = null;
    this.ended = false;
    this.crc = 0;
    this.total = 0n;
    this.signaled = false;
    this.wake = null;
    this.poke = () => {
      this.signaled = true;
      if (this.wake) {
        const w = this.wake;
        this.wake = null;
        w();
      }
    };
    this.inf.on('readable', this.poke);
    this.inf.on('error', (e) => {
      this.err = e;
      this.poke();
    });
    this.inf.on('end', () => {
      this.ended = true;
      this.poke();
    });
    this.inf.on('close', () => {
      if (!this.ended && !this.err) this.err = new Error('inflate stream closed early');
      this.poke();
    });
  }

  destroy() {
    this.inf.destroy();
  }

  bad(why) {
    return fail('SIZE', `gzip stream invalid: ${why}`);
  }

  check() {
    if (this.err) throw this.bad(this.err.code || this.err.message);
  }

  *drain() {
    let out;
    while ((out = this.inf.read()) !== null) {
      this.crc = zlib.crc32(out, this.crc);
      this.total += BigInt(out.length);
      yield out;
    }
  }

  async wait() {
    if (!this.signaled) await new Promise((resolve) => (this.wake = resolve));
    this.signaled = false;
  }

  // Writes buf to the inflater and yields the output produced meanwhile (zlib holds its write callback back until
  // its output was read, so writing and reading must overlap).
  async *write(buf) {
    this.check();
    let finished = false;
    this.fed += buf.length;
    this.inf.write(buf, (e) => {
      finished = true;
      if (e) this.err = e;
      this.poke();
    });
    for (;;) {
      yield* this.drain();
      this.check();
      if (finished) break;
      await this.wait();
    }
    yield* this.drain();
    this.check();
  }

  // One authenticated piece of the gzip stream.
  async *feed(piece) {
    if (!this.hdrDone) {
      this.hdr = Buffer.concat([this.hdr, piece]);
      if (this.hdr.length < GZ_HEADER_LEN) return;
      const h = this.hdr;
      if (h[0] !== 0x1f || h[1] !== 0x8b || h[2] !== 8 || h[3] !== 0) throw this.bad('not a plain gzip header');
      this.hdrDone = true;
      piece = h.subarray(GZ_HEADER_LEN);
      this.hdr = null;
    }
    const data = this.hold.length ? Buffer.concat([this.hold, piece]) : piece;
    if (data.length <= GZ_FOOTER_LEN) {
      this.hold = Buffer.from(data);
      return;
    }
    const body = data.subarray(0, data.length - GZ_FOOTER_LEN);
    this.hold = Buffer.from(data.subarray(data.length - GZ_FOOTER_LEN));
    yield* this.write(body);
  }

  // No more pieces: end the inflater, require its 'end', check it consumed everything, check the footer.
  async *finish() {
    if (!this.hdrDone || this.hold.length !== GZ_FOOTER_LEN) throw this.bad('gzip stream too short');
    this.inf.end();
    for (;;) {
      yield* this.drain();
      this.check();
      if (this.ended) break;
      await this.wait();
    }
    if (this.inf.bytesWritten !== this.fed) throw this.bad('data after the end of the deflate stream');
    if (this.hold.readUInt32LE(0) !== this.crc >>> 0) throw this.bad('gzip CRC mismatch');
    if (this.hold.readUInt32LE(4) !== Number(this.total & 0xffffffffn)) throw this.bad('gzip length mismatch');
  }
}

// opts.maxPlainBytes (optional): throw SIZE as soon as more than that many decompressed bytes were produced.
// Output is provisional until the iteration ends without an error (the trailer is checked last).
async function* decryptCopy(input, dataKey, opts = {}) {
  if (!Buffer.isBuffer(dataKey) || dataKey.length !== 32) throw new TypeError('dataKey must be a 32-byte Buffer');
  const maxPlain = opts && opts.maxPlainBytes !== undefined ? BigInt(opts.maxPlainBytes) : null;
  const rd = new Reader(input);
  let gz = null;
  try {
    const h = parseHeader(await rd.read(HEADER_LEN));
    const kcv = kcvOf(dataKey);
    if (!crypto.timingSafeEqual(kcv, h.kcv)) throw fail('KCV', 'wrong data key (or the header was altered)');
    const chunkKey = deriveChunkKey(dataKey, h.salt);

    gz = new GzipMember();
    const sha = crypto.createHash('sha256');
    let size = 0n;
    let expected = 0;
    let prevShort = false;
    const account = (out) => {
      sha.update(out);
      size += BigInt(out.length);
      if (maxPlain !== null && size > maxPlain) throw fail('SIZE', 'decompressed size exceeds the allowed maximum');
    };

    for (;;) {
      const head = await rd.read(FRAME_HEAD_LEN);
      if (head.length < FRAME_HEAD_LEN) throw fail('TRUNCATED', 'input ended before the final chunk');
      const index = head.readUInt32BE(0);
      const flag = head[4];
      const len = head.readUInt32BE(5);
      if (index !== expected) throw fail('REORDERED', `chunk ${index} found where ${expected} was expected`);
      if ((flag !== 0 && flag !== 1) || len > h.chunkSize || (flag === 0 && len === 0)) {
        throw fail('AUTH', 'malformed chunk header');
      }
      // only the last data frame may be shorter than chunkSize
      if (prevShort && flag === 0) throw fail('AUTH', 'short data chunk is not the last one');
      const body = await rd.read(len + TAG_LEN);
      if (body.length < len + TAG_LEN) throw fail('TRUNCATED', 'input ended inside a chunk');

      const nonce = Buffer.alloc(12);
      h.noncePrefix.copy(nonce, 0);
      nonce.writeUInt32BE(index, 8);
      const aad = Buffer.alloc(HEADER_LEN + 5);
      h.headerBytes.copy(aad, 0);
      aad.writeUInt32BE(index, HEADER_LEN);
      aad[HEADER_LEN + 4] = flag;
      let piece;
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', chunkKey, nonce, { authTagLength: TAG_LEN });
        d.setAAD(aad);
        d.setAuthTag(body.subarray(len));
        piece = Buffer.concat([d.update(body.subarray(0, len)), d.final()]);
      } catch {
        throw fail('AUTH', `chunk ${index} failed authentication`);
      }

      if (flag === 0) {
        for await (const out of gz.feed(piece)) {
          account(out);
          yield out;
        }
        prevShort = len < h.chunkSize;
        expected += 1;
        continue;
      }

      // final frame: the trailer
      if (piece.length !== TRAILER_LEN) throw fail('SIZE', 'trailer has the wrong length');
      if ((await rd.read(1)).length !== 0) throw fail('AUTH', 'data after the final chunk');
      for await (const out of gz.finish()) {
        account(out);
        yield out;
      }
      if (size !== piece.readBigUInt64BE(32)) throw fail('SIZE', 'decompressed size differs from the recorded size');
      if (!crypto.timingSafeEqual(sha.digest(), piece.subarray(0, 32))) {
        throw fail('SHA', 'decompressed content differs from the recorded SHA-256');
      }
      return;
    }
  } finally {
    if (gz) gz.destroy();
    await rd.close();
  }
}

module.exports = {
  CopyError,
  MAGIC,
  VERSION,
  WRAP_VERSION,
  HEADER_LEN,
  KCV_MSG,
  INFO_CHUNK_KEY,
  INFO_WRAP_KEY,
  TAG_LEN,
  FRAME_HEAD_LEN,
  TRAILER_LEN,
  DEFAULT_CHUNK,
  MIN_CHUNK,
  MAX_CHUNK,
  WRAPPED_DK_LEN,
  kidOf,
  dkIdOf,
  kcvOf,
  deriveChunkKey,
  publicKeyFromRaw,
  privateKeyFromRaw,
  publicRawFromKey,
  parseHeader,
  unwrapDataKey,
  decryptCopy,
};
