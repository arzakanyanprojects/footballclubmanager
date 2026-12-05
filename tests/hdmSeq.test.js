// ՀԴՄ code 104: the device refuses a request whose `seq` is not above the last one it accepted (e.g. ՀԾ printed
// with its own, bigger numbers, or another computer's clock is ahead). The app uses milliseconds since 1970, saves
// its highest number and, on 104, tries again a little higher (minutes at most).
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const hdm = require('../electron/hdm');

const { passwordKey, encrypt, decrypt } = hdm._protocol;
const SESSION_KEY = Buffer.alloc(24, 7);

// A fake ՀԴՄ that remembers the highest seq it accepted (starting at `minSeq`) and answers 104 below it.
function fakeDevice(minSeq) {
  const dev = { last: minSeq, refused: 0, receipts: 0, seqs: [] };
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 12) {
        const op = buf[8];
        const len = buf.readUInt16BE(10);
        if (buf.length < 12 + len) return;
        const payload = buf.subarray(12, 12 + len);
        buf = buf.subarray(12 + len);
        const answer = (code, body) => {
          const data = body ? encrypt(op <= 2 ? passwordKey('pw') : SESSION_KEY, body) : Buffer.alloc(0);
          const h = Buffer.alloc(11);
          h.writeUInt16BE(code, 5);
          h.writeUInt16BE(data.length, 7);
          sock.write(Buffer.concat([h, data]));
        };
        if (op === 1) {
          answer(200, { list: { c: [{ id: 1, name: 'A', deps: [1] }], d: [{ id: 1, name: 'D', type: 1 }] } });
          continue;
        }
        if (op === 2) {
          answer(200, { key: SESSION_KEY.toString('base64') });
          continue;
        }
        const body = decrypt(SESSION_KEY, payload);
        if (!(body.seq > dev.last)) {
          dev.refused++;
          answer(104);
          continue;
        }
        dev.last = body.seq;
        dev.seqs.push(body.seq);
        if (op === 4) {
          dev.receipts++;
          answer(200, { rseq: dev.receipts, crn: 1, fiscal: 2, total: 30000, time: Date.now() });
        } else answer(200);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ dev, server, port: server.address().port })));
}

const settings = (port) => ({ ...hdm.DEFAULTS, enabled: true, mode: 'device', host: '127.0.0.1', port, hdmPassword: 'pw', cashier: '1', password: '1', dep: '1' });
const receipt = { items: [{ amount: 30000 }], total: 30000, method: 'cash' };
const nowSeq = () => Date.now() - hdm._seq.SEQ_EPOCH;

test('ՀԾ printed a minute ago (its seq = milliseconds since 1970): our receipt goes straight through', async () => {
  hdm._seq.last = 0;
  const { dev, server, port } = await fakeDevice(Date.now() - 60e3);
  try {
    const r = await hdm.printReceipt(settings(port), receipt);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(dev.receipts, 1);
    assert.equal(dev.refused, 0);
  } finally {
    server.close();
  }
});

test('another computer a couple of minutes ahead: retried a little higher, prints once, device not pushed far', async () => {
  hdm._seq.last = 0;
  const { dev, server, port } = await fakeDevice(nowSeq() + 2 * 60e3);
  try {
    const r = await hdm.printReceipt(settings(port), receipt);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(dev.receipts, 1);
    assert.ok(dev.refused >= 1);
    assert.ok(dev.last < nowSeq() + 30 * 60e3, 'never more than half an hour ahead');
    // The next receipt goes straight through: the number stays above the device's.
    const before = dev.refused;
    assert.equal((await hdm.printReceipt(settings(port), receipt)).ok, true);
    assert.equal(dev.refused, before);
  } finally {
    server.close();
  }
});

test('the highest seq is saved and read back after a restart, even with the clock behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdmseq-'));
  const file = path.join(dir, 'hdm-seq.json');
  hdm._seq.last = 0;
  hdm.setSeqFile(file);
  const { dev, server, port } = await fakeDevice(0);
  try {
    assert.equal((await hdm.printReceipt(settings(port), receipt)).ok, true);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).last;
    assert.equal(saved, dev.last);
    hdm._seq.last = 0; // a restart
    hdm.setSeqFile(file);
    assert.equal(hdm._seq.last, saved);
  } finally {
    server.close();
    hdm.setSeqFile(path.join(dir, 'none.json'));
    hdm._seq.last = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a device hours ahead: a clear HDM_SEQ error, nothing printed, its number left alone', async () => {
  hdm._seq.last = 0;
  const far = nowSeq() + 3 * 3600e3;
  const { dev, server, port } = await fakeDevice(far);
  try {
    const r = await hdm.printReceipt(settings(port), receipt);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'HDM_SEQ');
    assert.equal(r.uncertain, false);
    assert.equal(dev.receipts, 0);
    assert.equal(dev.last, far);
    // The refused numbers are not kept: pressing "try again" doesn't climb towards the device's number.
    assert.ok(hdm._seq.last <= nowSeq() + 1000, `kept ${hdm._seq.last - nowSeq()} ms ahead`);
    assert.equal((await hdm.printReceipt(settings(port), receipt)).error, 'HDM_SEQ');
    assert.ok(hdm._seq.last <= nowSeq() + 1000);
    assert.equal(dev.receipts, 0);
  } finally {
    server.close();
  }
});

test('never more than 15 minutes past our clock: a device 20 minutes ahead is refused with HDM_SEQ', async () => {
  hdm._seq.last = 0;
  const { dev, server, port } = await fakeDevice(nowSeq() + 20 * 60e3);
  try {
    assert.equal((await hdm.printReceipt(settings(port), receipt)).error, 'HDM_SEQ');
    assert.equal(dev.receipts, 0);
  } finally {
    server.close();
  }
});

test('"test connection" shows HDM_SEQ when the device refuses our numbers, ok otherwise', async () => {
  hdm._seq.last = 0;
  const ahead = await fakeDevice(nowSeq() + 3 * 3600e3);
  const fine = await fakeDevice(nowSeq() - 60e3);
  try {
    const bad = await hdm.testConnection(settings(ahead.port));
    assert.equal(bad.ok, true);
    assert.equal(bad.result.login, 'HDM_SEQ');
    hdm._seq.last = 0;
    const good = await hdm.testConnection(settings(fine.port));
    assert.equal(good.result.login, 'ok');
    assert.equal(good.result.operators.length, 1);
  } finally {
    ahead.server.close();
    fine.server.close();
  }
});
