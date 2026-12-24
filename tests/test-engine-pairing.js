// An application paired once with an engine elsewhere finds it again after either of them restarted
// (#229). The engine keeps a public key, and what it is asked to trust is tried here from both sides:
// a real SSH server, a real control plane behind it, restarted on the same port.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { across, linkAcross, startForwardingSshd, until } from './helpers/forwarding-sshd.js';

const home = fs.mkdtempSync('/tmp/pa-');
process.env.SSH_MANAGER_HOME = home;
process.env.SSH_MANAGER_KEY_SOURCE = 'file';
process.env.SSH_MANAGER_KNOWN_HOSTS = path.join(home, 'known_hosts');
process.env.SSH_LOG_FILE = path.join(home, 'log');
process.env.SSH_HISTORY_FILE = path.join(home, 'history');
delete process.env.SSH_AUTH_SOCK;

const { ControlPlane } = await import('../src/control-plane.js');
const { requestDecision, buildRequest } = await import('../src/approval.js');
const { RemoteEngine } = await import('../src/remote-engine.js');
const { PairedApps, PairingFile, pairingKeys, signChallenge, provesEngine } = await import('../src/engine-pairing.js');
const { SecretStore } = await import('../src/secret-store.js');
const { ownFiles, writeTarget } = await import('../src/own-files.js');

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const engineFile = path.join(home, 'paired-apps.json');
const appFile = path.join(home, 'remote-engine.json');
const onDisk = () => fs.readdirSync(home, { withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => fs.readFileSync(path.join(home, entry.name), 'utf8')).join('\n');

/** Read from the folder, and from the open file: a check by name, then a write, is a race to a code scanner. */
const isThere = file => fs.readdirSync(home).includes(path.basename(file));
const modeOf = file => {
  const fd = fs.openSync(file, 'r');
  try { return fs.fstatSync(fd).mode & 0o777; } finally { fs.closeSync(fd); }
};

const sshd = await startForwardingSshd();
const servers = { nas: { name: 'nas', host: '127.0.0.1', port: sshd.port, user: 'u', password: 'p' } };
const remoteSocket = path.join(home, 'remote.sock');
const startEngine = async (port, options = {}) => {
  const plane = new ControlPlane({ socketPath: remoteSocket, port, auditPaths: [], vaultPath: path.join(home, 'remote.json'), ...options });
  const { url } = await plane.start();
  return { plane, link: linkAcross(url), token: new URL(url).searchParams.get('token'), origin: new URL(url).origin };
};
const ask = command => requestDecision(
  buildRequest({ name: 'prod', host: 'h', user: 'u' }, 'ssh_execute', { command }, command),
  { socketPath: remoteSocket, timeoutMs: 8000 });
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const store = new SecretStore(path.join(home, 'vault.json'));
/** An application as it is after a launch: nothing in memory, only what it left on the disk. */
const launch = (options = {}) => new RemoteEngine({
  loadServers: () => servers, retryMs: [30, 60],
  pairing: new PairingFile({ seal: text => store.seal(text), open: sealed => store.open(sealed) }), ...options,
});

const cli = fileURLToPath(new URL('../cli/control.js', import.meta.url));
const control = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

let engine = await startEngine(0);
const port = Number(new URL(engine.origin).port);
await engine.plane.stop();
engine = await startEngine(port);
let app = launch();

try {
  // ── what the engine believes ────────────────────────────────────────────
  {
    const apps = new PairedApps();
    const mine = pairingKeys();
    assert.match(mine.privateKey, /PRIVATE KEY/);
    const nonce = 'a'.repeat(32);
    const { id, engineKey } = apps.add({ name: 'My \u001b[31mMac\nnight\u202e', publicKey: mine.publicKey });
    assert.equal(apps.list()[0].name, 'My [31mMac night', 'no control character reaches a terminal');
    assert.ok(!fs.readFileSync(engineFile, 'utf8').includes(mine.privateKey.split('\n')[1]), 'never the key of the application');
    const { challenge, proof } = apps.challenge({ id, nonce }, 8722);
    assert.equal(provesEngine(engineKey, { id, port: 8722, nonce, challenge }, proof), true);
    for (const [other, key = engineKey] of [[{ port: 8723 }], [{ nonce: 'b'.repeat(32) }], [{ challenge: `${challenge}0` }], [{ id: 'x' }],
      [{}, mine.publicKey], [{}, 'nope']]) assert.equal(provesEngine(key, { id, port: 8722, nonce, challenge, ...other }, proof), false);
    for (const odd of [undefined, null, 1, '', 'x']) assert.equal(provesEngine(engineKey, { id, port: 8722, nonce, challenge }, odd), false);
    const stranger = apps.challenge({ id: 'f'.repeat(16), nonce }, 8722);
    assert.equal(stranger.challenge, 'refused', 'an application it does not know is told so, with a proof');
    assert.equal(provesEngine(engineKey, { id: 'f'.repeat(16), port: 8722, nonce, challenge: 'refused' }, stranger.proof), true);
    for (const odd of [{}, { id }, { id: 'x', nonce }, { id: 'f'.repeat(300), nonce }, { id, nonce: 'short' }, { id, nonce: 'z'.repeat(32) }, { id: 1, nonce }]) {
      assert.equal(apps.challenge(odd, 8722), null, JSON.stringify(odd));
    }
    if (process.platform !== 'win32') assert.equal(modeOf(engineFile), 0o600);
    const answer = (over = {}, key = mine.privateKey) => {
      const said = { id, port: 8722, challenge: apps.challenge({ id, nonce }, 8722).challenge, ...over };
      return { id: said.id, challenge: said.challenge, signature: signChallenge(key, said) };
    };
    const good = answer();
    assert.equal(apps.verify(good, 8722), id);
    assert.equal(apps.verify(good, 8722), null, 'an answer serves once');
    assert.equal(apps.verify(answer(), 8723), null, 'an answer meant for another port is one relayed from there');
    assert.equal(apps.verify(answer({}, pairingKeys().privateKey), 8722), null, 'another key');
    assert.equal(apps.verify(answer({ id: 'f'.repeat(16) }), 8722), null, 'another application');
    assert.equal(apps.verify(answer({ challenge: new PairedApps().challenge({ id, nonce }, 8722).challenge }), 8722), null, 'a challenge of another run');
    const [expiry, ...rest] = apps.challenge({ id, nonce }, 8722).challenge.split('.');
    assert.equal(apps.verify(answer({ challenge: [Number(expiry) + 1, ...rest].join('.') }), 8722), null, 'a challenge made longer');
    const later = new PairedApps({ now: () => Date.now() + 120_000 });
    const early = apps.challenge({ id, nonce }, 8722).challenge;
    later.secret = apps.secret;
    assert.equal(later.verify(answer({ challenge: early }), 8722), null, 'a challenge that has expired');
    for (const odd of [{}, { id }, { id, challenge: 1, signature: 2 }, { id, challenge: '..', signature: '' },
      { id, challenge: apps.challenge({ id, nonce }, 8722).challenge, signature: 'x' }, { ...answer(), signature: null }]) assert.equal(apps.verify(odd, 8722), null);
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    for (const publicKey of [undefined, '', 'nope', rsa, ec, 'A'.repeat(100000)]) assert.throws(() => apps.add({ name: 'x', publicKey }), /key/i);
    for (let n = 1; n < 20; n++) apps.add({ name: `n${n}`, publicKey: pairingKeys().publicKey });
    assert.throws(() => apps.add({ name: 'one more', publicKey: pairingKeys().publicKey }), /20/);
    const late = answer();
    assert.equal(apps.remove(id), true);
    assert.equal(apps.remove(id), false);
    assert.equal(apps.verify(late, 8722), null, 'one that was removed');
    assert.equal(apps.challenge({ id, nonce }, 8722).challenge, 'refused');
    fs.writeFileSync(engineFile, '{"apps": [{"id":');
    assert.deepEqual(apps.list(), [], 'a file that cannot be read trusts nobody');
    assert.equal(apps.challenge({ id, nonce }, 8722), null, 'and is no reason to say that an application was removed');
    for (const args of [['--paired'], ['--unpair', 'all'], ['--unpair', id]]) {
      const { status, stdout, stderr } = control(...args);
      assert.deepEqual([status, /paired-apps\.json/.test(stderr), /Removed|No application/.test(stdout)], [1, true, false], `${args}: ${stdout}${stderr}`);
    }
    assert.throws(() => apps.add({ name: 'x', publicKey: pairingKeys().publicKey }), /paired-apps\.json/, 'and is not written over');
    fs.rmSync(engineFile);
  }
  ok('the engine takes one answer per challenge, signed by a paired key for its own port, and nothing else');

  {
    const own = ownFiles({ installRoot: path.join(home, 'elsewhere') });
    for (const file of [engineFile, appFile]) assert.throws(() => writeTarget(own, file), /own files/);
  }
  ok('no transfer writes the two files the pairing rests on');

  // ── without asking for it ───────────────────────────────────────────────
  await app.connect({ server: 'nas', link: engine.link });
  assert.equal(app.snapshot().paired, undefined);
  app.disconnect();
  assert.ok(!isThere(engineFile) && !isThere(appFile));
  await app.resume();
  assert.equal(app.snapshot().status, 'disconnected');
  for (const route of ['challenge', 'session']) {
    const response = await post(`${engine.origin}/api/pairings/${route}`, { id: 'f'.repeat(16), nonce: 'a'.repeat(32) });
    assert.deepEqual([response.status, await response.text()], [401, 'Missing or invalid token\n']);
  }
  ok('a plain connection pairs nothing and writes nothing, as before');

  // ── paired ──────────────────────────────────────────────────────────────
  await app.connect({ server: 'nas', link: engine.link, remember: true });
  assert.deepEqual([app.snapshot().status, app.snapshot().code], ['connected', undefined]);
  assert.deepEqual(app.snapshot().paired, { server: 'nas', port: across(port), fixedPort: true });
  const session = new URL(app.url).searchParams.get('token');
  assert.notEqual(session, engine.token, 'a paired application has a token of its own');
  assert.ok(!onDisk().includes(engine.token) && !onDisk().includes(session), 'no token on the disk');
  assert.ok(!fs.readFileSync(appFile, 'utf8').includes('PRIVATE KEY'), 'and no key in clear here');
  if (process.platform !== 'win32') assert.equal(modeOf(appFile), 0o600);
  assert.ok(!JSON.stringify(app.snapshot()).includes(JSON.parse(fs.readFileSync(appFile, 'utf8')).privateKey));
  const page = await (await fetch(app.url)).text();
  assert.ok(!page.includes(engine.token), 'the page is served with the token it was asked with');
  for (const [, asset] of page.matchAll(/(?:src|href)="(\/app\.(?:js|css)\?token=[^"]+)"/g)) {
    const response = await fetch(new URL(asset, app.url));
    assert.equal(response.status, 200);
    if (asset.startsWith('/app.css')) assert.ok(!(await response.text()).includes(engine.token));
  }
  ok('pairing leaves a public key there, an encrypted key here, and gives the application a token of its own');

  const local = new URL(app.url).port;
  await engine.plane.stop();
  await until(() => app.snapshot().status === 'reconnecting', 'the engine stopping is noticed');
  await until(() => app.snapshot().code === 'engine-unreachable', 'the reason it is not back is said');
  engine = await startEngine(port);
  const asked = ask('uptime');
  await until(() => app.snapshot().status === 'connected' && app.pending.length === 1, 'back after the engine restarted');
  assert.equal(app.snapshot().code, undefined);
  assert.equal(new URL(app.url).port, local, 'an open window keeps its address');
  assert.notEqual(new URL(app.url).searchParams.get('token'), session, 'with the token of this run');
  const at = new URL(app.url);
  assert.equal((await post(`${at.origin}/api/decide?${at.searchParams}`, { id: app.pending[0].id, decision: 'allow' })).status, 200);
  assert.equal((await asked).decision, 'allow');
  ok('the engine restarts: the application is back by itself, and decides');

  app.disconnect();
  app = launch();
  assert.deepEqual([app.snapshot().status, app.snapshot().paired?.server], ['disconnected', 'nas']);
  assert.equal(app.follow, true);
  await app.resume();
  assert.equal(app.snapshot().status, 'connected');
  ok('the application restarts: it finds the engine again, with no link');

  app.disconnect();
  await engine.plane.stop();
  app = launch();
  await app.resume();
  assert.equal(app.snapshot().status, 'reconnecting', 'an engine that is not up yet is waited for');
  assert.equal(app.url, null, 'and there is nothing to show meanwhile');
  engine = await startEngine(port);
  await until(() => app.snapshot().status === 'connected', 'the engine comes up later');
  ok('the application starts before the engine: it waits for it');

  app.leave();
  assert.equal(app.snapshot().status, 'disconnected');
  assert.equal(launch().follow, false, 'left on purpose: not followed at the next launch');
  assert.equal(launch().snapshot().paired.server, 'nas', 'but still paired');
  await app.resume();
  assert.equal(launch().follow, true);
  ok('leaving an engine is remembered, and keeps the pairing');

  // ── someone else on that port ───────────────────────────────────────────
  {
    // Another program of that machine takes the port while the engine is away, and passes everything on to
    // the engine, which started elsewhere: it would read the token out of the answer.
    await engine.plane.stop();
    engine = await startEngine(0);
    const elsewhere = Number(new URL(engine.origin).port);
    const seen = [];
    const relay = http.createServer((req, res) => {
      const upstream = http.request({ host: '127.0.0.1', port: elsewhere, path: req.url, method: req.method, headers: req.headers }, answer => {
        let body = '';
        answer.on('data', chunk => { body += chunk; });
        answer.on('end', () => { seen.push(`${req.url} ${answer.statusCode} ${body}`); res.writeHead(answer.statusCode, answer.headers).end(body); });
      });
      req.pipe(upstream);
    });
    await new Promise(resolve => relay.listen(port, '127.0.0.1', resolve));
    await until(() => app.snapshot().code === 'pairing-mismatch', 'an engine on another port is not the one paired');
    assert.equal(app.snapshot().status, 'reconnecting');
    assert.ok(seen.length && seen.every(line => /^\/api\/pairings\/challenge 200 /.test(line)), seen.join('\n'));
    relay.closeAllConnections();
    await new Promise(resolve => relay.close(resolve));

    // Or it answers by itself, and agrees to everything.
    const asked = [];
    let refusing = false;
    const impostor = http.createServer((req, res) => {
      asked.push([req.method, req.url, req.headers['x-control-token']].join(' '));
      if (refusing === 401) return void res.writeHead(401).end('Missing or invalid token\n');
      if (req.url.startsWith('/api/events')) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n');
      res.writeHead(200, { 'content-type': 'application/json' });
      // Slowly, which leaves the connection open while it is not known yet.
      setTimeout(() => res.end(JSON.stringify({ challenge: refusing || 'x', proof: Buffer.alloc(64).toString('base64'), token: 'a'.repeat(48), pending: [{ id: 'fake', command: 'fake' }] })), 250);
    });
    await new Promise(resolve => impostor.listen(port, '127.0.0.1', resolve));
    await until(() => asked.length > 2, 'it is asked');
    assert.deepEqual([app.snapshot().status, app.snapshot().code, app.pending.length], ['reconnecting', 'pairing-mismatch', 0]);
    assert.ok(asked.every(line => line === 'POST /api/pairings/challenge '), asked.join('\n'));
    assert.ok(app.url, 'a window is still open on it');
    const before = asked.length;
    await until(() => asked.length > before, 'it is asked once more');
    await assert.rejects(fetch(app.url), 'which reaches nothing while the answer is awaited');
    assert.ok(asked.every(line => line === 'POST /api/pairings/challenge '), 'and tells it nothing');

    // Or it refuses: only the engine can say that this application was removed.
    for (refusing of ['refused', 401]) {
      const refusals = asked.length;
      app.leave();
      await app.resume();
      await until(() => asked.length > refusals + 1, 'a refusal without a proof is no answer');
      assert.deepEqual([app.snapshot().status, app.snapshot().code], ['reconnecting', 'pairing-mismatch']);
    }
    const leaving = launch({ pairing: Object.assign(new PairingFile({ seal: text => text, open: text => text }), { clear: () => {} }) });
    await leaving.forget();
    assert.deepEqual([leaving.snapshot().status, leaving.snapshot().code], ['disconnected', 'pairing-left']);
    impostor.closeAllConnections();
    await new Promise(resolve => impostor.close(resolve));

    await engine.plane.stop();
    engine = await startEngine(port);
    await until(() => app.snapshot().status === 'connected', 'the engine itself is found again');
  }
  {
    const { pairedApps } = engine.plane;
    const { verify } = pairedApps;
    app.disconnect();
    pairedApps.verify = () => null;
    await app.resume();
    assert.deepEqual([app.snapshot().status, app.snapshot().code], ['reconnecting', 'engine-unreachable'], 'an answer that came too late is given again');
    pairedApps.verify = verify;
    await until(() => app.snapshot().status === 'connected', 'the next one is taken');
  }
  ok('a program that takes the port is not taken for the engine: it gets no token, and shows nothing');

  // ── the way in, without a token ─────────────────────────────────────────
  for (const [method, route] of [['GET', '/api/pairings'], ['POST', '/api/pairings'], ['DELETE', '/api/pairings?id=x'],
    ['GET', '/api/pairings/session'], ['GET', '/api/state']]) {
    assert.equal((await fetch(`${engine.origin}${route}`, { method, ...(method === 'POST' && { body: '{}' }) })).status, 401, `${method} ${route}`);
  }
  assert.equal((await post(`${engine.origin}/api/pairings/session`, { id: 'x' })).status, 401);
  assert.equal((await post(`${engine.origin}/api/pairings/challenge`, { id: 'x', nonce: 'a'.repeat(32) })).status, 401);
  assert.equal((await post(`${engine.origin}/api/pairings/session`, { id: 'x'.repeat(10000) })).status, 413);
  assert.equal((await post(`${engine.origin}/api/pairings?token=${engine.token}`, { name: 'x', publicKey: 'x' })).status, 400);
  const rebound = await new Promise((resolve, reject) => {
    http.request(`${engine.origin}/api/pairings/challenge`, { method: 'POST', headers: { host: 'evil.example' } }, response => resolve(response.statusCode)).on('error', reject).end();
  });
  assert.equal(rebound, 403);
  ok('without a token there is a challenge to ask for and an answer to give, on the loopback name only');

  // ── removed over there ──────────────────────────────────────────────────
  {
    const listed = await (await fetch(`${engine.origin}/api/pairings?token=${engine.token}`)).json();
    assert.equal(listed.pairings.length, 1);
    assert.deepEqual(Object.keys(listed.pairings[0]).sort(), ['connected', 'id', 'name', 'pairedAt']);
    assert.equal(listed.pairings[0].connected, true);
    const token = new URL(app.url).searchParams.get('token');
    assert.equal((await fetch(`${engine.origin}/api/state?token=${token}`)).status, 200);
    assert.equal((await fetch(`${engine.origin}/api/pairings?token=${engine.token}&id=${listed.pairings[0].id}`, { method: 'DELETE' })).status, 200);
    await until(() => app.snapshot().code === 'pairing-refused', 'the application is cut off');
    assert.equal((await fetch(`${engine.origin}/api/state?token=${token}`)).status, 401, 'its token is dead');
    assert.equal(app.snapshot().paired.server, 'nas');
    await app.forget();
    assert.deepEqual([app.snapshot().status, app.snapshot().code, app.snapshot().paired], ['disconnected', undefined, undefined]);
    assert.ok(!isThere(appFile));
  }
  ok('removed on the engine: cut off at once, and not let in again');

  await app.connect({ server: 'nas', link: engine.link, remember: true });
  const [{ id: pairedId, name: pairedName }] = new PairedApps().list();
  const shown = control('--paired');
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(pairedId) && shown.stdout.includes(pairedName), shown.stdout);
  assert.equal(control('--unpair').status, 1);
  assert.equal(control('--unpair', 'nobody').status, 1);
  assert.equal(new PairedApps().list().length, 1);
  assert.equal(control('--unpair', pairedId).status, 0);
  await until(() => app.snapshot().code === 'pairing-refused', 'cut off from the command line');
  assert.match(control('--paired').stdout, /No application/);
  ok('the same from the command line, in a container for instance, while the engine runs');

  await app.forget();
  await app.connect({ server: 'nas', link: engine.link, remember: true });
  await app.forget();
  assert.deepEqual([app.snapshot().status, app.snapshot().code, app.snapshot().paired], ['disconnected', undefined, undefined]);
  assert.deepEqual(new PairedApps().list(), [], 'forgetting here removes the key there');
  assert.ok(!isThere(appFile));
  await app.connect({ server: 'nas', link: engine.link, remember: true });
  app.leave();
  await app.forget();
  assert.deepEqual([app.snapshot().status, app.snapshot().code], ['disconnected', undefined]);
  assert.deepEqual(new PairedApps().list(), [], 'also when it was not connected');
  await app.connect({ server: 'nas', link: engine.link, remember: true });
  await engine.plane.stop();
  await app.forget();
  assert.equal(app.snapshot().code, 'pairing-left', 'an engine that cannot be told is said so');
  engine = await startEngine(port);
  assert.equal(new PairedApps().list().length, 1);
  assert.equal(control('--unpair', 'all').status, 0);
  assert.deepEqual(new PairedApps().list(), []);
  ok('forgetting an engine removes the pairing on both sides, or says what is left');

  // ── what an engine may not offer ────────────────────────────────────────
  {
    // 4.5.0: no such endpoint, and 401 for any path without the token.
    const old = http.createServer((req, res) => {
      if (!req.headers['x-control-token']) return void res.writeHead(401).end();
      if (req.url.startsWith('/api/events')) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n');
      if (req.url.startsWith('/api/state')) return void res.end('{"pending":[]}');
      res.writeHead(404).end('Not found\n');
    });
    await new Promise(resolve => old.listen(0, '127.0.0.1', resolve));
    await app.connect({ server: 'nas', link: linkAcross(`http://127.0.0.1:${old.address().port}/?token=${engine.token}`), remember: true });
    assert.deepEqual([app.snapshot().status, app.snapshot().code, app.snapshot().paired], ['connected', 'pairing-unsupported', undefined]);
    assert.ok(!isThere(appFile));
    app.disconnect();
    old.closeAllConnections();
    old.close();
  }
  await assert.rejects(app.connect({ server: 'nas', link: engine.link.replace(engine.token, 'f'.repeat(48)), remember: true }), error => error.code === 'link-refused');
  assert.ok(!isThere(appFile));
  ok('an engine that knows no pairing is followed as before, and it is said; a refused link pairs nothing');

  {
    const free = await startEngine(0, { socketPath: path.join(home, 'free.sock') }).catch(error => error);
    assert.ok(free.plane, String(free));
    await app.connect({ server: 'nas', link: free.link, remember: true });
    assert.equal(app.snapshot().paired.fixedPort, false, 'an engine on a port it picked will not be found again');
    await app.forget();
    await free.plane.stop();
  }
  {
    const full = new PairedApps();
    for (let n = 0; n < 20; n++) full.add({ name: `n${n}`, publicKey: pairingKeys().publicKey });
    await app.connect({ server: 'nas', link: engine.link, remember: true });
    assert.deepEqual([app.snapshot().status, app.snapshot().code, app.snapshot().paired], ['connected', 'pairing-failed', undefined]);
    assert.match(app.snapshot().error, /20 applications/, 'in the words of the engine');
    app.disconnect();
    assert.equal(control('--unpair', 'all').status, 0);
  }
  {
    // Reading what was sealed never makes a key: it would take the place of one that could not be read.
    const sealed = store.seal('x');
    const keyFile = path.join(home, 'vault.key');
    const key = fs.readFileSync(keyFile);
    fs.rmSync(keyFile);
    assert.throws(() => new SecretStore(path.join(home, 'vault.json')).open(sealed), /No new key was created/);
    assert.ok(!isThere(keyFile));
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
    assert.equal(new SecretStore(path.join(home, 'vault.json')).open(sealed), 'x');
  }
  {
    const blocked = launch({ pairing: new PairingFile({ seal: () => { throw new Error('no key here'); }, open: () => '' }) });
    await blocked.connect({ server: 'nas', link: engine.link, remember: true });
    assert.deepEqual([blocked.snapshot().status, blocked.snapshot().code, blocked.snapshot().paired], ['connected', 'pairing-failed', undefined]);
    assert.match(blocked.snapshot().error, /no key here/);
    assert.deepEqual(new PairedApps().list(), [], 'what could not be kept here is not left there');
    blocked.disconnect();
  }
  await app.connect({ server: 'nas', link: engine.link, remember: true });
  app.disconnect();
  {
    const other = launch({ pairing: new PairingFile({ seal: text => text, open: () => { throw new Error('another key'); } }) });
    await other.resume();
    assert.deepEqual([other.snapshot().status, other.snapshot().code], ['disconnected', 'pairing-locked'], 'nor asks again and again');
    fs.writeFileSync(appFile, '{"version":1,"server":');
    const broken = launch();
    assert.equal(broken.snapshot().paired, undefined, 'a damaged file is no pairing');
    await broken.resume();
    assert.equal(broken.snapshot().status, 'disconnected');
  }
  ok('a port that will change, a key that cannot be kept or read: each is said, none is left half done');

  if (process.platform !== 'win32') assert.equal(execFileSync('find', [home, '-name', '*.tmp'], { encoding: 'utf8' }), '');
  console.log(`\n✅ ${passed} checks passed`);
} finally {
  app.disconnect();
  await engine.plane.stop();
  sshd.close();
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
