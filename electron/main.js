const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Tray, Menu, nativeImage, safeStorage, clipboard, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { openDatabase, checkIntegrity } = require('./db');
const runMarker = require('./runMarker');
const { createService, DEFAULT_TEMPLATES } = require('./service');
const notify = require('./notify');
const { startParentBot, checkParentBot } = require('./parentBotPoller');
const network = require('./network');
const firewall = require('./firewall');
const PizZip = require('pizzip');
const { buildReport, buildForm, buildSchedule, buildStudentsTransfer, buildGroups, buildTable, buildSalesAnalysis, buildWorkbook } = require('./xlsx');
const hdm = require('./hdm');
const updater = require('./updater');
const { buildReportAttachment } = require('./reportAttachment');

// Windows shows the app's notifications (e.g. the update countdown) only with its app id (package.json → build.appId).
if (process.platform === 'win32') app.setAppUserModelId('com.fcmanager.app');
const importer = require('./importer');
const escpos = require('./escpos');
// This app window, for edit locks (one person on two computers is two editors).
const INSTANCE_ID = crypto.randomBytes(8).toString('hex');
const { createGDrive } = require('./gdrive');
const { createBackups, copyReplace, cloudDailyToDelete, cloudDailyName, CLOUD_DAILY_RE } = require('./backups');
const { createConfigStore } = require('./configStore');
const { createTelemetry } = require('./telemetry/runtime');
const { createDbQueue, createFileQueue } = require('./telemetry/queue');
const { fetchJoinSecret } = require('./telemetry/hostSecret');
const { createCopiesWiring, damagedStatus } = require('./copies/wiring');
const copiesConfig = require('./copies/config');

// Lets a second copy run on the same PC with its own data (useful for testing host + client together).
if (process.env.FC_USER_DATA) app.setPath('userData', process.env.FC_USER_DATA);

const DEFAULT_PORT = 47800;
const BACKUPS_KEPT = 30;
const CLOUD_EVERY_MS = 30 * 60 * 1000;
const CLOUD_NAME = 'fcmanager-latest.db';
const CLOUD_DAILY_KEEP = 14;

let win = null;
let tray = null;
let quitting = false;
let authToken = null; // this PC's sign-in session (kept in config only with "remember me") // true once the app is really quitting (not just hiding to the tray)
let config = null;
let db = null;
let service = null;
let host = null;
let remote = null;
let dataVersion = 0;
let backupTimer = null;
let cloudTimer = null;
let cloudFirstTimer = null;
let backups = null; // power-safe backups (host only)
let notifier = null;
let parentBotPoller = null;
let parentBotOnWrite = null;
let hostClubName = ''; // client: the club name the main computer reported (monitoring only)
let startInfo = { startedAt: Date.now(), lastStop: null }; // for the monitoring status (kept even when the notice is dismissed)
// Error reporting to the monitoring server (off while the server address is empty). Fully isolated: see telemetry/runtime.js.
const telemetryUrl = require('./telemetry/config').resolveUrl(app.isPackaged); // the copies use the same server address
const telemetry = createTelemetry({ appVersion: app.getVersion(), dev: !app.isPackaged, url: telemetryUrl, getConfig: () => config, saveConfig: () => saveConfig() });
const logger = telemetry.logger;
telemetry.installCrashHooks(process); // observers only: Electron's own error dialog is unchanged
const notifyCfg =() => notify.merge(notify.DEFAULTS, config.notify);

// ------------------------------------------------------------------ per-PC config
const userDir = () => app.getPath('userData');
const dataDir = () => path.join(userDir(), 'data');
const dbFile = () => path.join(dataDir(), 'fcmanager.db');
const backupDir = () => path.join(userDir(), 'backups');

const configStore = () => createConfigStore({ dir: userDir(), defaults: configDefaults(), hasDatabase: () => fs.existsSync(dbFile()) });

function configDefaults() {
  return {
    mode: null, // 'host' | 'client'
    port: DEFAULT_PORT,
    accessKey: '',
    hostAddress: '',
    hostPort: DEFAULT_PORT,
    language: 'en',
    theme: 'system',
    operator: '',
    hdm: hdm.DEFAULTS,
    thermal: { enabled: false, printer: '', width: 80, auto: false }, // customer receipt printer (80 mm)
    autoStart: true, // start hidden in the tray when Windows starts
    trayHintShown: false,
    cloud: { enabled: false, folder: '', lastAt: null, lastFile: null, lastError: null },
  };
}

// A broken config.json (power cut mid-save) used to fall back to defaults silently: the main computer forgot its
// mode and network code, and the other PCs were refused. Now the last good copy / the saved code are put back.
function loadConfig() {
  const { config: cfg, recovered } = configStore().load();
  if (recovered.length) {
    configRecovered = recovered; // reported in whenReady (the logger needs the loaded config)
  }
  return cfg;
}
let configRecovered = null;

function saveConfig() {
  fs.mkdirSync(userDir(), { recursive: true });
  configStore().save(config);
}

// The main computer's network code, also kept in its own file (written only when the code changes).
function keepAccessKey() {
  if (config.mode !== 'host') return;
  if (!config.accessKey) {
    config.accessKey = configStore().readKey() || newAccessKey();
    saveConfig();
  }
  // A stable id, made once: client PCs find this computer again by it when its address changes.
  if (!config.hostId) {
    config.hostId = configStore().readHostId() || crypto.randomUUID();
    saveConfig();
  }
  if (configStore().readKey() !== config.accessKey || configStore().readHostId() !== config.hostId) configStore().saveKey(config.accessKey, config.hostId);
}

const newAccessKey = () => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
};

// ------------------------------------------------------------------ backend lifecycle
// A message to the page — only while the window still exists (timers can fire after it is gone, e.g. when quitting).
function toPage(channel, ...args) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, ...args);
}

let changeTimer = null;
function notifyChanged() {
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => toPage('data-changed'), 80);
}

// A clean quit: everything stopped first, then the «running» marker goes (so a power cut leaves it behind).
function cleanShutdown() {
  stopBackend();
  runMarker.clear(userDir());
}

function sendStatus() {
  toPage('connection-status', remote ? remote.isOnline() : true);
}

// After an unclean stop (power cut / crash): { unclean, at, dbCheck, lastAction }, shown once (see runMarker.js).
let lastStop = null;
// The live database is damaged (integrity check after an unclean stop failed, or it could not be opened): nothing is copied
// over the good backups. Only a successful restore clears it — dismissing the notice does not.
let dbDamaged = false;
let verifyNext = false; // check the database again at the next start (after a restore)
let copies = null; // encrypted copies (main computer only; null while the master key is not pinned)
let copiesPinned = false; // a master key is pinned: copies would run, so a damaged database is worth a status code
let copiesStopping = Promise.resolve(); // the uploader's stop, bounded to 500 ms (a restore waits for it)

function stopBackend() {
  try {
    telemetry.stop(); // flushes the queue (before the database closes) and stops the sender; never blocks
  } catch {}
  try {
    // Aborts a copy in flight right away (before the database closes); waiting is bounded, never on this path.
    if (copies) copiesStopping = copies.stop();
  } catch {}
  copies = null;
  clearInterval(backupTimer);
  clearInterval(cloudTimer);
  clearTimeout(cloudFirstTimer);
  try {
    backups?.stop(); // writes a pending daily file before the database closes
  } catch {}
  backups = null;
  notifier?.stop();
  notifier = null;
  parentBotPoller?.stop();
  parentBotPoller = null;
  host?.close();
  host = null;
  remote?.stop();
  remote = null;
  try {
    db?.close();
  } catch {}
  db = null;
  service = null;
}

// The parents' bot reads messages on the host only, with a working database and the switch on.
function restartParentBot() {
  parentBotPoller?.stop();
  parentBotPoller = null;
  const p = notifyCfg().parentBot || {};
  if (config.mode !== 'host' || !db || dbDamaged || !service || !p.enabled || !p.token) return;
  parentBotPoller = startParentBot({
    getConfig: notifyCfg,
    getService: () => service,
    logger,
    onHandled: () => parentBotOnWrite?.(),
  });
}

