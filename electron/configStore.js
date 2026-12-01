// This PC's settings (config.json), stored power-safely.
// The network access code is also kept in its own file (host-key.json), which is written only when the code
// changes — so even if config.json is lost, the main computer keeps the code the other PCs already know.
const path = require('path');
const { readJsonSafe, writeJsonSafe } = require('./safeFile');

function createConfigStore({ dir, defaults, hasDatabase = () => false }) {
  const file = path.join(dir, 'config.json');
  const keyFile = path.join(dir, 'host-key.json');

  const readKey = () => {
    const k = readJsonSafe(keyFile).data?.accessKey;
    return typeof k === 'string' && k ? k : null;
  };

  const readHostId = () => {
    const h = readJsonSafe(keyFile).data?.hostId;
    return typeof h === 'string' && h ? h : null;
  };

  // recovered: what had to be put back after a broken file (shown/logged by the caller), e.g. ['config-bak', 'accessKey'].
  function load() {
    const r = readJsonSafe(file);
    const config = { ...defaults, ...(r.data || {}) };
    const recovered = [];
    if (r.from && r.from !== 'main') recovered.push(`config-${r.from}`);
    // config.json broken or gone (and its backup too), but this PC holds the club's database and the main
    // computer's code file: it is the main computer.
    if (!r.data && (r.broken || readKey()) && hasDatabase()) {
      config.mode = 'host';
      recovered.push('mode');
    }
    // host-key.json is written on every code change, so it is newer than a config.json.bak that may still hold
    // the code from before a «new code» — the code the other PCs were given wins.
    if (config.mode === 'host') {
      const k = readKey();
      if (k && k !== config.accessKey) {
        config.accessKey = k;
        recovered.push('accessKey');
      }
    }
    // The main computer's stable id (client PCs use it to find it again after its address changes).
    if (config.mode === 'host' && !config.hostId) {
      const h = readHostId();
      if (h) config.hostId = h;
    }
    return { config, recovered };
  }

  return {
    file,
    load,
    save: (config) => writeJsonSafe(file, config),
    readKey,
    readHostId,
    saveKey: (accessKey, hostId) => writeJsonSafe(keyFile, { accessKey, hostId: hostId || readHostId() || undefined, savedAt: new Date().toISOString() }),
  };
}

module.exports = { createConfigStore };
