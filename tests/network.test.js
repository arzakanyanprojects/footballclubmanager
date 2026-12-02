const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const network = require('../electron/network');
const firewall = require('../electron/firewall');
const { createConfigStore } = require('../electron/configStore');

const { pickHost, relocate, createRemote, checkReach } = network;
const H1 = { address: '192.168.1.50', port: 47800, hostId: 'id-1', host: 'MAIN-PC' };

test('pickHost: the same hostId wins, wherever it answers', () => {
  const found = [{ address: '10.0.0.9', port: 47800, hostId: 'other', host: 'MAIN-PC' }, H1];
  assert.strictEqual(pickHost(found, { hostId: 'id-1', hostname: 'MAIN-PC' }), H1);
});

test('pickHost: never takes a host with a different id, even with the same computer name', () => {
  const found = [{ address: '10.0.0.9', port: 47800, hostId: 'other', host: 'MAIN-PC' }];
  assert.strictEqual(pickHost(found, { hostId: 'id-1', hostname: 'MAIN-PC' }), null);
});

test('pickHost: two hosts answering with the same id is ambiguous → null', () => {
  const found = [H1, { ...H1, address: '192.168.1.51' }];
  assert.strictEqual(pickHost(found, { hostId: 'id-1', hostname: 'MAIN-PC' }), null);
});

test('firewall script: curly quotes are doubled like straight ones', () => {
  const s = firewall.buildFixScript({ exe: 'C:\\a\u2018b\u2019c\u201Ad\u201Be\'f\\fc.exe', tcpPort: 47800, udpPort: 47801 });
  assert.ok(s.includes("'C:\\a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be''f\\fc.exe'"));
});

test('pickHost: falls back to the computer name when ids are missing, only if it is unambiguous', () => {
  const old = { address: '10.0.0.7', port: 47800, host: 'main-pc' }; // an older host without hostId
  assert.strictEqual(pickHost([old], { hostId: 'id-1', hostname: 'MAIN-PC' }), old);
  assert.strictEqual(pickHost([old], { hostId: '', hostname: 'MAIN-PC' }), old);
  assert.strictEqual(pickHost([old, { ...old, address: '10.0.0.8' }], { hostname: 'MAIN-PC' }), null);
  assert.strictEqual(pickHost([old], {}), null);
  assert.strictEqual(pickHost(null, { hostId: 'x' }), null);
});

const known = { hostId: 'id-1', hostname: 'MAIN-PC', host: '192.168.1.20', port: 47800 };

test('relocate: follows the host to a new address when the code works', async () => {
  const calls = [];
  const r = await relocate({
    known,
    key: 'KEY',
    discover: async () => [H1],
    test: async (o) => (calls.push(o), { ok: true, result: { app: 'FCManager', hostId: 'id-1', host: 'MAIN-PC' } }),
    resolve: async () => null,
  });
  assert.deepStrictEqual({ host: r.host, port: r.port }, { host: '192.168.1.50', port: 47800 });
  assert.strictEqual(calls[0].key, 'KEY');
});

test('relocate: wrong access code or other id means no switch', async () => {
  const bad = await relocate({ known, key: 'K', discover: async () => [H1], test: async () => ({ ok: false, error: 'ACCESS_DENIED' }), resolve: async () => null });
  assert.strictEqual(bad, null);
  const other = await relocate({
    known, key: 'K', discover: async () => [H1],
    test: async () => ({ ok: true, result: { app: 'FCManager', hostId: 'someone-else', host: 'MAIN-PC' } }),
    resolve: async () => null,
  });
  assert.strictEqual(other, null);
});

test('relocate: nothing to do when the host answers at the same address; name lookup is the fallback', async () => {
  const same = await relocate({ known, key: 'K', discover: async () => [{ ...H1, address: '192.168.1.20' }], test: async () => ({ ok: true, result: H1 }), resolve: async () => null });
  assert.strictEqual(same, null);
  const byName = await relocate({
    known, key: 'K', discover: async () => [], // UDP broadcast blocked
    resolve: async (n) => (n === 'MAIN-PC' ? '192.168.1.77' : null),
    test: async ({ host }) => (host === '192.168.1.77' ? { ok: true, result: { app: 'FCManager', hostId: 'id-1', host: 'MAIN-PC' } } : { ok: false }),
  });
  assert.strictEqual(byName.host, '192.168.1.77');
});

