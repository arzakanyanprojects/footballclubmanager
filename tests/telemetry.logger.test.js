const test = require('node:test');
const assert = require('node:assert');
const { scrub } = require('../electron/telemetry/scrub');
const { createLogger } = require('../electron/telemetry/logger');

// Silences console output of the logger under test and records it.
function muteConsole() {
  const saved = { error: console.error, warn: console.warn };
  const calls = { error: [], warn: [] };
  console.error = (...a) => calls.error.push(a);
  console.warn = (...a) => calls.warn.push(a);
  return { calls, restore: () => { console.error = saved.error; console.warn = saved.warn; } };
}

function setup(opts = {}) {
  const pushed = [];
  const queue = { push: (kind, body, level) => { pushed.push({ kind, body, level }); return 'u'; } };
  const clock = { t: Date.UTC(2026, 11, 2, 10, 0, 0) };
  const timers = [];
  const logger = createLogger({
    queue,
    appVersion: '1.2.3',
    enabled: () => true,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return {}; },
    ...opts,
  });
  return { logger, pushed, clock, timers, queue };
}

// ---- scrub ----

test('email and phone are removed', () => {
  const out = scrub('send to ara@example.com failed, phone +374 91 123-456 and (010) 123 456');
  assert.ok(!out.includes('ara@example.com'));
  assert.ok(!/123/.test(out));
  assert.ok(out.includes('<email>'));
  assert.ok(out.includes('<phone>'));
});

test('short numbers (ids, counts) are kept', () => {
  assert.strictEqual(scrub('student 42 of 7'), 'student 42 of 7');
});

test('Armenian name «Արամ Պետրոսյան» removed', () => {
  const out = scrub('Student «Արամ Պետրոսյան» not found');
  assert.ok(!/[\u0531-\u0587]/.test(out));
  assert.ok(out.includes('<v>'));
  assert.ok(out.includes('not found'));
  assert.ok(scrub('Student Արամ Պետրոսյան not found').includes('<hy> <hy>'));
});

test('SQLite UNIQUE error keeps table name, drops the value', () => {
  const out = scrub("SQLITE_CONSTRAINT: UNIQUE constraint failed: students.phone (value 'Արամ Պետրոսյան')");
  assert.ok(out.includes('UNIQUE constraint failed: students.phone'));
  assert.ok(out.includes("'<v>'"));
  assert.ok(!out.includes('Արամ'));
});

test('amounts are removed', () => {
  for (const s of ['paid 15 000 ֏', 'paid 15000 AMD', 'paid 15,000 դրամ', 'AMD 15000', '֏ 15 000']) {
    const out = scrub(s);
    assert.ok(out.includes('<amount>'), s);
    assert.ok(!/15/.test(out), s);
  }
});

test('Windows user profile path loses the user name', () => {
  const out = scrub('ENOENT C:\\Users\\Ashot.Arzakanyan\\AppData\\Roaming\\fc\\a.db and c:\\users\\Արամ\\x');
  assert.ok(out.includes('C:\\Users\\<user>\\AppData\\Roaming\\fc\\a.db'));
  assert.ok(!out.includes('Ashot'));
  assert.ok(!out.includes('Արամ'));
});

test('scrub cuts to 2000 characters', () => {
  assert.strictEqual(scrub('x'.repeat(5000)).length, 2000);
});

test('scrub does not throw on non-string input', () => {
  const evil = { toString() { throw new Error('boom'); } };
  for (const v of [undefined, null, 5, {}, [], Symbol('s'), evil, new Error('mail a@b.am')]) {
    assert.strictEqual(typeof scrub(v), 'string');
  }
  assert.strictEqual(scrub(null), '');
  assert.ok(!scrub(new Error('mail a@b.am')).includes('a@b.am'));
});

// ---- logger ----