async function startBackend() {
  stopBackend();
  if (config.mode === 'host') {
    keepAccessKey();
    fs.mkdirSync(dataDir(), { recursive: true });
    db = openDatabase(dbFile());
    // After a power cut: check the database before anything else touches it (the check is not repeated on a restore).
    if (lastStop && lastStop.dbCheck === null) {
      lastStop.dbCheck = checkIntegrity(db);
      if (lastStop.dbCheck !== 'ok') {
        dbDamaged = true;
        logger.error('db', 'Integrity check failed', String(lastStop.dbCheck).slice(0, 300));
      }
    } else if (verifyNext) {
      verifyNext = false;
      if (checkIntegrity(db) !== 'ok') {
        dbDamaged = true;
        logger.error('db', 'Integrity check failed');
      }
    }
    backups = createBackups({ getDb: () => db, dir: backupDir(), blocked: () => dbDamaged });
    const onWrite = () => {
      dataVersion++;
      backups?.markChanged();
      copies?.markChanged();
      notifyChanged();
      notifier?.sendNow(); // receipts / alerts go out right away
    };
    service = createService(db, { onWrite, getNotify: notifyCfg });
    parentBotOnWrite = onWrite; // the parents' bot writes the database outside the RPC path
    notifier = notify.startWorker({
      getConfig: notifyCfg,
      getService: () => service,
      onChanged: onWrite, // the parents' reminders are rows written outside the RPC path
      getAttachment: (m) => buildReportAttachment(service, JSON.parse(m.attachment)),
      saveState: (patch) => {
        config.notify = notify.merge(notifyCfg(), { state: patch });
        saveConfig();
      },
    });
    // Once: the automations that were switches in Ծանուցումներ become rules (Settings → Ավտոմատացումներ).
    if (!config.notify?.automationsMigrated) {
      try {
        const cfg = notifyCfg();
        service.automations.migrateNotify(cfg);
        config.notify = notify.merge(cfg, {
          receipts: false, paymentAlerts: false, daily: { enabled: false }, monthly: { enabled: false }, reminders: { auto: false }, automationsMigrated: true,
        });
        saveConfig();
      } catch (err) {
        logger.error('automations', 'moving the notify automations failed', err);
      }
    }
    service.ensureMonthlyCharges();
    restartParentBot(); // only now: the host start-up got this far with a usable database
    if (lastStop && !lastStop.lastAction) {
      try {
        lastStop.lastAction = service.lastAction();
      } catch {}
    }
    try {
      // A damaged database is not copied over the good backups (createBackups' blocked() refuses as well).
      if (!dbDamaged) {
        backups.writeDaily();
        backups.prune();
      }
    } catch (err) {
      logger.error('backup', 'failed', err);
    }
    backupTimer = setInterval(() => {
      if (dbDamaged) return;
      try {
        backups?.hourly();
        backups?.prune();
      } catch (err) {
        logger.error('backup', 'hourly failed', err);
      }
    }, 60 * 60 * 1000);
    cloudTimer = setInterval(() => cloudSync(), CLOUD_EVERY_MS);
    cloudFirstTimer = setTimeout(() => cloudSync(), 60 * 1000);
    try {
      host = await network.startHost({
        service,
        port: config.port,
        getKey: () => config.accessKey,
        getVersion: () => dataVersion,
        getInfo: () => ({ club: service.settings().club_name, host: require('os').hostname(), hostId: config.hostId }),
        onClientSeen: (c) => telemetry.clientSeen(c), // monitoring only
        getJoinSecret: () => telemetry.joinSecret(),
      });
    } catch (err) {
      logger.error('host', 'could not start LAN server', err);
      host = null;
    }
    startTelemetry('host');
    startCopies();
  } else if (config.mode === 'client') {
    remote = network.createRemote({
      pcId: () => config.pcId,
      appVersion: app.getVersion(),
      owner: INSTANCE_ID,
      host: config.hostAddress,
      port: config.hostPort,
      key: config.accessKey,
      getUser: () => config.operator,
      getToken: () => authToken,
      onChange: notifyChanged,
      onStatus: sendStatus,
      identity: () => ({ hostId: config.hostId || '', hostname: config.hostName || '' }),
      // First good connection: remember who the main computer is (only when nothing is remembered yet).
      onIdentity: (info) => {
        if (typeof info?.club === 'string') hostClubName = info.club.slice(0, 200); // monitoring only
        if (config.hostId || !info?.hostId) return;
        if (config.hostName && info.host && String(info.host).toLowerCase() !== String(config.hostName).toLowerCase()) return;
        config.hostId = info.hostId;
        config.hostName = info.host || config.hostName || '';
        saveConfig();
      },
      // The main computer answers at another address (DHCP after a power cut): follow it, no user action.
      onMoved: ({ host: address, port }) => {
        console.warn(`[network] main computer moved: ${config.hostAddress}:${config.hostPort} -> ${address}:${port}`);
        config.hostAddress = address;
        config.hostPort = port;
        saveConfig();
        toPage('host-moved', { hostAddress: address, hostPort: port });
      },
    });
    startTelemetry('client');
  }
}

// Error reporting for the monitoring server. Nothing here may delay or break the backend: every step is guarded, the
// sender itself starts 10+ seconds later, and with no server address nothing is built at all (telemetry/runtime.js).
function startTelemetry(role) {
  try {
    telemetry.start({
      role,
      // The club database holds the queue on the main computer (unless it is flagged damaged: then not a single extra
      // write goes into it); the other PCs keep a power-safe JSON file.
      makeQueue: () => {
        if (role === 'host' && db && !dbDamaged) return createDbQueue(db);
        fs.mkdirSync(dataDir(), { recursive: true });
        // Rewritten as a whole: small caps, a long debounce (flushed on quit), no .bak copy on every write (still atomic).
        return createFileQueue(path.join(dataDir(), 'telemetry-queue.json'), { debounceMs: 5000, maxRows: 1000, maxBytes: 1024 * 1024, backup: false });
      },
      // The queue of the other kind (a PC that was a host before / the database queue after a switch) is not kept.
      clearOtherQueue: () => {
        if (role === 'host' && db && !dbDamaged) {
          for (const sfx of ['', '.bak', '.tmp']) fs.rmSync(path.join(dataDir(), 'telemetry-queue.json') + sfx, { force: true });
        }
      },
      identityExtra: () => {
        let clubName = hostClubName;
        if (role === 'host') {
          try {
            clubName = service?.settings().club_name || '';
          } catch {}
        }
        return { clubHostId: config.hostId || '', clubName };
      },
      runInfo: () => startInfo,
      onPolicy: (p) => copies?.setPolicy(p), // the server's say on encrypted copies, from the status reply
      statusExtra: () => (role === 'host' ? { dbFile: dbFile(), backups, copies: copies?.status() || (copiesPinned && dbDamaged ? damagedStatus() : null) } : { dataDir: dataDir(), hostReachable: remote ? remote.isOnline() : null, hostAddress: config.hostAddress || null }),
      getJoinSecretFromHost: () => fetchJoinSecret({ host: config.hostAddress, port: config.hostPort, key: config.accessKey }),
    });
  } catch {}
}

// Encrypted copies of the database (main computer). With no master key pinned nothing is built. A failure never
// reaches the app; the first copy comes 30+ s later, and only after the server's policy says enabled.
// Size of the live database (main file + -wal), so a too-big one is refused before any snapshot is made.
function liveSize() {
  let total = 0;
  for (const suffix of ['', '-wal']) {
    try { total += fs.statSync(dbFile() + suffix).size; } catch (err) { if (!suffix) return null; }
  }
  return total;
}

function startCopies() {
  try {
    let master = null;
    try {
      master = copiesConfig.masterPublicRaw();
    } catch (err) {
      logger.error('copies', 'master key not usable', err); // a bad pin: copies stay off
    }
    copiesPinned = !!master;
    if (!master || dbDamaged) return;
    copies = createCopiesWiring({
      master,
      url: telemetryUrl,
      dir: path.join(userDir(), 'copies-tmp'),
      getConfig: () => config,
      saveConfig,
      snapshot: (file) => {
        if (!backups) throw new Error('NO_BACKUPS');
        backups.snapshotQuiet(file, { fsync: false }); // VACUUM INTO, not counted as a local backup; deleted right after
      },
      liveSize,
      isBlocked: () => dbDamaged,
      onError: (err) => logger.error('copies', 'failed', err),
    });
    copies.start();
  } catch {
    copies = null;
  }
}

const copyDiag = () => (copies ? copies.diagnostics() : { copyActive: false, copyLastAt: null, copyError: null });

// ------------------------------------------------------------------ backups (host only)
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

// A manual or before-restore backup (atomic; the cloud copies are made separately, every 30 minutes).
function createBackup(label = 'manual', { prune = true } = {}) {
  if (!db || !backups) throw new Error('Backups are made on the host PC');
  const file = path.join(backupDir(), `fcmanager-${stamp()}-${label}.db`);
  backups.snapshot(file);
  if (prune) backups.prune();
  return file;
}

// ------------------------------------------------------------------ OneDrive copy of backups
// One file, fcmanager-latest.db, is copied into the OneDrive folder on this PC (replacing the previous copy);
// the OneDrive app uploads it to the cloud. Older files the user keeps in that folder are never deleted.
const oneDriveRoot = () => process.env.OneDriveCommercial || process.env.OneDriveConsumer || process.env.OneDrive || '';
const defaultCloudFolder = () => (oneDriveRoot() ? path.join(oneDriveRoot(), 'FC Manager Backups') : '');
const cloudFolder = () => config.cloud?.folder || defaultCloudFolder();
const cloudFile = () => (cloudFolder() ? path.join(cloudFolder(), CLOUD_NAME) : '');

function cloudCopy(file) {
  const c = config.cloud || {};
  if (!c.enabled) return;
  try {
    const folder = cloudFolder();
    if (!folder) throw Object.assign(new Error('NO_ONEDRIVE'), { code: 'NO_ONEDRIVE' });
    fs.mkdirSync(folder, { recursive: true });
    const latest = path.join(folder, CLOUD_NAME);
    copyReplace(file, latest);
    // One dated copy per day, kept for the last 14 days; only files named exactly like it are ever deleted.
    try {
      const daily = path.join(folder, cloudDailyName());
      if (!fs.existsSync(daily)) copyReplace(latest, daily);
      for (const n of cloudDailyToDelete(fs.readdirSync(folder).filter((f) => CLOUD_DAILY_RE.test(f)), CLOUD_DAILY_KEEP)) {
        try {
          fs.unlinkSync(path.join(folder, n));
        } catch {}
      }
    } catch (err) {
      logger.error('backup', 'OneDrive daily copy failed', err);
    }
    config.cloud = { ...c, lastAt: new Date().toISOString(), lastFile: CLOUD_NAME, lastError: null };
    backups?.recordCloud(true); // for the monitoring status
  } catch (err) {
    logger.error('backup', 'OneDrive copy failed', err);
    backups?.recordCloud(false, err);
    config.cloud = { ...c, lastError: err.code === 'NO_ONEDRIVE' ? 'NO_ONEDRIVE' : err.message };
  }
  saveConfig();
}

