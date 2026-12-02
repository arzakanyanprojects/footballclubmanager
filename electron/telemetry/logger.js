// Error/warn logger for telemetry. Keeps printing to the console exactly as the app did before, and (when
// diagnostics are on) pushes a scrubbed event into the queue. Never throws.
//
// Event body follows the server schema (ingest.js): { at, level, area, message, stack, appVersion }.
// The server has no `details`/`repeats` fields, so variable details and repeat counts go at the end of `stack`.
// `message` must be a FIXED text per kind of error (the server groups by area + message).
// From `err` only err.name, err.code, the stack FRAMES and (if it does not look like it holds personal data)
// err.message are sent; see safeMessage().
const { scrub } = require('./scrub');

const DEDUPE_MS = 60000; // the same area+message is sent at most once per this time
const WINDOW_MS = 60000; // cap window
const CAP_PER_WINDOW = 30; // events per level per window
const MAX_KEYS = 500; // size of the dedupe table
const STACK_MAX = 4000;
const REPEATS_ROOM = 40; // space kept free at the end of stack for "[repeats: N]"
const MESSAGE_MAX = 500;
const SUMMARY_LINES = 20;
const GUARD_RE = /\d{4,}|\b[0-9a-f]{8,}\b|(?:\bid\b|#)\s*[=:]?\s*\d/i;
const QUOTE_CHARS = /['"«»‹›`]/;
const NAME_LIKE = /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b|<hy>\s+<hy>/;

// err.message is kept only if, after scrubbing, it has no quotes and no pair of adjacent capitalised words
// (name-like, Latin or Armenian). Otherwise it is replaced by a placeholder with its length.
function safeMessage(raw) {
  const text = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  const s = scrub(text, STACK_MAX);
  if (QUOTE_CHARS.test(s) || NAME_LIKE.test(s)) return `<message withheld: ${text.length} chars>`;
  return s;
}

function describeError(err) {
  if (err == null) return '';
  try {
    if (typeof err === 'string') return safeMessage(err);
    const name = typeof err.name === 'string' ? scrub(err.name, 50) : '';
    const code = err.code != null ? scrub(String(err.code), 50) : '';
    const msg = err.message != null ? safeMessage(err.message) : '';
    const frames = typeof err.stack === 'string'
      ? err.stack.split(/\r?\n/).filter((l) => /^\s*at\s/.test(l)).map((l) => scrub(l, 300)).join('\n')
      : '';
    const head = [name, code ? `[${code}]` : ''].filter(Boolean).join(' ');
    const first = [head, msg].filter(Boolean).join(': ');
    return [first, frames].filter(Boolean).join('\n') || safeMessage(String(err));
  } catch {
    return '';
  }
}

function createLogger({ queue, appVersion, enabled, now, setTimer, dev } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const timer = typeof setTimer === 'function' ? setTimer : setTimeout;
  const seen = new Map(); // "level|area|message" -> { at, suppressed }
  const win = { id: 0, start: 0, error: 0, warn: 0, dropped: 0, timerSet: false };
  let guardWarned = false;

  const isOn = () => {
    try {
      return typeof enabled === 'function' ? !!enabled() : false;
    } catch {
      return false;
    }
  };

  // stack is scrubbed and cut here; the repeat note is added AFTER the cut, in space reserved for it.
  const rawPush = (level, area, message, stack, repeats) => {
    try {
      let st = stack ? scrub(stack, STACK_MAX - REPEATS_ROOM) : '';
      if (repeats > 0) st = `${st ? `${st}\n` : ''}[repeats: ${Math.floor(repeats)}]`;
      queue.push('event', {
        at: new Date(clock()).toISOString(),
        level,
        area: scrub(area, 50),
        message: scrub(message, MESSAGE_MAX),
        stack: st || null,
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
    rawPush('warn', 'telemetry', 'events dropped', `dropped: ${n}`, 0);
  };

  const closeWindow = () => {
    emitDropped();
    win.id += 1; // a timer of the closed window must not touch the next one
    win.start = 0;
    win.error = 0;
    win.warn = 0;
    win.timerSet = false;
  };

  const rollWindow = (t) => {
    if (win.start && t - win.start < WINDOW_MS) return;
    closeWindow();
    win.start = t;
  };

  const scheduleSummary = () => {
    if (win.timerSet) return;
    win.timerSet = true;
    const id = win.id;
    try {
      const h = timer(() => {
        try {
          if (id !== win.id) return; // stale: that window was already rolled
          // closes the window and sends the "dropped" summary even if no further event arrives
          if (isOn()) closeWindow();
          else win.timerSet = false;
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
      const repeats = prev ? prev.suppressed : 0;
      if (seen.size >= MAX_KEYS) {
        for (const [k, v] of seen) if (t - v.at >= DEDUPE_MS && v.suppressed === 0) seen.delete(k);
        if (seen.size >= MAX_KEYS) seen.clear();
      }
      seen.set(key, { at: t, suppressed: 0 });
      rawPush(level, area, message, describeError(err), repeats);
    } catch {
      // never throws
    }
  };

  // Repeat counts that were never carried by a later event (the error did not recur): one summary event.
  const emitPendingRepeats = () => {
    const lines = [];
    for (const [key, v] of seen) {
      if (v.suppressed > 0) {
        if (lines.length < SUMMARY_LINES) {
          const [level, area, ...rest] = key.split('|');
          lines.push(`${level} ${area}: ${rest.join('|')} x${v.suppressed}`);
        }
        v.suppressed = 0;
      }
    }
    if (lines.length) rawPush('warn', 'telemetry', 'repeats suppressed', lines.join('\n'), 0);
  };

  return {
    error: (area, message, err) => log('error', area, message, err),
    warn: (area, message, err) => log('warn', area, message, err),
    // e.g. before quitting: send the "events dropped" summary and pending repeat counts now
    flush() {
      try {
        if (!isOn() || !queue) return;
        emitDropped();
        emitPendingRepeats();
      } catch { /* ignore */ }
    },
  };
}

module.exports = { createLogger };