test('logger pushes an event with area and scrubbed stack', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup();
    const err = new Error('failed for ara@example.com +374911234567');
    logger.error('payments', 'Receipt save failed', err);
    assert.strictEqual(pushed.length, 1);
    const { kind, body, level } = pushed[0];
    assert.strictEqual(kind, 'event');
    assert.strictEqual(level, 'error');
    assert.deepStrictEqual(Object.keys(body).sort(), ['appVersion', 'area', 'at', 'level', 'message', 'stack']);
    assert.strictEqual(body.area, 'payments');
    assert.strictEqual(body.message, 'Receipt save failed');
    assert.strictEqual(body.level, 'error');
    assert.strictEqual(body.appVersion, '1.2.3');
    assert.strictEqual(body.at, '2026-12-02T10:00:00.000Z');
    assert.ok(body.stack.includes('<email>') && body.stack.includes('<phone>'));
    assert.ok(!body.stack.includes('ara@example.com'));
  } finally { m.restore(); }
});

test('logger prints like before: "[area] message" then the error', () => {
  const m = muteConsole();
  try {
    const { logger } = setup();
    const err = new Error('x');
    logger.error('db', 'Open failed', err);
    logger.warn('sms', 'Gateway slow');
    assert.deepStrictEqual(m.calls.error[0], ['[db] Open failed', err]);
    assert.deepStrictEqual(m.calls.warn[0], ['[sms] Gateway slow']);
  } finally { m.restore(); }
});

test('logger with enabled()=false pushes nothing but still prints', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup({ enabled: () => false });
    logger.error('db', 'Open failed', new Error('x'));
    assert.strictEqual(pushed.length, 0);
    assert.strictEqual(m.calls.error.length, 1);
  } finally { m.restore(); }
});

test('logger never throws when queue.push throws (or enabled throws)', () => {
  const m = muteConsole();
  try {
    const { logger } = setup({ queue: { push() { throw new Error('disk full'); } } });
    assert.doesNotThrow(() => logger.error('db', 'Open failed', new Error('x')));
    assert.doesNotThrow(() => logger.warn('db', 'Slow', 'text'));
    const l2 = setup({ enabled: () => { throw new Error('cfg'); } }).logger;
    assert.doesNotThrow(() => l2.error('db', 'Open failed'));
    const l3 = createLogger({});
    assert.doesNotThrow(() => l3.error('db', 'Open failed'));
  } finally { m.restore(); }
});

test('the same area+message is sent once per 60 s; repeats are counted into the next event', () => {
  const m = muteConsole();
  try {
    const { logger, pushed, clock } = setup();
    logger.error('db', 'Open failed');
    clock.t += 1000;
    logger.error('db', 'Open failed');
    clock.t += 1000;
    logger.error('db', 'Open failed');
    logger.error('db', 'Other failed'); // a different message is not suppressed
    assert.strictEqual(pushed.length, 2);
    assert.strictEqual(pushed[0].body.stack, null);
    clock.t += 60000;
    logger.error('db', 'Open failed', new Error('again'));
    assert.strictEqual(pushed.length, 3);
    assert.ok(pushed[2].body.stack.includes('[repeats: 2]'));
    // counter was reset
    clock.t += 60000;
    logger.error('db', 'Open failed');
    assert.ok(!String(pushed[3].body.stack).includes('repeats'));
    // console printing is not deduplicated
    assert.strictEqual(m.calls.error.length, 6);
  } finally { m.restore(); }
});

test('window edge: still suppressed at 59.999 s, sent at 60 s', () => {
  const m = muteConsole();
  try {
    const { logger, pushed, clock } = setup();
    logger.warn('a', 'Slow');
    clock.t += 59999;
    logger.warn('a', 'Slow');
    assert.strictEqual(pushed.length, 1);
    clock.t += 1;
    logger.warn('a', 'Slow');
    assert.strictEqual(pushed.length, 2);
  } finally { m.restore(); }
});

