// This PC's identity for the monitoring server: pcId (a UUID made once) and config.telemetry
// { enabled, token, joinSecret, installSecret }. Pure: it only computes what must be added to the config;
// the caller applies it and saves it power-safely (saveConfig) BEFORE the sender starts (installSecret is the
// proof of ownership for a re-register after a lost reply, so it must survive a power cut, never change).
const crypto = require('crypto');

const TELEMETRY_DEFAULTS = { enabled: true, token: null, joinSecret: null };

const text = (v) => typeof v === 'string' && v.length > 0;

// gen: { uuid(), secret() } (tests inject). Returns null when nothing is missing, else a patch for the config:
// { pcId?, telemetry? } — telemetry is the FULL merged object (existing values always win over defaults).
function ensureIdentity(config, gen = {}) {
  const uuid = gen.uuid || (() => crypto.randomUUID());
  const secret = gen.secret || (() => crypto.randomBytes(32).toString('base64url'));
  const cfg = config || {};
  const patch = {};

  if (!text(cfg.pcId)) patch.pcId = uuid();

  const cur = cfg.telemetry && typeof cfg.telemetry === 'object' && !Array.isArray(cfg.telemetry) ? cfg.telemetry : null;
  const merged = { ...TELEMETRY_DEFAULTS, ...(cur || {}) };
  let changed = !cur;
  for (const k of Object.keys(TELEMETRY_DEFAULTS)) {
    if (cur && cur[k] === undefined) changed = true;
  }
  if (!text(merged.installSecret)) {
    merged.installSecret = secret();
    changed = true;
  }
  if (changed) patch.telemetry = merged;

  return Object.keys(patch).length ? patch : null;
}

module.exports = { ensureIdentity, TELEMETRY_DEFAULTS };
