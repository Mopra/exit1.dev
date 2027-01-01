'use strict';
/**
 * Keeps a test run away from production. Loaded before every test file with
 * --require (see the test scripts in functions/package.json and vps/package.json).
 *
 * Backend code takes Google's default login, and on a developer machine that is
 * the real project. A function a test forgot to stub then reads or deletes
 * production data. So, for the test process and every Node process it starts:
 *   1. the login is a fake key, and the project is offline-test,
 *   2. a connection to anything but this machine is refused before it starts,
 *      host names are not even looked up,
 *   3. each refusal is printed, and it fails the test file. A test whose code
 *      swallows the error would pass otherwise.
 *
 * To fix a file that fails here: replace the call that wants to leave.
 */
const dgram = require('node:dgram');
const dns = require('node:dns');
const net = require('node:net');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

const INSTALLED = Symbol.for('exit1.test-offline');

function isLoopback(address) {
  const host = String(address).toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d)/, '');
  // The wildcard addresses are what a server listens on; connecting to them stays on this machine.
  return host === 'localhost' || host === '::1' || host === '::' || host === '0.0.0.0' ||
    (net.isIPv4(host) && host.startsWith('127.'));
}

/** An address in another spelling (0x7f.1, 2130706433). The system reads it without asking a DNS server. */
const isNumeric = (host) => /^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}$/i.test(String(host));

/** Names that may go to the system's lookup. What comes back is still judged by address. */
const staysHere = (host) => !host || net.isIP(host) !== 0 || isLoopback(host) || isNumeric(host);

function install() {
  process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(__dirname, 'test-offline-key.json');
  process.env.GCLOUD_PROJECT = 'offline-test';
  process.env.GOOGLE_CLOUD_PROJECT = 'offline-test';
  delete process.env.FIREBASE_CONFIG;

  // Node processes started from here get the same block.
  const flag = `--require "${__filename.replace(/\\/g, '/')}"`;
  const options = process.env.NODE_OPTIONS ?? '';
  if (!options.includes(flag)) process.env.NODE_OPTIONS = `${options} ${flag}`.trim();

  let refused = 0;
  const refuse = (target) => {
    refused++;
    const from = (new Error().stack ?? '').split('\n').slice(1)
      .filter((line) => !line.includes(__filename) && !line.includes('(node:') && !line.includes('at node:')).slice(0, 4);
    process.stderr.write(`\nREFUSED NETWORK CONNECTION to ${target}, from ${process.argv[1] ?? 'node'}\n${from.join('\n')}\n`);
    return Object.assign(new Error(`Tests may not use the network: connection to ${target} refused (functions/scripts/test-offline.cjs)`), {
      code: 'ERR_TEST_OFFLINE',
    });
  };
  process.on('exit', (code) => {
    if (refused > 0 && code === 0) process.exitCode = 1;
  });

  // DNS. Results a test supplies itself (a replaced dns.lookup, a `lookup`
  // option) are judged by address, below.
  const realLookup = dns.lookup;
  const guardedLookup = function lookup(hostname, options, callback) {
    const done = typeof options === 'function' ? options : callback;
    if (staysHere(hostname)) return realLookup.apply(this, arguments);
    const error = refuse(hostname);
    process.nextTick(done, error);
    return {};
  };
  dns.lookup = guardedLookup;
  const realPromiseLookup = dns.promises.lookup;
  dns.promises.lookup = async function lookup(hostname, ...rest) {
    if (staysHere(hostname)) return realPromiseLookup.call(this, hostname, ...rest);
    throw refuse(hostname);
  };

  // TCP, and with it HTTP, HTTPS, HTTP/2, gRPC and fetch: they all end here.
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    // net.connect() passes one array with the normalized arguments in it.
    const list = Array.isArray(args[0]) ? args[0] : args;
    const first = list[0];
    const isOptions = first !== null && typeof first === 'object';
    const pipe = isOptions ? first.path : typeof first === 'string' && Number.isNaN(Number(first)) ? first : undefined;
    if (pipe) return realConnect.apply(this, args);

    const host = (isOptions ? first.host : typeof list[1] === 'string' ? list[1] : undefined) || 'localhost';
    const port = isOptions ? first.port : first;
    if (isLoopback(host)) return realConnect.apply(this, args);

    const lookup = (isOptions && first.lookup) || dns.lookup;
    if (net.isIP(host) || (lookup === guardedLookup && !isNumeric(host))) {
      const error = refuse(`${host}:${port}`);
      process.nextTick(() => this.destroy(error));
      return this;
    }
    first.lookup = (name, options, callback) => lookup(name, options, (error, address, family) => {
      if (error) return callback(error);
      const addresses = Array.isArray(address) ? address.map((a) => a.address) : [address];
      const outside = addresses.find((a) => !isLoopback(a));
      if (outside !== undefined) return callback(refuse(`${host}:${port} (${outside})`));
      return callback(null, address, family);
    });
    return realConnect.apply(this, args);
  };

  // UDP.
  const realSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function send(...args) {
    const at = args.findIndex((a, i) => i > 0 && typeof a === 'string');
    if (at > 0 && !isLoopback(args[at])) {
      const error = refuse(`udp ${args[at]}`);
      const callback = args.find((a) => typeof a === 'function');
      process.nextTick(() => (callback ? callback(error) : this.emit('error', error)));
      return undefined;
    }
    return realSend.apply(this, args);
  };
  const realUdpConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function connect(port, address, callback) {
    if (typeof address === 'string' && !isLoopback(address)) throw refuse(`udp ${address}:${port}`);
    return realUdpConnect.call(this, port, address, callback);
  };

  syncBuiltinESMExports();
}

if (!globalThis[INSTALLED]) {
  globalThis[INSTALLED] = true;
  install();
}