// Google Drive upload result → monitoring status (never affects the upload).
function recordGdrive(done) {
  try {
    const err = config.gdrive?.lastError;
    if (done) backups?.recordCloud(true);
    else if (err) backups?.recordCloud(false, err);
  } catch {}
}

// Every 30 minutes (and once after start, and when a copy is turned on): the newest daily file goes to OneDrive and
// Google Drive, replacing the previous copy — only when something changed, or the copy is missing / the last try failed.
// only: 'cloud' | 'gdrive' limits it to one target (used when that one is turned on).
function cloudSync({ only = null } = {}) {
  if (!db || !backups || dbDamaged) return;
  try {
    const od = config.cloud?.enabled && only !== 'gdrive';
    const gd = config.gdrive?.enabled && only !== 'cloud';
    if (!od && !gd) {
      if (!config.cloud?.enabled && !config.gdrive?.enabled) backups.clearCloudError(); // no cloud copy wanted: no cloud error to show
      return;
    }
    const changed = backups.takeCloudChange();
    const needOd = od && (changed || !!only || !!config.cloud.lastError || !cloudFile() || !fs.existsSync(cloudFile()));
    const needGd = gd && (changed || !!only || !!config.gdrive.lastError || !config.gdrive.lastAt);
    if (!needOd && !needGd) return;
    const file = backups.latest();
    if (needOd) cloudCopy(file);
    if (needGd) {
      gdrive.upload(file, { name: CLOUD_NAME }).then(recordGdrive);
      // Once a day: also a dated copy (same name → updated, not duplicated, after a restart); then trim to 14 days.
      const today = cloudDailyName();
      if (config.gdrive.lastDailyCloud !== today) {
        gdrive.upload(file, { name: today }).then((done) => {
          recordGdrive(done);
          if (!done) return;
          config.gdrive = { ...config.gdrive, lastDailyCloud: today };
          saveConfig();
          gdrive.pruneDailyCloud(CLOUD_DAILY_KEEP);
        });
      }
    }
  } catch (err) {
    logger.error('backup', 'cloud copy failed', err);
  }
}
// ------------------------------------------------------------------ Google Drive copy of backups
const gdrive = createGDrive({
  getCfg: () => config.gdrive,
  setCfg: (patch) => {
    config.gdrive = { ...(config.gdrive || {}), ...patch };
    saveConfig();
    notifyGdrive();
  },
  // The sign-in token, encrypted with Windows' own protection for this user.
  encrypt: (str) => (safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(str).toString('base64') : 'raw:' + str),
  decrypt: (str) => (str.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(str.slice(4), 'base64')) : str.replace(/^raw:/, '')),
  // Testing (FC_GDRIVE_MOCK): the fake Google answers the sign-in page itself.
  openUrl: (url) => (process.env.FC_GDRIVE_MOCK ? fetch(url).catch(() => {}) : shell.openExternal(url)),
  keep: BACKUPS_KEPT,
  lang: () => config.language,
});
const notifyGdrive = () => {
  toPage('gdrive:changed', gdrive.status());
};

