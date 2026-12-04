// «Անհատական»: individual-lesson students, their monthly packages and lessons.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const period = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;

function addIndividual(service, extra = {}) {
  return ok(
    service.call('individual.save', {
      first_name: 'Դավիթ', last_name: 'Նահապետյան', parent_first_name: 'Արփինե', birth_year: 2013, parent_phone: '094828820',
      coach: 'Տիգրան Ասլանյան', service: 'Ֆուտբոլ անհ. 4', join_date: `${period}-01`, ...extra,
    })
  ).id;
}

test('an individual student gets this month’s package at the service price and stays out of the students list', () => {
  const { service } = makeService();
  seed(service);
  const id = addIndividual(service);
  const list = ok(service.call('individual.list', { month: period }));
  assert.equal(list.rows.length, 1);
  const row = list.rows[0];
  assert.equal(row.id, id);
  assert.equal(row.birth_year, 2013);
  assert.equal(row.package.amount, 24000);
  assert.equal(row.package.description, 'Ֆուտբոլ անհ. 4');
  assert.equal(row.package.status, 'unpaid');
  // Not in the students list / summary.
  const students = ok(service.call('students.list', {}));
  assert.ok(!students.some((s) => s.id === id));
  assert.equal(ok(service.call('students.summary')).total, 1);
});

test('lessons count toward the month shown, including a date from another month', () => {
  const { service } = makeService();
  const id = addIndividual(service);
  ok(service.call('individual.lesson', { studentId: id, date: `${period}-03`, period }));
  ok(service.call('individual.lesson', { studentId: id, date: '2020-01-29', period }));
  let row = ok(service.call('individual.list', { month: period })).rows[0];
  assert.deepEqual(row.lessons.map((l) => l.date), ['2020-01-29', `${period}-03`]);
  ok(service.call('individual.lesson', { studentId: id, date: `${period}-03`, on: false }));
  row = ok(service.call('individual.list', { month: period })).rows[0];
  assert.equal(row.lessons.length, 1);
});

test('changing the service or the price list reprices the unpaid package', () => {
  const { service } = makeService();
  const id = addIndividual(service);
  const s = ok(service.call('individual.get', { id }));
  ok(service.call('individual.save', { ...s, service: 'Դարպասապահ 8' }));
  assert.equal(ok(service.call('individual.list', { month: period })).rows[0].package.amount, 48000);
  const prices = ok(service.call('individual.list', { month: period })).prices;
  ok(service.call('settings.update', { individual_prices: JSON.stringify({ ...prices, 'Դարպասապահ 8': 50000 }) }));
  assert.equal(ok(service.call('individual.list', { month: period })).rows[0].package.amount, 50000);
});

test('a package is paid like any monthly fee', () => {
  const { service } = makeService();
  addIndividual(service);
  const pkg = ok(service.call('individual.list', { month: period })).rows[0].package;
  ok(service.call('charges.markPaid', { ids: [pkg.id], amounts: { [pkg.id]: pkg.amount }, method: 'card' }));
  assert.equal(ok(service.call('individual.list', { month: period })).rows[0].package.status, 'paid');
});

test('a student is not carried into the next month by themselves; «addToMonth» adds them', () => {
  const { service } = makeService();
  const id = addIndividual(service);
  const next = (() => {
    const [y, m] = period.split('-').map(Number);
    return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
  })();
  // A full fee check (as on every read) makes no package for an individual student.
  ok(service.call('charges.list', {}));
  assert.equal(ok(service.call('individual.list', { month: next })).rows.length, 0);
  const students = ok(service.call('individual.list', { month: next })).students;
  assert.deepEqual(students.map((s) => s.id), [id]);

  // Stopped, then ordering again next month with another package: active again, at the new price.
  const s = ok(service.call('individual.get', { id }));
  ok(service.call('individual.save', { ...s, status: 'inactive' }));
  const r = ok(service.call('individual.addToMonth', { studentId: id, month: next, service: 'Ֆուտբոլ անհ. 8' }));
  assert.ok(r.chargeId);
  const row = ok(service.call('individual.list', { month: next })).rows[0];
  assert.equal(row.id, id);
  assert.equal(row.status, 'active');
  assert.equal(row.service, 'Ֆուտբոլ անհ. 8');
  assert.equal(row.package.amount, 40000);
  assert.equal(row.package.description, 'Ֆուտբոլ անհ. 8');
  // Adding again changes nothing.
  assert.equal(ok(service.call('individual.addToMonth', { studentId: id, month: next })).chargeId, r.chargeId);
});

test('a new student gets the package of the month they were added for', () => {
  const { service } = makeService();
  const id = addIndividual(service, { month: '2031-01', join_date: '2031-01-01' });
  assert.equal(ok(service.call('individual.list', { month: '2031-01' })).rows[0].id, id);
  assert.equal(ok(service.call('individual.list', { month: period })).rows.length, 0);
});

test('paying an individual month from the profile: full price (no holidays), the service on the charge', () => {
  const { service } = makeService();
  const id = addIndividual(service);
  ok(service.call('settings.update', { holidays: JSON.stringify([{ from: '2031-03-01', to: '2031-03-31' }]) }));
  const r = ok(service.call('charges.payMonths', { studentId: id, periods: ['2031-03'], amount: 24000, method: 'cash' }));
  assert.equal(r.total, 24000);
  const pkg = ok(service.call('individual.list', { month: '2031-03' })).rows[0].package;
  assert.equal(pkg.status, 'paid');
  assert.equal(pkg.amount, 24000);
  assert.equal(pkg.description, 'Ֆուտբոլ անհ. 4');
});

