// The ՀԴՄ (fiscal cash register) connection, set per computer.
// 'test' mode simulates the device so the flow can be tried without printing real fiscal receipts.
// 'device' mode talks to the real ՀԴՄ (Ameriabank's Newland terminal) over the network with the State
// Revenue Committee's integration protocol («ՀՍԿԻՉ-ԴՐԱՄԱՐԿՂԱՅԻՆ ՄԵՔԵՆԱՅԻ ԻՆՏԵԳՐՈՒՄԸ ԱՐՏԱՔԻՆ ԾՐԱԳՐԵՐԻ ՀԵՏ», v0.7.3):
//   TCP → 12-byte header + JSON body encrypted with 3DES-ECB/PKCS7. The login uses a key made from the
//   ՀԴՄ password (first 24 bytes of its SHA-256); the device answers with a session key for the rest.
//   Every session request carries an increasing `seq`.
// Each action here is one short session: connect → operator login → the operation → logout → close.

const net = require('net');
const crypto = require('crypto');

const DEFAULTS = {
  enabled: false,
  mode: 'test', // 'test' | 'device'
  host: '',
  port: '',
  hdmPassword: '', // «ՀԴՄ գաղտնաբառ» (integration password set on the device)
  dep: '', // «ՀԴՄ բաժին» — department of the simple receipt
  cashier: '', // «ՀԴՄ օպերատոր» — operator ID
  password: '', // «ՀԴՄ օպերատորի գաղտնաբառ» — operator PIN
  devicePos: true, // card payments go through the ՀԴՄ's own POS terminal
  // The receipt line, as on the club's existing receipts: «Ուսումնամարզական ծառայություն», Դաս. 85.51, Ն/Կ 1.7.6, 1 ամիս.
  productName: 'Ուսումնամարզական ծառայություն',
  adgCode: '85.51',
  // Part of a month (the club's closure / holidays, joining mid-month): the full monthly fee × the part of the
  // month («30000.00 × 0.500»), under its own activity code.
  partAdgCode: '85.60',
  productCode: '1.7.6',
  // Championship teams («Առաջնության թիմ» groups) have their own receipt line.
  champProductName: 'Ուսումնամարզական ծառայություն առաջնության թիմ',
  champProductCode: '1.7.7',
  // A service of its own on the receipt (the student's «Ծառայություններ»), e.g. goalkeeper training; the other
  // services use their group's line.
  serviceLines: { 'Դարպասապահ 4': { name: 'Դարպասապահների ամսական 4 մարզում', code: '2005' } },
  unit: 'ամիս',
  methods: ['card'], // payment methods that need a receipt
  testCounter: 0,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- protocol
const MAGIC = Buffer.from([0xd5, 0x80, 0xd4, 0xb4, 0xd5, 0x84]); // "ՀԴՄ" in UTF-8
const VERSION = Buffer.from([0x00, 0x05]);
const OP = { list: 1, login: 2, logout: 3, receipt: 4, lastCopy: 5, returnReceipt: 6, report: 9, sample: 13 };

const passwordKey = (pw) => crypto.createHash('sha256').update(String(pw), 'utf8').digest().subarray(0, 24);
function encrypt(key, obj) {
  const c = crypto.createCipheriv('des-ede3', key, null);
  return Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
}
function decrypt(key, buf) {
  const d = crypto.createDecipheriv('des-ede3', key, null);
  return JSON.parse(Buffer.concat([d.update(buf), d.final()]).toString('utf8'));
}

// What the device's response codes mean (§4.10), for the error shown to the user.
const CODES = {
  101: 'HDM_BAD_PASSWORD', 102: 'HDM_SESSION', 103: 'HDM_PROTOCOL', 104: 'HDM_PROTOCOL', 105: 'HDM_PROTOCOL',
  400: 'HDM_PROTOCOL', 402: 'HDM_PROTOCOL', 404: 'HDM_PROTOCOL', 403: 'HDM_IP_NOT_ALLOWED', 500: 'HDM_DEVICE_ERROR',
  111: 'HDM_BAD_OPERATOR', 112: 'HDM_BAD_OPERATOR', 113: 'HDM_BAD_OPERATOR', 121: 'HDM_BAD_OPERATOR',
  141: 'HDM_NO_LAST_RECEIPT', 176: 'HDM_NO_LAST_RECEIPT', 142: 'HDM_NO_LAST_RECEIPT',
  143: 'HDM_PRINTER', 144: 'HDM_PRINTER', 145: 'HDM_NO_PAPER',
  151: 'HDM_BAD_DEP', 153: 'HDM_LIMIT', 155: 'HDM_SYNC', 156: 'HDM_SYNC', 185: 'HDM_SYNC',
  164: 'HDM_CARD_FAILED', 190: 'HDM_CARD_FAILED',
  157: 'HDM_RETURN_FAILED', 158: 'HDM_ALREADY_RETURNED', 174: 'HDM_RETURN_FAILED', 175: 'HDM_RETURN_FAILED',
  177: 'HDM_RETURN_FAILED', 178: 'HDM_RETURN_FAILED', 180: 'HDM_RETURN_FAILED',
};
class HdmError extends Error {
  constructor(code, detail, uncertain = false) {
    super(code);
    this.code = code;
    this.detail = detail;
    this.uncertain = uncertain; // the request went out but no answer came back: the outcome is unknown
  }
}

// One TCP connection with a queue of reads.
class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.closed = false;
    socket.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.pump();
    });
    const end = (err) => {
      this.closed = true;
      this.error = err;
      this.pump();
    };
    socket.on('close', () => end());
    socket.on('error', (err) => end(err));
  }
  pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length >= w.n) {
        this.waiters.shift();
        clearTimeout(w.timer);
        const out = this.buf.subarray(0, w.n);
        this.buf = this.buf.subarray(w.n);
        w.resolve(out);
      } else if (this.closed) {
        this.waiters.shift();
        clearTimeout(w.timer);
        w.reject(new HdmError('HDM_NO_ANSWER', this.error?.message || 'connection closed'));
      } else break;
    }
  }
  read(n, ms) {
    return new Promise((resolve, reject) => {
      const w = { n, resolve, reject };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new HdmError('HDM_NO_ANSWER', `no answer in ${Math.round(ms / 1000)} s`));
      }, ms);
      this.waiters.push(w);
      this.pump();
    });
  }
  write(buf) {
    return new Promise((resolve, reject) => this.socket.write(buf, (err) => (err ? reject(new HdmError('HDM_NO_ANSWER', err.message)) : resolve())));
  }
  close() {
    this.socket.destroy();
  }
}

