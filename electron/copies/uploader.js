// Encrypted database copies: decides WHEN to make one (changed + enabled + interval + backoff), makes it
// (snapshot -> gzip+encrypt -> temp file) and uploads it. Isolation rules, as the telemetry sender:
//  - never throws and never shows UI: every step is wrapped, failures become a fixed code in state().lastError;
//  - the live database is touched only through the injected snapshot() (VACUUM INTO), never while isBlocked();
//  - the plaintext snapshot is deleted right after encryption, every temp file after every run, and stale
//    ones (power cut) are swept at start();
//  - time: waits are kept as (from, until) pairs so a clock that jumps back cannot freeze or storm the
//    uploads; one upload at a time, a tick never overlaps another;
//  - the data key, the token and the wrapped key are never logged and never kept in state().
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const format = require('./format');
const defaults = require('./config');

const TICK_MS = 30 * 1000; // first check and every check after
const STALE_MS = 3600 * 1000; // leftovers older than this are swept
const BACKOFF_MS = [60, 300, 900, 3600].map((s) => s * 1000); // 1 -> 5 -> 15 -> 60 min
const MAX_RETRY_AFTER_MS = 3600 * 1000;
const MIN_QUIET_MS = 30 * 1000;
const DEFAULT_QUIET_MS = 5 * 60 * 1000; // 429 without Retry-After
const MAX_POLICY_INTERVAL_MS = 6 * 3600 * 1000;
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const KEY_TIMEOUT_MS = 30 * 1000;
const MAX_REPLY_BYTES = 65536;
const SHRUNK_RATIO = 0.5;
const BIG_HOLD_MS = 6 * 3600 * 1000; // a too-big database is looked at again only this often

// Outcome of one request that is not a plain success. kind: 'fail' (error code + ladder), 'big' (TOO_BIG, own 6 h
// wait), 'quiet' (wait, no error shown), 'off' (server says copies are off), 'abort' (we cancelled it ourselves).
class Stop extends Error {
  constructor(kind, code, waitMs) {
    super(code || kind);
    this.kind = kind;
    this.code = code || null;
    this.waitMs = waitMs || 0;
  }
}

// http only for this machine (tests / local server); everything else must be https
function safeBase(url) {
  try {
    const u = new URL(String(url));
    const ok = u.protocol === 'https:'
      || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
    return ok ? String(url).replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

async function readCapped(res) {
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const parts = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_REPLY_BYTES) {
          try { await reader.cancel(); } catch {}
          return null;
        }
        parts.push(Buffer.from(value));
      }
      return Buffer.concat(parts).toString('utf8');
    }
    const t = await res.text();
    return t.length > MAX_REPLY_BYTES ? null : t;
  } catch {
    return null;
  }
}

const rm = (file) => { try { fs.rmSync(file, { force: true }); } catch {} };

// After an abort the upload's read stream may still hold the file for a moment (Windows): retry briefly.
async function rmRetry(file) {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(file, { force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 40 * (i + 1)));
    }
  }
}

