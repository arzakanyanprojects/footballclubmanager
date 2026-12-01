// LAN sharing: the host PC serves the service over HTTP; other PCs call it remotely.
// A UDP broadcast lets client PCs find the host without typing an IP address.
const http = require('http');
const dgram = require('dgram');
const os = require('os');
const { randomUUID } = require('crypto');

const DISCOVERY_PORT = 47801;
const DISCOVERY_PING = 'FCMANAGER_DISCOVER';
const MAX_BODY = 20 * 1024 * 1024;
const READ_ONLY = /\.(get|list|summary|sheet|month|preview|document|status|export|history|runs)$/; // same as service.js
const RETRY_DELAYS = [1000, 3000, 6000, 10000]; // ms between the repeats of a call that could not reach the host (~20 s)

function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ address: a.address, netmask: a.netmask });
    }
  }
  return out;
}

function broadcastAddresses() {
  const set = new Set(['255.255.255.255']);
  for (const { address, netmask } of localAddresses()) {
    const ip = address.split('.').map(Number);
    const mask = netmask.split('.').map(Number);
    set.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
  }
  return [...set];
}

// Client PCs name themselves in headers (x-fc-pc, x-fc-pc-name, x-fc-version). Header values must be Latin-1, so the
// computer name travels percent-encoded.
function clientFrom(headers, at = Date.now()) {
  const CTRL = /[\u0000-\u001f\u007f]/g;
  const pcId = typeof headers['x-fc-pc'] === 'string' ? headers['x-fc-pc'].replace(CTRL, '') : '';
  if (!pcId || pcId.length > 128) return null;
  const text = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
  let pcName = text(headers['x-fc-pc-name'], 600);
  if (pcName) {
    try {
      pcName = decodeURIComponent(pcName);
    } catch {}
    pcName = pcName.replace(CTRL, '').slice(0, 200) || null;
  }
  return { pcId, pcName, appVersion: text(headers['x-fc-version'], 50), at };
}

// onClientSeen({ pcId, pcName, appVersion, at }): every authorised call of a client PC (monitoring only).
// getJoinSecret(): the club's join secret, or null while there is none → GET /club-join answers 404.
function startHost({ service, port, getKey, getVersion, getInfo, onClientSeen, getJoinSecret }) {
  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/ping') return send(200, { app: 'FCManager', ...getInfo() });
    if (req.headers['x-fc-key'] !== getKey()) return send(401, { ok: false, error: 'ACCESS_DENIED' });
    if (onClientSeen) {
      try {
        const c = clientFrom(req.headers);
        if (c) onClientSeen(c);
      } catch {
        /* monitoring never breaks a call */
      }
    }
    if (req.method === 'GET' && req.url === '/club-join') {
      let secret = null;
      try {
        secret = getJoinSecret?.() || null;
      } catch {}
      return secret ? send(200, { joinSecret: secret }) : send(404, { ok: false, error: 'NOT_FOUND' });
    }
    if (req.method === 'GET' && req.url === '/version') return send(200, { ok: true, version: getVersion() });
    if (req.method !== 'POST' || req.url !== '/rpc') return send(404, { ok: false, error: 'NOT_FOUND' });

    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(400, { ok: false, error: 'BAD_REQUEST' });
      }
      const user = msg.user ? `${msg.user}` : `${req.socket.remoteAddress}`;
      send(200, service.call(msg.method, msg.params, { user, pc: user, owner: msg.owner ? `${msg.owner}` : `${req.socket.remoteAddress}`, token: msg.token || null, rid: typeof msg.rid === 'string' ? msg.rid : null }));
    });
  });

  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('message', (buf, rinfo) => {
    if (buf.toString() !== DISCOVERY_PING) return;
    const reply = Buffer.from(JSON.stringify({ app: 'FCManager', port, ...getInfo() }));
    udp.send(reply, rinfo.port, rinfo.address);
  });
  udp.on('error', (err) => console.warn('[discovery]', err.message));
  udp.bind(DISCOVERY_PORT);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () =>
      resolve({
        close: () => {
          server.close();
          server.closeAllConnections?.();
          try {
            udp.close();
          } catch {}
        },
      })
    );
  });
}

function discoverHosts(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket('udp4');
    sock.on('message', (buf, rinfo) => {
      try {
        const info = JSON.parse(buf.toString());
        if (info.app === 'FCManager') found.set(`${rinfo.address}:${info.port}`, { address: rinfo.address, ...info });
      } catch {}
    });
    sock.on('error', () => {});
    sock.bind(() => {
      sock.setBroadcast(true);
      const ping = Buffer.from(DISCOVERY_PING);
      for (const addr of broadcastAddresses()) sock.send(ping, DISCOVERY_PORT, addr, () => {});
    });
    setTimeout(() => {
      try {
        sock.close();
      } catch {}
      resolve([...found.values()]);
    }, timeoutMs);
  });
}

const sameName = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