function connect(host, port, ms = 8000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: Number(port) });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new HdmError('HDM_UNREACHABLE', `${host}:${port}`));
    }, ms);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(new Conn(socket));
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new HdmError('HDM_UNREACHABLE', err.message));
    });
  });
}

// Sends one operation and returns the decrypted JSON answer ({} when the device sends no body).
// `waitMs` is how long the device may take (a card payment waits for the customer).
async function call(conn, op, key, body, waitMs = 30000) {
  const payload = encrypt(key, body);
  const header = Buffer.concat([MAGIC, VERSION, Buffer.from([op, 0]), Buffer.from([payload.length >> 8, payload.length & 0xff])]);
  await conn.write(Buffer.concat([header, payload]));
  // Response header: protocol version (2), software version (3), code (2), length (2), reserved (2).
  const h = await conn.read(11, waitMs);
  const code = h.readUInt16BE(5);
  const len = h.readUInt16BE(7);
  const data = len ? await conn.read(len, 10000) : Buffer.alloc(0);
  if (code !== 200) {
    // Some devices explain the refusal in the body: keep it in the detail (shown in the error and the log).
    let why = '';
    if (data.length) {
      try {
        why = ': ' + JSON.stringify(decrypt(key, data)).slice(0, 200);
      } catch {} // not readable: show nothing rather than garbage
    }
    const err = new HdmError(CODES[code] || 'HDM_DEVICE_ERROR', `ՀԴՄ code ${code}${why}`);
    err.deviceCode = code;
    throw err;
  }
  if (!data.length) return {};
  try {
    return decrypt(key, data);
  } catch (err) {
    throw new HdmError('HDM_SESSION', err.message);
  }
}