function createCopyUploader(deps) {
  const {
    url, dir, masterPublic, getToken, loadCopies, saveCopies, snapshot, isBlocked,
    liveSize = () => null, // size of the live database files (main + -wal), checked BEFORE a snapshot is taken
    fetchImpl = (typeof fetch === 'function' ? fetch : null),
    now = Date.now,
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimer = clearTimeout,
    onState = () => {},
    uploadTimeoutMs = UPLOAD_TIMEOUT_MS,
    allowTestKey = false, // tests only: the published TEST master key is refused otherwise
  } = deps;

  const base = safeBase(url);
  const master = Buffer.isBuffer(masterPublic) && masterPublic.length === 32 ? masterPublic : null;
  const kid = master ? format.kidOf(master) : null;
  let fixedError = null; // reasons for being dormant that are worth a status code
  if (master && kid === defaults.TEST_KID && !allowTestKey) fixedError = 'KID';
  else if (master && !base && String(url || '').trim()) fixedError = 'URL';
  const dormant = !master || !base || !!fixedError || !fetchImpl;

  let started = false;
  let stopped = false;
  let timer = null;
  let running = null;
  let current = null; // { ctrl, why } of the request in flight
  let enabled = false;
  let minIntervalMs = defaults.MIN_INTERVAL_MS;
  // what the last run left behind (persisted by the caller): the status line survives a restart
  let saved = {};
  try { saved = (loadCopies && loadCopies()) || {}; } catch {}
  let lastAt = Number.isFinite(saved.lastAt) && saved.lastAt > 0 ? saved.lastAt : null;
  let lastBytes = Number.isFinite(saved.lastBytes) && saved.lastBytes >= 0 ? saved.lastBytes : null;
  let lastError = fixedError;
  let changedSinceAt = null;
  let changeSeq = 0;
  let dkId = /^[0-9a-f]{16}$/.test(saved.dkId || '') ? saved.dkId : null;
  let fails = 0;
  let netFails = 0; // consecutive NETWORK failures of the upload itself
  let keyResent = false; // the key is sent again once per start (a server that lost it recovers)
  let hold = { from: 0, until: 0 }; // no run before `until`; `from` detects a clock that went back

  const emit = () => { try { onState(state()); } catch {} };

  function state() {
    return { enabled, lastAt, lastBytes, lastError, changedSinceAt, dkId };
  }

  // -- waiting ----------------------------------------------------------------------------------
  function holdFor(ms) {
    const t = now();
    const until = t + ms;
    // never shorten a wait that is already longer (e.g. interval after success vs. a short quiet wait)
    hold = { from: t, until: Math.max(until, held() ? hold.until : 0) };
  }

  function held() {
    const t = now();
    if (t < hold.from) hold = { from: t, until: t + (hold.until - hold.from) }; // clock went back: keep the length
    return t < hold.until;
  }

  function failed(code, waitMs) {
    lastError = code;
    const ladder = BACKOFF_MS[Math.min(fails, BACKOFF_MS.length - 1)];
    fails++;
    holdFor(Math.max(ladder, waitMs || 0));
  }

  // -- requests ---------------------------------------------------------------------------------
  // One request. Returns { status, json, retryAfterMs }; throws Stop for abort / network failure.
  async function send(path_, { method = 'PUT', headers, body, duplex, timeoutMs }) {
    const ctrl = new AbortController();
    const slot = { ctrl, why: null };
    current = slot;
    try {
      const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(timeoutMs)]);
      const init = { method, headers, body, signal, redirect: 'error' };
      if (duplex) init.duplex = 'half';
      const res = await fetchImpl(base + path_, init);
      const text = await readCapped(res);
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      let retryAfterMs = 0;
      try {
        const ra = res.headers && res.headers.get && res.headers.get('retry-after');
        if (ra && /^\d{1,6}$/.test(ra.trim())) retryAfterMs = Math.min(Number(ra) * 1000, MAX_RETRY_AFTER_MS);
      } catch {}
      return { status: res.status, json, retryAfterMs };
    } catch (err) {
      if (slot.why) throw new Stop('abort');
      // includes ECONNRESET / EPIPE: the server may answer early (422, 429, 503, 413, duplicate) and close,
      // and on Windows the client then loses the reply -> transient, same backoff
      throw new Stop('fail', 'NETWORK');
    } finally {
      if (current === slot) current = null;
    }
  }

  const errCode = (r) => (r.json && typeof r.json === 'object' && typeof r.json.error === 'string' ? r.json.error.slice(0, 40) : '');

  // Maps a non-200 reply to the right Stop. `fallback` handles the statuses the caller treats itself.
  function refusal(r) {
    const code = errCode(r);
    if (r.status === 403 && code === 'COPIES_OFF') return new Stop('off');
    if (r.status === 403) return new Stop('fail', 'NOT_ACTIVE_HOST');
    if (r.status === 429) return new Stop('quiet', 'RATE', clampQuiet(r.retryAfterMs || DEFAULT_QUIET_MS));
    if (r.status === 503 && r.retryAfterMs) return new Stop('quiet', 'BUSY', clampQuiet(r.retryAfterMs)); // BUSY
    if (r.status === 400) return new Stop('fail', 'REJECTED');
    if (r.status === 401) return new Stop('fail', 'AUTH');
    if (r.status === 413) return new Stop('fail', 'TOO_BIG');
    if (r.status === 507) return new Stop('fail', 'QUOTA');
    if (r.status === 422 && code === 'KID') return new Stop('fail', 'KID');
    return new Stop('fail', `HTTP ${r.status}`);
  }

  const clampQuiet = (ms) => Math.min(Math.max(ms, MIN_QUIET_MS), MAX_RETRY_AFTER_MS);

  async function putKey(copies, token) {
    const body = JSON.stringify({ kid, dkId: copies.dkId, wrappedDk: copies.wrappedDk });
    const r = await send('/v1/copies/key', {
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body,
      timeoutMs: KEY_TIMEOUT_MS,
    });
    if (r.status !== 200 || !(r.json && r.json.ok === true)) throw r.status === 200 ? new Stop('fail', 'BAD_REPLY') : refusal(r);
    saveCopies({ keySent: true });
  }

  // a new key family: the old copy's time and size no longer describe it (and must not be written back)
  function resetLast() {
    lastAt = null;
    lastBytes = null;
  }

  // -- data key ---------------------------------------------------------------------------------
  // Returns the persisted copies record with a usable key + wrapped key (made and saved BEFORE any request).
  function ensureKey() {
    const c = { ...(loadCopies() || {}) };
    let dataKey = null;
    try { dataKey = Buffer.from(String(c.dataKey || ''), 'base64'); } catch {}
    const patch = {};
    let family = false;
    if (!dataKey || dataKey.length !== 32) {
      dataKey = format.makeDataKey();
      patch.dataKey = dataKey.toString('base64');
      family = true;
      resetLast();
    }
    let wrapped = null;
    try { wrapped = Buffer.from(String(c.wrappedDk || ''), 'base64'); } catch {}
    // a wrapped key made for another master key (or damaged) is made again from the same data key
    const wrappedOk = !family && wrapped && wrapped.length === 101 && wrapped[0] === 1
      && wrapped.subarray(1, 9).toString('hex') === kid && format.dkIdOf(wrapped) === c.dkId;
    if (!wrappedOk) {
      wrapped = format.wrapDataKey(dataKey, master, { allowTestKey });
      patch.wrappedDk = wrapped.toString('base64');
      patch.dkId = format.dkIdOf(wrapped);
      patch.keySent = false;
      if (family) patch.lastPlainBytes = 0;
    }
    if (Object.keys(patch).length) saveCopies(patch); // power-safe, before any use
    const out = { ...c, ...patch, dataKey: dataKey.toString('base64') };
    dkId = out.dkId;
    return { copies: out, dataKey };
  }

  // -- one run ----------------------------------------------------------------------------------
  const unique = () => `copy-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;

  // all=true at start: the single-instance lock means nothing in the folder can be in use
  function sweep(all = false) {
    try {
      const t = now();
      for (const name of fs.readdirSync(dir)) {
        const f = path.join(dir, name);
        try {
          const st = fs.statSync(f);
          if (st.isFile() && (all || t - st.mtimeMs > STALE_MS)) fs.rmSync(f, { force: true });
        } catch {}
      }
    } catch {}
  }

  function isDue() {
    if (!enabled || !changedSinceAt || held()) return false;
    return true;
  }

  const quitting = () => stopped || !enabled;

  async function copyOnce(token) {
    const { copies, dataKey } = ensureKey();
    if (!copies.keySent || !keyResent) {
      await putKey(copies, token);
      keyResent = true;
    }
    if (quitting()) throw new Stop('abort');

    const id = unique();
    const plain = path.join(dir, `${id}.db`);
    const enc = path.join(dir, `${id}.fcmbak`);
    const seq = changeSeq; // a change after this point needs another copy
    try {
      let live = null;
      try { live = liveSize(); } catch {}
      if (Number.isFinite(live) && live > defaults.MAX_SNAPSHOT_BYTES) throw new Stop('big', 'TOO_BIG');
      fs.mkdirSync(dir, { recursive: true });
      try {
        snapshot(plain);
      } catch (err) {
        throw new Stop('fail', err && err.message === 'DB_DAMAGED' ? 'DAMAGED' : 'SNAPSHOT');
      }
      let plainSize;
      try { plainSize = fs.statSync(plain).size; } catch { throw new Stop('fail', 'SNAPSHOT'); }
      if (plainSize > defaults.MAX_SNAPSHOT_BYTES) throw new Stop('big', 'TOO_BIG');
      if (quitting()) throw new Stop('abort');

      let enc1;
      const slot = { ctrl: new AbortController(), why: null };
      current = slot; // stop() / policy off abort the encryption run too
      try {
        enc1 = await format.encryptDatabaseFile({ srcFile: plain, dstFile: enc, dataKey, kid, dkId: copies.dkId, allowTestKey, signal: slot.ctrl.signal });
      } catch {
        throw new Stop(slot.why ? 'abort' : 'fail', slot.why ? null : 'ENCRYPT');
      } finally {
        rm(plain); // plaintext never stays on disk
        if (current === slot) current = null;
      }
      if (quitting()) throw new Stop('abort');

      const shrunk = Number(copies.lastPlainBytes) > 0 && enc1.plainBytes < Number(copies.lastPlainBytes) * SHRUNK_RATIO;
      const headers = {
        'content-type': 'application/octet-stream',
        'content-length': String(enc1.size),
        authorization: `Bearer ${token}`,
        'x-copy-sha256': enc1.sha256,
        'x-copy-dk-id': copies.dkId,
        'x-copy-plain-bytes': String(enc1.plainBytes),
        'x-copy-created': new Date(now()).toISOString(),
      };
      if (shrunk) headers['x-copy-shrunk'] = '1';
      const upload = () => send('/v1/copies', {
        headers,
        body: Readable.toWeb(fs.createReadStream(enc)),
        duplex: true,
        timeoutMs: uploadTimeoutMs,
      });

      let r;
      try {
        r = await upload();
        netFails = 0;
      } catch (err) {
        if (err instanceof Stop && err.code === 'NETWORK' && ++netFails >= 2) {
          netFails = 0;
          try { saveCopies({ keySent: false }); } catch {} // the server may have lost the key: send it again
        }
        throw err;
      }
      if (r.status === 422 && errCode(r) === 'KEY_UNKNOWN') { // fallback: the key was not stored; once
        await putKey(copies, token);
        r = await upload();
      }
      if (r.status !== 200) throw refusal(r);
      if (!(r.json && r.json.ok === true)) throw new Stop('fail', 'BAD_REPLY');

      try { saveCopies({ lastPlainBytes: enc1.plainBytes }); } catch {}
      lastAt = now();
      lastBytes = enc1.size;
      lastError = null;
      fails = 0;
      if (changeSeq === seq) changedSinceAt = null; // else something changed meanwhile: another copy follows
      holdFor(minIntervalMs);
    } finally {
      rm(plain);
      await rmRetry(enc);
    }
  }

  async function runOnce() {
    if (dormant || stopped || !isDue()) return;
    let token = null;
    try { token = getToken(); } catch {}
    if (!token || typeof token !== 'string') return; // no token yet: wait
    try {
      if (isBlocked()) {
        lastError = 'DAMAGED'; // the live database may be damaged: no snapshot, no request
        return;
      }
    } catch {
      lastError = 'DAMAGED';
      return;
    }
    try {
      await copyOnce(token);
    } catch (err) {
      if (!(err instanceof Stop)) failed('INTERNAL');
      else if (err.kind === 'fail') failed(err.code, err.waitMs);
      else if (err.kind === 'big') { lastError = 'TOO_BIG'; holdFor(BIG_HOLD_MS); } // own wait, not the ladder
      else if (err.kind === 'quiet') holdFor(err.waitMs); // 429 / BUSY: wait, nothing to show
      else if (err.kind === 'off') { enabled = false; lastError = null; } // until the policy says enabled again
      // 'abort': we cancelled it ourselves (policy off, stop): quiet
    } finally {
      sweep();
      emit();
    }
  }

  // -- scheduling -------------------------------------------------------------------------------
  function schedule() {
    if (stopped || timer) return;
    timer = setTimer(() => {
      timer = null;
      return tick();
    }, TICK_MS);
  }

  function tick() {
    if (running) return running;
    running = runOnce().catch(() => {}).finally(() => {
      running = null;
      schedule();
    });
    return running;
  }

  function abortCurrent(why) {
    const slot = current;
    if (!slot) return;
    slot.why = why;
    try { slot.ctrl.abort(); } catch {}
  }

  return {
    start() {
      if (dormant || started) return;
      started = true;
      stopped = false;
      sweep(true);
      keyResent = false;
      schedule();
    },
    async stop() {
      stopped = true;
      started = false;
      if (timer) { try { clearTimer(timer); } catch {} timer = null; }
      abortCurrent('stop');
      try { await running; } catch {}
    },
    markChanged() {
      if (dormant) return;
      changeSeq++;
      if (!changedSinceAt) changedSinceAt = now();
    },
    setPolicy(p) {
      if (dormant || !p || typeof p !== 'object') return;
      try {
        enabled = p.enabled === true;
        const s = Number(p.minIntervalSec);
        minIntervalMs = Number.isFinite(s) && s > 0
          ? Math.min(Math.max(s * 1000, defaults.MIN_INTERVAL_MS), MAX_POLICY_INTERVAL_MS)
          : defaults.MIN_INTERVAL_MS;
        if (!enabled) abortCurrent('policy');
        emit();
      } catch {}
    },
    resetLast() {
      resetLast();
      emit();
    },
    state,
  };
}

module.exports = { createCopyUploader, TICK_MS, STALE_MS, BACKOFF_MS };