function listBackups() {
  try {
    return fs
      .readdirSync(backupDir())
      .filter((f) => f.endsWith('.db'))
      .map((f) => {
        const st = fs.statSync(path.join(backupDir(), f));
        return { name: f, path: path.join(backupDir(), f), size: st.size, at: st.mtime.toISOString() };
      })
      .sort((a, b) => b.at.localeCompare(a.at));
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ window
function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121417' : '#f5f6f8',
    title: 'FC Manager',
    icon: path.join(__dirname, 'icons', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Keeps timers on time while minimized (edit locks say "still here" every 20 s).
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  // No menu bar at all: Alt must not show Electron's default menu, and its Ctrl+R (reload, loses
  // unsaved forms) and Ctrl+Shift+I (DevTools) shortcuts must not reach club staff.
  win.removeMenu();
  // Running from source: F12 still opens DevTools.
  if (!app.isPackaged) {
    win.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
    });
  }
  // The app always opens maximized. Started by Windows at sign-in: stay in the tray.
  win.once('ready-to-show', () => {
    if (!process.argv.includes('--hidden')) {
      win.maximize();
      win.show();
    }
  });

  // × signs the user out and hides the window to the tray; the app keeps running (other PCs stay
  // connected). Opening it again asks for the sign-in.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    toPage('logout-requested');
    // In case the page could not do it itself: forget that sign-in here too (not a newer one).
    const was = authToken;
    setTimeout(() => {
      if (!was || authToken !== was) return;
      authToken = null;
      delete config.authToken;
      saveConfig();
      toPage('logout-requested');
    }, 3000);
    if (!config.trayHintSignOut && tray) {
      tray.displayBalloon({
        title: 'FC Manager',
        content: config.language === 'hy'
          ? 'Դուք դուրս եկաք համակարգից։ Ծրագիրը շարունակում է աշխատել․ բացելու կամ փակելու համար օգտագործեք ժամացույցի մոտի նշանը։'
          : 'You are signed out. FC Manager keeps running — use the icon near the clock to open or quit it.',
        iconType: 'info',
      });
      config.trayHintSignOut = true;
      saveConfig();
    }
  });
  // Windows shutting down or signing out: quit without asking.
  win.on('session-end', () => {
    quitting = true;
    cleanShutdown();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
}

// The link to the main computer (client only): what the "can't reach" screen shows.
function netStatus() {
  if (config.mode !== 'client' || !remote) return { mode: config.mode, online: true };
  return { mode: 'client', ...remote.status() };
}

function appState() {
  return {
    config,
    version: app.getVersion(),
    online: remote ? remote.isOnline() : true,
    lastStop,
    configRecovered,
    host:
      config.mode === 'host'
        ? {
            running: !!host,
            port: config.port,
            accessKey: config.accessKey,
            addresses: network.localAddresses().map((a) => a.address),
            dbPath: dbFile(),
            backupDir: backupDir(),
            cloud: { ...config.cloud, folder: cloudFolder(), oneDrive: !!oneDriveRoot() },
            gdrive: gdrive.status(),
          }
        : null,
  };
}

// Reads a transfer zip back: transfer.json with each document's bytes put back in as base64.
function readTransfer(file) {
  const zip = new PizZip(fs.readFileSync(file));
  const json = zip.file('transfer.json');
  if (!json) throw new Error('not an FC Manager transfer file');
  const data = JSON.parse(json.asText());
  for (const st of data.students || [])
    for (const f of st.files || []) {
      if (!f.path) continue;
      const entry = zip.file(f.path);
      f.data = entry ? entry.asNodeBuffer().toString('base64') : null;
      delete f.path;
    }
  return data;
}

// Loaded from a temporary file, not a data: URL — Chromium refuses data: URLs over 2 MB, and a big page
// («Տպել բոլորը»: dozens of groups, each page with the club logo) is larger than that.
async function renderHtmlWindow(html) {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  const dir = path.join(app.getPath('temp'), 'FC Manager');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`);
  fs.writeFileSync(file, html, 'utf8');
  try {
    await w.loadFile(file);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
  return w;
}

// The thermal receipt as a pure black-and-white picture (no grey: thermal heads print grey as faint dots).
// Drawn as wide as `px` (default 2× ≈ the 203 dpi of the printer head). Returns the PNG and the 1-bit pixels.
async function receiptImage(html, widthMm, px) {
  const cssWidth = Math.ceil(((widthMm - 8) * 96) / 25.4);
  const width = px || cssWidth * 2;
  const zoom = width / cssWidth;
  const w = new BrowserWindow({ show: false, useContentSize: true, width, height: 400, webPreferences: { sandbox: true, zoomFactor: zoom, offscreen: true } });
  try {
    // Offscreen: painted although never shown, and not limited to the screen height.
    await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    await w.webContents.insertCSS('html { overflow: hidden !important; } ::-webkit-scrollbar { display: none; }');
    w.webContents.setZoomFactor(zoom);
    const h = await w.webContents.executeJavaScript(
      `document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).then(() => Math.ceil(document.documentElement.scrollHeight))`
    );
    const height = Math.ceil(h * zoom);
    w.setContentSize(width, height);
    await w.webContents.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))))');
    let img = await w.webContents.capturePage({ x: 0, y: 0, width, height });
    if (!img.getSize().width) throw new Error('THERMAL_RENDER');
    if (img.getSize().width !== width) img = img.resize({ width, quality: 'best' }); // display scaling
    const size = img.getSize();
    const bmp = img.toBitmap(); // BGRA
    const bits = new Uint8Array(size.width * size.height);
    for (let i = 0, k = 0; i < bmp.length; i += 4, k++) {
      const black = 0.114 * bmp[i] + 0.587 * bmp[i + 1] + 0.299 * bmp[i + 2] < 170;
      bits[k] = black ? 1 : 0;
      bmp[i] = bmp[i + 1] = bmp[i + 2] = black ? 0 : 255;
      bmp[i + 3] = 255;
    }
    return { png: nativeImage.createFromBitmap(bmp, size).toPNG(), width: size.width, height: size.height, bits };
  } finally {
    w.destroy();
  }
}

// ------------------------------------------------------------------ IPC
function registerIpc() {
  // ---------------------------------------------------------------- what the signed-in user may do here
  // This computer's own actions (printing, Excel, ՀԴՄ, backups…) need the same ticks as on screen
  // (Settings → Users), checked with the user's permissions from the main computer. Printing and Excel calls
  // name their tick (e.g. { perm: 'schedule.print' }); a call without one is for admins only.
  let access = { token: undefined, at: 0, value: null };
  const currentAccess = async () => {
    if (access.token === authToken && Date.now() - access.at < 10000) return access.value;
    let value = null;
    try {
      const r =
        config.mode === 'host' && service
          ? service.call('auth.status', {}, { token: authToken })
          : config.mode === 'client' && remote
            ? await remote.call('auth.status', {})
            : null;
      if (r?.ok) value = r.result;
    } catch {
      value = null;
    }
    access = { token: authToken, at: Date.now(), value };
    return value;
  };
  // offline: allowed when the permissions can't be read (no data yet, or the main computer is off) — only for
  // setting up this computer's connection.
  const allowed = async (perms, { offline = false } = {}) => {
    const st = await currentAccess();
    if (!st) return offline;
    if (!st.required) return true;
    const u = st.user;
    if (!u) return false;
    return !!u.is_admin || [].concat(perms).some((p) => (u.perms || []).includes(p));
  };
  // open: a document opened in its program (Word, a PDF viewer…) — it can be printed from there too.
  const OUTPUT = {
    excel: /^[a-z]+\.(excel|logExcel)$/,
    print: /^([a-z]+\.print|attendance\.printAll|payments\.receipt)$/,
    open: /^([a-z]+\.print|payments\.receipt|students\.view|payments\.view|students\.absence)$/,
  };
  const allowedOut = (perm, kind) => allowed(perm && OUTPUT[kind].test(perm) ? [perm] : []);
  const backups = () => allowed('settings.backups');
  const GATES = {
    'app:setup': () => allowed('settings.network', { offline: true }),
    'app:resetMode': () => allowed('settings.network', { offline: true }),
    'app:updateLocal': (patch) => (patch && (patch.hdm || patch.thermal) ? allowed('settings.hdm') : true),
    'host:newKey': () => allowed('settings.network'),
    'diagnostics:set': () => allowed('settings.network'),
    // A client must be able to diagnose a main computer that is off (permissions can't be read then).
    'net:firewallCheck': () => allowed('settings.network', { offline: config.mode === 'client' }),
    'net:firewallFix': () => allowed('settings.network'),
    'hdm:print': (r) => allowed(r?.practice ? ['settings.hdm'] : ['payments.take', 'payments.hdm']),
    'hdm:test': () => allowed('settings.hdm'),
    'hdm:action': (req) =>
      allowed(req?.kind === 'return' ? ['payments.hdmReturn'] : req?.kind === 'lastCopy' ? ['payments.take', 'payments.hdm', 'settings.hdm'] : ['settings.hdm']),
    'backup:create': backups,
    'backup:list': backups,
    'backup:cloudSet': backups,
    'backup:cloudPick': backups,
    'backup:cloudOpen': backups,
    'backup:openFolder': backups,
    'gdrive:set': backups,
    'gdrive:connect': backups,
    'gdrive:disconnect': backups,
    'gdrive:uploadNow': backups,
    'gdrive:list': backups,
    'backup:restore': () => allowed('settings.restore'),
    'gdrive:restore': () => allowed('settings.restore'),
    'notify:set': () => allowed('settings.notify'),
    'notify:testEmail': () => allowed('settings.notify'),
    'notify:testTelegram': () => allowed('settings.notify'),
    'notify:findChats': () => allowed('settings.notify'),
    'notify:run': () => allowed('settings.notify'),
    'import:read': () => allowed('students.import'),
    'transfer:save': () => allowed('settings.data'),
    'xlsx:save': (r) => allowedOut(r?.perm, 'excel'),
    'file:save': (o) => allowedOut(o?.perm, 'excel'),
    print: (o) => allowedOut(o?.perm, 'print'),
    'pdf:export': (o) => allowedOut(o?.perm, 'print'),
    'file:print': (o) => allowedOut(o?.perm, 'print'),
    'file:printDialog': (o) => allowedOut(o?.perm, 'print'),
    'file:saveBinary': (o) => allowedOut(o?.perm, 'print'),
    'file:openTemp': (o) => allowedOut(o?.perm, 'open'),
    'notify:get': () => allowed('settings.notify'), // holds the Telegram token
    'thermal:print': () => allowed(['payments.take', 'payments.receipt', 'settings.hdm']),
  };
  const DENIED = { 'backup:list': [] };
  // This computer's settings as the screens get them: without the secrets the signed-in user has no tick for
  // (or anyone, signed out). Never: the sign-in token, e-mail / Telegram (their own tab reads them with
  // «settings.notify»), Google Drive's keys. ՀԴՄ passwords: «settings.hdm». The network access code: «settings.network».
  const forScreens = async (s) => {
    const st = await currentAccess();
    // Permissions unknown (main computer not reachable, or not set up): no secrets.
    const may = (p) => !!st && (!st.required || (!!st.user && (st.user.is_admin || (st.user.perms || []).includes(p))));
    const { authToken: _t, notify: _n, gdrive: _g, telemetry: _m, copies: _c, ...cfg } = s.config || {};
    if (!may('settings.hdm') && cfg.hdm) {
      const { hdmPassword: _h, password: _p, ...hdmRest } = cfg.hdm;
      cfg.hdm = hdmRest;
    }
    const net = may('settings.network');
    if (!net) delete cfg.accessKey;
    return { ...s, config: cfg, host: s.host ? { ...s.host, ...(net ? {} : { accessKey: undefined }) } : s.host };
  };
  const isState = (r) => r && typeof r === 'object' && r.config && 'version' in r;
  const handle = (channel, fn) =>
    ipcMain.handle(channel, async (e, ...args) => {
      const gate = GATES[channel];
      if (gate && !(await gate(...args))) return channel in DENIED ? DENIED[channel] : { ok: false, error: 'FORBIDDEN' };
      const r = await fn(e, ...args);
      if (isState(r)) return forScreens(r);
      if (r && isState(r.result)) return { ...r, result: await forScreens(r.result) };
      return r;
    });

  handle('auth:setToken', (_e, token, remember) => {
    authToken = token || null;
    access.at = 0;
    if (remember && token) config.authToken = token;
    else delete config.authToken;
    saveConfig();
    return true;
  });

  // ---------------------------------------------------------------- email / Telegram (host PC)
  const notifyState = () => ({ isHost: config.mode === 'host', config: notifyCfg(), defaults: DEFAULT_TEMPLATES });
  handle('notify:get', () => notifyState());
  handle('notify:set', (_e, patch) => {
    if (config.mode !== 'host') return notifyState();
    const before = notifyCfg();
    // The scheduler's progress (state) belongs to the worker: a stale copy from the card must not overwrite it.
    const { state: _ignored, ...settingsPatch } = patch || {};
    const next = notify.merge(before, settingsPatch);
    // Switching on monthly summaries / automatic reminders starts with next month, not right away.
    const month = new Date().toISOString().slice(0, 7);
    if (next.monthly.enabled && !before.monthly.enabled) next.state = { ...next.state, monthly: month };
    if (next.reminders.auto && !before.reminders.auto) next.state = { ...next.state, reminders: month };
    // Same for the parents' day-16 reminder: it starts with the next 16th, so old debts don't flood parents.
    if (next.parentBot.reminder16 && !before.parentBot.reminder16) next.state = { ...next.state, parentReminderFrom: notify.reminderFrom(new Date()) };
    if (patch?.telegram?.chats) next.telegram.chats = patch.telegram.chats; // lists are replaced, not merged
    // One token = one reader: the staff bot's token would make the two bots fight over getUpdates.
    const pbToken = String(next.parentBot.token || '').trim();
    if (pbToken && pbToken === String(next.telegram.token || '').trim()) return { ...notifyState(), error: 'SAME_TOKEN' };
    config.notify = next;
    saveConfig();
    if (before.parentBot.enabled !== next.parentBot.enabled || before.parentBot.token !== next.parentBot.token) restartParentBot();
    return notifyState();
  });
  const attempt = async (fn) => {
    try {
      return { ok: true, result: await fn() };
    } catch (err) {
      return { ok: false, error: 'SEND_FAILED', detail: err.message };
    }
  };
  handle('notify:testEmail', (_e, to) =>
    attempt(() =>
      notify.sendEmail(notifyCfg(), {
        to,
        subject: 'FC Manager — test',
        text: 'This is a test message from FC Manager. Email sending works.\n\nՍա FC Manager-ի փորձնական նամակն է։ Էլ. փոստով ուղարկումն աշխատում է։',
      })
    )
  );
  handle('notify:testTelegram', () =>
    attempt(async () => {
      const cfg = notifyCfg();
      const chats = (cfg.telegram.chats || []).filter((c) => c.on !== false);
      if (!chats.length) throw new Error('No chats selected');
      for (const c of chats) await notify.sendTelegram(cfg, { chatId: c.id, text: '✅ FC Manager: Telegram ծանուցումներն աշխատում են։' });
      return chats.length;
    })
  );
  handle('notify:parentBotStatus', () => (parentBotPoller ? parentBotPoller.status() : { state: 'off' }));
  handle('notify:parentBotCheck', async () => {
    const r = await attempt(() => checkParentBot(fetch, notifyCfg().parentBot?.token));
    if (!r.ok) return { ok: false, reason: 'failed', error: r.detail };
    // The token works again (fixed, or the other reader is gone): start the reader that gave up.
    const st = parentBotPoller?.status().state;
    if (r.result.ok && (st === 'conflict' || st === 'badToken')) restartParentBot();
    return r.result; // { ok: false, reason: 'badToken' | 'offline' | 'failed', error } tells the card what to say
  });
  handle('notify:findChats', () => attempt(() => notify.findChats(notifyCfg())));
  handle('notify:run', (_e, kind) =>
    attempt(() => {
      if (!service) throw new Error('Only on the main computer');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const n =
        kind === 'monthly'
          ? service.outbox.summary('monthly', `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`)
          : service.outbox.summary('daily', today);
      notifier?.sendNow();
      dataVersion++;
      notifyChanged();
      return n;
    })
  );

  handle('update:status', () => updater.getStatus());
  handle('update:check', () => updater.check());
  handle('update:install', () => {
    quitting = true;
    updater.install();
  });

  // The user confirmed "Quit" in the app's own window.
  handle('app:confirmClose', () => {
    quitting = true;
    app.quit();
  });
  handle('rpc', async (_e, method, params) => {
    if (/^(users|roles)\./.test(method)) access.at = 0; // someone's permissions may change
    if (config.mode === 'host' && service) return service.call(method, params, { user: config.operator || 'host', pc: config.operator || 'host', owner: INSTANCE_ID, token: authToken });
    if (config.mode === 'client' && remote) return remote.call(method, params);
    return { ok: false, error: 'NOT_CONFIGURED' };
  });

  handle('app:state', () => appState());
  // This PC stops being the main computer: its code file is kept as host-key.retired.json (config.json no longer says «host»).
  function retireHostKey() {
    try {
      configStore().retireKey();
    } catch (err) {
      logger.error('config', 'retiring the host key failed', err);
    }
  }
  handle('app:dismissStop', () => {
    lastStop = null; // only hides the notice; dbDamaged stays until a restore
    return { ok: true };
  });

  // A restore stops the database, waits, then swaps the files: nothing may reopen or switch it in between.
  let restoring = false;

  handle('app:setup', async (_e, opts) => {
    if (restoring) return { ok: false, error: 'RESTORING' };
    if (opts.mode === 'host') {
      // Back to being the main computer: the retired code file (host-key.retired.json) becomes host-key.json again.
      try {
        configStore().restoreRetiredKey();
      } catch (err) {
        logger.error('config', 'restoring the retired host key failed', err);
      }
      config.mode = 'host';
      config.port = Number(opts.port) || DEFAULT_PORT;
      // Keep the code the other PCs already know, if this PC still has it.
      if (!config.accessKey || config.hostAddress) {
        config.accessKey = configStore().readKey() || newAccessKey();
        if (config.hostAddress) config.hostId = configStore().readHostId() || ''; // not the id of the former main computer
      }
      config.hostAddress = '';
    } else if (opts.mode === 'client') {
      const test = await network.testHost({ host: opts.hostAddress, port: opts.hostPort, key: opts.accessKey });
      if (!test.ok) return test;
      if (config.mode === 'host') retireHostKey();
      config.mode = 'client';
      config.hostAddress = opts.hostAddress;
      config.hostPort = Number(opts.hostPort) || DEFAULT_PORT;
      config.hostId = test.result?.hostId || ''; // who the main computer is (see network.relocate)
      config.hostName = test.result?.host || '';
      config.accessKey = String(opts.accessKey || '').trim().toUpperCase();
    }
    if (opts.operator !== undefined) config.operator = opts.operator;
    if (opts.language) config.language = opts.language;
    saveConfig();
    await startBackend();
    return { ok: true, result: appState() };
  });

  handle('app:resetMode', async () => {
    if (restoring) return appState(); // nothing changes while a restore swaps the database
    stopBackend();
    if (config.mode === 'host') retireHostKey();
    config.mode = null;
    authToken = null;
    delete config.authToken;
    saveConfig();
    return appState();
  });

  handle('app:updateLocal', (_e, patch) => {
    for (const k of ['language', 'theme', 'operator', 'autoStart']) if (patch[k] !== undefined) config[k] = patch[k];
    if (patch.autoStart !== undefined) applyAutoStart();
    if (patch.language !== undefined && tray) {
      tray.destroy();
      createTray();
    }
    if (patch.hdm) config.hdm = { ...hdm.DEFAULTS, ...config.hdm, ...patch.hdm };
    if (patch.thermal) config.thermal = { ...(config.thermal || {}), ...patch.thermal };
    saveConfig();
    return appState();
  });

  // Diagnostics (Settings): on/off and the state of the reporting. Reports about the page's own errors arrive as «telemetry:uiError».
  handle('diagnostics:get', () => ({ ...telemetry.diagnosticsGet(), ...copyDiag() }));
  handle('diagnostics:set', async (_e, opts) => {
    // Diagnostics off = no copies either, right now (aborts an upload in flight); the next status reply re-enables them
    if (!(opts && opts.enabled)) copies?.setPolicy({ enabled: false });
    return { ...(await telemetry.diagnosticsSet(opts)), ...copyDiag() };
  });
  ipcMain.on('telemetry:uiError', (_e, p) => telemetry.uiError(p));

  handle('host:newKey', () => {
    config.accessKey = newAccessKey();
    // The code file first: a power cut between the two writes must keep the new code (the one the host-key file wins on load).
    configStore().saveKey(config.accessKey, config.hostId);
    saveConfig();
    keepAccessKey();
    return appState();
  });

  handle('hdm:print', (_e, receipt) =>
    hdm.printReceipt({ ...hdm.DEFAULTS, ...config.hdm }, receipt, () => {
      config.hdm = { ...hdm.DEFAULTS, ...config.hdm, testCounter: (config.hdm?.testCounter || 0) + 1 };
      saveConfig();
      return config.hdm.testCounter;
    })
  );
  handle('hdm:test', (_e, settings) => hdm.testConnection({ ...hdm.DEFAULTS, ...config.hdm, ...(settings || {}) }));
  handle('hdm:action', (_e, req) => hdm.action({ ...hdm.DEFAULTS, ...config.hdm }, req || {}));

  handle('net:discover', () => network.discoverHosts());
  handle('net:test', (_e, o) => network.testHost({ host: o.hostAddress, port: o.hostPort, key: o.accessKey }));
  // Client: how the link to the main computer stands (the "can't reach" screen), and a "try now" that also searches.
  handle('net:status', () => ({ ok: true, result: netStatus() }));
  handle('net:retry', async () => {
    await remote?.retryNow();
    return { ok: true, result: netStatus() };
  });
  // Settings → network: is the firewall letting the other PCs in (host), or can this PC reach the main one (client)?
  handle('net:firewallCheck', async () => {
    if (config.mode === 'host') {
      const self = await firewall.check({ exe: process.execPath, tcpPort: config.port, udpPort: network.DISCOVERY_PORT, addresses: network.localAddresses().map((a) => a.address), hostRunning: !!host });
      return { ok: true, result: { mode: 'host', ...self } };
    }
    if (config.mode === 'client') return { ok: true, result: { mode: 'client', ...(await network.checkReach({ host: config.hostAddress, port: config.hostPort, key: config.accessKey, hostId: config.hostId })) } };
    return { ok: false, error: 'NOT_CONFIGURED' };
  });
  handle('net:firewallFix', async () => {
    if (config.mode !== 'host') return { ok: false, error: 'HOST_ONLY' };
    return firewall.fix({ exe: process.execPath, tcpPort: config.port, udpPort: network.DISCOVERY_PORT });
  });

  handle('backup:create', () => {
    try {
      return { ok: true, result: createBackup('manual') };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  handle('backup:list', () => listBackups());
  handle('backup:cloudSet', (_e, patch) => {
    const was = !!config.cloud?.enabled;
    config.cloud = { ...config.cloud, ...patch };
    saveConfig();
    // Turning it on: send the latest copy right away.
    if (!was && config.cloud.enabled && db) cloudSync({ only: 'cloud' });
    return appState();
  });
  handle('backup:cloudPick', async () => {
    const r = await dialog.showOpenDialog(win, { defaultPath: cloudFolder() || undefined, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0] || null;
  });
  handle('backup:cloudOpen', () => {
    const folder = cloudFolder();
    if (!folder) return;
    fs.mkdirSync(folder, { recursive: true });
    shell.openPath(folder);
  });
  handle('backup:openFolder', () => {
    fs.mkdirSync(backupDir(), { recursive: true });
    shell.openPath(backupDir());
  });
  handle('backup:restore', async () => {
    if (config.mode !== 'host') return { ok: false, error: 'HOST_ONLY' };
    const pick = await dialog.showOpenDialog(win, {
      defaultPath: backupDir(),
      filters: [{ name: 'FC Manager backup', extensions: ['db'] }],
      properties: ['openFile'],
    });
    if (pick.canceled || !pick.filePaths[0]) return { ok: false, error: 'CANCELLED' };
    return restoreFrom(pick.filePaths[0]);
  });
  async function restoreFrom(source) {
    if (restoring) return { ok: false, error: 'RESTORING' };
    restoring = true;
    const dir = backupDir();
    let held = null; // the chosen file, copied aside first when it lives in the backup folder
    let result = { ok: true };
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (path.resolve(path.dirname(source)).toLowerCase() === path.resolve(dir).toLowerCase()) {
        held = path.join(dir, `restore-${stamp()}.tmp`);
        copyReplace(source, held);
        source = held;
      }
      // Safety copy of what is live now: a proper snapshot (no pruning here), or a raw copy of the files when that is not possible.
      let raw = false;
      try {
        createBackup('before-restore', { prune: false });
      } catch (err) {
        logger.error('restore', 'snapshot before restore failed, copying the live files', err);
        raw = true;
      }
      try {
        stopBackend();
        // No copy may be in flight (or leave a snapshot of the old database) while the files are swapped.
        await copiesStopping;
        try {
          fs.rmSync(path.join(userDir(), 'copies-tmp'), { recursive: true, force: true });
        } catch (err) {
          logger.error('restore', 'copies-tmp not cleared', err); // never fails a restore
        }
        if (raw) {
          const base = path.join(dir, `fcmanager-${stamp()}-before-restore.db`);
          for (const suffix of ['', '-wal']) {
            try {
              if (fs.existsSync(dbFile() + suffix)) copyReplace(dbFile() + suffix, base + suffix);
            } catch (err) {
              logger.error('restore', 'raw copy failed', err);
            }
          }
        }
        for (const suffix of ['-wal', '-shm']) fs.rmSync(dbFile() + suffix, { force: true });
        copyReplace(source, dbFile());
        // A backup is back: the notice about the power cut is done, and the database is checked once more on start.
        dbDamaged = false;
        verifyNext = true;
        lastStop = null;
      } catch (err) {
        logger.error('restore', 'failed', err);
        result = { ok: false, error: err.message };
      } finally {
        try {
          await startBackend();
        } catch (err) {
          logger.error('restore', 'could not start again', err);
          if (result.ok) result = { ok: false, error: err.message };
        }
      }
      if (result.ok) {
        dataVersion++;
        notifyChanged();
      }
    } catch (err) {
      result = { ok: false, error: err.message };
    } finally {
      restoring = false;
      if (held) fs.rmSync(held, { force: true });
    }
    return result;
  }

  // Google Drive (main computer only).
  const gdriveCall = async (fn) => {
    if (config.mode !== 'host') return { ok: false, error: 'HOST_ONLY' };
    try {
      return { ok: true, result: await fn() };
    } catch (err) {
      return { ok: false, error: err.code || 'GDRIVE_API', detail: err.message };
    }
  };
  handle('gdrive:status', () => gdrive.status());
  handle('gdrive:set', (_e, patch) =>
    gdriveCall(async () => {
      const keys = ['clientId', 'clientSecret', 'enabled'];
      const next = Object.fromEntries(Object.entries(patch || {}).filter(([k]) => keys.includes(k)));
      if ('clientId' in next) next.clientId = String(next.clientId || '').trim();
      if ('clientSecret' in next) next.clientSecret = String(next.clientSecret || '').trim();
      const was = !!config.gdrive?.enabled;
      config.gdrive = { ...(config.gdrive || {}), ...next };
      saveConfig();
      // Turning it on: send the latest copy right away.
      if (!was && config.gdrive.enabled && db) cloudSync({ only: 'gdrive' });
      notifyGdrive();
      return gdrive.status();
    })
  );
  handle('gdrive:connect', () => gdriveCall(() => gdrive.connect()));
  handle('gdrive:disconnect', () => gdriveCall(() => gdrive.disconnect().then(() => gdrive.status())));
  // A fresh backup, sent now (also when automatic sending is off).
  handle('gdrive:uploadNow', () =>
    gdriveCall(async () => {
      const file = createBackup('manual');
      recordGdrive(await gdrive.upload(file, { force: true }));
      if (config.gdrive?.lastError) throw Object.assign(new Error(config.gdrive.lastError), { code: /^GDRIVE_/.test(config.gdrive.lastError) ? config.gdrive.lastError : 'GDRIVE_API' });
      return gdrive.status();
    })
  );
  handle('gdrive:list', () => gdriveCall(() => gdrive.list()));
  // Puts a backup from Drive back: downloaded next to the local backups, then restored like one of them.
  handle('gdrive:restore', (_e, { id, name }) =>
    gdriveCall(async () => {
      if (!/^fcmanager-[\w.-]+\.db$/.test(String(name))) throw Object.assign(new Error('bad name'), { code: 'GDRIVE_API' });
      fs.mkdirSync(backupDir(), { recursive: true });
      const file = await gdrive.download(id, path.join(backupDir(), `drive-${name}`));
      const r = await restoreFrom(file);
      if (!r.ok) throw Object.assign(new Error(r.error), { code: r.error });
      return true;
    })
  );

  handle('file:save', async (_e, { defaultName, content, filters }) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters });
    if (r.canceled || !r.filePath) return { ok: false, error: 'CANCELLED' };
    fs.writeFileSync(r.filePath, content, 'utf8');
    return { ok: true, result: r.filePath };
  });

  // Saves a file the renderer already has as base64 (e.g. a filled Word contract) and opens it.
  handle('file:saveBinary', async (_e, { defaultName, data, filters }) => {
    const r = process.env.FC_EXPORT_DIR
      ? { filePath: path.join(process.env.FC_EXPORT_DIR, defaultName) }
      : await dialog.showSaveDialog(win, { defaultPath: defaultName, filters });
    if (r.canceled || !r.filePath) return { ok: false, error: 'CANCELLED' };
    try {
      fs.writeFileSync(r.filePath, Buffer.from(data, 'base64'));
    } catch (err) {
      return { ok: false, error: 'FILE_LOCKED', detail: err.message };
    }
    if (!process.env.FC_EXPORT_DIR) shell.openPath(r.filePath);
    return { ok: true, result: r.filePath };
  });

  // Opens a stored document (e.g. a student's medical certificate) with its usual program.
  handle('file:openTemp', async (_e, { name, data }) => {
    try {
      const dir = path.join(app.getPath('temp'), 'FC Manager');
      fs.mkdirSync(dir, { recursive: true });
      const safe = String(name || 'document').replace(/[\\/:*?"<>|]+/g, '_').slice(-120);
      const file = path.join(dir, `${Date.now()}-${safe}`);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      // Testing: the document is kept in that folder instead of being opened.
      if (process.env.FC_EXPORT_DIR) {
        fs.copyFileSync(file, path.join(process.env.FC_EXPORT_DIR, `opened-${safe}`));
        return { ok: true };
      }
      const err = await shell.openPath(file);
      return err ? { ok: false, error: 'OPEN_FAILED', detail: err } : { ok: true };
    } catch (err) {
      return { ok: false, error: 'OPEN_FAILED', detail: err.message };
    }
  });

  // Prints a stored document (e.g. an absence application) on the default printer with its usual program.
  handle('file:print', async (_e, { name, data }) => {
    try {
      const dir = path.join(app.getPath('temp'), 'FC Manager');
      fs.mkdirSync(dir, { recursive: true });
      const safe = String(name || 'document').replace(/[\\/:*?"<>|]+/g, '_').slice(-120);
      const file = path.join(dir, `${Date.now()}-${safe}`);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      // Testing (FC_EXPORT_DIR): keep the file there instead of sending it to the printer.
      if (process.env.FC_EXPORT_DIR) {
        fs.copyFileSync(file, path.join(process.env.FC_EXPORT_DIR, `print-file-${safe}`));
        return { ok: true };
      }
      await new Promise((resolve, reject) =>
        require('child_process').execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${file.replace(/'/g, "''")}' -Verb Print`],
          { windowsHide: true, timeout: 30000 },
          (err) => (err ? reject(err) : resolve())
        )
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, error: 'PRINT_FAILED', detail: err.message };
    }
  });

  // A Word file with Word's own print screen (preview, printer, copies) instead of printing straight away.
  // Without Word, the file just opens in its usual program.
  handle('file:printDialog', async (_e, { name, data }) => {
    const dir = path.join(app.getPath('temp'), 'FC Manager');
    fs.mkdirSync(dir, { recursive: true });
    const safe = String(name || 'document.docx').replace(/[\\/:*?"<>|]+/g, '_').slice(-120);
    const file = path.join(dir, `${Date.now()}-${safe}`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    if (process.env.FC_EXPORT_DIR) {
      fs.copyFileSync(file, path.join(process.env.FC_EXPORT_DIR, `print-dialog-${safe}`));
      return { ok: true, via: 'test' };
    }
    const { execFile, spawn } = require('child_process');
    const hasWord = await new Promise((resolve) =>
      execFile('reg.exe', ['query', 'HKCR\\Word.Application\\CurVer'], { windowsHide: true, timeout: 10000 }, (err) => resolve(!err))
    );
    if (!hasWord) {
      const err = await shell.openPath(file); // no Word: its usual program (print from there)
      return err ? { ok: false, error: 'PRINT_FAILED', detail: err } : { ok: true, via: 'open' };
    }
    // Word's full Print screen (File → Print): printer, pages, copies and «Print on Both Sides» (the old Print window
    // has no two-sided choice). The contract stays open in Word (read-only) — closed with Word like any document.
    // If that screen can't be shown (an old Word), the old Print window, and the file is closed after it as before.
    // The app doesn't wait for Word.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$w = New-Object -ComObject Word.Application',
      '$w.Visible = $true',
      '$d = $w.Documents.Open($env:FC_DOC, $false, $true)',
      '$w.Options.PrintBackground = $false',
      '$w.Activate()',
      // Windows keeps a program started in the background behind FC Manager: a tap of Alt lets Word come forward.
      "try { Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class FcFg { [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport(\"user32.dll\")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e); }'; $h = [IntPtr]$w.ActiveWindow.Hwnd; [FcFg]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [void][FcFg]::ShowWindow($h, 3); [void][FcFg]::SetForegroundWindow($h); [FcFg]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero) } catch { }",
      "try { $w.CommandBars.ExecuteMso('PrintPreviewAndPrint') } catch { try { [void]$w.Dialogs.Item(88).Show() } finally { $d.Close(0); if ($w.Documents.Count -eq 0) { $w.Quit() } } }",
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, FC_DOC: file },
      windowsHide: true,
      stdio: 'ignore', // not awaited: the app goes on while Word's Print window is open
    });
    child.on('error', () => {});
    child.unref();
    return { ok: true, via: 'word' };
  });

  // Import from another program: pick one or more Excel/CSV files (e.g. one per team) and read them as rows of text.
  handle('import:read', async () => {
    // FC_IMPORT_FILE (testing, several separated by "|"): read without the file dialog.
    let paths = process.env.FC_IMPORT_FILE ? process.env.FC_IMPORT_FILE.split('|') : null;
    if (!paths) {
      const r = await dialog.showOpenDialog(win, {
        filters: [{ name: 'Excel / CSV / FC Manager', extensions: ['xlsx', 'csv', 'txt', 'zip'] }],
        properties: ['openFile', 'multiSelections'],
      });
      if (r.canceled || !r.filePaths.length) return { ok: false, error: 'CANCELLED' };
      paths = r.filePaths;
    }
    // Excel's lock files ("~$2012-1.xlsx") are skipped.
    paths = paths.filter((p) => !path.basename(p).startsWith('~$'));
    try {
      // A full transfer from another FC Manager (zip): its data instead of a table.
      const zipPath = paths.find((p) => /\.zip$/i.test(p));
      if (zipPath) return { ok: true, result: { transfer: readTransfer(zipPath), fileName: path.basename(zipPath) } };
      const files = [];
      for (const p of paths) files.push(await importer.readTable(p));
      return { ok: true, result: { files } };
    } catch (err) {
      return { ok: false, error: 'IMPORT_READ_FAILED', detail: err.message };
    }
  });

  // «Արտահանել տեղափոխման համար»: a zip with transfer.json (all the data), the uploaded documents in files/,
  // and students.xlsx (the same students as a readable table, also importable on its own).
  handle('transfer:save', async (_e, { defaultName, data, xlsx }) => {
    const r = process.env.FC_EXPORT_DIR
      ? { filePath: path.join(process.env.FC_EXPORT_DIR, defaultName) }
      : await dialog.showSaveDialog(win, { defaultPath: defaultName, filters: [{ name: 'FC Manager', extensions: ['zip'] }] });
    if (r.canceled || !r.filePath) return { ok: false, error: 'CANCELLED' };
    try {
      const zip = new PizZip();
      let n = 0;
      const out = {
        ...data,
        students: (data.students || []).map((st) => ({
          ...st,
          files: (st.files || []).map((f) => {
            if (!f.data) return f;
            const name = `files/${++n}-${String(f.file_name || 'file').replace(/[^\w.-]+/g, '_').slice(-60)}`;
            zip.file(name, Buffer.from(f.data, 'base64'));
            const { data: _d, ...rest } = f;
            return { ...rest, path: name };
          }),
        })),
      };
      zip.file('transfer.json', JSON.stringify(out));
      if (xlsx) zip.file('students.xlsx', Buffer.from(await buildStudentsTransfer(xlsx)));
      fs.writeFileSync(r.filePath, zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }));
    } catch (err) {
      return { ok: false, error: 'FILE_LOCKED', detail: err.message };
    }
    if (!process.env.FC_EXPORT_DIR) shell.showItemInFolder(r.filePath);
    return { ok: true, result: r.filePath };
  });

  handle('xlsx:save', async (_e, report) => {
    // FC_EXPORT_DIR (testing) saves straight into that folder without asking.
    const r = process.env.FC_EXPORT_DIR
      ? { filePath: path.join(process.env.FC_EXPORT_DIR, report.defaultName) }
      : await dialog.showSaveDialog(win, { defaultPath: report.defaultName, filters: [{ name: 'Excel', extensions: ['xlsx'] }] });
    if (r.canceled || !r.filePath) return { ok: false, error: 'CANCELLED' };
    try {
      const build = { form: buildForm, schedule: buildSchedule, students: buildStudentsTransfer, groups: buildGroups, table: buildTable, salesAnalysis: buildSalesAnalysis, workbook: buildWorkbook }[report.kind] || buildReport;
      fs.writeFileSync(r.filePath, Buffer.from(await build(report)));
    } catch (err) {
      // Most often the file is open in Excel and locked.
      return { ok: false, error: 'FILE_LOCKED', detail: err.message };
    }
    if (!process.env.FC_EXPORT_DIR) shell.openPath(r.filePath);
    return { ok: true, result: r.filePath };
  });

  handle('pdf:export', async (_e, { html, defaultName }) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (r.canceled || !r.filePath) return { ok: false, error: 'CANCELLED' };
    const w = await renderHtmlWindow(html);
    try {
      const pdf = await w.webContents.printToPDF({ pageSize: 'A4', printBackground: true });
      fs.writeFileSync(r.filePath, pdf);
      shell.openPath(r.filePath);
      return { ok: true, result: r.filePath };
    } finally {
      w.destroy();
    }
  });

  // Printing: the page is made into a PDF and opened in the computer's PDF viewer (Edge, Acrobat…), which
  // shows it and prints it with a real preview, printer choice and copies. (Electron's own print window says
  // the app doesn't support a preview.) Without a PDF viewer, the print window as before.
  handle('print', async (_e, { html }) => {
    const w = await renderHtmlWindow(html);
    // A page that sizes itself to fit (e.g. the attendance form: the whole group on one page) does it now.
    await w.webContents
      .executeJavaScript(`document.fonts.ready.then(() => (typeof window.fitPage === 'function' ? window.fitPage() : 0))`)
      .catch(() => 0);
    const pdf = await w.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true }).catch(() => null);
    // Testing (FC_EXPORT_DIR): keep the PDF in that folder instead of opening it.
    if (process.env.FC_EXPORT_DIR && pdf) {
      const stamp = Date.now();
      fs.writeFileSync(path.join(process.env.FC_EXPORT_DIR, `print-${stamp}.pdf`), pdf);
      fs.writeFileSync(path.join(process.env.FC_EXPORT_DIR, `print-${stamp}.html`), html);
      w.destroy();
      return { ok: true };
    }
    if (pdf) {
      try {
        const dir = path.join(app.getPath('temp'), 'FC Manager');
        fs.mkdirSync(dir, { recursive: true });
        const title = (String(html).match(/<title>([^<]*)<\/title>/i) || [])[1] || 'FC Manager';
        const file = path.join(dir, `${Date.now()}-${title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 100)}.pdf`);
        fs.writeFileSync(file, pdf);
        const err = await shell.openPath(file);
        if (!err) {
          w.destroy();
          return { ok: true, via: 'pdf' };
        }
      } catch {
        /* the print window below */
      }
    }
    return new Promise((resolve) => {
      w.webContents.print({ printBackground: true }, (success, reason) => {
        w.destroy();
        resolve({ ok: success, error: success ? undefined : reason });
      });
    });
  });

  // The printers installed in Windows (for choosing the receipt printer).
  // The network address of a Windows printer (for the direct network mode).
  handle('printers:address', (_e, name) => escpos.printerAddress(name));
  handle('printers:list', async () =>
    (await win.webContents.getPrintersAsync()).map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault }))
  );

  // A customer receipt on the thermal (roll) printer, straight to the chosen printer without a dialog.
  // The page is as wide as the roll and as long as the receipt.
  // Modes (Settings → receipt printer):
  //   net    — straight to a network printer (ESC/POS picture on TCP 9100), without the Windows driver;
  //            the default when the printer is on a TCP/IP port
  //   image  — the receipt as a black-and-white picture on a roll-long page (default: works with POS drivers
  //            that swap in their own fonts, which have no Armenian letters and print blank paper)
  //   imageA — the same picture on the driver's own paper size (drivers that ignore a custom page size)
  //   text   — the receipt as text on a roll-long page (the first way; sharpest where the driver allows it)
  handle('thermal:print', async (_e, { html }) => {
    const t = config.thermal || {};
    if (!t.printer && !t.host && !process.env.FC_EXPORT_DIR) return { ok: false, error: 'THERMAL_NOT_SET' };
    const widthMm = Number(t.width) || 80;
    const stamp = Date.now();
    let mode = ['net', 'image', 'imageA', 'text'].includes(t.mode) ? t.mode : null;
    let addr = t.host ? { host: t.host, port: Number(t.port) || 9100 } : null;
    if (mode === 'net' || !mode) addr = addr || (await escpos.printerAddress(t.printer));
    if (!mode) mode = addr ? 'net' : 'image';
    if (mode === 'net') {
      if (!addr) return { ok: false, error: 'THERMAL_NO_HOST' };
      try {
        const img = await receiptImage(html, widthMm, escpos.headDots(widthMm));
        // Testing (FC_EXPORT_DIR): the picture is kept there and nothing goes to the printer.
        if (process.env.FC_EXPORT_DIR) {
          fs.writeFileSync(path.join(process.env.FC_EXPORT_DIR, `thermal-${stamp}.png`), img.png);
          return { ok: true, mode };
        }
        await escpos.sendRaw(addr.host, addr.port, escpos.rasterJob(img, { cut: t.cut !== false }));
        return { ok: true, mode };
      } catch (err) {
        return { ok: false, error: err.code || 'PRINT_FAILED', detail: err.message };
      }
    }
    let page = html;
    if (mode !== 'text') {
      const { png } = await receiptImage(html, widthMm);
      if (process.env.FC_EXPORT_DIR) fs.writeFileSync(path.join(process.env.FC_EXPORT_DIR, `thermal-${stamp}.png`), png);
      page = `<!doctype html><html><head><meta charset="utf-8"><style>
        @page { margin: 0; } html, body { margin: 0; padding: 0; background: #fff; }
        img { display: block; width: ${widthMm - 8}mm; }
      </style></head><body><img src="data:image/png;base64,${png.toString('base64')}"></body></html>`;
    }
    const w = await renderHtmlWindow(page);
    try {
      // Fonts and the picture fully laid out before printing.
      const heightPx = await w.webContents.executeJavaScript(
        `document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).then(() => Math.ceil(document.documentElement.scrollHeight))`
      );
      const pageSize = { width: widthMm * 1000, height: Math.max(40000, Math.ceil(((heightPx + 8) * 25.4 * 1000) / 96)) }; // microns
      if (process.env.FC_EXPORT_DIR) {
        const pdf = await w.webContents.printToPDF({ printBackground: true, pageSize: { width: pageSize.width / 25400, height: pageSize.height / 25400 }, margins: { top: 0, bottom: 0, left: 0, right: 0 } });
        fs.writeFileSync(path.join(process.env.FC_EXPORT_DIR, `thermal-${stamp}.pdf`), pdf);
        fs.writeFileSync(path.join(process.env.FC_EXPORT_DIR, `thermal-${stamp}.html`), html);
        return { ok: true, mode };
      }
      const opts = { silent: true, deviceName: t.printer, printBackground: true, margins: { marginType: 'none' } };
      if (mode !== 'imageA') opts.pageSize = pageSize;
      return await new Promise((resolve) => w.webContents.print(opts, (success, reason) => resolve({ ok: success, error: success ? undefined : reason })));
    } finally {
      w.destroy();
    }
  });

  handle('shell:openPath', (_e, p) => shell.openPath(p));

  // WhatsApp / Viber: opens the parent's chat in the app installed on this PC.
  // WhatsApp gets the text in the box; Viber links can't carry text, so it goes to the clipboard to paste.
  handle('messenger:open', async (_e, { app: which, phone, text }) => {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 8) return { ok: false, error: 'NO_PHONE' };
    // Testing (FC_EXPORT_DIR): write the link that would open instead of opening it.
    const openLink = (url) =>
      process.env.FC_EXPORT_DIR ? fs.appendFileSync(path.join(process.env.FC_EXPORT_DIR, 'messenger.txt'), `${url}\n`) : shell.openExternal(url);
    const installed = (proto) => {
      if (process.env.FC_EXPORT_DIR) return proto === 'whatsapp://' || proto === 'viber://';
      try {
        return !!app.getApplicationNameForProtocol(proto);
      } catch {
        return false;
      }
    };
    try {
      if (which === 'viber') {
        if (!installed('viber://')) return { ok: false, error: 'VIBER_MISSING' };
        clipboard.writeText(String(text || ''));
        await openLink(`viber://chat?number=%2B${digits}`);
        return { ok: true, via: 'viber', copied: true };
      }
      const msg = encodeURIComponent(String(text || ''));
      if (installed('whatsapp://')) {
        await openLink(`whatsapp://send?phone=${digits}&text=${msg}`);
        return { ok: true, via: 'app' };
      }
      await openLink(`https://wa.me/${digits}?text=${msg}`); // WhatsApp Web in the browser
      return { ok: true, via: 'web' };
    } catch (err) {
      return { ok: false, error: 'MESSENGER_FAILED', detail: err.message };
    }
  });
}

