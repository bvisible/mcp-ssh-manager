// The desktop application watching an engine on another machine, through an SSH forward: a real SSH
// server, a real control plane behind it, and a request approved from this side.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { across, linkAcross, startForwardingSshd, until } from './helpers/forwarding-sshd.js';

const home = fs.mkdtempSync('/tmp/re-');
process.env.SSH_MANAGER_HOME = home;
process.env.SSH_MANAGER_KEY_SOURCE = 'file';
process.env.SSH_MANAGER_KNOWN_HOSTS = path.join(home, 'known_hosts');
process.env.SSH_LOG_FILE = path.join(home, 'log');
process.env.SSH_HISTORY_FILE = path.join(home, 'history');
delete process.env.SSH_AUTH_SOCK;

const { ControlPlane } = await import('../src/control-plane.js');
const { requestDecision, buildRequest } = await import('../src/approval.js');
const { RemoteEngine, parseEngineLink } = await import('../src/remote-engine.js');

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const sshd = await startForwardingSshd();
const { clients, destinations } = sshd;

const remoteSocket = path.join(home, 'remote.sock');
const startRemote = async port => {
  const plane = new ControlPlane({ socketPath: remoteSocket, port, auditPaths: [], vaultPath: path.join(home, 'remote.json') });
  return { plane, link: linkAcross((await plane.start()).url) };
};
const ask = command => requestDecision(
  buildRequest({ name: 'prod', host: 'h', user: 'u' }, 'ssh_execute', { command }, command),
  { socketPath: remoteSocket, timeoutMs: 8000 });

const servers = { nas: { name: 'nas', host: '127.0.0.1', port: sshd.port, user: 'u', password: 'p' } };
let { plane: remote, link } = await startRemote(0);
const token = new URL(link).searchParams.get('token');
const engine = new RemoteEngine({ loadServers: () => servers, retryMs: [30, 60] });