test('createRemote: after being offline it rediscovers the host and carries on at the new address', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/ping') return res.end(JSON.stringify({ app: 'FCManager', hostId: 'id-1', host: 'MAIN-PC' }));
    res.end(JSON.stringify({ ok: true, version: 1 }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const livePort = server.address().port;
  const dead = http.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r)); // nobody listens on deadPort now

  let moved = null;
  const remote = createRemote({
    host: '127.0.0.1', port: deadPort, key: 'K', getUser: () => '', pollMs: 30, offlineAfterMs: 0, searchEveryMs: 10,
    identity: () => ({ hostId: 'id-1', hostname: 'MAIN-PC' }),
    discover: async () => [{ address: '127.0.0.1', port: livePort, hostId: 'id-1', host: 'MAIN-PC' }],
    onMoved: (m) => (moved = m),
  });
  const t0 = Date.now();
  while (!remote.isOnline() && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 25));
  remote.stop();
  server.close();
  server.closeAllConnections?.();
  assert.strictEqual(remote.isOnline(), true);
  assert.strictEqual(moved.port, livePort);
  assert.strictEqual(remote.status().port, livePort);
});

test('checkReach: UDP answers but TCP does not → the main computer firewall', async () => {
  const r = await checkReach({ host: '1.2.3.4', port: 47800, key: 'K', hostId: 'id-1' }, {
    test: async () => ({ ok: false, error: 'HOST_UNREACHABLE' }),
    discover: async () => [{ address: '1.2.3.4', port: 47800, hostId: 'id-1' }],
  });
  assert.strictEqual(r.verdict, 'hostFirewall');
  const off = await checkReach({ host: '1.2.3.4', port: 47800, key: 'K' }, { test: async () => ({ ok: false }), discover: async () => [] });
  assert.strictEqual(off.verdict, 'hostOffline');
  const key = await checkReach({ host: '1.2.3.4', port: 47800, key: 'K' }, { test: async () => ({ ok: false, error: 'ACCESS_DENIED' }), discover: async () => [] });
  assert.strictEqual(key.verdict, 'badKey');
});

// ---------------------------------------------------------------- firewall
const EXE = 'C:\\Program Files\\FC Manager\\FC Manager.exe';
const base = {
  networks: [{ category: 'Private' }],
  profiles: [{ name: 'Private', enabled: 'True', defaultInbound: 'Block' }, { name: 'Public', enabled: 'True', defaultInbound: 'Block' }],
};
const opts = { exe: EXE, tcpPort: 47800, udpPort: 47801 };
const status = (r, id) => r.items.find((i) => i.id === id).status;

test('firewall: program rule for the exe lets both in on the active profile', () => {
  const r = firewall.parseFirewall({ ...base, rules: [{ action: 'Allow', profile: 'Private, Domain', protocol: 'Any', localPort: 'Any', program: EXE.toLowerCase() }] }, opts);
  assert.strictEqual(status(r, 'tcp'), 'ok');
  assert.strictEqual(status(r, 'udp'), 'ok');
  assert.deepStrictEqual(r.profiles, ['Private']);
});

test('firewall: an allow rule only for the Public profile does not help on a Private network', () => {
  const r = firewall.parseFirewall({ ...base, rules: [{ action: 'Allow', profile: 'Public', protocol: 'TCP', localPort: '47800', program: 'Any' }] }, opts);
  assert.strictEqual(status(r, 'tcp'), 'blocked');
  assert.strictEqual(status(r, 'udp'), 'blocked');
});

test('firewall: port rules, ranges, protocol numbers; other program does not count', () => {
  const rules = [
    { action: 'Allow', profile: 'Any', protocol: '6', localPort: '47000-47900', program: 'Any' },
    { action: 'Allow', profile: 'Any', protocol: 'UDP', localPort: '47801', program: 'C:\\other\\app.exe' },
  ];
  const r = firewall.parseFirewall({ ...base, rules }, opts);
  assert.strictEqual(status(r, 'tcp'), 'ok');
  assert.strictEqual(status(r, 'udp'), 'blocked');
});