// ------------------------------------------------------------------ tray + start with Windows
function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  // Opened again from the tray (it was hidden): maximized, as when the app starts.
  if (!win.isVisible()) win.maximize();
  win.show();
  win.focus();
}

// Quit from the tray: asks in the app's own confirm window (CloseGuard in App.jsx), unless the page can't answer.
function requestQuit() {
  if (!win || win.isDestroyed() || win.webContents.isLoading() || win.webContents.isCrashed()) {
    quitting = true;
    app.quit();
    return;
  }
  showWindow();
  toPage('close-requested');
}

function createTray() {
  const dir = path.join(__dirname, 'icons');
  tray = new Tray(nativeImage.createFromPath(path.join(dir, 'tray.png')));
  tray.setToolTip('FC Manager');
  const hy = config.language === 'hy';
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: hy ? 'Բացել FC Manager-ը' : 'Open FC Manager', click: showWindow },
      { type: 'separator' },
      { label: hy ? 'Դուրս գալ' : 'Quit', click: requestQuit },
    ])
  );
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
}

// Registers (or removes) the Windows sign-in start. Only for the installed app, not dev/test copies.
function applyAutoStart() {
  if (!app.isPackaged || process.env.FC_USER_DATA) return;
  app.setLoginItemSettings({ openAtLogin: config.autoStart !== false, args: ['--hidden'] });
}

