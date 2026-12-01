// Power-safe backups (pure Node, no Electron). Every file is written as «name.tmp», then renamed over «name»,
// so a power cut never leaves a half-written backup under a real name.
//   fcmanager-YYYY-MM-DD-daily.db       one per day, rewritten 15 s after the last data change
//   fcmanager-YYYY-MM-DD-HH-hourly.db   restore points, made hourly only when something changed
//   manual / before-restore             made on request; newest 30 kept
// Daily, hourly and the old «-auto» files are deleted after keepDays days.
const fs = require('fs');
const path = require('path');

const DEBOUNCE_MS = 15 * 1000;
const KEEP_MANUAL = 30;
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

function createBackups({ getDb, dir, now = () => new Date(), keepDays = 30 }) {
  let timer = null;
  // Start «changed»: after a restart (often a power cut) the first hour gets a restore point and a cloud copy.
  let changedHourly = true;
  let changedCloud = true;

  function snapshot(file) {
    const db = getDb();
    if (!db) throw new Error('Backups are made on the host PC');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.rmSync(tmp, { force: true });
    try {
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      try {
        fsyncFile(tmp);
      } catch {}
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
        if (st.mtimeMs < limit) fs.rmSync(file, { force: true });
      } else if (/^fcmanager-.*\.db$/.test(name)) {
        manual.push({ file, at: st.mtimeMs });
      }
    }
    manual
      .sort((a, b) => b.at - a.at)
      .slice(KEEP_MANUAL)
      .forEach((m) => fs.rmSync(m.file, { force: true }));
  }

  function latest() {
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

  return { snapshot, writeDaily, markChanged, flush, hourly, prune, latest, takeCloudChange, stop };
}

module.exports = { createBackups, copyReplace };
