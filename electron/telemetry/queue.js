// Local queue of telemetry messages waiting for the server. Rows leave the queue only through ack() (after the
// server confirmed them), so a power cut between send and ack just means a resend.
// Drop order when over the caps: oldest status, then oldest warn (or other event), errors last.
// Never throws: telemetry must not break the app.
const crypto = require('crypto');
const { readJsonSafe, writeJsonSafe } = require('../safeFile');
const defaults = require('./config');

const rank = (kind, level) => (kind === 'status' ? 0 : level === 'error' ? 2 : 1);
const bodyText = (body) => JSON.stringify(body == null ? {} : body);

function capsOf(opts) {
  return { maxRows: (opts && opts.maxRows) || defaults.MAX_ROWS, maxBytes: (opts && opts.maxBytes) || defaults.MAX_BYTES };
}

function createDbQueue(db, opts) {
  const { maxRows, maxBytes } = capsOf(opts);
  const size = () => {
    try {
      const r = db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM telemetry_queue').get();
      return { rows: Number(r.rows), bytes: Number(r.bytes) };
    } catch {
      return { rows: 0, bytes: 0 };
    }
  };
  const dropOldest = db.prepare(
    `DELETE FROM telemetry_queue WHERE id = (SELECT id FROM telemetry_queue
       ORDER BY CASE WHEN kind = 'status' THEN 0 WHEN level = 'error' THEN 2 ELSE 1 END, id LIMIT 1)`
  );
  return {
    push(kind, body, level) {
      try {
        const uuid = crypto.randomUUID();
        db.prepare('INSERT INTO telemetry_queue (uuid, kind, level, body, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(uuid, kind, level || null, bodyText(body), Date.now());
        for (let s = size(); (s.rows > maxRows || s.bytes > maxBytes) && s.rows > 0; s = size()) dropOldest.run();
        return uuid;
      } catch {
        return null;
      }
    },
    take(limit) {
      try {
        return db.prepare(
          `SELECT uuid, kind, body FROM telemetry_queue
           WHERE kind = 'event' OR id = (SELECT MAX(id) FROM telemetry_queue WHERE kind = 'status')
           ORDER BY id LIMIT ?`
        ).all(Math.max(1, limit | 0)).map((r) => ({ uuid: r.uuid, kind: r.kind, body: JSON.parse(r.body) }));
      } catch {
        return [];
      }
    },
    ack(uuids) {
      try {
        if (!uuids || !uuids.length) return;
        db.exec('BEGIN');
        try {
          // A confirmed status also retires the older statuses it replaced.
          const maxStatus = db.prepare(
            `SELECT MAX(id) AS id FROM telemetry_queue WHERE kind = 'status' AND uuid IN (${uuids.map(() => '?').join(',')})`
          ).get(...uuids).id;
          if (maxStatus != null) db.prepare("DELETE FROM telemetry_queue WHERE kind = 'status' AND id <= ?").run(maxStatus);
          db.prepare(`DELETE FROM telemetry_queue WHERE uuid IN (${uuids.map(() => '?').join(',')})`).run(...uuids);
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      } catch {}
    },
    size,
    clear() {
      try { db.exec('DELETE FROM telemetry_queue'); } catch {}
    },
  };
}

// File queue (client PCs): the whole queue is one small JSON file, rewritten power-safely on every change.
function createFileQueue(file, opts) {
  const { maxRows, maxBytes } = capsOf(opts);
  let rows = [];
  try {
    const { data } = readJsonSafe(file);
    if (data && Array.isArray(data.rows)) rows = data.rows.filter((r) => r && r.uuid && r.kind && typeof r.body === 'string');
  } catch {}
  const save = () => { try { writeJsonSafe(file, { rows }); } catch {} };
  const bytes = () => rows.reduce((n, r) => n + r.body.length, 0);
  return {
    push(kind, body, level) {
      try {
        const uuid = crypto.randomUUID();
        rows.push({ uuid, kind, level: level || null, body: bodyText(body), created_at: Date.now() });
        let total = bytes();
        while (rows.length > maxRows || total > maxBytes) {
          let drop = 0;
          let best = 3;
          rows.forEach((r, i) => {
            const k = rank(r.kind, r.level);
            if (k < best) { best = k; drop = i; }
          });
          total -= rows[drop].body.length;
          rows.splice(drop, 1);
        }
        save();
        return uuid;
      } catch {
        return null;
      }
    },
    take(limit) {
      try {
        let newest = -1;
        rows.forEach((r, i) => { if (r.kind === 'status') newest = i; });
        return rows.filter((r, i) => r.kind === 'event' || i === newest).slice(0, Math.max(1, limit | 0))
          .map((r) => ({ uuid: r.uuid, kind: r.kind, body: JSON.parse(r.body) }));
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
        if (rows.length !== before) save();
      } catch {}
    },
    size: () => ({ rows: rows.length, bytes: bytes() }),
    clear() {
      rows = [];
      save();
    },
  };
}

module.exports = { createDbQueue, createFileQueue };
