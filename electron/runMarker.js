// «running.json»: written when the app starts, deleted on a clean quit. Found at the next start = the previous run
// ended without a clean quit (a power cut or a crash). Power-safe like the other small files (safeFile.js).
const fs = require('fs');
const path = require('path');
const { writeJsonSafe, readJsonSafe } = require('./safeFile');

const markerFile = (dir) => path.join(dir, 'running.json');

// Call once at start. Returns the previous run's marker ({ startedAt, pid, version }) when it did not end
// cleanly, otherwise null; then writes the marker for this run.
function begin(dir, { version, now = Date.now(), pid = process.pid } = {}) {
  const file = markerFile(dir);
  let previous = null;
  try {
    const { data } = readJsonSafe(file);
    // A marker file that exists but is unreadable (cut while writing) is still an unclean stop.
    previous = data || (['', '.tmp', '.bak'].some((s) => fs.existsSync(file + s)) ? {} : null);
  } catch {}
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeJsonSafe(file, { startedAt: now, pid, version });
  } catch (err) {
    console.error('[runMarker] cannot write:', err.message);
  }
  return previous;
}

// Call on a clean quit, after everything is stopped. Removes the copies too (readJsonSafe falls back to them).
function clear(dir) {
  const file = markerFile(dir);
  for (const s of ['', '.tmp', '.bak']) {
    try {
      fs.rmSync(file + s, { force: true });
    } catch {}
  }
}

// What appState().lastStop holds: null when the last stop was clean.
function describeStop(previous, { dbCheck = null, lastAction = null } = {}) {
  if (!previous) return null;
  return { unclean: true, at: previous.startedAt || null, dbCheck, lastAction };
}

module.exports = { begin, clear, describeStop, markerFile };
