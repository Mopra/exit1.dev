// The block that keeps test runs away from production (scripts/test-offline.cjs).
// Each case is a test file of its own, run the way the suite runs its files,
// that forgot a stub. Nothing leaves this machine: that is what is tested.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FUNCTIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUARD = path.join(FUNCTIONS_DIR, 'scripts', 'test-offline.cjs');
const TMP = mkdtempSync(path.join(os.tmpdir(), 'exit1 offline '));
after(() => rmSync(TMP, { recursive: true, force: true }));

let count = 0;
/** Runs `body` as a CommonJS test file under `node --require guard --test`. */
function runFile(body) {
  const file = path.join(TMP, `case-${++count}.test.cjs`);
  writeFileSync(file, `
const test = require('node:test');
const { createRequire } = require('node:module');
const need = createRequire(${JSON.stringify(path.join(FUNCTIONS_DIR, 'package.json'))});
test('case', async () => { ${body} });
`);
  const env = { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: '', GCLOUD_PROJECT: 'exit1-dev' };
  // As a fresh shell: not inside this test run, and without the block it passed on.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, ['--require', GUARD, '--test', '--test-timeout=60000', '--test-force-exit', file], { cwd: TMP, env });
    let text = '';
    proc.stdout.on('data', (d) => (text += d));
    proc.stderr.on('data', (d) => (text += d));
    proc.on('close', (status) => resolve({ status, text }));
  });
}

const refused = {
  'a BigQuery query, its error swallowed': ['googleapis.com', `
    const { BigQuery } = need('@google-cloud/bigquery');
    await new BigQuery({ projectId: 'exit1-dev' }).query('SELECT 1').catch(() => {});`],
  'a Firestore read, over gRPC': ['googleapis.com', `
    const { initializeApp, applicationDefault } = need('firebase-admin/app');
    initializeApp({ credential: applicationDefault() });
    // gRPC keeps trying, so wait for the first refusal and not for an answer.
    const first = new Promise((r) => {
      const write = process.stderr.write;
      process.stderr.write = function (chunk, ...rest) {
        if (String(chunk).includes('REFUSED')) setImmediate(r);
        return write.call(this, chunk, ...rest);
      };
    });
    need('firebase-admin/firestore').getFirestore().doc('a/b').get().catch(() => {});
    await first;`],
  'fetch': ['example.com:443', `await fetch('https://example.com').catch(() => {});`],
  'a plain address': ['192.0.2.1:80', `await new Promise((r) => require('node:net').connect(80, '192.0.2.1').on('error', r));`],
  'a lookup the code brings itself': ['192.0.2.1', `
    const lookup = (h, o, cb) => (o.all ? cb(null, [{ address: '192.0.2.1', family: 4 }]) : cb(null, '192.0.2.1', 4));
    await new Promise((r) => require('node:https').get({ host: 'site.test', lookup }).on('error', r));`],
  'a name lookup': ['example.com', `await require('node:dns').promises.lookup('example.com').catch(() => {});`],
  'UDP': ['udp 192.0.2.1', `
    const s = require('node:dgram').createSocket('udp4');
    await new Promise((r) => s.send('x', 9, '192.0.2.1', r)); s.close();`],
  'a Node process the test starts': ['192.0.2.1:80', `
    const out = require('node:child_process').spawnSync(process.execPath, ['-e', "require('node:net').connect(80, '192.0.2.1').on('error', () => {})"], { encoding: 'utf8' });
    process.stderr.write(out.stderr); if (out.status !== 0) throw new Error('child failed');`],
};
for (const [name, [target, body]] of Object.entries(refused)) {
  test(`refused, printed, and the file fails: ${name}`, async () => {
    const { status, text } = await runFile(body);
    assert.match(text, /REFUSED NETWORK CONNECTION to /);
    assert.ok(text.includes(target), text);
    assert.notEqual(status, 0, text);
  });
}

test('this machine stays reachable, and the login is the fake one', async () => {
  const { status, text } = await runFile(`
    const http = require('node:http');
    const assert = require('node:assert/strict');
    const server = http.createServer((_, res) => res.end('ok'));
    await new Promise((r) => server.listen(0, r));
    const port = server.address().port;
    assert.equal(await (await fetch('http://127.0.0.1:' + port)).text(), 'ok');
    assert.equal(await (await fetch('http://localhost:' + port)).text(), 'ok');
    const lookup = (h, o, cb) => (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
    await new Promise((ok, no) => http.get({ host: 'site.test', port, lookup }, (res) => { res.resume(); ok(); }).on('error', no));
    server.closeAllConnections(); server.close();
    assert.match(process.env.GOOGLE_APPLICATION_CREDENTIALS, /test-offline-key\\.json$/);
    assert.equal(process.env.GCLOUD_PROJECT, 'offline-test');`);
  assert.equal(status, 0, text);
  assert.doesNotMatch(text, /REFUSED/);
});

test('every test script loads the block, and this run has it', () => {
  assert.match(process.env.GOOGLE_APPLICATION_CREDENTIALS ?? '', /test-offline-key\.json$/);
  const scripts = JSON.parse(readFileSync(path.join(FUNCTIONS_DIR, 'package.json'), 'utf8')).scripts;
  for (const [name, command] of Object.entries(scripts)) {
    for (const part of command.split('&&').filter((c) => c.includes(' --test'))) {
      assert.ok(part.includes('--require ./scripts/test-offline.cjs'), `${name}: ${part}`);
    }
  }
  const vps = path.join(FUNCTIONS_DIR, '..', 'vps', 'package.json');
  if (existsSync(vps)) assert.ok(JSON.parse(readFileSync(vps, 'utf8')).scripts.test.includes('--require ../functions/scripts/test-offline.cjs'));
});
