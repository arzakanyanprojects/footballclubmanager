// Local queue of telemetry messages waiting for the server. Rows leave the queue only through ack() (after the
// server confirmed them), so a power cut between send and ack just means a resend.
// Drop order when over the caps: oldest status, then oldest warn (or other event), errors last.
// Never throws: telemetry must not break the app.
const crypto = require('crypto');
const { readJsonSafe, writeJsonSafe } = require('../safeFile');
const defaults = require('./config');

const KINDS = new Set(['status', 'event']);
const rank = (kind, level) => (kind === 'status' ? 0 : level === 'error' ? 2 : 1);
const bodyText = (body) => JSON.stringify(body == null ? {} : body);
const marks = (arr) => arr.map(() => '?').join(',');

function capsOf(opts) {
  return { maxRows: (opts && opts.maxRows) || defaults.MAX_ROWS, maxBytes: (opts && opts.maxBytes) || defaults.MAX_BYTES };
}

// A row whose body cannot be read is thrown away (and mentioned once), never allowed to block the rest.
function makeWarner() {
  let warned = false;
  return () => {
    if (warned) return;
    warned = true;
    console.warn('[telemetry] dropped an unreadable queue row');
  };
}

function createDbQueue(db, opts) {
  const warnBadRow = makeWarner();
  const { maxRows, maxBytes } = capsOf(opts);
  const BYTES = 'COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0)';
  const size = () => {
    try {
      const r = db.prepare(`SELECT COUNT(*) AS rows, ${BYTES} AS bytes FROM telemetry_queue`).get();
      return { rows: Number(r.rows), bytes: Number(r.bytes) };
    } catch {
      return { rows: 0, bytes: 0 };
    }
  };
  const removeIds = (ids) => {
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      db.prepare(`DELETE FROM telemetry_queue WHERE id IN (${marks(part)})`).run(...part);
    }
  };
  // Removes the least valuable rows until the queue fits the caps again: one size query, one scan, batched deletes.
  const trim = () => {
    const s = size();
    let overRows = s.rows - maxRows;
    let overBytes = s.bytes - maxBytes;
    if (overRows <= 0 && overBytes <= 0) return;
    const ids = [];
    const it = db.prepare(
      `SELECT id, LENGTH(CAST(body AS BLOB)) AS n FROM telemetry_queue
       ORDER BY CASE WHEN kind = 'status' THEN 0 WHEN level = 'error' THEN 2 ELSE 1 END, id`
    ).iterate();
    for (const r of it) {
      if (overRows <= 0 && overBytes <= 0) break;
      ids.push(r.id);
      overRows -= 1;
      overBytes -= Number(r.n);
    }
    removeIds(ids);
  };
  return {
    push(kind, body, level) {
      try {
        if (!KINDS.has(kind)) return null;
        const text = bodyText(body);
        if (Buffer.byteLength(text) > maxBytes) return null;
        const uuid = crypto.randomUUID();
        db.exec('SAVEPOINT tq_push');
        try {
          db.prepare('INSERT INTO telemetry_queue (uuid, kind, level, body, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(uuid, kind, level || null, text, Date.now());
          trim();
          db.exec('RELEASE tq_push');
        } catch (err) {
          db.exec('ROLLBACK TO tq_push; RELEASE tq_push');
          throw err;
        }
        return uuid;
      } catch {
        return null;
      }
    },
    take(limit) {
      try {
        const n = Math.max(1, limit | 0);
        for (let attempt = 0; attempt < 5; attempt++) {
          const rows = db.prepare(
            `SELECT id, uuid, kind, body FROM telemetry_queue
             WHERE kind = 'event' OR id = (SELECT MAX(id) FROM telemetry_queue WHERE kind = 'status')
             ORDER BY id LIMIT ?`
          ).all(n);
          const out = [];
          const bad = [];
          for (const r of rows) {
            try {
              out.push({ uuid: r.uuid, kind: r.kind, body: JSON.parse(r.body) });
            } catch {
              bad.push(r.id);
            }
          }
          if (!bad.length) return out;
          warnBadRow();
          removeIds(bad);
          if (rows.length < n) return out; // nothing more to fetch
        }
        return [];
      } catch {
        return [];
      }
    },
    ack(uuids) {
      try {
        if (!uuids || !uuids.length) return;
        db.exec('SAVEPOINT tq_ack');
        try {
          for (let i = 0; i < uuids.length; i += 500) {
            const part = uuids.slice(i, i + 500);
            // A confirmed status also retires the older statuses it replaced.
            const maxStatus = db.prepare(
              `SELECT MAX(id) AS id FROM telemetry_queue WHERE kind = 'status' AND uuid IN (${marks(part)})`
            ).get(...part).id;
            if (maxStatus != null) db.prepare("DELETE FROM telemetry_queue WHERE kind = 'status' AND id <= ?").run(maxStatus);
            db.prepare(`DELETE FROM telemetry_queue WHERE uuid IN (${marks(part)})`).run(...part);
          }
          db.exec('RELEASE tq_ack');
        } catch (err) {
          db.exec('ROLLBACK TO tq_ack; RELEASE tq_ack');
          throw err;
        }
      } catch {}
    },
    size,
    clear() {
      try { db.exec('DELETE FROM telemetry_queue'); } catch {}
    },
    flush() {}, // every change is already saved (one SQLite transaction)
  };
}