// Sequence numbers: the device refuses (code 104) a `seq` not above the last one it accepted — from this computer,
// another one, or another program using the same ՀԴՄ (the accounting program ՀԾ prints receipts on it too).
// They are the clock in milliseconds since 1970, the usual convention, so they stay in step with other programs
// (milliseconds since 2024 were far below ՀԾ's numbers: one ՀԾ receipt blocked us). The highest one used is saved
// (power-safe), so a clock moved back, or a restart, never makes them go down. When the device still answers 104
// (another computer's clock a little ahead), the session is tried again with a slightly higher number, but never
// more than SEQ_MAX_AHEAD past this computer's clock — so computers with different clocks can't ratchet the device's
// number ahead and block the other programs in turn (in practice the steps stop about 6 minutes ahead).
// Numbers tried and refused are not kept.
const SEQ_EPOCH = 0;
const SEQ_BUMPS = [1e3, 10e3, 60e3, 5 * 60e3, 15 * 60e3]; // ms ahead of the clock
const SEQ_MAX_AHEAD = 15 * 60e3;
let lastSeq = 0;
let seqFile = null;
let seqWarn = () => {};
function setSeqFile(file, { warn } = {}) {
  seqFile = file;
  if (warn) seqWarn = warn;
  const { data } = require('./safeFile').readJsonSafe(file);
  if (data && Number.isSafeInteger(data.last) && data.last > lastSeq) lastSeq = data.last;
}
function useSeq(n) {
  lastSeq = n;
  // Saved before the request goes out: after a power cut the next number is still higher.
  if (seqFile) {
    try {
      require('./safeFile').writeJsonSafe(seqFile, { last: n }, 0, { backup: false });
    } catch (err) {
      seqWarn(`could not save the ՀԴՄ request number: ${err.message}`);
    }
  }
  return n;
}
const clockSeq = () => Date.now() - SEQ_EPOCH;
const nextSeq = () => useSeq(Math.max(lastSeq + 1, clockSeq()));
// The next number to try after a 104, or null when it would go too far past the clock.
function bumpSeq(ms) {
  const now = clockSeq();
  const n = Math.max(lastSeq, now) + ms;
  return n - now > SEQ_MAX_AHEAD ? null : useSeq(n);
}

function check(s) {
  if (!s.host || !s.port) throw new HdmError('HDM_NOT_CONFIGURED', 'address');
  if (!s.hdmPassword) throw new HdmError('HDM_NOT_CONFIGURED', 'password');
}

