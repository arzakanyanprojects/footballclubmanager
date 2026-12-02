// Client side: asks the club's main computer for the club join secret (GET /club-join over the LAN).
// Own short timeout, never throws: an old host (404), a host that is off or any other trouble → null
// (the client then registers without a secret).
const TIMEOUT_MS = 3000;
const MAX_LEN = 200;

async function fetchJoinSecret({ host, port, key, fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  try {
    if (!host || !key) return null;
    const res = await fetchImpl(`http://${host}:${port}/club-join`, {
      headers: { 'x-fc-key': key },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || res.status !== 200) return null;
    const body = await res.json();
    const s = body && body.joinSecret;
    return typeof s === 'string' && s && s.length <= MAX_LEN ? s : null;
  } catch {
    return null;
  }
}

module.exports = { fetchJoinSecret, TIMEOUT_MS };
