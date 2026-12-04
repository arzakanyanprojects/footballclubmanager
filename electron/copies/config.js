// Encrypted database copies: compiled-in constants. The master public key is NEVER fetched from the network
// (whoever picks the key can read every copy). Empty = the feature is dormant: nothing is created or sent.
const crypto = require('crypto');

// base64 of the raw 32-byte X25519 master public key. Pinned by the owner at release time, not before.
const MASTER_PUBLIC_KEY = '';

// The published TEST master key (private half is public on purpose). Production must never encrypt to it.
const TEST_KID = '133513976b83cc5b';

const MAX_SNAPSHOT_BYTES = 150 * 1024 * 1024; // larger databases are not copied (status TOO_BIG)
const MIN_INTERVAL_MS = 300 * 1000; // between successful uploads

// The pinned key as a 32-byte Buffer, or null while dormant. Throws on a malformed or forbidden key so a bad
// pin can never silently encrypt to the wrong owner.
function masterPublicRaw(b64 = MASTER_PUBLIC_KEY) {
  if (!b64) return null;
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 32 || raw.toString('base64') !== b64) throw new Error('MASTER_PUBLIC_KEY is not a 32-byte base64 key');
  const kid = crypto.createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex');
  if (kid === TEST_KID) throw new Error('the test master key must not be used in production');
  return raw;
}

module.exports = { MASTER_PUBLIC_KEY, TEST_KID, MAX_SNAPSHOT_BYTES, MIN_INTERVAL_MS, masterPublicRaw };
