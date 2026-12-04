// Telemetry runtime: builds the logger once and, per backend start, the queue + sender. main.js stays thin glue.
// Isolation rules: every public method swallows its own errors, nothing here shows UI, nothing waits on the UI path,
// the sender starts late (startDelayMs) and an empty server URL means nothing is built or started at all.
const defaults = require('./config');
const identity = require('./identity');
const { pcLabel } = require('./labels');

const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
// Fixed message per kind of page error (the logger groups by area + message, so kinds must not share one).
const UI_MESSAGES = { render: 'React render error', window: 'Window error', rejection: 'Unhandled rejection in window' };

// Crash hooks that keep Electron's behaviour: 'uncaughtExceptionMonitor' only observes (a normal listener would
// replace Electron's error dialog); a rejection listener only replaces Node's warning print (Electron runs in
// "warn" mode), the logger prints the error to the console instead.
function installCrashHooks(proc, logger) {
  const onMonitor = (err, origin) => {
    try {
      if (origin === 'unhandledRejection') return; // reported by onRejection (warn mode never gets here)
      logger.error('main', 'Uncaught exception', err);
    } catch {}
  };
  const onRejection = (reason) => {
    try {
      logger.error('main', 'Unhandled rejection', reason);
    } catch {}
  };
  proc.on('uncaughtExceptionMonitor', onMonitor);
  proc.on('unhandledRejection', onRejection);
  return () => {
    proc.removeListener('uncaughtExceptionMonitor', onMonitor);
    proc.removeListener('unhandledRejection', onRejection);
  };
}

