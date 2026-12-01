// Telemetry settings. While the server address is empty (no domain yet) telemetry stays off silently.
module.exports = {
  TELEMETRY_URL: process.env.FC_TELEMETRY_URL || '', // later: 'https://api.<domain>'
  STATUS_EVERY_MS: 300000, // a status message every 5 minutes (and right after start)
  BATCH: 100, // events per request
  TIMEOUT_MS: 10000, // HTTP timeout
  MAX_ROWS: 5000, // queue caps
  MAX_BYTES: 5 * 1024 * 1024,
  BACKOFF_MS: [60000, 300000, 900000, 3600000], // 1 -> 5 -> 15 -> 60 min after a failure
};