try {
  assert.deepEqual(parseEngineLink(` ${link}\n`), { port: Number(new URL(link).port), token });
  assert.deepEqual(parseEngineLink(`http://localhost:8722/?token=${token}`), { port: 8722, token });
  for (const bad of ['', 'hello', `https://127.0.0.1:1/?token=${token}`, `http://example.com:80/?token=${token}`,
    'http://127.0.0.1:8722/', 'http://127.0.0.1:8722/?token=short', `http://127.0.0.1/?token=${token}`,
    `http://a@127.0.0.1:8722/?token=${token}`]) {
    assert.throws(() => parseEngineLink(bad), /link/i, JSON.stringify(bad));
  }
  ok('only a control plane link on the loopback address, with its port and token, is accepted');

  await assert.rejects(engine.connect({ server: 'nowhere', link }), /not found/);
  await assert.rejects(engine.connect({ server: 'nas', link: link.replace(token, 'f'.repeat(48)) }), error => error.code === 'link-refused');
  assert.equal(engine.snapshot().status, 'disconnected');
  await until(() => clients.size === 0, 'a refused link closes its SSH connection');
  ok('an unknown server or a token the engine refuses fails, and leaves nothing open');

  await engine.connect({ server: 'nas', link });
  assert.equal(engine.snapshot().status, 'connected');
  assert.equal(engine.snapshot().server, 'nas');
  assert.ok(!JSON.stringify(engine.snapshot()).includes(token), 'the token never leaves through the snapshot');
  assert.ok(destinations.every(host => host === '127.0.0.1'), 'the forward aims at the loopback of the SSH host');
  assert.match(engine.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
  assert.notEqual(new URL(engine.url).port, new URL(link).port);
  assert.equal((await fetch(engine.url.replace(/\?.*/, 'api/state'))).status, 401, 'the forward adds no way around the token');
  ok('connects through SSH, on a local port of its own, and keeps the token to itself');

  const decision = ask('uptime');
  await until(() => engine.pending.length === 1, 'the request arrives');
  assert.equal(engine.pending[0].command, 'uptime');
  const own = new URL(engine.url);
  const answer = await fetch(`${own.origin}/api/decide?${own.searchParams}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: engine.pending[0].id, decision: 'allow' }),
  });
  assert.equal(answer.status, 200);
  assert.equal((await decision).decision, 'allow');
  await until(() => engine.pending.length === 0, 'the answered request goes away');
  ok('a request raised over there is seen here, and the answer given here reaches the engine');

  const before = engine.url;
  const states = [];
  const stop = engine.subscribe(snapshot => states.push(snapshot.status));
  for (const client of clients) client.end();
  await until(() => states.includes('reconnecting'), 'a dropped connection is noticed');
  const missed = ask('df -h');
  await until(() => engine.snapshot().status === 'connected' && engine.pending.length === 1, 'back, with what was asked meanwhile');
  assert.equal(engine.url, before, 'an open window keeps its address');
  remote.pending.values().next().value.settle('deny');
  assert.equal((await missed).decision, 'deny');
  stop();
  ok('a dropped SSH connection comes back by itself, on the same address, with the requests raised meanwhile');

  const port = across(Number(new URL(link).port));
  await remote.stop();
  await until(() => engine.snapshot().status === 'reconnecting', 'the engine stopping is noticed');
  ({ plane: remote, link } = await startRemote(port));
  await until(() => engine.snapshot().status === 'disconnected', 'the old link is given up');
  assert.equal(engine.snapshot().code, 'link-refused');
  assert.equal(engine.url, null);
  ok('an engine that restarted has a new link: the old one is given up, and the reason is kept');

  await engine.connect({ server: 'nas', link });
  const address = new URL(engine.url);
  engine.disconnect();
  assert.deepEqual([engine.snapshot().status, engine.snapshot().code, engine.url, engine.pending], ['disconnected', undefined, null, []]);
  await assert.rejects(fetch(address.origin));
  await until(() => clients.size === 0, 'the SSH connection is closed');
  ok('disconnecting closes the local port and the SSH connection, and nothing reconnects');

  // A request raised after the engine has answered the first reading, before that answer is in.
  {
    let stream;
    let readings = 0;
    const late = http.createServer((req, res) => {
      if (req.url.startsWith('/api/events')) {
        stream = res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': connected\n\n');
        return;
      }
      const body = JSON.stringify({ pending: readings++ ? [{ id: 'late', server: 'prod', command: 'id' }] : [], timeline: [] });
      if (readings === 1) stream.write('data: {"type":"pending","request":{"id":"late"}}\n\n');
      setTimeout(() => res.end(body), 100);
    });
    await new Promise(resolve => late.listen(0, '127.0.0.1', resolve));
    await engine.connect({ server: 'nas', link: linkAcross(`http://127.0.0.1:${late.address().port}/?token=${token}`) });
    await until(() => engine.pending.length === 1, 'the request raised during the first reading', 2000);
    engine.disconnect();
    late.closeAllConnections();
    late.close();
  }
  ok('a request raised while the first list is being read is not missed');

  // That machine may be less trusted than this one: what it lists is only words to show.
  const stub = async handle => {
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/api/events')) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n');
      handle(res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      link: linkAcross(`http://127.0.0.1:${server.address().port}/?token=${token}`),
      stop: () => { server.closeAllConnections(); server.close(); },
    };
  };
  {
    const hostile = await stub(res => res.end(JSON.stringify({ pending: [
      { id: 'x', server: { toString: 1 }, command: ['ls'], tool: 7, destructive: 'yes', args: { a: 1 } },
      { id: 'y', server: `prod\n${'p'.repeat(5000)}`, command: 'c'.repeat(50000), tool: 'ssh_execute', destructive: true },
      { id: 'i'.repeat(5000), server: 'prod' }, { id: 5 }, null, 'text',
      ...Array.from({ length: 5000 }, (_, n) => ({ id: `n${n}`, server: 'prod', command: 'id' })),
    ] })));
    await engine.connect({ server: 'nas', link: hostile.link });
    const { since, ...odd } = engine.pending[0];
    assert.ok(Math.abs(Date.now() - since) < 5000);
    assert.deepEqual(odd, {
      id: 'x', server: '', host: '', user: '', mode: '', tool: '', command: '', args: { a: 1 }, destructive: false, whole: false,
    });
    assert.equal(engine.pending[1].id, 'y');
    assert.ok(/^prod p+$/.test(engine.pending[1].server) && engine.pending[1].server.length <= 60);
    assert.ok(engine.pending[1].command.length <= 16384 && engine.pending[1].destructive === true);
    assert.equal(engine.pending[1].whole, false, 'what was cut is not to be approved from here');
    assert.equal(engine.pending[2].id, 'n0', 'an id that is not one is left out');
    assert.equal(engine.pending.length, 200);
    engine.disconnect();
    hostile.stop();
  }
  ok('what that machine lists is taken as text of a bounded length, and only so much of it');

  {
    const lists = await stub(res => res.end(JSON.stringify({ pending: [
      { id: 'a', server: 'prod', host: 'h', user: 'u', mode: 'restricted', tool: 'ssh_execute', command: 'cat <<E\n  two  spaces\nE', destructive: true, waitingMs: 60000, expiresInMs: 30000 },
      { id: 'b', server: 'prod', host: 'h', user: 'u', mode: 'unrestricted', tool: 'ssh_deploy', args: { files: ['x'.repeat(20000)] }, waitingMs: -5, expiresInMs: 'soon' },
      { id: 'c', server: 'prod', host: 'h', user: 'u', tool: 'ssh_deploy', args: { files: ['x'] }, waitingMs: 1e300, expiresInMs: 1e300 },
      { id: 'c', server: 'prod', host: 'h', user: 'u', tool: 'ssh_execute', command: 'twice' },
      { id: 'd', server: 'prod', tool: 'ssh_execute', command: 'tee f', args: { command: 'tee f', stdin: 'x'.repeat(20000) } },
      { id: 'e', server: 'prod', tool: 'ssh_deploy', args: 'DEEP' },
    ] }).replace('"DEEP"', `${'['.repeat(200000)}${']'.repeat(200000)}`)));
    await engine.connect({ server: 'nas', link: lists.link });
    const [a, b, c, d, e, ...more] = engine.requests();
    assert.equal(more.length, 0, 'an id stands for one request');
    assert.deepEqual([a.engine, a.command, a.mode, a.whole], ['nas', 'cat <<E\n  two  spaces\nE', 'restricted', true], 'the command as it was written');
    assert.ok(a.waitingMs >= 60000 && a.waitingMs < 65000 && a.expiresInMs <= 30000 && a.expiresInMs > 25000, JSON.stringify(a));
    await until(() => engine.requests()[0].waitingMs > a.waitingMs && engine.requests()[0].expiresInMs < a.expiresInMs, 'the time goes by here too');
    assert.deepEqual([b.whole, b.args, b.expiresInMs], [false, undefined, undefined]);
    assert.ok(b.waitingMs >= 0 && b.waitingMs < 5000);
    assert.deepEqual([c.whole, c.args, c.expiresInMs], [true, { files: ['x'] }, undefined]);
    assert.ok(c.waitingMs < 5000, 'a time that is not one counts from now');
    assert.deepEqual([d.whole, d.command, d.args], [true, 'tee f', undefined], 'the command is what is shown, so the arguments do not count');
    assert.deepEqual([e.whole, e.args], [false, undefined], 'nothing nested without end');
    engine.disconnect();
    assert.deepEqual(engine.requests(), []);
    lists.stop();
  }
  ok('a request is listed whole for a decision here, with the time it has waited and has left; cut, it says so');

  {
    await engine.connect({ server: 'nas', link });
    const approved = ask('uptime');
    const refused = ask('reboot');
    await until(() => engine.requests().length === 2, 'both requests');
    const idOf = command => engine.requests().find(request => request.command === command).id;
    const [uptime, reboot] = [idOf('uptime'), idOf('reboot')];
    await engine.decide(uptime, 'allow');
    assert.deepEqual(engine.requests().map(request => request.command), ['reboot'], 'gone at once');
    assert.equal((await approved).decision, 'allow');
    await assert.rejects(engine.decide(uptime, 'allow'), error => error.code === 'not-waiting');
    await assert.rejects(engine.decide('never-listed', 'allow'), error => error.code === 'not-waiting');
    await engine.decide(reboot, 'deny');
    assert.equal((await refused).decision, 'deny');

    // Listed here still, but answered over there in the meantime.
    const taken = ask('df');
    await until(() => engine.requests().length === 1, 'the request');
    const [{ id }] = engine.requests();
    const kept = engine.pending;
    remote.pending.get(id).settle('deny');
    await taken;
    engine.pending = kept;
    await assert.rejects(engine.decide(id, 'allow'), error => error.code === 'not-waiting');
    assert.equal(engine.requests().length, 0);

    // The connection goes: nothing is left to decide on until the list is read again.
    const cut = ask('id');
    await until(() => engine.requests().length === 1, 'the request');
    const [{ id: lost }] = engine.requests();
    for (const client of clients) client.end();
    await until(() => engine.snapshot().status === 'reconnecting', 'the drop is noticed');
    await assert.rejects(engine.decide(lost, 'allow'), error => error.code === 'not-waiting');
    await until(() => engine.requests().length === 1, 'back in the list');
    await engine.decide(lost, 'deny');
    assert.equal((await cut).decision, 'deny');
    engine.disconnect();
  }
  ok('a decision given here reaches that engine; one that comes too late, or with no connection, says so');

  {
    const heard = [];
    const stops = [engine.subscribe(() => { throw new Error('a menu that cannot be drawn'); }),
      engine.subscribe(snapshot => heard.push(snapshot.status))];
    await engine.connect({ server: 'nas', link });
    for (const client of clients) client.end();
    await until(() => heard.includes('reconnecting') && heard.at(-1) === 'connected', 'back in spite of the failing listener');
    engine.disconnect();
    assert.equal(heard.at(-1), 'disconnected');
    for (const stopListening of stops) stopListening();
  }
  ok('a listener that fails stops neither the connection nor the others');

  {
    const stalled = await stub(res => { res.write('{"pending":'); });
    const impatient = new RemoteEngine({ loadServers: () => servers, readMs: 200 });
    await assert.rejects(impatient.connect({ server: 'nas', link: stalled.link }),
      error => error.code === 'engine-unreachable' && /No control plane answered/.test(error.message));
    assert.equal(impatient.snapshot().status, 'disconnected');
    stalled.stop();
  }
  ok('an answer that never ends is given up');

  // ── the endpoints the window uses ───────────────────────────────────────
  const opened = [];
  const provider = {
    snapshot: () => engine.snapshot(), connect: request => engine.connect(request),
    disconnect: () => engine.disconnect(), subscribe: listener => engine.subscribe(listener), open: () => { opened.push(1); },
    requests: () => engine.requests(), decide: (id, decision) => engine.decide(id, decision),
  };
  const start = async (name, options) => {
    const plane = new ControlPlane({ socketPath: path.join(home, name), port: 0, auditPaths: [], vaultPath: path.join(home, 'local.json'), ...options });
    const url = new URL((await plane.start()).url);
    return { plane, call: (route, body) => fetch(`${url.origin}${route}?${url.searchParams}`,
      body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) };
  };
  const tab = await start('tab.sock', {});
  assert.equal((await tab.call('/api/remote-engine')).status, 404);
  assert.equal((await tab.call('/api/remote-engine/connect', { server: 'nas', link })).status, 404);
  assert.equal((await tab.call('/api/remote-engine/decide', { id: 'x', decision: 'allow' })).status, 404);
  assert.ok(!('remotePending' in await (await tab.call('/api/state')).json()));
  await tab.plane.stop();
  const desktop = await start('app.sock', { remoteEngine: provider });
  try {
    assert.equal((await (await desktop.call('/api/remote-engine')).json()).status, 'disconnected');
    assert.equal((await desktop.call('/api/remote-engine/connect', { server: 'nas' })).status, 400);
    assert.equal((await desktop.call('/api/remote-engine/open', {})).status, 409);
    const refused = await desktop.call('/api/remote-engine/connect', { server: 'nas', link: 'nonsense' });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).code, 'link-invalid');
    const connected = await desktop.call('/api/remote-engine/connect', { server: 'nas', link });
    assert.equal(connected.status, 200);
    const text = await connected.text();
    assert.equal(JSON.parse(text).status, 'connected');
    assert.ok(!text.includes(new URL(link).searchParams.get('token')));
    assert.equal((await desktop.call('/api/remote-engine/open', {})).status, 200);
    assert.equal(opened.length, 1);

    // The same id waits on both machines: each answer goes to the engine it was meant for.
    const state = async () => (await desktop.call('/api/state')).json();
    assert.deepEqual((await state()).remotePending, []);
    const there = ask('uptime');
    await until(() => engine.requests().length === 1, 'the request of the other machine');
    const [{ id, ...asked }] = (await state()).remotePending;
    assert.deepEqual([asked.engine, asked.server, asked.command, asked.whole], ['nas', 'prod', 'uptime', true]);
    const here = requestDecision({ ...buildRequest({ name: 'local' }, 'ssh_execute', {}, 'reboot'), id },
      { socketPath: path.join(home, 'app.sock'), timeoutMs: 8000 });
    await until(() => desktop.plane.pending.size === 1, 'the request of this machine');
    for (const body of [{}, { id }, { id, decision: 'maybe' }, { id: 5, decision: 'allow' }]) {
      assert.equal((await desktop.call('/api/remote-engine/decide', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await desktop.call('/api/remote-engine/decide', { id, decision: 'allow' })).status, 200);
    assert.equal((await there).decision, 'allow');
    assert.equal(desktop.plane.pending.size, 1, 'the one of this machine still waits');
    const late = await desktop.call('/api/remote-engine/decide', { id, decision: 'allow' });
    assert.deepEqual([late.status, (await late.json()).code], [409, 'not-waiting']);
    assert.equal((await desktop.call('/api/decide', { id, decision: 'deny' })).status, 200);
    assert.equal((await here).decision, 'deny');
    assert.equal((await (await desktop.call('/api/remote-engine/disconnect', {})).json()).status, 'disconnected');
  } finally {
    await desktop.plane.stop();
  }
  ok('the window connects, decides, opens and disconnects through the control plane; a browser tab has no such endpoint');

  console.log(`\n✅ ${passed} checks passed`);
} finally {
  engine.disconnect();
  await remote.stop();
  sshd.close();
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
