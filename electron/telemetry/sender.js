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

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const WINDOW_MS = 10 * 60 * 1000; // the server limits each route to 30 calls per PC per 10 minutes
const WINDOW_MAX = 25; // we stay below it (room for a 401 retry)
const MAX_RETRY_AFTER_MS = 3600 * 1000;
const MAX_SEARCH_CALLS = 16; // per bisect search

class Halt extends Error {
  constructor(kind, reason, retryAfterMs) {
    super(reason);
    this.kind = kind; // 'backoff' | 'pause' | 'soft' (wait without counting a failure)
    this.reason = reason;
    this.retryAfterMs = retryAfterMs || 0;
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
    url, queue, getIdentity, saveIdentity, collect, getJoinSecretFromHost, logger, onPolicy,
    fetchImpl = (typeof fetch === 'function' ? fetch : null),
    now = Date.now,
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimer = clearTimeout,
    timeoutMs = defaults.TIMEOUT_MS,
  } = deps;
  const urlGiven = !!String(url || '').trim();
  const base = urlGiven ? safeBase(url) || '' : '';
  const badUrl = urlGiven && !base;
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
  let lastError = badUrl ? 'URL' : null;
  const calls = { '/v1/status': [], '/v1/events': [] };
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
      const res = await fetchImpl(base + path, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
      const text = await readCapped(res);
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      const code = json && typeof json === 'object' && typeof json.error === 'string' ? json.error.slice(0, 40) : null;
      let retryAfterMs = 0;
      try {
        const ra = res.headers && res.headers.get && res.headers.get('retry-after');
        if (ra && /^\d{1,6}$/.test(ra.trim())) retryAfterMs = Math.min(Number(ra) * 1000, MAX_RETRY_AFTER_MS);
      } catch {}
      return { status: res.status, json, code, retryAfterMs };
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
    throw new Halt('backoff', `HTTP ${res.status}`, res.status === 429 ? res.retryAfterMs : 0);
  }

  // Local sliding window per route: never more than WINDOW_MAX calls per 10 minutes.
  function gate(path) {
    const list = calls[path];
    if (!list) return;
    const t = now();
    // the clock may have been corrected backwards after a power cut: entries "from the future" are void
    while (list.length && list[list.length - 1] > t) list.pop();
    while (list.length && list[0] <= t - WINDOW_MS) list.shift();
    if (list.length >= WINDOW_MAX) throw new Halt('soft', 'RATE', list[0] + WINDOW_MS - t + 1000);
    list.push(t);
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
    let unauthorized = 0;
    for (;;) {
      let id = readIdentity();
      if (!id.token) {
        await register(tk);
        id = readIdentity();
        if (!id.token) throw new Halt('backoff', 'SAVE');
      }
      gate(path);
      const res = await request(path, body, id.token);
      check(res);
      if (res.status !== 401) return res;
      unauthorized++;
      if (unauthorized > 1 || tk.regs >= 2) throw new Halt('backoff', 'TOKEN');
      save({ token: null });
    }
  }

