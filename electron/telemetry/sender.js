// Sends the telemetry queue to the monitoring server: registers this PC, posts a status message and the
// queued error events, and removes rows from the queue only after the server confirmed their uuids.
// Safety rules (power cuts, bad internet):
//  - never throws, never blocks the app (every network call has a timeout, ticks never overlap);
//  - rows are deleted only through queue.ack() of uuids the server accepted -> a power cut between send and
//    ack simply means a resend (the server ignores duplicate event uuids, a status is idempotent);
//  - 429 / 503 / 5xx / network errors / timeouts only delay the next try (BACKOFF_MS), the queue is kept;
//  - tokens and secrets are never logged and never kept in state().
const crypto = require('crypto');
const defaults = require('./config');

const INITIAL_DELAY_MS = 5000; // first tick shortly after start (not in the app's start-up path)
const PAUSE_MS = 24 * 3600 * 1000; // after 403 REMOVED / ROLE_CHANGE
const NO_SECRET_RETRY_MS = 3600 * 1000; // host that was given no joinSecret: ask again at most hourly
const CATCHUP_MS = 60000; // more events waiting after a tick: next tick soon (server allows 30 calls / 10 min)
const MAX_EVENT_BATCHES = 5; // per tick
const MAX_REPLY_BYTES = 65536; // replies are untrusted
const MAX_BATCH_BYTES = 48000; // server body cap is 64 KB
const TOKEN_RE = /^[A-Za-z0-9_-]{1,200}$/;

class Halt extends Error {
  constructor(kind, reason) {
    super(reason);
    this.kind = kind; // 'backoff' | 'pause'
    this.reason = reason;
  }
}

const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);

