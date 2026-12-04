const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSender } = require('../electron/telemetry/sender');
const { createFileQueue } = require('../electron/telemetry/queue');
const { collectStatus, copyFields } = require('../electron/telemetry/status');
const { createTelemetry } = require('../electron/telemetry/runtime');
const { createCopiesWiring } = require('../electron/copies/wiring');
const { createCopyUploader } = require('../electron/copies/uploader');
const config = require('../electron/copies/config');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-wire-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// ---------------------------------------------------------------- sender: policy from the status reply
async function statusRound(reply, over = {}) {
  const policies = [];
  const q = createFileQueue(path.join(tmp, `q-${crypto.randomBytes(4).toString('hex')}.json`));
  const sender = createSender({
    url: 'https://x.example',
    queue: q,
    getIdentity: () => ({ pcId: 'pc', role: 'host', clubHostId: 'c', pcName: 'P', appVersion: '1', token: 'tok', joinSecret: 'J'.repeat(40), installSecret: 'I'.repeat(43) }),
    saveIdentity: () => {},
    collect: () => ({ appVersion: '1', role: 'host', queueSize: 0 }),
    onPolicy: over.onPolicy || ((p) => policies.push(p)),
    fetchImpl: async () => new Response(typeof reply === 'string' ? reply : JSON.stringify(reply), { status: 200 }),
    setTimer: () => ({}),
    clearTimer: () => {},
  });
  await sender.flushNow();
  return { policies, state: sender.state() };
}

test('status reply with copies.enabled calls onPolicy; garbage, missing or old replies do not call and never throw', async () => {
  let r = await statusRound({ ok: true, copies: { enabled: true, minIntervalSec: 600 } });
  assert.deepEqual(r.policies, [{ enabled: true, minIntervalSec: 600 }]);
  r = await statusRound({ ok: true, copies: { enabled: false, minIntervalSec: 300 } });
  assert.deepEqual(r.policies, [{ enabled: false, minIntervalSec: 300 }]);
  r = await statusRound({ ok: true, copies: { enabled: true } });
  assert.deepEqual(r.policies, [{ enabled: true }]);
  for (const bad of [{ ok: true }, { ok: true, copies: null }, { ok: true, copies: 'yes' }, { ok: true, copies: { enabled: 'true' } },
    { ok: true, copies: [] }, { ok: true, copies: { enabled: 1 } }, '<<<garbage>>>']) {
    r = await statusRound(bad);
    assert.deepEqual(r.policies, [], JSON.stringify(bad));
  }
  r = await statusRound({ ok: true, copies: { enabled: true, minIntervalSec: 'x' } });
  assert.deepEqual(r.policies, [{ enabled: true }]); // a bad interval is dropped, the rest stands
  r = await statusRound({ ok: true, copies: { enabled: true } }, { onPolicy: () => { throw new Error('boom'); } });
  assert.ok(r.state.lastSentAt, 'a throwing callback does not disturb the status exchange');
});

// ---------------------------------------------------------------- status body
test('status body contains the new fields, and only fixed codes in lastVpsCopyError', () => {
  const at = Date.UTC(2026, 11, 4, 10, 0, 0);
  const s = collectStatus({
    role: 'host', config: { clubName: 'C', pcId: 'p' }, appVersion: '1', now: () => at, interfaces: {},
    copies: { enabled: true, lastAt: at - 60000, lastBytes: 123456, lastError: 'HTTP 503', changedSinceAt: at - 1000, dkId: 'ab'.repeat(8) },
  });
  assert.equal(s.lastVpsCopyAt, new Date(at - 60000).toISOString());
  assert.equal(s.lastVpsCopyBytes, 123456);
  assert.equal(s.lastVpsCopyError, 'HTTP 503');
  assert.equal(s.changedSinceCopyAt, new Date(at - 1000).toISOString());
  assert.equal(s.copyDkId, 'ab'.repeat(8));
  for (const bad of ['C:\\Users\\x\\secret.db failed', 'lower case', 'a'.repeat(60), 'TOKEN=abc123 leaked', '']) {
    assert.equal(copyFields({ lastError: bad }).lastVpsCopyError, null, bad);
  }
  for (const ok of ['TOO_BIG', 'DAMAGED', 'NETWORK', 'HTTP 503', 'QUOTA', 'REJECTED']) assert.equal(copyFields({ lastError: ok }).lastVpsCopyError, ok);
  assert.equal(copyFields({ dkId: 'not-hex' }).copyDkId, null);
  assert.equal(copyFields({ lastBytes: -5 }).lastVpsCopyBytes, null);
});