test('cap: at most 30 error events per minute, the rest dropped and reported once', () => {
  const m = muteConsole();
  try {
    const { logger, pushed, clock, timers } = setup();
    for (let i = 0; i < 50; i++) logger.error(`area${i}`, 'Failed');
    assert.strictEqual(pushed.length, 30);
    assert.ok(pushed.every((p) => p.body.message === 'Failed'));
    assert.strictEqual(timers.length, 1, 'one summary timer per window');
    clock.t += 60000;
    logger.error('area0', 'Failed');
    // dropped summary + the new event
    const dropped = pushed.filter((p) => p.body.message === 'events dropped');
    assert.strictEqual(dropped.length, 1);
    assert.strictEqual(dropped[0].level, 'warn');
    assert.strictEqual(dropped[0].body.area, 'telemetry');
    assert.ok(dropped[0].body.stack.includes('dropped: 20'));
    assert.strictEqual(pushed.length, 32);
  } finally { m.restore(); }
});

test('cap: dropped summary is sent by the timer even if no more events come, and by flush()', () => {
  const m = muteConsole();
  try {
    const a = setup();
    for (let i = 0; i < 35; i++) a.logger.error(`area${i}`, 'Failed');
    a.timers[0].fn();
    const dropped = a.pushed.filter((p) => p.body.message === 'events dropped');
    assert.strictEqual(dropped.length, 1);
    assert.ok(dropped[0].body.stack.includes('dropped: 5'));
    a.timers[0].fn();
    assert.strictEqual(a.pushed.filter((p) => p.body.message === 'events dropped').length, 1);

    const b = setup();
    for (let i = 0; i < 31; i++) b.logger.error(`area${i}`, 'Failed');
    b.logger.flush();
    b.logger.flush();
    assert.strictEqual(b.pushed.filter((p) => p.body.message === 'events dropped').length, 1);
  } finally { m.restore(); }
});

test('dev guard warns once when a message looks variable', () => {
  const m = muteConsole();
  try {
    const { logger } = setup({ dev: true });
    logger.error('db', 'Student 123456 not found');
    logger.error('db', 'Row 5f3a9c1e2b missing');
    logger.error('db', 'Fixed text');
    const guard = m.calls.warn.filter((c) => String(c[0]).startsWith('[telemetry]'));
    assert.strictEqual(guard.length, 1);
    assert.strictEqual(guard[0][0], '[telemetry] message should be fixed text');

    const m2calls = m.calls.warn.length;
    const prod = setup({ dev: false }).logger;
    prod.error('db', 'Student 123456 not found');
    assert.strictEqual(m.calls.warn.filter((c) => String(c[0]).startsWith('[telemetry]')).length, 1);
    assert.ok(m.calls.warn.length === m2calls);
  } finally { m.restore(); }
});