function createTelemetry(deps = {}) {
  const {
    appVersion = null, dev = false, getConfig, saveConfig,
    url = defaults.resolveUrl(!dev),
    startDelayMs = 10000,
    stopBudgetMs = 500,
    now = Date.now,
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimer = clearTimeout,
    gen,
  } = deps;
  const lib = {
    createLogger: deps.createLogger || require('./logger').createLogger,
    createSender: deps.createSender || require('./sender').createSender,
    collectStatus: deps.collectStatus || require('./status').collectStatus,
    createClientTracker: deps.createClientTracker || require('./status').createClientTracker,
  };
  const urlOn = !!String(url || '').trim();

  const cfg = () => {
    try { return getConfig() || null; } catch { return null; }
  };
  const diagnosticsOn = () => { const c = cfg(); return !!c && !(c.telemetry && c.telemetry.enabled === false); };

  // The logger lives for the whole run (crashes before the backend is up still print); it queues only while a
  // queue is attached and diagnostics are on.
  let ctx = null; // { role, queue, ...hooks } while a backend is running
  // Before the queue exists (startup failures: the database cannot open ...) events wait in a small buffer. They were already
  // scrubbed / limited by the logger, and the logger queues nothing at all while diagnostics are off or the URL is empty.
  const prestart = [];
  const queueProxy = {
    push: (...a) => {
      if (ctx && ctx.queue) return ctx.queue.push(...a);
      prestart.push(a);
      while (prestart.length > defaults.PRESTART_BUFFER) prestart.shift();
      return undefined;
    },
  };
  const logger = lib.createLogger({ queue: queueProxy, appVersion, enabled: () => urlOn && diagnosticsOn(), dev, now });
  const tracker = lib.createClientTracker({ now });

  let sender = null;
  let startTimer = null;
  let identitySaved = true;

  // pcId + config.telemetry made once and SAVED (power-safe) before the sender may start.
  function ensureIdentity() {
    try {
      const c = cfg();
      if (!c) return false;
      const patch = identity.ensureIdentity(c, gen);
      if (patch) {
        Object.assign(c, patch);
        identitySaved = false;
      }
      if (!identitySaved) {
        saveConfig();
        identitySaved = true;
      }
      return identitySaved;
    } catch {
      return false;
    }
  }

  function saveIdentity(patch) {
    const c = cfg();
    if (!c) throw new Error('no config');
    const before = { pcId: c.pcId, telemetry: c.telemetry };
    try {
      if (patch.pcId !== undefined) c.pcId = patch.pcId;
      const t = { ...(c.telemetry || {}) };
      for (const k of ['installSecret', 'token', 'joinSecret']) if (patch[k] !== undefined) t[k] = patch[k];
      // Which role / club this token was issued for (a change later means a NEW identity, see rotateIfChanged).
      if (typeof patch.token === 'string' && patch.token && ctx) {
        t.role = ctx.role;
        const club = ctx.identityExtra().clubHostId;
        if (club) t.clubHostId = club;
      }
      c.telemetry = t;
      saveConfig();
    } catch (err) {
      c.pcId = before.pcId;
      c.telemetry = before.telemetry;
      throw err;
    }
  }

  function buildSender() {
    const x = ctx;
    return lib.createSender({
      url,
      queue: x.queue,
      logger,
      getIdentity: () => {
        const c = cfg();
        const e = x.identityExtra();
        if (!c || !c.pcId || !c.telemetry || !e.clubHostId) throw new Error('identity not ready');
        return {
          pcId: c.pcId, installSecret: c.telemetry.installSecret, role: x.role, clubHostId: e.clubHostId,
          clubName: e.clubName || undefined, pcName: pcLabel(x.role, c.pcId), appVersion,
          token: c.telemetry.token || null, joinSecret: c.telemetry.joinSecret || null,
        };
      },
      saveIdentity,
      onPolicy: x.onPolicy,
      collect: () => {
        const e = x.identityExtra();
        return lib.collectStatus({
          role: x.role, config: { clubName: e.clubName, pcId: (cfg() || {}).pcId }, appVersion, now,
          runMarkerInfo: x.runInfo ? x.runInfo() : null,
          clients: x.role === 'host' ? tracker.list() : null,
          queueSize: x.queue.size().rows,
          ...(x.statusExtra ? x.statusExtra() : {}),
        });
      },
      getJoinSecretFromHost: x.role === 'client' ? x.getJoinSecretFromHost : undefined,
    });
  }

  // A PC that registered as a host must not later register as a client (or for another club) under the same id:
  // the server refuses a role change. So it becomes a NEW PC: new pcId + installSecret, no token, saved BEFORE the sender.
  function rotateIfChanged() {
    const c = cfg();
    const t = c && c.telemetry;
    if (!t) return true;
    const club = ctx.identityExtra().clubHostId || '';
    const changed = (t.role && t.role !== ctx.role) || (t.clubHostId && club && t.clubHostId !== club);
    if (!changed) return true;
    const before = { pcId: c.pcId, telemetry: c.telemetry };
    try {
      const g = identity.ensureIdentity({}, gen);
      c.pcId = g.pcId;
      c.telemetry = { ...t, installSecret: g.telemetry.installSecret, token: null, joinSecret: null, role: ctx.role, clubHostId: club || null };
      saveConfig();
    } catch {
      c.pcId = before.pcId;
      c.telemetry = before.telemetry;
      return false;
    }
    try { ctx.queue.clear(); } catch {} // rows of the other identity
    return true;
  }

  // Creates the sender (once) and schedules its start; the first tick comes later still (sender's own delay).
  function launch() {
    if (!ctx || sender || !urlOn || !diagnosticsOn()) return false;
    if (!ensureIdentity()) return false;
    if (!rotateIfChanged()) return false;
    sender = buildSender();
    const s = sender;
    startTimer = setTimer(() => {
      startTimer = null;
      try { s.start(); } catch {}
    }, startDelayMs);
    return true;
  }

  async function stopSender() {
    if (startTimer != null) { try { clearTimer(startTimer); } catch {} startTimer = null; }
    const s = sender;
    sender = null;
    if (s) { try { await s.stop(); } catch {} }
  }

  function flush() {
    try { logger.flush(); } catch {}
    try { if (ctx && ctx.queue) ctx.queue.flush(); } catch {}
  }

  const api = {
    logger,
    ensureIdentity,
    installCrashHooks: (proc) => installCrashHooks(proc, logger),

    // opts: { role, makeQueue(), identityExtra(): { clubHostId, clubName }, runInfo?, statusExtra?, getJoinSecretFromHost?, onPolicy? }
    // Nothing is built while the server address is empty. Never throws.
    start(opts) {
      try {
        stopSync();
        if (!urlOn || !opts || typeof opts.makeQueue !== 'function') return false;
        ctx = { ...opts, queue: opts.makeQueue() };
        try { if (typeof opts.clearOtherQueue === 'function') opts.clearOtherQueue(); } catch {}
        if (!diagnosticsOn()) {
          prestart.length = 0;
          try { ctx.queue.clear(); } catch {} // switched off earlier but a power cut came before the queue was emptied
          return false;
        }
        const started = launch();
        const waiting = prestart.splice(0);
        for (const a of waiting) { try { ctx.queue.push(...a); } catch {} } // after any identity change (it empties the queue)
        return started;
      } catch {
        ctx = null;
        sender = null;
        return false;
      }
    },

    // Stops everything now (sync part: flush, detach, abort in-flight request). The returned promise settles
    // when the sender is done or after stopBudgetMs, whichever comes first (a quit never waits longer).
    stop() {
      return stopSync();
    },

    flush,

    clientSeen(c) {
      try { tracker.seen(c); } catch {}
    },
    // The club join secret the host hands to its clients (null until the server gave one).
    joinSecret() {
      try {
        const c = cfg();
        return (c && c.telemetry && c.telemetry.joinSecret) || null;
      } catch {
        return null;
      }
    },

    diagnosticsGet() {
      let st = {};
      try { st = sender ? sender.state() : {}; } catch {}
      return {
        enabled: diagnosticsOn(),
        available: urlOn,
        lastSentAt: st.lastSentAt ?? null,
        lastError: st.lastError ?? null,
        waiting: !!st.waiting,
      };
    },

    // off: the sender is stopped FIRST (an in-flight tick must not add rows afterwards), then the queue is emptied.
    async diagnosticsSet(opts) {
      try {
        const enabled = !!(opts && opts.enabled);
        const c = cfg();
        if (c) {
          c.telemetry = { ...(c.telemetry || {}), enabled };
          try { saveConfig(); } catch {}
        }
        if (!enabled) {
          await stopSender();
          try { if (ctx && ctx.queue) ctx.queue.clear(); } catch {}
        } else {
          launch();
        }
      } catch {}
      return api.diagnosticsGet();
    },

    // Renderer error from the ErrorBoundary: the text comes from the page, so it is cut here, the logger scrubs it.
    uiError(p) {
      try {
        const o = p && typeof p === 'object' ? p : {};
        logger.error('ui', UI_MESSAGES[o.kind] || UI_MESSAGES.render, { name: 'RenderError', message: cut(o.message, 300), stack: cut(o.stack, 4000) });
      } catch {}
    },
  };
  return api;

  function stopSync() {
    let done = Promise.resolve();
    try {
      flush();
      if (startTimer != null) { clearTimer(startTimer); startTimer = null; }
      const s = sender;
      sender = null;
      ctx = null;
      if (s) {
        let p;
        try { p = s.stop(); } catch {} // called now (before the database closes), only its promise is waited for
        const stopped = Promise.resolve(p).catch(() => {});
        done = Promise.race([
          stopped,
          new Promise((resolve) => { const t = setTimer(resolve, stopBudgetMs); if (t && t.unref) t.unref(); }),
        ]);
      }
    } catch {}
    return done;
  }
}

module.exports = { createTelemetry, installCrashHooks };
