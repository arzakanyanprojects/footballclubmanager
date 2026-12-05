// «Գնացուցակ»: the «Ուսումնամարզական» and «Առաջնություն» prices are stored settings, not linked to anything yet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, ok, seed } = require('./helpers');

test('training and championship prices are saved and read back, and change no group fee', () => {
  const { service } = makeService();
  seed(service);
  const feesBefore = ok(service.call('groups.list')).map((g) => [g.id, g.monthly_fee]);
  ok(service.call('settings.update', { price_training: '30000', price_championship: '35000' }));
  const s = ok(service.call('settings.get'));
  assert.equal(s.price_training, '30000');
  assert.equal(s.price_championship, '35000');
  assert.deepEqual(ok(service.call('groups.list')).map((g) => [g.id, g.monthly_fee]), feesBefore);
});