test('personal data never reaches the queue (20 realistic messages)', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup();
    const cases = [
      { raw: ['Արամ', 'Պետրոսյան'], msg: 'Save failed', err: "SQLITE_CONSTRAINT: UNIQUE constraint failed: students.name ('Արամ Պետրոսյան')" },
      { raw: ['Մարիամ', 'Գրիգորյան'], msg: 'Student lookup failed', err: 'Not found: Մարիամ Գրիգորյան' },
      { raw: ['091123456'], msg: 'SMS send failed', err: 'Gateway rejected number 091123456' },
      { raw: ['+374 91 123456', '123456'], msg: 'SMS send failed', err: 'Bad number +374 91 123456' },
      { raw: ['(010) 556 677', '556 677'], msg: 'Call failed', err: 'Cannot call (010) 556 677' },
      { raw: ['parent.hovsepyan@gmail.com'], msg: 'Mail failed', err: 'SMTP 550 for parent.hovsepyan@gmail.com' },
      { raw: ['coach_tigran@mail.ru'], msg: 'Mail failed 2', err: 'rcpt coach_tigran@mail.ru unknown' },
      { raw: ['15 000', '15000'], msg: 'Payment failed', err: 'Amount 15 000 ֏ is not allowed' },
      { raw: ['25000'], msg: 'Payment rejected', err: 'sum 25000 AMD > balance' },
      { raw: ['12,500'], msg: 'Receipt failed', err: 'total 12,500 դրամ' },
      { raw: ['Տիգրան'], msg: 'Group save failed', err: "NOT NULL constraint failed: groups.coach 'Տիգրան Սարգսյան'" },
      { raw: ['Davit Sargsyan'], msg: 'Export failed', err: "UNIQUE constraint failed: students.full_name ('Davit Sargsyan')" },
      { raw: ['Ashot.Arzakanyan'], msg: 'Backup failed', err: 'ENOENT C:\\Users\\Ashot.Arzakanyan\\AppData\\Roaming\\fc\\backup.db' },
      { raw: ['Լուսինե'], msg: 'Backup failed 2', err: 'EPERM C:\\Users\\Լուսինե\\Desktop\\fc.db' },
      { raw: ['Գոռ', 'Հակոբյան', '077445566'], msg: 'Import row failed', err: 'Row: Գոռ Հակոբյան, 077445566' },
      { raw: ['nare@example.org', '098 77 66 55'], msg: 'Import row failed 2', err: 'nare@example.org / 098 77 66 55' },
      { raw: ['Վահագն'], msg: 'Attendance save failed', err: new Error("FOREIGN KEY constraint failed near 'Վահագն'") },
      { raw: ['ani.m@yahoo.com'], msg: 'Contact save failed', err: new Error('Invalid email ani.m@yahoo.com') },
      { raw: ['Tatevik Hakobyan', '+37494111222'], msg: 'Contact failed', err: new Error("Duplicate 'Tatevik Hakobyan' phone +37494111222") },
      { raw: ['Հայկ', '4 500', '094-22-33-44'], msg: 'Debt report failed', err: 'Հայկ owes 4 500 AMD, call 094-22-33-44' },
    ];
    assert.strictEqual(cases.length, 20);
    cases.forEach((c, i) => logger.error(`area${i}`, c.msg, c.err));
    assert.strictEqual(pushed.length, 20);
    const wire = JSON.stringify(pushed);
    for (const c of cases) {
      for (const r of c.raw) assert.ok(!wire.includes(r), `leaked: ${r}`);
    }
    assert.ok(!/[\u0531-\u0587]/.test(wire.replace(/\\u[0-9a-f]{4}/gi, '')), 'no Armenian letters');
  } finally { m.restore(); }
});

test('personal data in the message argument and in the area is scrubbed too', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup();
    logger.error('db', 'Failed for ara@example.com / Արամ / 091123456');
    const wire = JSON.stringify(pushed[0].body);
    assert.ok(!wire.includes('ara@example.com') && !wire.includes('Արամ') && !wire.includes('091123456'));
  } finally { m.restore(); }
});

// ---- fix round 1 (AR5, AR6) ----

test('ISO dates, times, compact dates and versions survive unchanged', () => {
  for (const s of [
    '2026-12-02', '2026-12-02T14:05:33Z', '2026-12-02T14:05:33.123Z', '2026-12-02 14:05 failed',
    '2026-12-02 14:05:33', '20261202', '20261202T140533Z', '2026.12.02', '1.9.0', '10.0.26100', 'v1.2.3 on 10.0.26100.1234',
    'at 14:05:33 error',
  ]) {
    assert.strictEqual(scrub(s), s, s);
  }
});

test('dotted phones are scrubbed but dates next to them survive', () => {
  assert.strictEqual(scrub('call 091.234.567 now'), 'call <phone> now');
  assert.strictEqual(scrub('+374.91.123456'), '<phone>');
  assert.strictEqual(scrub('2026-12-02: phone 094-22-33-44'), '2026-12-02: phone <phone>');
});