test('no copies = no copy fields in the status; a secondary PC never sends them', () => {
  const a = collectStatus({ role: 'host', config: {}, appVersion: '1', interfaces: {} });
  assert.ok(!Object.keys(a).some((k) => /Copy|copy/.test(k)));
  const b = collectStatus({ role: 'client', config: {}, appVersion: '1', interfaces: {}, copies: { lastAt: 1, dkId: 'ab'.repeat(8) } });
  assert.ok(!Object.keys(b).some((k) => /Copy|copy/.test(k)));
});

// ---------------------------------------------------------------- wiring
function fakeUploader(over = {}) {
  const u = {
    calls: [],
    started: 0,
    stopped: 0,
    st: { enabled: false, lastAt: null, lastBytes: null, lastError: null, changedSinceAt: null, dkId: null },
    start() { u.started++; u.calls.push('start'); },
    markChanged() { u.calls.push('markChanged'); },
    setPolicy(p) { u.calls.push(['policy', p]); u.st.enabled = p.enabled; },
    stop() { u.stopped++; u.calls.push('stop'); return Promise.resolve(); },
    state: () => ({ ...u.st }),
    ...over,
  };
  return u;
}

function makeWiring(over = {}) {
  const cfg = over.config || { pcId: 'pc-1', telemetry: { token: 'tok' } };
  const saves = [];
  const timers = [];
  const dir = path.join(tmp, `tmp-${crypto.randomBytes(4).toString('hex')}`);
  const up = over.uploader || fakeUploader();
  let deps = null;
  const w = createCopiesWiring({
    master: crypto.randomBytes(32), url: 'https://x.example', dir,
    getConfig: () => cfg,
    saveConfig: () => saves.push(JSON.stringify(cfg.copies || {})),
    snapshot: () => {},
    isBlocked: () => false,
    createUploader: (d) => { deps = d; return up; },
    // a timer that fired is gone, as with real ones
    setTimer: (fn, ms) => { const t = { ms, fn: () => { timers.splice(timers.indexOf(t), 1); fn(); } }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    ...(over.deps || {}),
  });
  return { w, cfg, saves, timers, dir, up, deps: () => deps };
}

test('without a master key nothing is wired: no uploader, no files, no status fields, Settings has no copy line', () => {
  assert.equal(config.masterPublicRaw('', ''), null);
  let built = 0;
  const e = makeWiring({ deps: { master: null, createUploader: () => { built++; return fakeUploader(); } } });
  assert.equal(e.w.start(), false);
  assert.equal(built, 0);
  assert.equal(e.w.status(), null);
  assert.deepEqual(e.w.diagnostics(), { copyActive: false, copyLastAt: null, copyError: null });
  assert.equal(e.saves.length, 0);
  assert.ok(!fs.existsSync(e.dir));
  const noUrl = makeWiring({ deps: { url: '' } });
  assert.equal(noUrl.w.start(), false);
  // the line is drawn only for an active feature
  const settings = read('src/pages/Settings.jsx');
  assert.match(settings, /d\.copyActive && \(/);
  assert.match(read('electron/main.js'), /if \(!master \|\| dbDamaged\) return;/);
});

test('start: uploader started once, markChanged once after it, a restart counts as changed', () => {
  const e = makeWiring();
  assert.equal(e.w.start(), true);
  assert.deepEqual(e.up.calls, ['start', 'markChanged']);
  assert.equal(e.w.start(), false, 'no second uploader');
  e.w.markChanged();
  assert.deepEqual(e.up.calls, ['start', 'markChanged', 'markChanged']);
  e.w.setPolicy({ enabled: true, minIntervalSec: 600 });
  assert.deepEqual(e.up.calls.at(-1), ['policy', { enabled: true, minIntervalSec: 600 }]);
  assert.equal(e.w.diagnostics().copyActive, true);
});

test('diagnostics line is active only when the policy says enabled', () => {
  const e = makeWiring();
  e.w.start();
  assert.equal(e.w.diagnostics().copyActive, false);
  e.up.st = { ...e.up.st, enabled: true, lastAt: 1700000000000, lastError: 'NETWORK' };
  assert.deepEqual(e.w.diagnostics(), { copyActive: true, copyLastAt: 1700000000000, copyError: 'NETWORK' });
});

test('lastAt / lastBytes are persisted (debounced, power-safe save through saveConfig) and seeded back', () => {
  const e = makeWiring();
  e.w.start();
  e.up.st = { ...e.up.st, lastAt: 1700000000000, lastBytes: 4242 };
  const before = e.saves.length;
  e.deps().onState(e.up.state());
  e.deps().onState(e.up.state());
  assert.equal(e.timers.length, 1, 'one pending write however many events');
  assert.equal(e.saves.length, before);
  e.timers[0].fn();
  assert.equal(e.cfg.copies.lastAt, 1700000000000);
  assert.equal(e.cfg.copies.lastBytes, 4242);
  e.deps().onState(e.up.state()); // nothing new: no write
  assert.equal(e.timers.length, 0);
  // a new uploader starts from the saved values
  const u = createCopyUploader({
    url: 'https://x.example', dir: e.dir, masterPublic: crypto.randomBytes(32), getToken: () => null,
    loadCopies: () => ({ lastAt: 1700000000000, lastBytes: 4242, dkId: 'cd'.repeat(8) }),
    saveCopies: () => {}, snapshot: () => {}, isBlocked: () => false,
  });
  assert.deepEqual(u.state(), { enabled: false, lastAt: 1700000000000, lastBytes: 4242, lastError: null, changedSinceAt: null, dkId: 'cd'.repeat(8) });
  const junk = createCopyUploader({
    url: 'https://x.example', dir: e.dir, masterPublic: crypto.randomBytes(32), getToken: () => null,
    loadCopies: () => ({ lastAt: 'x', lastBytes: -1, dkId: 'zz' }),
    saveCopies: () => {}, snapshot: () => {}, isBlocked: () => false,
  });
  assert.equal(junk.state().lastAt, null);
  assert.equal(junk.state().lastBytes, null);
  assert.equal(junk.state().dkId, null);
});

test('stop flushes a pending lastAt before it ends', async () => {
  const e = makeWiring();
  e.w.start();
  e.up.st = { ...e.up.st, lastAt: 5, lastBytes: 6 };
  e.deps().onState(e.up.state());
  await e.w.stop();
  assert.equal(e.cfg.copies.lastAt, 5);
  assert.equal(e.timers.length, 0);
});

test('identity rotation (new pcId) starts a new key family: old key not reused, keySent reset', () => {
  const e = makeWiring({
    config: { pcId: 'old-pc', telemetry: { token: 'tok' }, copies: { familyPcId: 'old-pc', dataKey: 'AAAA', wrappedDk: 'BBBB', dkId: 'ab'.repeat(8), keySent: true, lastPlainBytes: 999, lastAt: 7, lastBytes: 8 } },
  });
  e.w.start();
  assert.equal(e.cfg.copies.dataKey, 'AAAA', 'same identity: key kept');
  assert.equal(e.deps().getToken(), 'tok');
  assert.equal(e.cfg.copies.keySent, true);
  e.cfg.pcId = 'new-pc'; // what telemetry's rotateIfChanged does
  assert.equal(e.deps().getToken(), 'tok');
  assert.deepEqual(
    { k: e.cfg.copies.dataKey, w: e.cfg.copies.wrappedDk, d: e.cfg.copies.dkId, s: e.cfg.copies.keySent, p: e.cfg.copies.lastPlainBytes, f: e.cfg.copies.familyPcId },
    { k: '', w: '', d: '', s: false, p: 0, f: 'new-pc' },
  );
  assert.equal(e.cfg.copies.lastAt, null);
});

test('real telemetry rotation (role change) is followed by the copies key family', () => {
  const cfg = { pcId: 'old-pc', telemetry: { token: 'tok', installSecret: 'S'.repeat(40), role: 'host', clubHostId: 'club-1' },
    copies: { familyPcId: 'old-pc', dataKey: 'AAAA', wrappedDk: 'BBBB', dkId: 'ab'.repeat(8), keySent: true } };
  const t = createTelemetry({
    appVersion: '1', url: 'https://x.example', getConfig: () => cfg, saveConfig: () => {},
    createSender: () => ({ start() {}, async stop() {}, state: () => ({}) }),
    setTimer: () => ({}), clearTimer: () => {},
    gen: { uuid: () => 'brand-new-pc', secret: () => 'N'.repeat(40) },
  });
  const q = { push() {}, size: () => ({ rows: 0, bytes: 0 }), clear() {}, flush() {} };
  t.start({ role: 'client', makeQueue: () => q, identityExtra: () => ({ clubHostId: 'club-1', clubName: 'C' }) });
  assert.equal(cfg.pcId, 'brand-new-pc');
  cfg.telemetry.token = 'tok2';
  const e = makeWiring({ config: cfg });
  e.w.start();
  assert.equal(cfg.copies.dataKey, '');
  assert.equal(cfg.copies.keySent, false);
  assert.equal(cfg.copies.familyPcId, 'brand-new-pc');
});

test('no token: getToken is null (the uploader waits)', () => {
  const e = makeWiring({ config: { pcId: 'p', telemetry: {} } });
  e.w.start();
  assert.equal(e.deps().getToken(), null);
});

test('restore: stop() ends the uploader and clears copies-tmp', async () => {
  const e = makeWiring();
  e.w.start();
  fs.mkdirSync(e.dir, { recursive: true });
  fs.writeFileSync(path.join(e.dir, 'copy-1.db'), 'plain snapshot');
  fs.writeFileSync(path.join(e.dir, 'copy-1.fcmbak'), 'x');
  await e.w.stop();
  assert.equal(e.up.stopped, 1);
  assert.ok(!fs.existsSync(e.dir));
  assert.equal(e.w.active, false);
  // main.js: the restore waits for that stop and removes the folder before the files are swapped
  const main = read('electron/main.js');
  const i = main.indexOf('async function restoreFrom');
  const body = main.slice(i, main.indexOf('// Google Drive (main computer only)'));
  assert.ok(body.indexOf('stopBackend()') < body.indexOf('await copiesStopping'));
  assert.ok(body.indexOf('await copiesStopping') < body.indexOf("'copies-tmp'"));
  assert.ok(body.indexOf("'copies-tmp'") < body.indexOf('copyReplace(source, dbFile())'));
});

test('quit does not wait for an upload: stop is bounded to 500 ms even if the uploader never ends', async () => {
  const never = fakeUploader({ stop() { return new Promise(() => {}); } });
  const cfg = { pcId: 'p', telemetry: { token: 't' } };
  const w = createCopiesWiring({
    master: crypto.randomBytes(32), url: 'https://x.example', dir: path.join(tmp, 'never'),
    getConfig: () => cfg, saveConfig: () => {}, snapshot: () => {}, isBlocked: () => false,
    createUploader: () => never,
  });
  w.start();
  const t0 = Date.now();
  await w.stop();
  const ms = Date.now() - t0;
  assert.ok(ms < 900, `stop took ${ms} ms`);
  assert.ok(ms >= 400, 'but it does give the abort a moment');
  // and main.js never awaits it on the quit path
  const main = read('electron/main.js');
  const sb = main.slice(main.indexOf('function stopBackend()'), main.indexOf('async function startBackend()'));
  assert.ok(!/await /.test(sb));
});

test('a throwing uploader never propagates out of the wiring', async () => {
  const bad = fakeUploader({
    start() { throw new Error('x'); }, markChanged() { throw new Error('x'); }, setPolicy() { throw new Error('x'); },
    state() { throw new Error('x'); }, stop() { throw new Error('x'); },
  });
  const errors = [];
  const e = makeWiring({ uploader: bad, deps: { onError: (er) => errors.push(er) } });
  assert.doesNotThrow(() => e.w.start());
  assert.doesNotThrow(() => e.w.markChanged());
  assert.doesNotThrow(() => e.w.setPolicy({ enabled: true }));
  assert.doesNotThrow(() => e.w.status());
  await assert.doesNotReject(e.w.stop());
});

test('no secrets reach the renderer: copies config is stripped by forScreens; diagnostics carry no key', () => {
  const main = read('electron/main.js');
  assert.match(main, /telemetry: _m, copies: _c, \.\.\.cfg/);
  const e = makeWiring();
  e.cfg.copies = { dataKey: 'SECRET', wrappedDk: 'WRAPPED' };
  e.w.start();
  assert.ok(!JSON.stringify(e.w.diagnostics()).includes('SECRET'));
  assert.ok(!JSON.stringify(e.w.status()).match(/SECRET|WRAPPED/));
});

test('uses the plain snapshot without the local-backup bookkeeping, and the release master key is pinned', () => {
  const main = read('electron/main.js');
  assert.match(main, /backups\.snapshotQuiet\(file, \{ fsync: false \}\)/);
  assert.equal(config.MASTER_KID, 'f23c5b29f3510843');
  assert.equal(config.masterPublicRaw().length, 32);
});

test('both languages have the copy line, with the time placeholder', async () => {
  const { dictionaries } = await import('../electron/locales.mjs');
  for (const lang of ['hy', 'en']) {
    assert.ok(dictionaries[lang]['diag.copyNone'], lang);
    assert.match(dictionaries[lang]['diag.copyLast'], /\{time\}/, lang);
  }
});

test('saveConfig throwing rolls the in-memory copies change back (an unsaved data key is never used)', () => {
  const e = makeWiring({ config: { pcId: 'p', telemetry: { token: 't' }, copies: { familyPcId: 'p', keySent: true } } });
  e.w.start();
  let fail = true;
  const cfg = e.cfg;
  const w2 = createCopiesWiring({
    master: crypto.randomBytes(32), url: 'https://x.example', dir: path.join(tmp, 'rb'),
    getConfig: () => cfg, saveConfig: () => { if (fail) throw new Error('disk'); }, snapshot: () => {}, isBlocked: () => false,
    createUploader: (d) => { e.d2 = d; return fakeUploader(); },
  });
  w2.start();
  const before = cfg.copies;
  assert.throws(() => e.d2.saveCopies({ dataKey: 'NEWKEY' }), /disk/);
  assert.equal(cfg.copies, before);
  assert.equal(cfg.copies.dataKey, undefined);
  fail = false;
  e.d2.saveCopies({ dataKey: 'NEWKEY' });
  assert.equal(cfg.copies.dataKey, 'NEWKEY');
});

test('key-family change also resets the uploader memory, so stop() cannot write the old lastAt back', async () => {
  let reset = 0;
  const up = fakeUploader({ resetLast() { reset++; up.st.lastAt = null; up.st.lastBytes = null; } });
  up.st.lastAt = 7; up.st.lastBytes = 8;
  const e = makeWiring({ uploader: up, config: { pcId: 'old', telemetry: { token: 't' }, copies: { familyPcId: 'old', dataKey: 'AAAA', wrappedDk: 'BBBB', dkId: 'ab'.repeat(8), lastAt: 7, lastBytes: 8 } } });
  e.w.start();
  e.cfg.pcId = 'new';
  e.deps().getToken();
  assert.equal(reset, 1);
  await e.w.stop();
  assert.equal(e.cfg.copies.lastAt, null);
});

test('main.js: diagnostics off stops copies; restore clears copies-tmp in its own try/catch; liveSize and fsync:false are wired; DAMAGED is reported', () => {
  const main = read('electron/main.js');
  const h = main.slice(main.indexOf("handle('diagnostics:set'"), main.indexOf("handle('diagnostics:set'") + 500);
  assert.match(h, /copies\?\.setPolicy\(\{ enabled: false \}\)/);
  assert.match(main, /try \{\s*fs\.rmSync\(path\.join\(userDir\(\), 'copies-tmp'\)[\s\S]{0,80}\} catch/);
  assert.match(main, /snapshotQuiet\(file, \{ fsync: false \}\)/);
  assert.match(main, /liveSize,/);
  assert.match(main, /damagedStatus\(\)/);
  const { damagedStatus } = require('../electron/copies/wiring');
  assert.equal(copyFields(damagedStatus()).lastVpsCopyError, 'DAMAGED');
});