// ------------------------------------------------------------------ app lifecycle
// Date fields show day/month/year (dd/MM/yyyy) whatever the Windows language is.
app.commandLine.appendSwitch('lang', 'en-GB');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('before-quit', () => {
    quitting = true;
    try {
      telemetry.flush(); // queued error reports reach the disk (one small write; the sender is stopped in cleanShutdown)
    } catch {}
  });
  // Crashed window / helper processes: reported by their reason text only.
  app.on('render-process-gone', (_e, _wc, details) => {
    if (details?.reason !== 'clean-exit') logger.error('ui', 'Renderer process gone', details?.reason);
  });
  app.on('child-process-gone', (_e, details) => {
    if (details?.reason !== 'clean-exit') logger.error('main', 'Child process gone', `${details?.type}: ${details?.reason}`);
  });
  app.on('quit', cleanShutdown);

  app.whenReady().then(async () => {
    config = loadConfig();
    if (configRecovered) {
      logger.warn('config', 'recovered after a broken config.json', configRecovered.join(', '));
      saveConfig(); // don't leave the broken / missing file on disk until the next save
    }
    authToken = config.authToken || null;
    // The ՀԴՄ request numbers never go down (code 104).
    hdm.setSeqFile(path.join(userDir(), 'hdm-seq.json'), { warn: (msg) => logger.warn('hdm', msg) });
    // A marker left by the previous run = it did not end with a clean quit.
    lastStop = runMarker.describeStop(runMarker.begin(userDir(), { version: app.getVersion() }));
    startInfo = { startedAt: Date.now(), lastStop: lastStop ? { unclean: !!lastStop.unclean, at: lastStop.at } : null };
    telemetry.ensureIdentity(); // pcId + monitoring secrets, made once and saved power-safely (never throws)
    registerIpc();
    try {
      await startBackend();
    } catch (err) {
      if (config.mode === 'host') {
        dbDamaged = true;
        parentBotPoller?.stop(); // never keep answering parents on a database that failed to start up
        parentBotPoller = null;
        if (lastStop && lastStop.dbCheck === null) lastStop.dbCheck = `${err.message}`.slice(0, 300);
      }
      logger.error('db', 'Could not open the database', err);
      if (config.mode === 'host') startTelemetry('host'); // the most important failure to report (a file queue: the database is not touched)
      dialog.showErrorBox('FC Manager', `Could not open the database:\n${err.message}`);
    }
    createWindow();
    createTray();
    applyAutoStart();
    updater.setup((s) => toPage('update-status', s), {
      // The countdown before the automatic restart started: also a Windows notification, for when the
      // window is minimized or in the tray. Clicking it brings the window back.
      onReady: (s) => {
        if (!Notification.isSupported()) return;
        const hy = config.language === 'hy';
        const n = new Notification({
          title: hy ? `FC Manager-ը կթարմացվի (${s.version})` : `FC Manager will update (${s.version})`,
          body: hy
            ? 'Ծրագիրը կվերագործարկվի 3 րոպեից։ Պահպանեք ձեր աշխատանքը։'
            : 'The app restarts in 3 minutes to install the new version. Save your work.',
          icon: path.join(__dirname, 'icons', 'icon.png'),
        });
        n.on('click', showWindow);
        n.show();
      },
      install: () => {
        quitting = true;
        updater.install();
      },
    });
  });

  app.on('window-all-closed', () => {
    cleanShutdown();
    app.quit();
  });
}