  // The server's policy for encrypted copies ({ enabled, minIntervalSec }): only a well-formed one is passed on, and a
  // failing callback never disturbs the status exchange.
  function passPolicy(c) {
    if (typeof onPolicy !== 'function' || !c || typeof c !== 'object' || typeof c.enabled !== 'boolean') return;
    const p = { enabled: c.enabled };
    if (Number.isFinite(c.minIntervalSec) && c.minIntervalSec > 0) p.minIntervalSec = c.minIntervalSec;
    try { onPolicy(p); } catch {}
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
      // only the real server answers {ok:true}; a captive-portal page confirms nothing
      if (!res.json || res.json.ok !== true) throw new Halt('backoff', 'BAD_REPLY');
      lastSentAt = now(); // diagnostics: a confirmed status counts even if the backlog drain continues later
      passPolicy(res.json.copies);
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
      const n = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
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
      // rows that fail the server's schema locally can never be accepted: drop them without any call
      const invalid = rows.filter((r) => typeof r.uuid !== 'string' || !UUID_RE.test(r.uuid));
      if (invalid.length) {
        ackSafe(invalid.map((r) => r.uuid).filter((u) => typeof u === 'string'));
        rows = rows.filter((r) => !invalid.includes(r));
        if (!rows.length) return;
      }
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
      log('warn', 'events batch was refused by the server');
      await refusedSearch(batch, tk);
      more = true; // one search per tick keeps the call count bounded; the rest follows on the next tick
      return;
    }
  }

  // A batch the server refused (400/413). Never delete on a guess: bisect it, and drop a row refused on its own
  // only when other rows were accepted during the same search (proof that the server takes valid events).
  async function refusedSearch(batch, tk) {
    let accepted = 0;
    const bad = [];
    const send = async (list) => {
      try {
        return await authed('/v1/events', { events: list }, tk);
      } catch (err) {
        if (err instanceof Halt && err.reason === 'HTTP 429') throw new Halt('soft', err.reason, err.retryAfterMs);
        throw err;
      }
    };
    let searchCalls = 0;
    const capped = new Error('cap');
    // true = the server took (part of) the list
    const probe = async (list) => {
      if (searchCalls >= MAX_SEARCH_CALLS) throw capped;
      searchCalls++;
      const res = await send(list);
      if (res.status !== 200) return false;
      const ids = new Set(list.map((e) => e.uuid));
      const acc = res.json && Array.isArray(res.json.accepted) ? res.json.accepted.filter((u) => ids.has(u)) : [];
      if (!acc.length) throw new Halt('backoff', 'BAD_REPLY');
      ackSafe(acc);
      for (const u of acc) done.add(u);
      accepted += acc.length;
      return true;
    };
    const done = new Set(); // rows the server already accepted during this search
    // `list` is known to be refused as a whole
    const go = async (all, top) => {
      const list = all.filter((e) => !done.has(e.uuid));
      if (!list.length) return;
      if (list.length === 1) { bad.push(list[0].uuid); return; }
      const mid = list.length >> 1;
      const halves = [list.slice(0, mid), list.slice(mid)];
      const refused = [];
      for (const h of halves) if (!(await probe(h))) refused.push(h);
      if (accepted === 0 && top) {
        // bad rows may sit in both halves: try a few single rows before concluding the server refuses everything
        const idx = [...new Set([0, mid >> 1, mid + ((list.length - mid) >> 1), list.length - 1])];
        for (const i of idx) if (await probe([list[i]])) break;
      }
      // nothing accepted at all: the server refuses everything (schema change, proxy) - keep all rows and
      // back off properly instead of walking the whole tree
      if (accepted === 0) throw new Halt('backoff', 'REFUSED');
      for (const h of refused) await go(h, false);
    };
    try {
      await go(batch, true);
    } catch (err) {
      if (err !== capped) throw err;
      if (accepted === 0) throw new Halt('backoff', 'REFUSED');
    }
    if (!bad.length) return;
    if (accepted === 0) throw new Halt('backoff', 'REFUSED'); // nothing proves the rows are at fault: keep them
    log('warn', 'dropped events the server refuses');
    ackSafe(bad);
  }

  // After a backwards clock jump, waits that are longer than they can ever legitimately be are void.
  function sanitizeClock() {
    const t = now();
    // generous margins: a small step back (NTP correction) must not clear a legitimate wait
    if (pausedUntil - t > PAUSE_MS + MAX_RETRY_AFTER_MS) pausedUntil = 0;
    if (pausedUntil > t) {
      if (blockedUntil - t > PAUSE_MS + MAX_RETRY_AFTER_MS) blockedUntil = pausedUntil;
    } else if (blockedUntil - t > 2 * MAX_RETRY_AFTER_MS) {
      blockedUntil = 0;
    }
    if (noSecretRetryAt - t > NO_SECRET_RETRY_MS) noSecretRetryAt = 0;
  }

  function applyHalt(h) {
    if (h.reason !== 'RATE') lastError = h.reason;
    if (h.kind === 'soft') {
      const floor = h.reason === 'RATE' ? 0 : backoffMs[Math.min(fails, backoffMs.length - 1)];
      blockedUntil = now() + Math.max(floor, Math.min(h.retryAfterMs, MAX_RETRY_AFTER_MS));
      return;
    }
    if (h.kind === 'pause') {
      pausedUntil = now() + PAUSE_MS;
      blockedUntil = pausedUntil;
      return;
    }
    let delay = backoffMs[Math.min(fails, backoffMs.length - 1)];
    if (h.retryAfterMs) delay = Math.max(delay, Math.min(h.retryAfterMs, MAX_RETRY_AFTER_MS));
    fails++;
    blockedUntil = now() + delay;
  }

  async function tickInner() {
    if (!base || !fetchImpl || stopped) return;
    sanitizeClock();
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
      sanitizeClock();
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
      sanitizeClock();
      const t = now();
      return { lastSentAt, lastError, waiting: t < blockedUntil, paused: t < pausedUntil };
    },
  };
}

module.exports = { createSender, INITIAL_DELAY_MS, PAUSE_MS };
