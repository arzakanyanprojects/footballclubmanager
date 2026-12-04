// Builds the status message (spec 7.2) sent to the monitoring server. A pure function of its inputs: no electron,
// the clock / disk are injectable. The field names, types and lengths follow the server schema
// (fcmanager-server src/apps/ingest.js); the server drops unknown fields and answers 400 for a wrong type.
// No personal data: only technical facts, the club name and neutral PC labels. Never throws.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scrub } = require('./scrub');
const { pcLabel } = require('./labels');

const CLIENT_WINDOW_MS = 10 * 60 * 1000; // a client counts as connected when seen in the last 10 minutes
const MAX_CLIENTS = 100; // server limit
const MAX_TRACKED = 500; // memory cap of the tracker

const cut = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const nonNeg = (n) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : null);

// Keeps the last sighting of every client PC (host side; feeds startHost's onClientSeen).
function createClientTracker({ now = Date.now, windowMs = CLIENT_WINDOW_MS } = {}) {
  const byId = new Map();
  return {
    seen({ pcId, appVersion, at } = {}) {
      if (typeof pcId !== 'string' || !pcId) return;
      const prev = byId.get(pcId);
      const t = Number.isFinite(at) ? at : now();
      if (prev && prev.at > t) return;
      if (!prev && byId.size >= MAX_TRACKED) {
        const limit = now() - windowMs;
        for (const [id, c] of byId) if (c.at < limit) byId.delete(id);
        while (byId.size >= MAX_TRACKED) {
          let oldest = null;
          for (const c of byId.values()) if (!oldest || c.at < oldest.at) oldest = c;
          byId.delete(oldest.pcId);
        }
      }
      byId.set(pcId, { pcId, appVersion: appVersion ?? null, at: t });
    },
    list() {
      const limit = now() - windowMs;
      for (const [id, c] of byId) if (c.at < limit) byId.delete(id);
      return [...byId.values()];
    },
  };
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

// deps: role 'host'|'client'; config { clubName, pcId }; appVersion; dbFile (host); backups ({ status() });
// runMarkerInfo { startedAt (ms), lastStop: { unclean, at } | null }; clients (host: [{ pcId, appVersion, at }]);
// copies (host, only when the encrypted copies are on): uploader.state(); hostReachable / hostAddress (client: the main computer's address it connects to); queueSize; now();
// statfs / windows / dataDir / interfaces (tests, or a client that wants its disk size).
function collectStatus({
  role, config = {}, appVersion, dbFile = null, dataDir = null, backups = null, runMarkerInfo = null, clients = null,
  hostReachable = null, hostAddress = null, queueSize = 0, now = Date.now, statfs = fs.statfsSync, windows = null,
  interfaces = null, copies = null,
}) {
  const t = now();
  const s = {
    appVersion: cut(String(appVersion ?? ''), 50) || 'unknown',
    role: role === 'host' ? 'host' : 'client',
    clubName: cut(config?.clubName, 200),
    pcName: pcLabel(role === 'host' ? 'host' : 'client', config?.pcId), // never a Windows computer name
    windows: cut(windows ?? defaultWindows(), 100),
    // This PC's own addresses in the club's network: the panel matches a secondary PC's hostAddress to them.
    localIps: localIps(interfaces),
  };

  const started = runMarkerInfo?.startedAt;
  const startedAt = started != null && Number.isFinite(Number(started)) ? Number(started) : null;
  s.startedAt = startedAt === null ? null : iso(startedAt);
  s.uptimeSec = startedAt === null ? null : nonNeg(Math.round((t - startedAt) / 1000));
  // The time of this start when the previous run ended without a clean quit (power cut or crash).
  s.lastStartAfterPowerCut = runMarkerInfo?.lastStop?.unclean && startedAt !== null ? iso(startedAt) : null;
  s.queueSize = Math.max(0, Math.floor(Number(queueSize) || 0));

  if (s.role === 'host') {
    if (dbFile) {
      let exists = true;
      try {
        fs.statSync(dbFile);
      } catch {
        exists = false;
      }
      s.dbSizeBytes = exists ? fileSize(dbFile) + fileSize(dbFile + '-wal') : null;
    }
    let st = null;
    try {
      st = backups?.status?.() || null;
    } catch {}
    if (st) {
      s.lastLocalBackupAt = iso(st.lastLocalAt);
      s.lastCloudBackupAt = iso(st.lastCloudAt);
      const err = st.lastError || st.lastCloudError || null;
      s.lastBackupError = err ? cut(scrub(String(err)), 2000) : null;
    }
    if (copies) Object.assign(s, copyFields(copies));
    const limit = t - CLIENT_WINDOW_MS;
    const latest = new Map();
    for (const c of Array.isArray(clients) ? clients : []) {
      if (!c || typeof c.pcId !== 'string' || !c.pcId || !(c.at >= limit)) continue;
      const prev = latest.get(c.pcId);
      if (!prev || prev.at < c.at) latest.set(c.pcId, c);
    }
    s.clientsConnected = [...latest.values()].slice(0, MAX_CLIENTS).map((c) => ({
      pcId: c.pcId.slice(0, 128),
      pcName: pcLabel('client', c.pcId), // a neutral label from the random id; no computer name
      appVersion: cut(c.appVersion, 50),
      lastSeenAt: iso(c.at),
    }));
  } else {
    s.hostReachable = typeof hostReachable === 'boolean' ? hostReachable : null;
    s.hostAddress = cut(hostAddress, 255);
  }

  const diskDir = dataDir || (s.role === 'host' && dbFile ? path.dirname(dbFile) : null);
  if (diskDir) {
    let free = null;
    try {
      const r = statfs(diskDir);
      free = nonNeg(Number(r.bavail) * Number(r.bsize));
    } catch {}
    s.diskFreeBytes = free;
  }
  return s;
}

// Encrypted copy fields of the status. The error is a short fixed code (never a message); anything else is dropped.
const CODE_RE = /^[A-Z][A-Z0-9_ ]{0,39}$/;
function copyFields(c) {
  return {
    lastVpsCopyAt: iso(c.lastAt),
    lastVpsCopyBytes: nonNeg(c.lastBytes),
    lastVpsCopyError: typeof c.lastError === 'string' && CODE_RE.test(c.lastError) ? c.lastError : null,
    changedSinceCopyAt: iso(c.changedSinceAt),
    copyDkId: typeof c.dkId === 'string' && /^[0-9a-f]{16}$/.test(c.dkId) ? c.dkId : null,
  };
}

// IPv4 addresses of the network cards (no loopback), at most 8 (server limit). Never throws.
function localIps(interfaces) {
  try {
    const all = interfaces || os.networkInterfaces();
    const out = [];
    for (const list of Object.values(all || {})) {
      for (const a of list || []) {
        const v4 = a && (a.family === 'IPv4' || a.family === 4);
        if (v4 && !a.internal && typeof a.address === 'string' && !out.includes(a.address)) out.push(a.address);
      }
    }
    return out.slice(0, 8);
  } catch {
    return [];
  }
}

function defaultWindows() {
  try {
    return `${os.version()} ${os.release()}`;
  } catch {
    return null;
  }
}

module.exports = { copyFields, collectStatus, createClientTracker, CLIENT_WINDOW_MS };