function toEvent(row) {
  const b = row && row.body && typeof row.body === 'object' ? row.body : {};
  return {
    uuid: row.uuid,
    at: cut(b.at, 64),
    level: b.level === 'warn' ? 'warn' : 'error',
    area: cut(b.area, 50),
    message: cut(b.message, 2000),
    stack: cut(b.stack, 8000),
    appVersion: cut(b.appVersion, 50),
  };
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

function createSender(deps) {
  const {
    url, queue, getIdentity, saveIdentity, collect, getJoinSecretFromHost, logger,
    fetchImpl = (typeof fetch === 'function' ? fetch : null),
    now = Date.now,
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimer = clearTimeout,
    timeoutMs = defaults.TIMEOUT_MS,
  } = deps;
  const base = String(url || '').replace(/\/+$/, '');
  const backoffMs = defaults.BACKOFF_MS;

  let started = false;
  let stopped = false;
  let timer = null;
  let running = null;
  let current = null; // AbortController of the request in flight
  let fails = 0;
  let blockedUntil = 0;
  let pausedUntil = 0;
  let noSecretRetryAt = 0;
  let pendingStatus = null; // uuid of a queued status that the server has not confirmed yet
  let more = false;
  let lastSentAt = null;
  let lastError = null;
  const freshPcIds = new Set(); // pcIds this process made after a PC_EXISTS

  const log = (level, message) => {
    try { if (logger && typeof logger[level] === 'function') logger[level]('telemetry', message); } catch {}
  };

  async function request(path, body, token) {
    const ctrl = new AbortController();
    current = ctrl;
    try {
      const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(timeoutMs)]);
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetchImpl(base + path, { method: 'POST', headers, body: JSON.stringify(body), signal });
      const text = await readCapped(res);
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      const code = json && typeof json === 'object' && typeof json.error === 'string' ? json.error.slice(0, 40) : null;
      return { status: res.status, json, code };
    } catch {
      return { net: true };
    } finally {
      if (current === ctrl) current = null;
    }
  }

  // Failure statuses that mean "try later" or "stop" -> Halt. 401 and 400/413 are left to the caller.
  function check(res) {
    if (stopped) throw new Halt('backoff', 'STOPPED');
    if (res.net) throw new Halt('backoff', 'NETWORK');
    if (res.status === 200) return;
    if (res.status === 403) throw new Halt('pause', 'REMOVED');
    if (res.status === 401 || res.status === 400 || res.status === 413) return;
    throw new Halt('backoff', `HTTP ${res.status}`);
  }

  function readIdentity() {
    try {
      const id = getIdentity();
      if (!id || typeof id !== 'object') throw new Error('no identity');
      return id;
    } catch {
      throw new Halt('backoff', 'IDENTITY');
    }
  }

  function save(patch) {
    try { saveIdentity(patch); } catch { throw new Halt('backoff', 'SAVE'); }
  }

  async function hostSecret() {
    try {
      if (typeof getJoinSecretFromHost !== 'function') return null;
      const s = await getJoinSecretFromHost();
      return typeof s === 'string' && s && s.length <= 200 ? s : null;
    } catch {
      return null; // old host (404) or host off: register without a secret
    }
  }

  async function register(tk) {
    tk.regs++;
    let id = readIdentity();
    let secret = id.role === 'client' ? await hostSecret() : null;
    if (stopped) throw new Halt('backoff', 'STOPPED');
    for (let attempt = 0; attempt < 2; attempt++) {
      const body = {
        clubHostId: id.clubHostId, pcId: id.pcId, role: id.role, clubName: id.clubName, pcName: id.pcName,
        appVersion: id.appVersion, installSecret: id.installSecret,
      };
      if (secret) body.joinSecret = secret;
      const res = await request('/v1/register', body, id.token || null);
      if (!res.net && res.status === 409) {
        if (res.code === 'ROLE_CHANGE') {
          log('error', 'registration refused: role change');
          throw new Halt('pause', 'ROLE_CHANGE');
        }
        if (res.code === 'PC_EXISTS' && attempt === 0 && !freshPcIds.has(id.pcId)) {
          const fresh = { pcId: crypto.randomUUID(), installSecret: crypto.randomBytes(32).toString('base64url'), token: null };
          save(fresh);
          freshPcIds.add(fresh.pcId);
          log('warn', 'PC id was taken, made a new one');
          id = readIdentity();
          continue;
        }
        throw new Halt('backoff', 'PC_EXISTS');
      }
      check(res);
      const j = res.json;
      if (res.status !== 200 || !j || typeof j !== 'object' || typeof j.token !== 'string' || !TOKEN_RE.test(j.token)) {
        throw new Halt('backoff', res.status === 200 ? 'BAD_REPLY' : `HTTP ${res.status}`);
      }
      const patch = { token: j.token };
      const gotSecret = typeof j.joinSecret === 'string' && j.joinSecret && j.joinSecret.length <= 200;
      if (gotSecret) patch.joinSecret = j.joinSecret;
      save(patch);
      if (id.role === 'host' && !gotSecret) noSecretRetryAt = now() + NO_SECRET_RETRY_MS;
      return;
    }
    throw new Halt('backoff', 'PC_EXISTS');
  }

  const needsRegister = (id) => !id.token || (id.role === 'host' && !id.joinSecret && now() >= noSecretRetryAt);

  // POST with the PC token; one re-registration per tick when the server says 401.
  async function authed(path, body, tk) {
    for (;;) {
      let id = readIdentity();
      if (!id.token) {
        await register(tk);
        id = readIdentity();
        if (!id.token) throw new Halt('backoff', 'SAVE');
      }
      const res = await request(path, body, id.token);
      check(res);
      if (res.status !== 401) return res;
      if (tk.regs >= 1) throw new Halt('backoff', 'TOKEN');
      save({ token: null });
    }
  }

  async function sendStatus(tk) {
    let status = null;
    try { status = collect(); } catch {}
    if (!status || typeof status !== 'object') return;
    if (!pendingStatus) {
      try { pendingStatus = queue.push('status', status) || null; } catch {}
    }
    const res = await authed('/v1/status', status, tk);
    if (res.status === 200) {
      if (pendingStatus) { try { queue.ack([pendingStatus]); } catch {} }
      pendingStatus = null;
    } else {
      // 400: the server will never take this status; the next one replaces it
      log('warn', 'status was refused by the server');
      if (pendingStatus) { try { queue.ack([pendingStatus]); } catch {} }
      pendingStatus = null;
    }
  }

  function buildBatch(rows) {
    const out = [];
    let size = 0;
    for (const r of rows) {
      const ev = toEvent(r);
      const n = JSON.stringify(ev).length + 1;
      if (out.length && size + n > MAX_BATCH_BYTES) break;
      out.push(ev);
      size += n;
    }
    return out;
  }

  const ackSafe = (uuids) => { try { if (uuids.length) queue.ack(uuids); } catch {} };

  async function sendEvents(tk) {
    for (let b = 0; b < MAX_EVENT_BATCHES; b++) {
      let rows = [];
      try { rows = queue.take(defaults.BATCH).filter((r) => r && r.kind === 'event'); } catch {}
      if (!rows.length) return;
      const batch = buildBatch(rows);
      const sent = new Set(batch.map((e) => e.uuid));
      const res = await authed('/v1/events', { events: batch }, tk);
      if (res.status === 200) {
        const acc = res.json && Array.isArray(res.json.accepted) ? res.json.accepted.filter((u) => sent.has(u)) : [];
        if (!acc.length) throw new Halt('backoff', 'BAD_REPLY');
        ackSafe(acc);
        if (acc.length < batch.length) return; // the rest waits for the next tick
        if (b === MAX_EVENT_BATCHES - 1) more = true;
        continue;
      }
      // 400/413: something in this batch can never be accepted. Find it one row at a time and drop only that.
      log('warn', 'events batch was refused by the server');
      for (const ev of batch) {
        const one = await authed('/v1/events', { events: [ev] }, tk);
        if (one.status === 200) {
          const ok = one.json && Array.isArray(one.json.accepted) && one.json.accepted.includes(ev.uuid);
          if (!ok) throw new Halt('backoff', 'BAD_REPLY');
          ackSafe([ev.uuid]);
        } else {
          log('warn', 'dropped an event the server refuses');
          ackSafe([ev.uuid]);
        }
      }
    }
  }

  function applyHalt(h) {
    lastError = h.reason;
    if (h.kind === 'pause') {
      pausedUntil = now() + PAUSE_MS;
      blockedUntil = pausedUntil;
      return;
    }
    const delay = backoffMs[Math.min(fails, backoffMs.length - 1)];
    fails++;
    blockedUntil = now() + delay;
  }

  async function tickInner() {
    if (!base || !fetchImpl || stopped) return;
    if (now() < blockedUntil) return;
    more = false;
    const tk = { regs: 0 };
    try {
      const id = readIdentity();
      if (needsRegister(id)) await register(tk);
      await sendStatus(tk);
      await sendEvents(tk);
      fails = 0;
      blockedUntil = 0;
      lastError = null;
      lastSentAt = now();
    } catch (err) {
      if (stopped) return;
      if (err instanceof Halt) applyHalt(err);
      else applyHalt(new Halt('backoff', 'INTERNAL'));
    }
  }

  function schedule() {
    if (!started || stopped || !base) return;
    try {
      if (timer != null) clearTimer(timer);
      const wait = blockedUntil - now();
      const delay = wait > 0 ? wait : more ? CATCHUP_MS : defaults.STATUS_EVERY_MS;
      timer = setTimer(() => run(), delay);
    } catch {}
  }

  function run() {
    if (running) return running;
    if (stopped) return Promise.resolve();
    running = (async () => {
      try { await tickInner(); } catch {}
      running = null;
      schedule();
    })();
    return running;
  }

  return {
    start() {
      try {
        if (!base || started) return;
        started = true;
        stopped = false;
        if (timer != null) clearTimer(timer);
        timer = setTimer(() => run(), INITIAL_DELAY_MS);
      } catch {}
    },
    stop() {
      stopped = true;
      started = false;
      try { if (timer != null) clearTimer(timer); } catch {}
      timer = null;
      try { if (current) current.abort(); } catch {}
      return running ? running.then(() => {}, () => {}) : Promise.resolve();
    },
    flushNow() {
      return run().catch(() => {});
    },
    state() {
      const t = now();
      return { lastSentAt, lastError, waiting: t < blockedUntil, paused: t < pausedUntil };
    },
  };
}

module.exports = { createSender, INITIAL_DELAY_MS, PAUSE_MS };