test('double quotes, guillemets, backticks and JSON values are scrubbed', () => {
  for (const s of [
    'bad "Aram Petrosyan" here', 'bad «Aram Petrosyan» here', 'bad ‹Aram Petrosyan› here',
    'bad `Aram Petrosyan` here', '{"name":"Aram Petrosyan","age":9}', "bad 'Aram Petrosyan' here",
  ]) {
    assert.ok(!/Aram|Petrosyan/.test(scrub(s)), s);
  }
});

test('amount "դր." and Armenian initials are scrubbed', () => {
  const a = scrub('paid 15,000 դր. today');
  assert.ok(a.includes('<amount>') && !/15|դր/.test(a), a);
  const n = scrub('Ա. Պետրոսյան, Գ.Ս.');
  assert.ok(!/[\u0531-\u0587]/.test(n), n);
});

test('err: name, code and frames kept; unquoted Latin name in message is withheld', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup();
    const e = new Error('Failed for Aram Petrosyan');
    e.code = 'EPERM';
    logger.error('db', 'Save failed', e);
    const st = pushed[0].body.stack;
    assert.ok(!/Aram|Petrosyan/.test(st), st);
    assert.ok(st.startsWith('Error [EPERM]: <message withheld: 25 chars>'), st);
    assert.ok(/\n\s+at /.test(st), 'frames kept');
    logger.error('db', 'Save failed 2', new Error("UNIQUE failed 'x'"));
    assert.ok(pushed[1].body.stack.includes('<message withheld:'));
    logger.error('db', 'Save failed 3', new Error('ENOENT: no such file or directory'));
    assert.ok(pushed[2].body.stack.includes('ENOENT: no such file or directory'));
    logger.error('db', 'Save failed 4', 'Մարիամ Գրիգորյան');
    assert.ok(pushed[3].body.stack.includes('<message withheld:'));
  } finally { m.restore(); }
});

test('"[repeats: N]" is appended after the cut', () => {
  const m = muteConsole();
  try {
    const { logger, pushed, clock } = setup();
    const big = new Error('ENOENT');
    big.stack = `Error: ENOENT\n${'    at f (x.js:1:1)\n'.repeat(2000)}`;
    logger.error('db', 'Open failed', big);
    logger.error('db', 'Open failed');
    clock.t += 60000;
    logger.error('db', 'Open failed', big);
    const st = pushed[1].body.stack;
    assert.ok(st.endsWith('[repeats: 1]'));
    assert.ok(st.length <= 4000);
  } finally { m.restore(); }
});

test('flush() reports repeat counts that no later event carried', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup();
    logger.error('db', 'Open failed');
    logger.error('db', 'Open failed');
    logger.error('db', 'Open failed');
    logger.flush();
    assert.strictEqual(pushed.length, 2);
    assert.strictEqual(pushed[1].body.message, 'repeats suppressed');
    assert.ok(pushed[1].body.stack.includes('db: Open failed x2'));
    logger.flush();
    assert.strictEqual(pushed.length, 2);
  } finally { m.restore(); }
});

test('a late timer of an old window does not reset the new window', () => {
  const m = muteConsole();
  try {
    const { logger, pushed, clock, timers } = setup();
    for (let i = 0; i < 31; i++) logger.error(`a${i}`, 'Failed'); // 1 dropped, timer #0 for window 1
    clock.t += 60000;
    for (let i = 0; i < 30; i++) logger.error(`b${i}`, 'Failed'); // window 2 full (summary of window 1 sent)
    const before = pushed.length;
    timers[0].fn(); // stale
    logger.error('c', 'Failed'); // must still be over the cap in window 2
    assert.strictEqual(pushed.length, before);
  } finally { m.restore(); }
});

test('the warn cap is separate from the error cap', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup();
    for (let i = 0; i < 40; i++) logger.warn(`w${i}`, 'Slow');
    assert.strictEqual(pushed.filter((p) => p.level === 'warn').length, 30);
    logger.error('e', 'Failed');
    assert.strictEqual(pushed.filter((p) => p.level === 'error').length, 1);
  } finally { m.restore(); }
});

