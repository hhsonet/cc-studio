'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNetAllow } = require('../lib/netallow');

test('no setting means no limit', () => {
  assert.equal(createNetAllow(''), null);
  assert.equal(createNetAllow(undefined), null);
  assert.equal(createNetAllow(' , '), null);
});

test('a range, a single address and this computer are allowed; everything else is not', () => {
  const ok = createNetAllow('10.100.110.0/24, 192.168.1.20');
  for (const a of ['10.100.110.1', '10.100.110.254', '192.168.1.20', '127.0.0.1', '127.5.5.5', '::1', '::ffff:10.100.110.42', '::ffff:127.0.0.1']) assert.equal(ok(a), true, a);
  for (const a of ['10.100.111.1', '10.100.109.255', '192.168.1.21', '8.8.8.8', '172.17.0.2', '::ffff:8.8.8.8', '2001:db8::1', 'garbage', '', undefined]) assert.equal(ok(a), false, String(a));
});

test('IPv6 ranges work', () => {
  const ok = createNetAllow('fd00::/8');
  assert.equal(ok('fd12::1'), true);
  assert.equal(ok('fe80::1'), false);
  assert.equal(ok('::1'), true);
});

test('a bad entry stops the server from starting', () => {
  for (const bad of ['10.100.110.0/33', 'hello', '10.100.110.0/', '10.1.1.1/8/9', '10.100.110.0/-1', '::1/129']) {
    assert.throws(() => createNetAllow(bad), /ALLOWED_NETS/, bad);
  }
});