// File queue (client PCs): the whole queue is one small compact JSON file, rewritten power-safely.
// opts.debounceMs (default 0 = save on every change): the save is postponed and merged with later changes, and
// done at once by take / ack / clear / flush(). A power cut inside that window loses only the unsaved tail,
// which is only diagnostics. opts.setTimer / opts.clearTimer let tests inject a scheduler.
function createFileQueue(file, opts) {
  const warnBadRow = makeWarner();
  const { maxRows, maxBytes } = capsOf(opts);
  const debounceMs = (opts && opts.debounceMs) || 0;
  const backup = !(opts && opts.backup === false);
  const setTimer = (opts && opts.setTimer) || ((fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; });
  const clearTimer = (opts && opts.clearTimer) || clearTimeout;
  let rows = [];
  let total = 0;
  try {
    const { data } = readJsonSafe(file);
    if (data && Array.isArray(data.rows)) {
      rows = data.rows.filter((r) => r && r.uuid && KINDS.has(r.kind) && typeof r.body === 'string');
      total = rows.reduce((n, r) => n + Buffer.byteLength(r.body), 0);
    }
  } catch {}
  let timer = null;
  let dirty = false;
  const flush = () => {
    if (timer != null) { clearTimer(timer); timer = null; }
    if (!dirty) return;
    dirty = false;
    try { writeJsonSafe(file, { rows }, 0, { backup }); } catch {}
  };
  const changed = () => {
    dirty = true;
    if (!debounceMs) return flush();
    if (timer == null) timer = setTimer(() => { timer = null; flush(); }, debounceMs);
  };
  const recount = () => { total = rows.reduce((n, r) => n + Buffer.byteLength(r.body), 0); };
  return {
    push(kind, body, level) {
      try {
        if (!KINDS.has(kind)) return null;
        const text = bodyText(body);
        const len = Buffer.byteLength(text);
        if (len > maxBytes) return null;
        const uuid = crypto.randomUUID();
        rows.push({ uuid, kind, level: level || null, body: text, created_at: Date.now() });
        total += len;
        if (rows.length > maxRows || total > maxBytes) {
          // One pass: the least valuable rows first (status, warn, error), oldest first inside each.
          const order = rows.map((r, i) => [rank(r.kind, r.level), i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
          const drop = new Set();
          let overRows = rows.length - maxRows;
          let overBytes = total - maxBytes;
          for (const [, i] of order) {
            if (overRows <= 0 && overBytes <= 0) break;
            drop.add(i);
            overRows -= 1;
            overBytes -= Buffer.byteLength(rows[i].body);
          }
          rows = rows.filter((_, i) => !drop.has(i));
          recount();
        }
        changed();
        return uuid;
      } catch {
        return null;
      }
    },
    take(limit) {
      try {
        const n = Math.max(1, limit | 0);
        flush();
        let newest = -1;
        rows.forEach((r, i) => { if (r.kind === 'status') newest = i; });
        const out = [];
        const bad = new Set();
        for (let i = 0; i < rows.length && out.length < n; i++) {
          const r = rows[i];
          if (r.kind !== 'event' && i !== newest) continue;
          try {
            out.push({ uuid: r.uuid, kind: r.kind, body: JSON.parse(r.body) });
          } catch {
            bad.add(i);
          }
        }
        if (bad.size) {
          warnBadRow();
          rows = rows.filter((_, i) => !bad.has(i));
          recount();
          changed();
          flush();
          return this.take(n);
        }
        return out;
      } catch {
        return [];
      }
    },
    ack(uuids) {
      try {
        if (!uuids || !uuids.length) return;
        const set = new Set(uuids);
        let newestAcked = -1;
        rows.forEach((r, i) => { if (r.kind === 'status' && set.has(r.uuid)) newestAcked = i; });
        const before = rows.length;
        rows = rows.filter((r, i) => !set.has(r.uuid) && !(r.kind === 'status' && i <= newestAcked));
        if (rows.length !== before) { recount(); changed(); }
        flush();
      } catch {}
    },
    size: () => ({ rows: rows.length, bytes: total }),
    clear() {
      rows = [];
      total = 0;
      dirty = true;
      flush();
    },
    flush,
  };
}

module.exports = { createDbQueue, createFileQueue };
