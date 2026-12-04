// Glue between the main process and the copy uploader: lifecycle, persistence in config.copies, the data key family
// that follows the telemetry identity, and the few facts the status message / Diagnostics line need.
// Isolation rules as for telemetry: nothing here throws into the app, shows UI, or waits on quit longer than the budget.
// No master key (or no server address) = nothing is built: the app behaves exactly as without copies.
const fs = require('fs');
const { createCopyUploader } = require('./uploader');

const SAVE_DELAY_MS = 5000; // lastAt / lastBytes are written at most this often

function createCopiesWiring(deps) {
  const {
    master, url, dir, getConfig, saveConfig, snapshot, isBlocked, liveSize, allowTestKey = false,
    createUploader = createCopyUploader,
    now = Date.now,
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; },
    clearTimer = clearTimeout,
    stopBudgetMs = 500,
    onError = () => {},
  } = deps;
  const inert = !Buffer.isBuffer(master) || master.length !== 32 || !String(url || '').trim();

  let uploader = null;
  let saveTimer = null;

  const cfg = () => getConfig() || {};
  const guard = (fn) => { try { return fn(); } catch (err) { try { onError(err); } catch {} return undefined; } };

  // config.copies is the only place the data key lives (power-safe write, never sent to a screen).
  function saveCopies(patch) {
    const c = cfg();
    const before = c.copies;
    c.copies = { ...(before || {}), ...patch };
    try {
      saveConfig();
    } catch (err) {
      c.copies = before; // not on disk: an unsaved data key must never be used
      throw err;
    }
  }

  // The data key family belongs to one telemetry identity: after a new pcId (role / club change) a NEW key is made, the
  // old one stays wrapped on the server. Checked before every token use, so a rotation at any time is caught.
  function ensureFamily() {
    const c = cfg();
    if (!c.pcId) return;
    const cur = c.copies || {};
    if (cur.familyPcId === c.pcId) return;
    if (cur.familyPcId && (cur.dataKey || cur.wrappedDk)) {
      saveCopies({ dataKey: '', wrappedDk: '', dkId: '', keySent: false, lastPlainBytes: 0, lastAt: null, lastBytes: null, familyPcId: c.pcId });
      if (uploader && uploader.resetLast) guard(() => uploader.resetLast()); // its memory must not write the old values back
    } else {
      saveCopies({ familyPcId: c.pcId });
    }
  }

  const getToken = () => {
    ensureFamily();
    const t = cfg().telemetry;
    return (t && typeof t.token === 'string' && t.token) || null;
  };

  // lastAt / lastBytes survive a restart: saved a few seconds after they change (never one write per state event).
  function onState(s) {
    const c = (cfg().copies) || {};
    if (s.lastAt === (c.lastAt ?? null) && s.lastBytes === (c.lastBytes ?? null)) return;
    if (saveTimer != null) return;
    saveTimer = setTimer(() => {
      saveTimer = null;
      flushSave();
    }, SAVE_DELAY_MS);
  }

  function flushSave() {
    if (saveTimer != null) { guard(() => clearTimer(saveTimer)); saveTimer = null; }
    guard(() => {
      if (!uploader) return;
      const s = uploader.state();
      const c = cfg().copies || {};
      if (s.lastAt === (c.lastAt ?? null) && s.lastBytes === (c.lastBytes ?? null)) return;
      saveCopies({ lastAt: s.lastAt, lastBytes: s.lastBytes });
    });
  }

  function clearTmp() {
    guard(() => fs.rmSync(dir, { recursive: true, force: true }));
  }

  const api = {
    get active() { return !!uploader; },

    // Builds and starts the uploader (the first copy comes 30 s later at the earliest). A restart counts as "changed":
    // what was written before the stop may not have been copied.
    start() {
      if (inert || uploader) return false;
      return !!guard(() => {
        ensureFamily();
        uploader = createUploader({
          url, dir, masterPublic: master, allowTestKey, now, setTimer, clearTimer,
          getToken,
          loadCopies: () => cfg().copies || {},
          saveCopies,
          snapshot,
          isBlocked,
          liveSize,
          onState,
        });
        uploader.start();
        uploader.markChanged();
        return true;
      });
    },

    markChanged() {
      if (uploader) guard(() => uploader.markChanged());
    },

    setPolicy(p) {
      if (uploader) guard(() => uploader.setPolicy(p));
    },

    // uploader.state() for the status message, or null when copies are not on.
    status() {
      return uploader ? guard(() => uploader.state()) || null : null;
    },

    // What Diagnostics shows: only an active feature (key pinned + the server's policy says enabled) has a line.
    diagnostics() {
      const s = api.status();
      return { copyActive: !!(s && s.enabled), copyLastAt: s ? s.lastAt ?? null : null, copyError: s ? s.lastError ?? null : null };
    },

    // Stops the uploader (aborts a request in flight) and empties its temp folder. Waits at most stopBudgetMs.
    stop() {
      const up = uploader;
      uploader = null;
      let done = Promise.resolve();
      if (up) {
        guard(() => {
          const s = up.state();
          const c = cfg().copies || {};
          if (s.lastAt !== (c.lastAt ?? null) || s.lastBytes !== (c.lastBytes ?? null)) saveCopies({ lastAt: s.lastAt, lastBytes: s.lastBytes });
        });
        let stopped = Promise.resolve();
        try { stopped = Promise.resolve(up.stop()).catch(() => {}); } catch {}
        let budget = null;
        done = Promise.race([
          stopped.then(() => { if (budget != null) guard(() => clearTimer(budget)); }),
          new Promise((resolve) => { budget = setTimer(resolve, stopBudgetMs); if (budget && budget.unref) budget.unref(); }),
        ]);
      }
      if (saveTimer != null) { guard(() => clearTimer(saveTimer)); saveTimer = null; }
      return done.then(clearTmp, clearTmp);
    },

    clearTmp,
  };
  return api;
}

// Status fields when copies would be active (master key pinned) but the live database is damaged: no uploader is
// built, yet the server should still hear why there is no copy.
const damagedStatus = () => ({ enabled: false, lastAt: null, lastBytes: null, lastError: 'DAMAGED', changedSinceAt: null, dkId: null });

module.exports = { createCopiesWiring, SAVE_DELAY_MS, damagedStatus };