test('firewall: a matching block rule wins; firewall off or allow-by-default is fine', () => {
  const block = [
    { action: 'Allow', profile: 'Any', protocol: 'Any', localPort: 'Any', program: EXE },
    { action: 'Block', profile: 'Any', protocol: 'TCP', localPort: '47800', program: 'Any' },
  ];
  const r = firewall.parseFirewall({ ...base, rules: block }, opts);
  assert.strictEqual(status(r, 'tcp'), 'blocked');
  assert.strictEqual(status(r, 'udp'), 'ok');
  const off = firewall.parseFirewall({ networks: base.networks, profiles: [{ name: 'Private', enabled: 'False', defaultInbound: 'Block' }], rules: [{ action: 'Allow', profile: 'Any', protocol: 'TCP', localPort: '80', program: 'Any' }] }, opts);
  assert.strictEqual(status(off, 'tcp'), 'ok');
});

test('firewall: unreadable data is unknown, not blocked; a single rule object and numeric enums are accepted', () => {
  for (const bad of [null, {}, { rules: null }, 'x', { rules: [], profiles: [] }]) {
    const r = firewall.parseFirewall(bad, opts);
    assert.strictEqual(r.known, false);
    assert.strictEqual(status(r, 'tcp'), 'unknown');
  }
  const r = firewall.parseFirewall(
    { networks: { category: 'DomainAuthenticated' }, profiles: { name: 'Domain', enabled: 'True', defaultInbound: '4' }, rules: { action: '2', profile: '1', protocol: 'TCP', localPort: ['47800'], program: 'Any' } },
    opts
  );
  assert.strictEqual(status(r, 'tcp'), 'ok');
  assert.strictEqual(status(r, 'udp'), 'blocked');
});

test('firewall: portMatches and the elevated fix script', () => {
  assert.ok(firewall.portMatches('Any', 1) && firewall.portMatches('1,47801', 47801) && !firewall.portMatches('1-10', 47801));
  const s = firewall.buildFixScript({ exe: "C:\\it's\\fc.exe", tcpPort: 47800, udpPort: 47801 });
  assert.match(s, /protocol=TCP localport=47800 profile=private,domain/);
  assert.match(s, /protocol=UDP localport=47801/);
  assert.ok(s.includes("'C:\\it''s\\fc.exe'"));
  assert.throws(() => firewall.buildFixScript({ exe: 'x', tcpPort: '1; calc', udpPort: 47801 }));
});

test('configStore: the host id survives a lost config.json (kept next to the access code)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-hid-'));
  const store = createConfigStore({ dir, defaults: { mode: null, accessKey: '', hostId: '' }, hasDatabase: () => true });
  store.saveKey('ABC', 'id-9');
  store.saveKey('ABD'); // a new code keeps the id
  assert.strictEqual(store.readHostId(), 'id-9');
  fs.writeFileSync(path.join(dir, 'config.json'), '\0\0\0');
  const { config } = store.load();
  assert.strictEqual(config.mode, 'host');
  assert.strictEqual(config.hostId, 'id-9');
});

// ---------------------------------------------------------------- LAN client tracking, /club-join
const rawGet = (port, urlPath, headers = {}) =>
  fetch(`http://127.0.0.1:${port}${urlPath}`, { headers }).then(async (r) => ({ status: r.status, body: await r.json() }));

async function lanHost(extra = {}) {
  const port = 41000 + Math.floor(Math.random() * 20000);
  const host = await network.startHost({
    service: { call: () => ({ ok: true, result: 1 }) }, port, getKey: () => 'k', getVersion: () => 1, getInfo: () => ({}), ...extra,
  });
  return { host, port };
}

