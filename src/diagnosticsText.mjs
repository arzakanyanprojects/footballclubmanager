// Settings → Diagnostics: plain-language status (pure, also used by tests). Never shows raw codes, tokens or urls.

// lastError code from the sender ('URL', 'HTTP 503', 'BAD_REPLY', network error names...) -> locale key.
export function mapDiagnosticsError(code) {
  if (!code) return null;
  const s = String(code);
  if (s === 'URL') return 'diag.errUrl';
  const m = /^HTTP (\d{3})$/.exec(s);
  if (m && Number(m[1]) >= 500) return 'diag.errServer';
  if (m && Number(m[1]) >= 400) return 'diag.errRejected';
  if (s === 'REFUSED' || s === 'BAD_REPLY') return 'diag.errRejected';
  if (s === 'REMOVED' || s === 'ROLE_CHANGE') return 'diag.errPaused'; // the sender pauses 24 h
  // 'NETWORK' (unreachable / too slow / aborted) and anything unknown: the generic text
  return 'diag.errGeneric';
}

// Last send time (ms since epoch) as "dd.mm.yyyy HH:MM" local time, or null.
export function formatSentAt(ms) {
  const n = Number(ms);
  if (ms == null || !Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return null;
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Everything the section shows below the switch, as locale keys / ready text.
export function diagnosticsStatus(d) {
  const x = d && typeof d === 'object' ? d : {};
  const errorKey = mapDiagnosticsError(x.lastError);
  return {
    lastSent: formatSentAt(x.lastSentAt),
    // A paused PC (24 h) shows only the paused text, not «will try again shortly».
    waiting: !!x.waiting && errorKey !== 'diag.errPaused',
    errorKey,
  };
}