// connect → login → fn(session) → logout → close. A request refused for its sequence number (code 104) was not
// carried out; when it was the session's FIRST request nothing else ran either, so the whole session is tried
// again with a higher number. (A 104 on a later request is not retried: the earlier one already ran.)
let sessionsRunning = 0;
async function session(s, fn) {
  const before = lastSeq;
  sessionsRunning++;
  try {
    for (let i = 0; ; i++) {
      try {
        return await sessionOnce(s, fn);
      } catch (err) {
        if (err.deviceCode !== 104 || !err.firstRequest) throw err;
        if (i >= SEQ_BUMPS.length || bumpSeq(SEQ_BUMPS[i]) == null) {
          // None of the higher numbers was accepted: don't keep them, so trying again doesn't climb further.
          // Not while another session runs: it may have used a higher number that the device accepted.
          if (sessionsRunning === 1 && lastSeq > before) useSeq(Math.max(before, clockSeq()));
          throw new HdmError('HDM_SEQ', err.detail);
        }
      }
    }
  } finally {
    sessionsRunning--;
  }
}
async function sessionOnce(s, fn) {
  check(s);
  if (!s.cashier || !s.password) throw new HdmError('HDM_NOT_CONFIGURED', 'operator');
  const conn = await connect(s.host, s.port);
  try {
    const login = await call(conn, OP.login, passwordKey(s.hdmPassword), { password: s.hdmPassword, cashier: Number(s.cashier), pin: String(s.password) });
    if (!login.key) throw new HdmError('HDM_SESSION', 'no session key');
    const key = Buffer.from(login.key, 'base64');
    let requests = 0;
    const op = async (code, body = {}, waitMs) => {
      const first = ++requests === 1;
      try {
        return await call(conn, code, key, { seq: nextSeq(), ...body }, waitMs);
      } catch (err) {
        if (first) err.firstRequest = true;
        throw err;
      }
    };
    try {
      return await fn(op);
    } finally {
      await op(OP.logout).catch(() => {});
    }
  } finally {
    conn.close();
  }
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const asResult = (r) => ({
  test: false,
  receiptNo: String(r.rseq ?? ''),
  fiscalNo: r.fiscal != null ? String(r.fiscal) : '',
  crn: r.crn != null ? String(r.crn) : '',
  total: r.total,
  printedAt: r.time ? new Date(Number(r.time)).toISOString() : new Date().toISOString(),
});
const fail = (err) => ({ ok: false, error: err.code || 'HDM_DEVICE_ERROR', detail: err.detail || err.message, uncertain: !!err.uncertain });

// ---------------------------------------------------------------- actions

/**
 * receipt: { items: [{ label, amount, fullPrice? }], total, method, student, cashier, champ? }
 * fullPrice (a discounted payment, «Զեղչով վճարում»): the line goes at the full price with the discount, so
 * the receipt shows «Զեղչ» (protocol v0.7.3: discount + discountType 1 = percent, 4 = an amount off the line;
 * the fields are left out when there is no discount). What is paid stays `amount`.
 * champ: a championship team's payment — the receipt line is the championship one.
 * service: the student's service — a service with its own line (e.g. goalkeeper training) uses that line.
 * The result tells the line printed (line: { code, name, unit }), saved with the payments for the reports.
 * nextTestNo: returns the next simulated receipt number (test mode)
 * In device mode the receipt is an itemised fiscal receipt (mode 2): one line per payment (a month's fee)
 * with the configured service name and codes, quantity 1. Card payments go through the ՀԴՄ's own POS
 * terminal (the customer pays on the device).
 */
async function printReceipt(settings, receipt, nextTestNo) {
  if (!settings.enabled) return { ok: false, error: 'HDM_DISABLED' };
  if (!receipt?.items?.length || !(receipt.total > 0)) return { ok: false, error: 'AMOUNT_REQUIRED' };
  const line = lineFor(settings, receipt);
  if (settings.mode !== 'device') {
    await sleep(1300); // roughly how long a real device takes to answer
    return {
      ok: true,
      result: {
        line,
        test: true,
        receiptNo: `T-${String(nextTestNo()).padStart(6, '0')}`,
        fiscalNo: String(Math.floor(10000000 + Math.random() * 89999999)),
        printedAt: new Date().toISOString(),
      },
    };
  }
  const total = round2(receipt.total);
  const card = receipt.method !== 'cash';
  // «Անկանխիկ» (card) is paid on the ՀԴՄ's own terminal; other cashless methods were paid elsewhere.
  const onDevicePos = card && receipt.method === 'card' && settings.devicePos !== false && !receipt.paidElsewhere;
  let sent = false;
  try {
    const r = await session(settings, async (op) => {
      if (!settings.dep) throw new HdmError('HDM_NOT_CONFIGURED', 'dep');
      const dep = Number(settings.dep);
      const item = (i) => receiptItem(settings, line, dep, i);
      const body = {
        mode: 2,
        paidAmount: card ? 0 : total,
        paidAmountCard: card ? total : 0,
        partialAmount: 0,
        prePaymentAmount: 0,
        partnerTin: null,
        useExtPOS: card && !onDevicePos,
        eMarks: [],
        items: receipt.items.filter((i) => Number(i.amount) > 0).map(item),
      };
      sent = true;
      // A card payment waits for the customer at the terminal.
      return op(OP.receipt, body, Number(process.env.FC_HDM_WAIT_MS) || (onDevicePos ? 180000 : 60000));
    });
    return { ok: true, result: { ...asResult(r), line } };
  } catch (err) {
    // Sent, but the answer never came: the receipt may or may not have been printed.
    if (sent && err.code === 'HDM_NO_ANSWER') err.uncertain = true;
    return fail(err);
  }
}

// The receipt line of a payment: the student's service when it has a line of its own, else the group's
// (championship teams' or the regular one).
function lineFor(settings, { champ, service } = {}) {
  const own = (settings.serviceLines || DEFAULTS.serviceLines || {})[service];
  const pick =
    own && String(own.name || '').trim() && String(own.code || '').trim()
      ? { name: own.name, code: own.code }
      : champ
        ? { name: settings.champProductName || DEFAULTS.champProductName, code: settings.champProductCode || DEFAULTS.champProductCode }
        : { name: settings.productName || DEFAULTS.productName, code: settings.productCode || DEFAULTS.productCode };
  return { name: String(pick.name).trim().slice(0, 50), code: String(pick.code).trim().slice(0, 50), unit: String(settings.unit || DEFAULTS.unit).slice(0, 50) };
}

// One receipt line's price and discount. amount: what is paid for it; fullPrice: the full price (the group's
// full monthly fee for that month). The % is counted from them (30 000 → 15 000 = 50%, → 3 000 = 90%).
// The discount goes as a percent (type 1, «Զեղչ … 50.00 %», as on the club's receipts) when the device's own sum
// (rounded up to 0.01) gives exactly the amount paid; otherwise as the amount off (type 4), so the total is exact.
const ceil2 = (v) => Math.ceil(Math.round(v * 1000) / 10) / 100;
function discounted(i) {
  const amount = round2(i.amount);
  let full = Number(i.fullPrice) > 0 ? round2(i.fullPrice) : 0;
  const given = Number(i.discountPct);
  if (!full && given > 0 && given < 100) full = round2((amount * 100) / (100 - given));
  if (!(full > amount) || !(amount > 0)) return { price: amount };
  const pct = round2(((full - amount) / full) * 100);
  if (pct > 0 && pct < 100 && ceil2(full - (full * pct) / 100) === amount) return { price: full, discount: pct, discountType: 1 };
  return { price: full, discount: round2(full - amount), discountType: 4 };
}

// One item of the fiscal receipt. The club's rule (2026-12): a month's fee (monthPrice given) is always the monthly
// fee × the share of the month (30000.00 × 1.000, × 0.500 for half), then the discount line if less is paid.
// Holiday months that are not paid as a whole month go under the holiday code (85.60), everything else 85.51.
// Other payments (products, individual lessons): the price (and the discount), quantity 1.
function receiptItem(settings, line, dep, i) {
  const qty = partOf(i);
  return {
    dep,
    qty: qty || 1,
    ...(qty ? partDiscounted(i, qty) : discounted(i)),
    productCode: line.code,
    productName: line.name,
    adgCode: String((qty && qty < 1 && i.holiday ? settings.partAdgCode || DEFAULTS.partAdgCode : settings.adgCode) || DEFAULTS.adgCode),
    unit: line.unit,
  };
}

// The quantity of a month's line (3 decimals: the ՀԴՄ's precision), or 0 when it is not a month's fee.
// The share is rounded to 3 decimals; when that would come to less than the amount paid (a share such as
// 7000 / 30000 = 0.2333…), it is rounded up instead (0.234 → 7020.00) and the few dram over go as the discount,
// so the receipt's total is always exactly what was paid.
const round3 = (n) => Math.round(Number(n) * 1000) / 1000;
const ceil3 = (n) => Math.ceil(Math.round(Number(n) * 1e6) / 1000) / 1000;
function partOf(i) {
  const price = round2(i?.monthPrice);
  if (!(price > 0)) return 0;
  const amount = round2(i.amount);
  // Paid more than a whole month (an overpayment): never a share above 1 — a plain line of what was paid.
  if (amount > price) return 0;
  const part = Number(i.part) > 0 ? Math.min(1, Number(i.part)) : 1;
  let qty = round3(part) || 0.001;
  if (round2(price * qty) < amount) qty = ceil3(amount / price);
  return qty;
}

// A month's line: price = the full monthly fee, quantity = the share: 30000.00 × 0.500 = 15000.00.
// A discount (e.g. a 50% category) is counted from that line's sum: «Զեղչ միավորի վրա 50.00 %» → 7500.00; when no
// percent with 2 decimals gives the amount exactly, it goes as the amount off.
function partDiscounted(i, part) {
  const amount = round2(i.amount);
  const price = round2(i.monthPrice);
  const gross = round2(price * part);
  if (!(gross > amount)) return { price: gross === amount ? price : round2(amount / part) };
  const pct = round2(((gross - amount) / gross) * 100);
  if (pct > 0 && pct < 100 && ceil2(gross - (gross * pct) / 100) === amount) return { price, discount: pct, discountType: 1 };
  return { price, discount: round2(gross - amount), discountType: 4 };
}

// «Ստուգել կապը»: the device's operators and departments (password only), then an operator login.
async function testConnection(settings) {
  try {
    check(settings);
    const conn = await connect(settings.host, settings.port);
    let list;
    try {
      list = await call(conn, OP.list, passwordKey(settings.hdmPassword), { password: settings.hdmPassword });
    } finally {
      conn.close();
    }
    const l = list.list || list;
    const out = {
      operators: (l.c || []).map((c) => ({ id: c.id, name: c.name, deps: c.deps || [] })),
      deps: (l.d || []).map((d) => ({ id: d.id, name: d.name, type: d.type })),
      login: null,
    };
    if (settings.cashier && settings.password) {
      try {
        // One request with a seq (a logout, which changes nothing), so a device refusing our numbers (104) shows
        // here rather than at the first payment.
        await session(settings, (op) => op(OP.logout));
        out.login = 'ok';
      } catch (err) {
        out.login = err.code || 'HDM_DEVICE_ERROR';
      }
    }
    return { ok: true, result: out };
  } catch (err) {
    return fail(err);
  }
}

// Other device actions: a receipt sample (not fiscal), a copy of the last receipt, X / Z reports,
// and a full return of a receipt (by its receipt number and the device's registration number).
async function action(settings, { kind, receiptNo, crn }) {
  if (settings.mode !== 'device') return { ok: false, error: 'HDM_NOT_CONFIGURED' };
  try {
    const r = await session(settings, async (op) => {
      if (kind === 'sample') return op(OP.sample);
      if (kind === 'lastCopy') return op(OP.lastCopy);
      if (kind === 'x' || kind === 'z') {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        return op(OP.report, { reportType: kind === 'x' ? 1 : 2, startDate: start.getTime(), endDate: Date.now() }, 60000);
      }
      if (kind === 'return') {
        if (!receiptNo || !crn) throw new HdmError('HDM_RETURN_FAILED', 'no receipt');
        return op(OP.returnReceipt, { crn: String(crn), returnTicketId: Number(receiptNo) }, 180000);
      }
      throw new HdmError('HDM_PROTOCOL', kind);
    });
    return { ok: true, result: kind === 'return' ? asResult(r) : r };
  } catch (err) {
    return fail(err);
  }
}

module.exports = {
  discounted,
  partOf,
  partDiscounted,
  receiptItem,
  lineFor, DEFAULTS, printReceipt, testConnection, action, setSeqFile,
  _protocol: { passwordKey, encrypt, decrypt, MAGIC, VERSION },
  _seq: { get last() { return lastSeq; }, set last(v) { lastSeq = v; }, SEQ_EPOCH },
};