test('/club-join without key → 401, with key → joinSecret', async () => {
  const { host, port } = await lanHost({ getJoinSecret: () => 'JS-123' });
  try {
    assert.strictEqual((await rawGet(port, '/club-join')).status, 401);
    const r = await rawGet(port, '/club-join', { 'x-fc-key': 'k' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { joinSecret: 'JS-123' });
    assert.strictEqual((await rawGet(port, '/ping')).status, 200); // still open
  } finally {
    host.close();
  }
});

test('/club-join with no secret → 404 (also when the host has no getJoinSecret)', async () => {
  const a = await lanHost({ getJoinSecret: () => null });
  const b = await lanHost();
  try {
    assert.strictEqual((await rawGet(a.port, '/club-join', { 'x-fc-key': 'k' })).status, 404);
    assert.strictEqual((await rawGet(b.port, '/club-join', { 'x-fc-key': 'k' })).status, 404);
  } finally {
    a.host.close();
    b.host.close();
  }
});

test('remote sends x-fc-pc headers and host reports the client via onClientSeen', async () => {
  const seen = [];
  const { host, port } = await lanHost({ onClientSeen: (c) => seen.push(c) });
  const remote = createRemote({
    host: '127.0.0.1', port, key: 'k', getUser: () => 'u', owner: 'o', pcId: 'pc-1', appVersion: '9.9.9', pollMs: 100000,
  });
  try {
    const r = await remote.call('x.get', {});
    assert.strictEqual(r.ok, true);
    assert.ok(seen.length >= 1);
    const c = seen[seen.length - 1];
    assert.strictEqual(c.pcId, 'pc-1');
    assert.strictEqual(c.appVersion, '9.9.9');
    assert.strictEqual(c.pcName, undefined, 'no computer name is read or kept');
    assert.ok(Math.abs(c.at - Date.now()) < 5000);
    // a request with a wrong key is not a client sighting; neither is one without a PC id
    const n = seen.length;
    await rawGet(port, '/version', { 'x-fc-key': 'bad', 'x-fc-pc': 'evil' });
    await rawGet(port, '/version', { 'x-fc-key': 'k' });
    assert.strictEqual(seen.length, n);
  } finally {
    remote.stop();
    host.close();
  }
});

test('a throwing onClientSeen never breaks a call; a remote without pcId sends no headers', async () => {
  const heads = [];
  const server = http.createServer((req, res) => {
    heads.push(req.headers);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, version: 1 }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const remote = createRemote({ host: '127.0.0.1', port: server.address().port, key: 'k', getUser: () => '', pollMs: 100000 });
  try {
    await remote.call('x.get', {});
    assert.ok(heads.length >= 1);
    for (const h of heads) assert.ok(!('x-fc-pc' in h) && !('x-fc-version' in h));
  } finally {
    remote.stop();
    server.close();
    server.closeAllConnections?.();
  }
  const { host, port } = await lanHost({ onClientSeen: () => { throw new Error('boom'); } });
  const r2 = createRemote({ host: '127.0.0.1', port, key: 'k', getUser: () => '', pcId: 'p', pollMs: 100000 });
  try {
    assert.strictEqual((await r2.call('x.get', {})).ok, true);
  } finally {
    r2.stop();
    host.close();
  }
});

test('a throwing pcId getter never breaks a call (no header)', async () => {
  const heads = [];
  const server = http.createServer((req, res) => {
    heads.push(req.headers);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, version: 1 }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const remote = createRemote({
    host: '127.0.0.1', port: server.address().port, key: 'k', getUser: () => '',
    pcId: () => { throw new Error('getter boom'); }, pollMs: 100000,
  });
  try {
    assert.strictEqual((await remote.call('x.get', {})).ok, true);
    assert.ok(heads.length >= 1);
    for (const h of heads) assert.ok(!('x-fc-pc' in h));
  } finally {
    remote.stop();
    server.close();
    server.closeAllConnections?.();
  }
});

test('no computer name is sent in any LAN header', async () => {
  const heads = [];
  const server = require('http').createServer((req, res) => {
    heads.push(req.headers);
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true,"version":1}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const orig = os.hostname;
  os.hostname = () => 'ANI-PC';
  const remote = createRemote({ host: '127.0.0.1', port: server.address().port, key: 'k', getUser: () => '', pcId: 'p', appVersion: '1.0.0', pollMs: 100000 });
  try {
    assert.strictEqual((await remote.call('x.get', {})).ok, true);
    assert.ok(heads.length >= 1);
    for (const h of heads) {
      assert.ok(!('x-fc-pc-name' in h));
      assert.ok(!JSON.stringify(h).toLowerCase().includes('ani-pc'));
      assert.strictEqual(h['x-fc-pc'], 'p');
      assert.strictEqual(h['x-fc-version'], '1.0.0');
    }
  } finally {
    os.hostname = orig;
    remote.stop();
    server.close();
    server.closeAllConnections?.();
  }
});

test('control characters are stripped from the client id; an old-build name header is ignored', async () => {
  const seen = [];
  const { host, port } = await lanHost({ onClientSeen: (c) => seen.push(c) });
  try {
    await rawGet(port, '/version', { 'x-fc-key': 'k', 'x-fc-pc': 'pc-1', 'x-fc-pc-name': 'PC%00-%0A%1B%7FA', 'x-fc-version': '1' });
    assert.strictEqual(seen[0].pcName, undefined);
    assert.ok(!JSON.stringify(seen[0]).includes('PC'));
    assert.strictEqual(seen[0].pcId, 'pc-1');
  } finally {
    host.close();
  }
});