// Which of the discovered hosts is "our" main computer? known: { hostId, hostname }.
// - the same hostId wins (the main computer keeps it when its address changes);
// - a host with a DIFFERENT hostId is never taken;
// - when either side has no id (older version, lost config): the same computer name, and only if it is the only one.
// The caller still checks the access code (testHost) before switching. Returns the entry or null.
function pickHost(found, { hostId = '', hostname = '' } = {}) {
  const list = Array.isArray(found) ? found.filter((h) => h && h.address && h.port) : [];
  if (hostId) {
    const byId = list.filter((h) => h.hostId === hostId);
    if (byId.length === 1) return byId[0];
    if (byId.length > 1) {
      console.warn(`[network] ${byId.length} computers answer with the same host id; not switching`);
      return null;
    }
  }
  if (!hostname) return null;
  const byName = list.filter((h) => sameName(h.host, hostname) && (!hostId || !h.hostId));
  return byName.length === 1 ? byName[0] : null;
}

// Is this ping/discovery answer the computer we remember? (never true for a different id)
function sameHost(info, { hostId = '', hostname = '' } = {}) {
  if (!info) return false;
  if (hostId && info.hostId) return info.hostId === hostId;
  return sameName(info.host, hostname);
}

// The main computer stopped answering at the remembered address: look for it. Returns { host, port, info } or null.
// discover / test / resolve are injectable (tests). known: { hostId, hostname, host, port }.
async function relocate({ known, key, discover = discoverHosts, test = testHost, resolve = resolveName }) {
  const here = (h, p) => h === known.host && Number(p) === Number(known.port);
  let found = [];
  try {
    found = await discover();
  } catch {}
  const cand = pickHost(found, known);
  if (cand && !here(cand.address, cand.port)) {
    const r = await test({ host: cand.address, port: cand.port, key });
    if (r.ok && sameHost(r.result, known)) return { host: cand.address, port: Number(cand.port), info: r.result };
  }
  // UDP broadcast may be blocked: ask the computer name directly.
  if (known.hostname) {
    try {
      const ip = await resolve(known.hostname);
      if (ip && !here(ip, known.port)) {
        const r = await test({ host: ip, port: known.port, key });
        if (r.ok && sameHost(r.result, known)) return { host: ip, port: Number(known.port), info: r.result };
      }
    } catch {}
  }
  return null;
}

async function resolveName(name) {
  const r = await require('dns').promises.lookup(name, { family: 4 });
  return r?.address || null;
}

