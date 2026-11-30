'use strict';

// Which networks may connect to the server. ALLOWED_NETS is a comma-separated list of addresses and CIDR ranges
// ("10.100.110.0/24, 192.168.1.20"). This computer itself (127.0.0.0/8, ::1) is always allowed, because the tunnel or
// reverse proxy runs here. Nothing set: everybody who can reach the port may connect.

const net = require('node:net');

/** Parse "10.100.110.0/24, 192.168.1.20, fd00::/8" into a check function, or null for "no limit". Throws on a bad entry. */
function createNetAllow(spec) {
  const entries = String(spec || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!entries.length) return null;
  const list = new net.BlockList();
  list.addSubnet('127.0.0.0', 8, 'ipv4');
  list.addAddress('::1', 'ipv6');
  for (const entry of entries) {
    const [addr, bits, extra] = entry.split('/');
    const family = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null;
    const max = family === 'ipv4' ? 32 : 128;
    const prefix = bits === undefined ? max : Number(bits);
    if (!family || extra !== undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > max || (bits !== undefined && bits.trim() === '')) {
      throw new Error(`ALLOWED_NETS: "${entry}" is not an address or a range like 10.100.110.0/24`);
    }
    if (prefix === max) list.addAddress(addr, family); else list.addSubnet(addr, prefix, family);
  }
  return (remote) => {
    let addr = String(remote || '');
    if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(addr)) addr = addr.slice(7); // IPv4 seen through an IPv6 socket
    const family = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null;
    return family ? list.check(addr, family) : false;
  };
}

module.exports = { createNetAllow };
