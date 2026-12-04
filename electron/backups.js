// Power-safe backups (pure Node, no Electron). Every file is written as «name.tmp», then renamed over «name»,
// so a power cut never leaves a half-written backup under a real name.
//   fcmanager-YYYY-MM-DD-daily.db       one per day, rewritten 15 s after the last data change
//   fcmanager-YYYY-MM-DD-HH-hourly.db   restore points, made hourly only when something changed
//   manual / before-restore             made on request; newest 30 kept
// Daily, hourly and the old «-auto» files are deleted after keepDays days.
const fs = require('fs');
const path = require('path');
const { writeJsonSafe, readJsonSafe } = require('./safeFile');

const NOT_HOST = 'Backups are made on the host PC';
const DEBOUNCE_MS = 15 * 1000;
const KEEP_MANUAL = 30;
const KEEP_DAILY = 30;
const KEEP_HOURLY = 48;
const TIMED = /^fcmanager-.*-(daily|hourly|auto)\.db$/;

const pad = (n) => String(n).padStart(2, '0');
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function renameRetry(from, to) {
  // Windows: antivirus or the search indexer can hold the file for a moment.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (i >= 4) throw err;
      const until = Date.now() + 25 * (i + 1);
      while (Date.now() < until);
    }
  }
}

function fsyncFile(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Copies src over destFile (same name, replaced) through a temporary file.
function copyReplace(src, destFile) {
  const tmp = destFile + '.tmp';
  fs.rmSync(tmp, { force: true });
  fs.copyFileSync(src, tmp);
  try {
    fsyncFile(tmp);
  } catch {
    /* flushing is best effort on some network / cloud folders */
  }
  renameRetry(tmp, destFile);
  return destFile;
}

// blocked(): true while the live database is known to be damaged — then nothing is copied over the good backups.
function createBackups({ getDb, dir, now = () => new Date(), keepDays = 30, blocked = () => false }) {
  let timer = null;
  // Start «changed»: after a restart (often a power cut) the first hour gets a restore point and a cloud copy.
  let changedHourly = true;
  let changedCloud = true;

  // Last success / failure of the local and cloud copies, kept in «backup-status.json» (power-safe) for the
  // monitoring status. Never throws: a status that cannot be written must not fail a backup.
  const statusFile = path.join(dir, 'backup-status.json');
  let state = null;
  const loadState = () => {
    if (state) return state;
    const d = readJsonSafe(statusFile).data || {};
    const num = (v) => (Number.isFinite(v) ? v : null);
    const txt = (v) => (typeof v === 'string' && v ? v : null);
    state = { lastLocalAt: num(d.lastLocalAt), lastError: txt(d.lastError), lastCloudAt: num(d.lastCloudAt), lastCloudError: txt(d.lastCloudError) };
    return state;
  };
  function record(patch) {
    try {
      state = { ...loadState(), ...patch };
      fs.mkdirSync(dir, { recursive: true });
      writeJsonSafe(statusFile, state, 0);
    } catch {}
  }
  const errText = (err) => String(err?.code || err?.message || err).slice(0, 500);
  const status = () => ({ ...loadState() });
  // Called by the cloud copy code (main.js) for every target (OneDrive folder, Google Drive): lastCloudAt is the newest
  // success of ANY target; lastCloudError is the latest failure, cleared by any later success of any target.
  const recordCloud = (ok, err) =>
    record(ok ? { lastCloudAt: now().getTime(), lastCloudError: null } : { lastCloudError: errText(err) });
  // Every cloud target is switched off: nothing to report as an error any more.
  const clearCloudError = () => {
    if (loadState().lastCloudError) record({ lastCloudError: null });
  };

  function snapshot(file) {
    try {
      const made = snapshotFile(file);
      record({ lastLocalAt: now().getTime(), lastError: null });
      return made;
    } catch (err) {
      if (err?.message !== NOT_HOST) record({ lastError: errText(err) });
      throw err;
    }
  }

  // fsync:false for a snapshot that is deleted right after use (the encrypted copies)
  function snapshotFile(file, { fsync = true } = {}) {
    if (blocked()) throw new Error('DB_DAMAGED');
    const db = getDb();
    if (!db) throw new Error(NOT_HOST);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.rmSync(tmp, { force: true });
    try {
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      if (fsync) {
        try {
          fsyncFile(tmp);
        } catch {}
      }
      renameRetry(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    return file;
  }

  const dailyPath = () => path.join(dir, `fcmanager-${day(now())}-daily.db`);

  function writeDaily() {
    clearTimeout(timer);
    timer = null;
    return snapshot(dailyPath());
  }

  function markChanged() {
    changedHourly = true;
    changedCloud = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        writeDaily();
      } catch (err) {
        console.error('[backup] daily write failed:', err.message);
      }
    }, DEBOUNCE_MS);
    timer.unref?.();
  }

  function flush() {
    if (!timer) return null;
    return writeDaily();
  }

  function hourly() {
    if (!changedHourly) return null;
    const d = now();
    const file = path.join(dir, `fcmanager-${day(d)}-${pad(d.getHours())}-hourly.db`);
    snapshot(file);
    changedHourly = false;
    return file;
  }

  function prune() {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    const limit = now().getTime() - keepDays * 24 * 3600 * 1000;
    const manual = [];
    const daily = [];
    const hourly = [];
    for (const name of names) {
      const file = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (name.endsWith('.tmp')) {
        if (st.mtimeMs < now().getTime() - 24 * 3600 * 1000) fs.rmSync(file, { force: true });
      } else if (TIMED.test(name)) {
        const entry = { file, at: st.mtimeMs };
        if (/-daily\.db$/.test(name)) daily.push(entry);
        else if (/-hourly\.db$/.test(name)) hourly.push(entry);
        else if (st.mtimeMs < limit) fs.rmSync(file, { force: true });
      } else if (/^fcmanager-.*\.db$/.test(name)) {
        manual.push({ file, at: st.mtimeMs });
      }
    }
    // The newest 48 hourly and 30 daily files stay whatever their age (clock jumps, long breaks); age only counts beyond them.
    for (const [list, keep] of [[daily, KEEP_DAILY], [hourly, KEEP_HOURLY]]) {
      list
        .sort((a, b) => b.at - a.at)
        .slice(keep)
        .forEach((m) => {
          if (m.at < limit) fs.rmSync(m.file, { force: true });
        });
    }
    manual
      .sort((a, b) => b.at - a.at)
      .slice(KEEP_MANUAL)
      .forEach((m) => fs.rmSync(m.file, { force: true }));
  }

  function latest() {
    if (blocked()) throw new Error('DB_DAMAGED');
    const file = dailyPath();
    if (timer || !fs.existsSync(file)) return writeDaily();
    return file;
  }

  function takeCloudChange() {
    const was = changedCloud;
    changedCloud = false;
    return was;
  }

  function stop() {
    const pending = !!timer;
    clearTimeout(timer);
    timer = null;
    if (pending) {
      try {
        writeDaily();
      } catch (err) {
        console.error('[backup] daily write failed:', err.message);
      }
    }
  }

  // snapshotQuiet: the same VACUUM INTO without the "last local backup" bookkeeping (used by the encrypted copies)
  return { snapshot, snapshotQuiet: (file, opts) => snapshotFile(file, opts), writeDaily, markChanged, flush, hourly, prune, latest, takeCloudChange, stop, status, recordCloud, clearCloudError };
}

// Cloud daily copies: fcmanager-YYYY-MM-DD-cloud.db. Returns the names to delete — only names of exactly that
// shape, beyond the newest `keep` (by name). Anything else (fcmanager-latest.db, the user's own files) is never returned.
const CLOUD_DAILY_RE = /^fcmanager-\d{4}-\d{2}-\d{2}-cloud\.db$/;
const cloudDailyName = (d = new Date()) => `fcmanager-${day(d)}-cloud.db`;
function cloudDailyToDelete(names, keep = 14) {
  const matching = [...new Set((names || []).filter((n) => typeof n === 'string' && CLOUD_DAILY_RE.test(n)))].sort().reverse();
  return matching.slice(Math.max(0, keep));
}

module.exports = { createBackups, copyReplace, cloudDailyToDelete, cloudDailyName, CLOUD_DAILY_RE };
