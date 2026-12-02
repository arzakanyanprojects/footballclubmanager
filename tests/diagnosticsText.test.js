// Settings → Diagnostics text helpers (src/diagnosticsText.mjs).
const test = require('node:test');
const assert = require('node:assert');

test('mapDiagnosticsError maps codes to friendly keys, never raw text', async () => {
  const { mapDiagnosticsError } = await import('../src/diagnosticsText.mjs');
  assert.strictEqual(mapDiagnosticsError(null), null);
  assert.strictEqual(mapDiagnosticsError(''), null);
  assert.strictEqual(mapDiagnosticsError('URL'), 'diag.errUrl');
  assert.strictEqual(mapDiagnosticsError('HTTP 503'), 'diag.errServer');
  for (const c of ['HTTP 401', 'HTTP 403', 'HTTP 404', 'REFUSED', 'BAD_REPLY']) assert.strictEqual(mapDiagnosticsError(c), 'diag.errRejected');
  for (const c of ['REMOVED', 'ROLE_CHANGE']) assert.strictEqual(mapDiagnosticsError(c), 'diag.errPaused');
  assert.strictEqual(mapDiagnosticsError('NETWORK'), 'diag.errGeneric');
  assert.strictEqual(mapDiagnosticsError('ECONNREFUSED https://x.example/?token=abc'), 'diag.errGeneric');
});

test('a paused sender does not show the «will try again shortly» line', async () => {
  const { diagnosticsStatus } = await import('../src/diagnosticsText.mjs');
  assert.strictEqual(diagnosticsStatus({ lastError: 'REMOVED', waiting: true }).waiting, false);
  assert.strictEqual(diagnosticsStatus({ lastError: 'ROLE_CHANGE', waiting: true }).waiting, false);
  assert.strictEqual(diagnosticsStatus({ lastError: 'REMOVED', waiting: true }).errorKey, 'diag.errPaused');
  assert.strictEqual(diagnosticsStatus({ lastError: 'HTTP 503', waiting: true }).waiting, true);
});

test('formatSentAt / diagnosticsStatus', async () => {
  const { formatSentAt, diagnosticsStatus } = await import('../src/diagnosticsText.mjs');
  assert.strictEqual(formatSentAt(null), null);
  assert.strictEqual(formatSentAt(0), null);
  assert.strictEqual(formatSentAt('x'), null);
  const ms = new Date(2026, 11, 2, 9, 5).getTime();
  assert.strictEqual(formatSentAt(ms), '02.12.2026 09:05');
  assert.deepStrictEqual(diagnosticsStatus({ lastSentAt: ms, lastError: 'HTTP 500', waiting: true }), {
    lastSent: '02.12.2026 09:05', waiting: true, errorKey: 'diag.errServer',
  });
  assert.deepStrictEqual(diagnosticsStatus(undefined), { lastSent: null, waiting: false, errorKey: null });
});
