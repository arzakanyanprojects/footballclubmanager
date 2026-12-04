// Encrypted database copies: compiled-in constants. The master public key is NEVER fetched from the network
// (whoever picks the key can read every copy). Empty = the feature is dormant: nothing is created or sent.
const crypto = require('crypto');

// base64 of the raw 32-byte X25519 master public key. Pinned by the owner at release time, not before.
const MASTER_PUBLIC_KEY = '772I0gxyhzo5zPGyO0Ij+5UAiLElJeka2IYEvFMBhVY=';
// Its 16-hex kid, pinned together with the key: a typo in either one is caught at start, not after months of copies.
const MASTER_KID = 'f23c5b29f3510843';

// The published TEST master key (private half is public on purpose). Production must never encrypt to it.
const TEST_KID = '133513976b83cc5b';

const MAX_SNAPSHOT_BYTES = 150 * 1024 * 1024; // larger databases are not copied (status TOO_BIG)
const MIN_INTERVAL_MS = 300 * 1000; // between successful uploads

// The pinned key as a 32-byte Buffer, or null while dormant. Throws on a malformed or forbidden key so a bad
// pin can never silently encrypt to the wrong owner.
function masterPublicRaw(b64 = MASTER_PUBLIC_KEY, pinnedKid = MASTER_KID) {
  if (!b64) {
    if (pinnedKid) throw new Error('MASTER_KID is set but MASTER_PUBLIC_KEY is empty');
    return null;
  }
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 32 || raw.toString('base64') !== b64) throw new Error('MASTER_PUBLIC_KEY is not a 32-byte base64 key');
  // X25519 public keys are 255 bits: a set top bit is a non-canonical encoding of another key
  if (raw[31] & 0x80) throw new Error('MASTER_PUBLIC_KEY is not a canonical X25519 key');
  const kid = crypto.createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex');
  if (kid === TEST_KID) throw new Error('the test master key must not be used in production');
  if (kid !== pinnedKid) throw new Error('MASTER_PUBLIC_KEY does not match MASTER_KID');
  return raw;
}

module.exports = { MASTER_PUBLIC_KEY, MASTER_KID, TEST_KID, MAX_SNAPSHOT_BYTES, MIN_INTERVAL_MS, masterPublicRaw };
