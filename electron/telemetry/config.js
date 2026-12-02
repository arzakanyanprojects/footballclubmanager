// Telemetry settings. While the server address is empty (no domain yet) telemetry stays off silently.
module.exports = {
  TELEMETRY_URL: '', // later: 'https://api.<domain>'
  FILE_MAX_ROWS: 1000, // the secondary PC's file queue is rewritten as a whole: smaller caps
  FILE_MAX_BYTES: 1024 * 1024,
  FILE_DEBOUNCE_MS: 5000,
  PRESTART_BUFFER: 20, // events logged before the queue exists (startup failures)
  STATUS_EVERY_MS: 300000, // a status message every 5 minutes (and right after start)
  BATCH: 100, // events per request
  TIMEOUT_MS: 10000, // HTTP timeout
  MAX_ROWS: 5000, // queue caps
  MAX_BYTES: 5 * 1024 * 1024,
  BACKOFF_MS: [60000, 300000, 900000, 3600000], // 1 -> 5 -> 15 -> 60 min after a failure
  // The environment override (tests / QA) only counts in an app that is NOT installed: a club PC's environment can never redirect the data.
  resolveUrl(packaged, env = process.env) {
    return packaged ? module.exports.TELEMETRY_URL : String(env.FC_TELEMETRY_URL || module.exports.TELEMETRY_URL || '');
  },
};