// Client side: forwards calls to the host and watches it for changes made by other PCs.
// identity() -> { hostId, hostname } of the main computer we remember; when it stays offline for offlineAfterMs
// it is searched for (every searchEveryMs) and, if found at another address with the same id and a working code,
// the remote follows it (onMoved) — no user action.
function createRemote({
  host, port, key, getUser, getToken, onChange, onStatus, owner, retryDelays = RETRY_DELAYS,
  identity, onIdentity, onMoved, discover = discoverHosts, test = testHost, resolve = resolveName,
  pollMs = 3000, offlineAfterMs = 10000, searchEveryMs = 30000, pcId, appVersion,
}) {
  // Tells the host which PC calls (monitoring). Only when pcId is given; the name is percent-encoded (Latin-1 headers).
  const idHeaders = () => {
    let id;
    try {
      id = typeof pcId === 'function' ? pcId() : pcId; // a function: read per call (a new id after a change is used at once)
    } catch {
      return {}; // telemetry must never break a LAN call
    }
    if (!id) return {};
    const h = { 'x-fc-pc': String(id) };
    try {
      h['x-fc-pc-name'] = encodeURIComponent(os.hostname());
    } catch {}
    if (appVersion) h['x-fc-version'] = String(appVersion);
    return h;
  };
  let curHost = host;
  let curPort = port;
  let base = `http://${curHost}:${curPort}`;
  let online = null;
  let lastVersion = null;
  let stopped = false;
  let offlineSince = null;
  let searching = false;
  let lastSearchAt = null;
  let nextSearchAt = 0;
  let identified = false;

  const setOnline = (v) => {
    if (v === false && offlineSince === null) offlineSince = Date.now();
    if (v === true) {
      offlineSince = null;
      nextSearchAt = 0;
    }
    if (v !== online) {
      online = v;
      onStatus?.(v);
    }
  };

  async function request(path, opts = {}) {
    const res = await fetch(base + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', 'x-fc-key': key, ...idHeaders(), ...(opts.headers || {}) },
      signal: AbortSignal.timeout(opts.timeout || 15000),
    });
    const body = await res.json();
    if (res.status === 401) return { ok: false, error: 'ACCESS_DENIED' };
    return body;
  }

  // A call that fails on the network (not a normal error answer) is repeated with the SAME request id: the host
  // may have done it and lost only the reply, and then answers from its saved result instead of doing it twice.
  async function call(method, params) {
    const body = JSON.stringify({ method, params, user: getUser(), owner, token: getToken?.() || null, rid: randomUUID() });
    for (let attempt = 0; ; attempt++) {
      try {
        // Repeats wait less: the whole try stays well under a minute when the main computer is off.
        const r = await request('/rpc', { method: 'POST', body, timeout: attempt ? 5000 : 15000 });
        setOnline(true);
        return r;
      } catch {
        setOnline(false);
        // Reads need no repeat (nothing to duplicate); the screen simply asks again.
        if (READ_ONLY.test(method) || attempt >= retryDelays.length || stopped) return { ok: false, error: 'HOST_UNREACHABLE' };
        await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
      }
    }
  }

  // Offline for a while: look for the main computer at another address. Backs off (searchEveryMs) while it is gone.
  async function search(force = false) {
    if (stopped || searching || !identity) return false;
    const now = Date.now();
    if (!force && (offlineSince === null || now - offlineSince < offlineAfterMs || now < nextSearchAt)) return false;
    searching = true;
    let moved = false;
    try {
      const known = { ...(identity() || {}), host: curHost, port: curPort };
      if (known.hostId || known.hostname) {
        const r = await relocate({ known, key, discover, test, resolve });
        if (r && !stopped) {
          curHost = r.host;
          curPort = r.port;
          base = `http://${curHost}:${curPort}`;
          moved = true;
          onMoved?.({ host: curHost, port: curPort, info: r.info });
        }
      }
    } catch {}
    searching = false;
    lastSearchAt = Date.now();
    nextSearchAt = lastSearchAt + searchEveryMs;
    return moved;
  }

  // First good connection: remember who the main computer is (its id and computer name).
  async function learn() {
    if (identified || !onIdentity) return;
    identified = true;
    try {
      const ping = await fetch(`${base}/ping`, { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
      if (ping?.app === 'FCManager') onIdentity(ping);
    } catch {
      identified = false;
    }
  }

  async function poll() {
    if (stopped) return;
    let again = pollMs;
    try {
      const r = await request('/version', { timeout: 4000 });
      setOnline(r.ok !== false);
      if (r.ok && r.version !== lastVersion) {
        if (lastVersion !== null) onChange?.();
        lastVersion = r.version;
      }
      if (r.ok !== false) learn();
    } catch {
      setOnline(false);
      if (await search()) again = 0;
    }
    if (!stopped) timer = setTimeout(poll, again);
  }
  let timer = setTimeout(poll, 0);

  return {
    call,
    isOnline: () => online,
    status: () => ({ online, offlineSince, searching, lastSearchAt, host: curHost, port: curPort, canSearch: !!identity }),
    // "Try again": check the saved address now and, if it is silent, search for the computer at once.
    retryNow: async () => {
      if (stopped) return;
      try {
        const r = await request('/version', { timeout: 4000 });
        setOnline(r.ok !== false);
      } catch {
        setOnline(false);
        if (await search(true)) {
          clearTimeout(timer);
          timer = setTimeout(poll, 0);
        }
      }
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

async function testHost({ host, port, key }) {
  try {
    const ping = await fetch(`http://${host}:${port}/ping`, { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
    if (ping.app !== 'FCManager') return { ok: false, error: 'HOST_UNREACHABLE' };
    const v = await fetch(`http://${host}:${port}/version`, {
      headers: { 'x-fc-key': key },
      signal: AbortSignal.timeout(4000),
    });
    if (v.status === 401) return { ok: false, error: 'ACCESS_DENIED' };
    return { ok: true, result: ping };
  } catch {
    return { ok: false, error: 'HOST_UNREACHABLE' };
  }
}

// Client: can this PC reach the main computer, and if not, which side is it? items: tcp (HTTP /ping), key
// (/version with the code), udp (the discovery answer). verdict: ok | badKey | hostFirewall | hostOffline.
async function checkReach({ host, port, key, hostId }, { discover = discoverHosts, test = testHost } = {}) {
  const [t, found] = await Promise.all([test({ host, port, key }), discover().catch(() => [])]);
  const tcp = t.ok || t.error === 'ACCESS_DENIED' ? 'ok' : 'blocked';
  const key_ = t.ok ? 'ok' : t.error === 'ACCESS_DENIED' ? 'blocked' : 'unknown';
  const seen = (found || []).some((h) => h.address === host || (hostId && h.hostId === hostId));
  const udp = seen ? 'ok' : 'blocked';
  let verdict = 'ok';
  if (tcp !== 'ok') verdict = seen ? 'hostFirewall' : 'hostOffline'; // it answers UDP but not HTTP: the main PC's firewall
  else if (key_ === 'blocked') verdict = 'badKey';
  return {
    verdict,
    address: `${host}:${port}`,
    items: [
      { id: 'tcp', status: tcp },
      { id: 'key', status: key_ },
      { id: 'udp', status: udp },
    ],
  };
}

module.exports = { startHost, discoverHosts, createRemote, testHost, localAddresses, pickHost, relocate, checkReach, DISCOVERY_PORT };
