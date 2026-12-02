// Removes personal data from texts before they go into the telemetry queue (children's and parents' data must never
// leave the club's PC). Over-scrubbing is fine, leaking is not. Never throws, accepts any input.
//
// LIMIT: quoted values, e-mails, phones, amounts and Armenian words are detected, but an UNQUOTED Latin name in free
// text ("Failed for Aram Petrosyan") cannot be detected reliably. So call sites must pass FIXED message texts and
// keep variable data out of them; the logger additionally withholds err.message when it looks name-like.
const MAX_LEN = 2000;

const EMAIL = /[^\s@<>'"()]+@[^\s@<>'"()]+\.[^\s@<>'"()]+/g;
const WIN_USER_PATH = /([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\r\n'"<>|?*]+/gi;
// UNC paths (two backslashes + NAME + share, or //NAME/share, also JSON-escaped): the machine name (or IP) becomes <host>,
// the rest stays. Not preceded by ':' or a word character, so URLs (https://site/...) are left alone.
const UNC_HOST = /(?<![:\w])(\\{2,}|\/\/)[^\\/\s'"<>|?*]+(?=[\\/])/g;
const CURRENCY = '(?:֏|AMD|դրամ|դր\\.?|dram)';
const AMOUNT_AFTER = new RegExp(`\\d[\\d\\s.,'’]*\\s*${CURRENCY}`, 'gi');
const AMOUNT_BEFORE = new RegExp(`${CURRENCY}\\s*\\d[\\d\\s.,'’]*`, 'gi');
// Quoted values: '...', "...", «...», ‹...›, `...` (also covers JSON string values and keys).
const QUOTE_PAIRS = [
  [/'[^'\r\n]*'/g, "'<v>'"],
  [/"[^"\r\n]*"/g, '"<v>"'],
  [/«[^«»\r\n]*»/g, '«<v>»'],
  [/‹[^‹›\r\n]*›/g, '‹<v>›'],
  [/`[^`\r\n]*`/g, '`<v>`'],
];
const PHONE_LIKE = /\+?\d[\d\s\-().]{6,}\d/g;
const ARMENIAN_WORD = /[Ա-և]+/g;

// Things that look like long digit runs but are diagnostics we want to keep: dates/times and versions.
// versions: 1.9.0, 10.0.26100, 120.0.6099.109 (no leading zero, short middle part, so 091.234.567 does not match)
const VERSION = /(?<![\d.])[1-9]\d{0,2}\.\d{1,2}\.\d{1,5}(?:\.\d{1,5})?(?![\d]|\.\d)/g;
// Pair-wise dotted phones (91.23.45.67, 91.12.34567): 8-9 digits and every part but the last has exactly 2 digits.
function pairwisePhoneShape(m) {
  const parts = m.split('.');
  const digits = m.replace(/\D/g, '').length;
  return digits >= 8 && digits <= 9 && parts.slice(0, -1).every((p) => p.length === 2);
}
const KEEP = [
  // 2026-12-02, 2026.12.02, optionally with T/space + time + fraction + Z
  /(?<![\d.])(?:19|20)\d{2}[-.](?:0[1-9]|1[0-2])[-.](?:0[1-9]|[12]\d|3[01])(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?(?![\d])/g,
  // 20261202, 20261202T140533Z
  /(?<![\d.])(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:T\d{6}Z?)?(?![\d])/g,
  VERSION,
];
const MARK_OPEN = '';
const MARK_CLOSE = '';
const MARK_RE = /(\d+)/g;

const digitCount = (s) => s.replace(/\D/g, '').length;

function toText(input) {
  if (typeof input === 'string') return input;
  if (input == null) return '';
  try {
    if (input instanceof Error) return String(input.stack || input.message || '');
    return String(input);
  } catch {
    return '';
  }
}

function scrub(input, maxLen) {
  try {
    let t = toText(input).replace(/[]/g, '');
    const kept = [];
    for (const re of KEEP) {
      t = t.replace(re, (m) => {
        if (re === VERSION && pairwisePhoneShape(m)) return m; // left for the phone pass
        kept.push(m);
        return `${MARK_OPEN}${kept.length - 1}${MARK_CLOSE}`;
      });
    }
    t = t.replace(EMAIL, '<email>');
    t = t.replace(UNC_HOST, '$1<host>');
    t = t.replace(WIN_USER_PATH, '$1<user>');
    t = t.replace(AMOUNT_AFTER, '<amount>').replace(AMOUNT_BEFORE, '<amount>');
    for (const [re, to] of QUOTE_PAIRS) t = t.replace(re, to);
    t = t.replace(PHONE_LIKE, (m) => (digitCount(m) >= 8 ? '<phone>' : m));
    t = t.replace(ARMENIAN_WORD, '<hy>');
    t = t.replace(MARK_RE, (_, i) => kept[Number(i)]);
    const limit = maxLen > 0 ? maxLen : MAX_LEN;
    return t.length > limit ? t.slice(0, limit) : t;
  } catch {
    return '';
  }
}

module.exports = { scrub, MAX_LEN };
