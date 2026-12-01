// Removes personal data from texts before they go into the telemetry queue (children's and parents' data must never
// leave the club's PC). Over-scrubbing is fine, leaking is not. Never throws, accepts any input.
const MAX_LEN = 2000;

const EMAIL = /[^\s@<>'"()]+@[^\s@<>'"()]+\.[^\s@<>'"()]+/g;
const WIN_USER_PATH = /([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\r\n'"<>|?*]+/gi;
const CURRENCY = '(?:֏|AMD|դրամ|dram)';
const AMOUNT_AFTER = new RegExp(`\\d[\\d\\s.,'’]*\\s*${CURRENCY}`, 'gi');
const AMOUNT_BEFORE = new RegExp(`${CURRENCY}\\s*\\d[\\d\\s.,'’]*`, 'gi');
const QUOTED = /'[^'\r\n]*'/g;
const PHONE_LIKE = /\+?\d[\d\s\-()]{6,}\d/g;
const ARMENIAN_WORD = /[Ա-և]{2,}/g;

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
    let t = toText(input);
    t = t.replace(EMAIL, '<email>');
    t = t.replace(WIN_USER_PATH, '$1<user>');
    t = t.replace(AMOUNT_AFTER, '<amount>').replace(AMOUNT_BEFORE, '<amount>');
    t = t.replace(QUOTED, "'<v>'");
    t = t.replace(PHONE_LIKE, (m) => (digitCount(m) >= 8 ? '<phone>' : m));
    t = t.replace(ARMENIAN_WORD, '<hy>');
    const limit = maxLen > 0 ? maxLen : MAX_LEN;
    return t.length > limit ? t.slice(0, limit) : t;
  } catch {
    return '';
  }
}

module.exports = { scrub, MAX_LEN };