test('dedupe table is bounded (MAX_KEYS) and still dedupes after eviction', () => {
  const m = muteConsole();
  try {
    const { logger, pushed, clock } = setup();
    for (let round = 0; round < 40; round++) {
      for (let i = 0; i < 20; i++) logger.warn(`k${round}_${i}`, 'Slow');
      clock.t += 61000; // new window and expired keys every round
    }
    assert.strictEqual(pushed.length, 800);
    logger.warn('same', 'Slow');
    logger.warn('same', 'Slow');
    assert.strictEqual(pushed.length, 801);
  } finally { m.restore(); }
});

test('realistic messages, round 2: dates kept, new leak shapes removed', () => {
  const m = muteConsole();
  try {
    const { logger, pushed } = setup();
    const cases = [
      { raw: ['Aram Petrosyan'], err: new Error('Failed for Aram Petrosyan') },
      { raw: ['Aram Petrosyan'], err: '{"name":"Aram Petrosyan"}' },
      { raw: ['Aram Petrosyan'], err: new Error('bad «Aram Petrosyan»') },
      { raw: ['Aram Petrosyan'], err: new Error('bad "Aram Petrosyan"') },
      { raw: ['091.234.567', '234.567'], err: new Error('number 091.234.567') },
      { raw: ['Պետրոսյան', 'Ա.'], err: new Error('Ա. Պետրոսյան') },
      { raw: ['15,000'], err: new Error('paid 15,000 դր.') },
      { raw: ['Արամ'], err: new Error('ENOENT C:\\Users\\Արամ\\AppData\\x.db') },
    ];
    cases.forEach((c, i) => logger.error(`r${i}`, 'Failed', c.err));
    const wire = JSON.stringify(pushed);
    for (const c of cases) for (const r of c.raw) assert.ok(!wire.includes(r), `leaked: ${r}`);
    logger.error('dates', 'Clock check', new Error('last ok 2026-12-02T14:05:33Z, then 2026-12-02 14:05 failed'));
    assert.ok(pushed[pushed.length - 1].body.stack.includes('2026-12-02T14:05:33Z, then 2026-12-02 14:05 failed'));
  } finally { m.restore(); }
});

test('versions survive, pair-wise dotted phones do not (fix round 2)', () => {
  for (const s of ['1.9.0', '10.0.26100', 'Chrome 120.0.6099.109', '1.8.2-beta.1', 'app 1.2.3 on 10.0.26100.1234']) {
    assert.strictEqual(scrub(s), s, s);
  }
  for (const s of ['91.23.45.67', '77.44.55.66', '94.22.33.44', '91.12.34567']) {
    assert.strictEqual(scrub(`call ${s} now`), 'call <phone> now', s);
  }
});

test('UNC paths: the machine name becomes <host>, the share stays; URLs, user paths, dates and versions are untouched', () => {
  const { scrub } = require('../electron/telemetry/scrub');
  const R = String.raw;
  assert.strictEqual(scrub(R`open \\ANI-PC\share\x.db failed`), R`open \\<host>\share\x.db failed`);
  assert.strictEqual(scrub('open //ANI-PC/share/x'), 'open //<host>/share/x');
  assert.strictEqual(scrub(R`\\Համակարգիչ-1\backup\a`), R`\\<host>\backup\a`);
  assert.strictEqual(scrub(R`\\192.168.1.5\share`), R`\\<host>\share`); // an IP is replaced as well
  assert.strictEqual(scrub(R`p=\\\\ANI-PC\\share`), R`p=\\\\<host>\\share`); // JSON-escaped
  assert.strictEqual(scrub('see https://example.com/a/b'), 'see https://example.com/a/b');
  assert.strictEqual(scrub(R`C:\Users\ani.p\AppData\x`), R`C:\Users\<user>\AppData\x`);
  assert.strictEqual(scrub('2026-12-02T14:05:33Z v1.9.0 Windows 10.0.26100'), '2026-12-02T14:05:33Z v1.9.0 Windows 10.0.26100');
});
