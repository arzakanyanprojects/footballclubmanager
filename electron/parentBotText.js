// Pure helpers and texts for the parents' Telegram bot (no database, no network).

// Copy of the list in service.js (kept here so this file needs no import of the service).
const HY_MONTHS = ['Հունվար', 'Փետրվար', 'Մարտ', 'Ապրիլ', 'Մայիս', 'Հունիս', 'Հուլիս', 'Օգոստոս', 'Սեպտեմբեր', 'Հոկտեմբեր', 'Նոյեմբեր', 'Դեկտեմբեր'];
const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Phones are compared by their last 8 digits, so +374 / 0 / no prefix all match.
function normalizePhone(s) {
  const digits = String(s || '').replace(/\D/g, '');
  return digits.length < 8 ? null : `374${digits.slice(-8)}`;
}

function money(n) {
  return `${Math.round(Number(n) || 0).toLocaleString('en-US').replace(/,/g, ' ')} ֏`;
}

function monthName(period, lang) {
  const names = lang === 'en' ? EN_MONTHS : HY_MONTHS;
  return `${names[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;
}

// A package that covers only part of a month says so; a whole month (or unknown) says nothing.
function partLabel(part, lang) {
  if (part == null || part >= 1) return '';
  if (part === 0.5) return lang === 'en' ? '(½ month)' : '(½ ամիս)';
  const pct = Math.round(part * 100);
  return lang === 'en' ? `(${pct}% of month)` : `(ամսվա ${pct}%)`;
}

function receiptNo(s) {
  return String(s).padStart(8, '0');
}

const BUTTONS = {
  hy: {
    share: '📱 Կիսվել հեռախոսահամարով',
    debts: '💳 Պարտքեր',
    last: '🧾 Վերջին վճարում',
    howToPay: 'ℹ️ Ինչպես վճարել',
    contact: '📞 Կապ ակումբի հետ',
    lang: '🌐 English',
    yes: '✅ Այո',
    no: '❌ Ոչ',
    none: '❌ Ոչ մեկը',
  },
  en: {
    share: '📱 Share my phone number',
    debts: '💳 Debts',
    last: '🧾 Last payment',
    howToPay: 'ℹ️ How to pay',
    contact: '📞 Contact the club',
    lang: '🌐 Հայերեն',
    yes: '✅ Yes',
    no: '❌ No',
    none: '❌ None of these',
  },
};

// {name} placeholders are filled by T(); {phone} already carries its own separator (or is empty).
const MESSAGES = {
  hy: {
    welcome: 'Բարի գալուստ, {club}։\nԱյս բոտը ցույց է տալիս միայն երեխայի անունը, պարտքերը և վճարումները։\nԵրեխային կապելու համար սեղմեք «📱 Կիսվել հեռախոսահամարով» կամ գրեք ձեր հեռախոսահամարը (օր.՝ 091 234567)։',
    contactClub: 'Խնդրում ենք կապվել ակումբի հետ{phone}',
    alreadyLinked: 'Այս զրույցն արդեն կապված է։',
    linked: 'Կապված է՝ {names}',
    pick: 'Ընտրեք ձեր երեխային․ ընտրելով՝ հաստատում եք, որ նա ձերն է։',
    confirm: '{lines}\n\nՃի՞շտ է',
    confirmLine: '{name} — ծնող՝ {parent}',
    confirmLineNoParent: '{name}',
    notConfirmed: 'Լավ, երեխան չի կապվել։ Եթե համարը ճիշտ է, կապվեք ակումբի հետ{phone}',
    noDebt: 'Պարտք չկա ✔',
    total: 'Ընդամենը՝ {sum}',
    overdue: '⚠ ժամկետանց',
    noPayments: 'Վճարումներ դեռ չկան։',
    reminderHead: 'Հիշեցում․ {name}-ի պարտքը՝',
    howToPayEmpty: 'Վճարման մասին տվյալները դեռ նշված չեն։ Կապվեք ակումբի հետ։',
    notLinked: 'Նախ կապեք երեխային՝ հեռախոսահամարով։',
  },
  en: {
    welcome: 'Welcome to {club}.\nThis bot shows only your child\'s first name, debts and payments.\nTo link your child, press “📱 Share my phone number” or type your phone number (e.g. 091 234567).',
    contactClub: 'Please contact the club{phone}',
    alreadyLinked: 'This chat is already linked.',
    linked: 'Linked: {names}',
    pick: 'Choose your child; choosing confirms that the child is yours.',
    confirm: '{lines}\n\nIs this correct?',
    confirmLine: '{name} — parent: {parent}',
    confirmLineNoParent: '{name}',
    notConfirmed: 'OK, the child was not linked. If the number is right, please contact the club{phone}',
    noDebt: 'No debt ✔',
    total: 'Total: {sum}',
    overdue: '⚠ overdue',
    noPayments: 'No payments yet.',
    reminderHead: 'Reminder: {name}\'s debt:',
    howToPayEmpty: 'Payment details are not set yet. Please contact the club.',
    notLinked: 'First link your child by phone number.',
  },
};

// Telegram refuses a message over 4096 characters; cut well below that and say so with an ellipsis.
const TG_LIMIT = 4000;
function clip(text) {
  const s = String(text ?? '');
  return s.length <= TG_LIMIT ? s : `${s.slice(0, TG_LIMIT - 1)}…`;
}

function T(lang, key, vars = {}) {
  const table = MESSAGES[lang] || MESSAGES.hy;
  return String(table[key] ?? MESSAGES.hy[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
}

module.exports = { HY_MONTHS, EN_MONTHS, normalizePhone, money, monthName, partLabel, receiptNo, BUTTONS, MESSAGES, T, clip };