test('adding a student to a month with another package leaves the other months as bought', () => {
  const { service } = makeService();
  const id = addIndividual(service, { service: 'Ֆուտբոլ անհ. 8' });
  ok(service.call('individual.addToMonth', { studentId: id, month: '2031-01', service: 'Ֆուտբոլ անհ. 4' }));
  const now = ok(service.call('individual.list', { month: period })).rows[0].package;
  assert.equal(now.amount, 40000);
  assert.equal(now.description, 'Ֆուտբոլ անհ. 8');
  assert.equal(ok(service.call('individual.list', { month: '2031-01' })).rows[0].package.amount, 24000);
});

test('the regular student form cannot overwrite an individual student', () => {
  const { service } = makeService();
  const id = addIndividual(service);
  const r = service.call('students.save', { id, first_name: 'Ա', last_name: 'Բ', join_date: '2026-01-01', service: 'Առաջնություն' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'FORBIDDEN');
});

test('v44 removes only the untouched packages the app made by itself, from this month on', () => {
  const fs = require('fs');
  const path = require('path');
  const { openDatabase } = require('../electron/db');
  const { db, dir } = makeService();
  const prev = (() => {
    const [y, m] = period.split('-').map(Number);
    return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
  })();
  const add = (name, join) =>
    Number(
      db
        .prepare(`INSERT INTO students (individual, first_name, last_name, service, monthly_fee, join_date, status) VALUES (1, ?, 'X', 'Ֆուտբոլ անհ. 4', 24000, ?, 'active')`)
        .run(name, join).lastInsertRowid
    );
  const pkg = (sid, p, extra = {}) =>
    db
      .prepare(
        `INSERT INTO charges (student_id, kind, period, description, amount, due_date, created_by, status, note, paid_at)
         VALUES (?, 'monthly', ?, 'Ֆուտբոլ անհ. 4', ?, ?, ?, ?, ?, ?)`
      )
      .run(sid, p, extra.amount ?? 24000, `${p}-15`, extra.by ?? 'system', extra.status ?? 'unpaid', extra.note ?? null, extra.status === 'paid' ? `${p}-02` : null);
  const gone = add('Gone', '2020-01-01');
  pkg(gone, period);
  const lesson = add('Lesson', '2020-01-01');
  pkg(lesson, period);
  db.prepare(`INSERT INTO individual_lessons (student_id, period, date) VALUES (?, ?, ?)`).run(lesson, period, `${period}-01`);
  const noted = add('Noted', '2020-01-01');
  pkg(noted, period, { note: '[ՀԴՄ վերադարձ]' });
  const paid = add('Paid', '2020-01-01');
  pkg(paid, period, { status: 'paid' });
  const priced = add('Priced', '2020-01-01');
  pkg(priced, period, { amount: 20000 });
  const byHand = add('ByHand', '2020-01-01');
  pkg(byHand, period, { by: 'Operator' });
  const fresh = add('Fresh', `${period}-01`);
  pkg(fresh, period);
  pkg(gone, prev); // an earlier month stays
  db.exec('PRAGMA user_version = 43');
  db.close();
  const db2 = openDatabase(path.join(dir, 'test.db'));
  const left = db2.prepare(`SELECT student_id, period FROM charges`).all().map((c) => `${c.student_id}:${c.period}`);
  assert.ok(!left.includes(`${gone}:${period}`), 'the untouched system package is removed');
  assert.ok(left.includes(`${gone}:${prev}`));
  for (const sid of [lesson, noted, paid, priced, byHand, fresh]) assert.ok(left.includes(`${sid}:${period}`), `kept ${sid}`);
  assert.equal(db2.prepare(`SELECT details FROM activity_log WHERE action = 'individual.cleanup'`).get().details, '1');
  db2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a service without a package price is refused', () => {
  const { service } = makeService();
  const r = service.call('individual.save', { first_name: 'Ա', last_name: 'Բ', service: 'Առաջնություն' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'SERVICE_REQUIRED');
});

test('the statistics and individual reports build their Excel workbooks', async () => {
  const ExcelJS = require('exceljs');
  const { buildWorkbook } = require('../electron/xlsx');
  const { dictionaries } = await import('../electron/locales.mjs');
  const { translator } = await import('../electron/reportSheets.mjs');
  const { statsSheets, individualSheets } = await import('../src/components/ReportBooks.mjs');
  const t = translator(dictionaries, 'hy');
  const { service } = makeService();
  seed(service);
  const id = addIndividual(service);
  ok(service.call('individual.lesson', { studentId: id, date: `${period}-03`, period }));

  const stats = ok(service.call('stats.sheet', { from: `${period}-01`, to: `${period}-28` }));
  assert.equal(stats.months.length, 1);
  assert.equal(stats.months[0].active, 1);
  assert.equal(stats.months[0].ind_active, 1);
  assert.equal(stats.months[0].ind_lessons, 1);
  assert.equal(stats.months[0].ind_bought, 4);
  const read = async (sheets) => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await buildWorkbook({ sheets }));
    return wb;
  };
  const statsBook = await read(statsSheets(stats, t, { title: 'T', subtitle: 'S' }));
  assert.equal(statsBook.worksheets.length, 6);

  const ind = ok(service.call('individual.sheet', { from: period, to: period }));
  const indBook = await read(individualSheets(ind, t, { title: 'T', subtitle: 'S' }));
  assert.equal(indBook.worksheets.length, 4); // the month + by coach + by student + unused
  const grid = indBook.worksheets[0];
  assert.equal(grid.getRow(5).getCell(2).value, 'Դավիթ Նահապետյան');
  const unused = indBook.worksheets[3];
  assert.equal(unused.getRow(5).getCell(7).value, 3); // 4 bought, 1 given
});
