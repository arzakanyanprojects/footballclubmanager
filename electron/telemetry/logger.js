// Error/warn logger for telemetry. Keeps printing to the console exactly as the app did before, and (when
// diagnostics are on) pushes a scrubbed event into the queue. Never throws.
//
// Event body follows the server schema (ingest.js): { at, level, area, message, stack, appVersion }.
// The server has no `details`/`repeats` fields, so variable details and repeat counts go at the end of `stack`.
// `message` must be a FIXED text per kind of error (the server groups by area + message).
const { scrub } = require('./scrub');

const DEDUPE_MS = 60000; // the same area+message is sent at most once per this time
const WINDOW_MS = 60000; // cap window
const CAP_PER_WINDOW = 30; // events per level per window
const MAX_KEYS = 500; // size of the dedupe table
const STACK_MAX = 4000;
const MESSAGE_MAX = 500;
const GUARD_RE = /\d{4,}|\b[0-9a-f]{8,}\b|(?:\bid\b|#)\s*[=:]?\s*\d/i;

function createLogger({ queue, appVersion, enabled, now, setTimer, dev } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const timer = typeof setTimer === 'function' ? setTimer : setTimeout;
  const seen = new Map(); // "level|area|message" -> { at, suppressed }
  const win = { start: 0, error: 0, warn: 0, dropped: 0, timerSet: false };
  let guardWarned = false;

  const isOn = () => {
    try {
      return typeof enabled === 'function' ? !!enabled() : false;
    } catch {
      return false;
    }
  };

  const rawPush = (level, area, message, stack) => {
    try {
      queue.push('event', {
        at: new Date(clock()).toISOString(),
        level,
        area: scrub(area, 50),
        message: scrub(message, MESSAGE_MAX),
        stack: stack == null ? null : scrub(stack, STACK_MAX),
        appVersion: appVersion == null ? null : String(appVersion).slice(0, 50),
      }, level);
    } catch {
      // telemetry never breaks the app
    }
  };

  const emitDropped = () => {
    if (win.dropped <= 0) return;
    const n = win.dropped;
    win.dropped = 0;
    rawPush('warn', 'telemetry', 'events dropped', `dropped: ${n}`);
  };

  const rollWindow = (t) => {
    if (win.start && t - win.start < WINDOW_MS) return;
    emitDropped();
    win.start = t;
    win.error = 0;
    win.warn = 0;
    win.timerSet = false;
  };

  const scheduleSummary = () => {
    if (win.timerSet) return;
    win.timerSet = true;
    try {
      const h = timer(() => {
        try {
          // closes the window and sends the "dropped" summary even if no further event arrives
          if (isOn()) {
            emitDropped();
            win.start = 0;
            win.error = 0;
            win.warn = 0;
          }
          win.timerSet = false;
        } catch { /* ignore */ }
      }, Math.max(0, WINDOW_MS - (clock() - win.start)));
      if (h && typeof h.unref === 'function') h.unref();
    } catch {
      win.timerSet = false;
    }
  };

  const devGuard = (message) => {
    if (!dev || guardWarned) return;
    try {
      if (typeof message === 'string' && GUARD_RE.test(message)) {
        guardWarned = true;
        console.warn('[telemetry] message should be fixed text');
      }
    } catch { /* ignore */ }
  };

  const stackOf = (err) => {
    if (err == null) return '';
    if (typeof err === 'string') return err;
    try {
      if (typeof err.stack === 'string' && err.stack) return err.stack;
      if (err.message != null) return String(err.message);
      return String(err);
    } catch {
      return '';
    }
  };

  const print = (level, area, message, err) => {
    try {
      const fn = level === 'error' ? console.error : console.warn;
      const head = `[${area}] ${message}`;
      if (err === undefined) fn(head);
      else fn(head, err);
    } catch { /* ignore */ }
  };

  const log = (level, area, message, err) => {
    print(level, area, message, err);
    try {
      devGuard(message);
      if (!isOn() || !queue) return;
      const t = clock();
      const key = `${level}|${area}|${message}`;
      const prev = seen.get(key);
      if (prev && t - prev.at < DEDUPE_MS) {
        prev.suppressed += 1;
        return;
      }
      rollWindow(t);
      if (win[level] >= CAP_PER_WINDOW) {
        win.dropped += 1;
        scheduleSummary();
        return;
      }
      win[level] += 1;
      let stack = stackOf(err);
      const repeats = prev ? prev.suppressed : 0;
      if (repeats > 0) stack = `${stack ? `${stack}\n` : ''}[repeats: ${repeats}]`;
      if (seen.size >= MAX_KEYS) {
        for (const [k, v] of seen) if (t - v.at >= DEDUPE_MS) seen.delete(k);
        if (seen.size >= MAX_KEYS) seen.clear();
      }
      seen.set(key, { at: t, suppressed: 0 });
      rawPush(level, area, message, stack || null);
    } catch {
      // never throws
    }
  };

  return {
    error: (area, message, err) => log('error', area, message, err),
    warn: (area, message, err) => log('warn', area, message, err),
    // e.g. before quitting: send the "events dropped" summary now
    flush() {
      try {
        if (isOn() && queue) emitDropped();
      } catch { /* ignore */ }
    },
  };
}

module.exports = { createLogger };
