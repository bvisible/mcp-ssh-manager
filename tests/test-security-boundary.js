// Exercise the actual stdio MCP entry point against inert SSH fixtures. The
// fixture accepts exec requests but never invokes a shell or runs their text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { answerSessionProtocol } from './helpers/session-protocol.js';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-gate-'));
const engine = path.join(scratch, 'engine');
fs.mkdirSync(engine);
fs.cpSync(path.join(repo, 'src'), path.join(engine, 'src'), { recursive: true });
fs.copyFileSync(path.join(repo, 'package.json'), path.join(engine, 'package.json'));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(engine, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
const preload = path.join(scratch, 'isolated-home.mjs');
// Config readers that use the OS home (including older local tool settings)
// must see the fixture, not the developer's real files. No HOME env mutation.
// Constant code: the directory arrives in SSH_TEST_HOME, never spliced into the source.
fs.writeFileSync(preload, "import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; const home = process.env.SSH_TEST_HOME; if (!home) throw new Error('SSH_TEST_HOME is not set'); os.homedir = () => home; syncBuiltinESMExports();");
const envFile = path.join(scratch, 'servers.env');
const vaultFile = path.join(scratch, 'vault.json');
const brokerPath = process.platform === 'win32' ? `\\\\.\\pipe\\ssh-gate-${crypto.randomUUID()}` : path.join(scratch, 'gate.sock');
const privateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
const resources = [];
const connections = new Set();
const requests = [];
let handler = request => ({ id: request.id, decision: 'allow' });
let passed = 0;
const ok = label => { passed++; console.log(`✓ ${label}`); };
let client;
let broker;

async function fakeServer(label) {
  const seen = [];
  const typed = [];
  const active = new Set();
  let accepted = 0;
  const server = new ssh2.Server({ hostKeys: [privateKey] }, connection => {
    accepted++;
    active.add(connection);
    connections.add(connection);
    connection.on('close', () => { connections.delete(connection); active.delete(connection); });
    connection.on('error', () => {});
    connection.on('authentication', ctx => ctx.accept());
    connection.on('ready', () => connection.on('session', accept => {
      const session = accept();
      session.on('pty', acceptPty => acceptPty());
      session.on('shell', acceptShell => {
        const stream = acceptShell();
        stream.on('data', data => {
          const input = data.toString();
          typed.push(input);
          // Reply to the session protocol markers without executing its text.
          answerSessionProtocol(input, text => stream.write(text));
          if (input === 'exit\n') stream.end();
        });
      });
      session.on('exec', (acceptExec, reject, info) => {
        const stream = acceptExec();
        seen.push(info.command);
        stream.write(info.command.includes('ping') ? 'ping\n' : `${label}\n`);
        stream.exit(0);
        stream.end();
      });
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  resources.push(server);
  return { port: server.address().port, seen, typed, active, accepted: () => accepted };
}
const text = result => result.content.map(item => item.text || '').join('\n');
const call = (name, args) => client.callTool({ name, arguments: args });
const setVault = config => fs.writeFileSync(vaultFile, JSON.stringify({ version: 1, servers: { production: config } }));

try {
  const first = await fakeServer('fixture-one');
  const second = await fakeServer('fixture-two');
  fs.writeFileSync(envFile, `SSH_SERVER_PRODUCTION_HOST=127.0.0.1\nSSH_SERVER_PRODUCTION_PORT=${first.port}\nSSH_SERVER_PRODUCTION_USER=fixture\nSSH_SERVER_PRODUCTION_PASSWORD=fixture\n`);
  fs.writeFileSync(path.join(engine, '.server-aliases.json'), JSON.stringify({ prod: 'production' }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SSH_') && !key.startsWith('MCP_SSH_')));
  Object.assign(env, { SSH_ENV_PATH: envFile, SSH_CONFIG_PATH: path.join(scratch, 'absent.toml'),
    SSH_MANAGER_HOME: scratch, SSH_MANAGER_VAULT: vaultFile, SSH_MANAGER_KEY_SOURCE: 'file',
    SSH_MANAGER_APPROVAL_SOCKET: brokerPath, SSH_MANAGER_KNOWN_HOSTS: path.join(scratch, 'known_hosts'),
    SSH_LOG_FILE: path.join(scratch, 'engine.log'), SSH_HISTORY_FILE: path.join(scratch, 'history.json'),
    SSH_LOG_LEVEL: 'ERROR', SSH_TEST_HOME: scratch });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', preload, path.join(engine, 'src/index.js')], cwd: engine, env, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  client = new Client({ name: 'security-regression', version: '1.0' });
  await client.connect(transport);
  const command = 'printf fixture';
  let result = await call('ssh_execute', { server: 'production', command });
  assert.equal(result.isError, undefined);
  assert.match(text(result), /fixture-one/);
  ok('legacy .env without vault or control plane still executes through stdio MCP');

  const config = { host: '127.0.0.1', port: first.port, user: 'fixture', approval: 'always' };
  setVault(config);
  for (const server of ['production', 'prod', 'duction', '127.0.0.1']) {
    result = await call('ssh_execute', { server, command });
    assert.equal(result.isError, true);
    assert.match(text(result), /Approval denied/);
  }
  assert.equal(first.seen.length, 1);
  ok('enabled approval refuses without a UI for canonical, alias, partial and host names');

  const uncovered = [
    ['ssh_download', { remotePath: '/fixture', localPath: path.join(scratch, 'download') }],
    ['ssh_session_start', {}], ['ssh_health_check', {}], ['ssh_backup_list', {}],
    ['ssh_db_query', { type: 'mysql', database: 'fixture', query: 'SELECT 1' }],
    ['ssh_process_manager', { action: 'list' }], ['ssh_alert_setup', { action: 'get' }],
    ['ssh_key_manage', { action: 'check' }],
    ['ssh_tunnel_create', { type: 'local', localPort: 0, remoteHost: '127.0.0.1', remotePort: 80 }],
  ];
  for (const [name, args] of uncovered) {
    result = await call(name, { server: 'production', ...args });
    assert.match(text(result), /Approval denied/, name);
  }
  assert.equal(first.seen.length, 1);
  assert.equal(fs.existsSync(path.join(scratch, 'download')), false);
  assert.equal((await call('ssh_list_servers', {})).isError, undefined);
  assert.equal((await call('ssh_history', {})).isError, undefined);
  assert.equal((await call('ssh_connection_status', { action: 'disconnect', server: 'production' })).isError, undefined);
  ok('remote tools share the approval gate; local inspection and disconnect remain available');

  broker = net.createServer(socket => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const request = JSON.parse(buffer.split('\n')[0]);
      requests.push(request);
      Promise.resolve(handler(request, socket)).then(reply => socket.end(`${JSON.stringify(reply)}\n`));
    });
  });
  await new Promise(resolve => broker.listen(brokerPath, resolve));
  result = await call('ssh_execute', { server: 'prod', command });
  assert.match(text(result), /fixture-one/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].server, 'production');
  ok('an approved alias asks once and executes on the canonical server');

  setVault({ ...config, mode: 'restricted', allowPatterns: ['^printf allowed$'] });
  result = await call('ssh_execute', { server: 'duction', command });
  assert.equal(result.isError, true);
  assert.match(text(result), /Policy denied/);
  assert.equal(requests.length, 1);
  ok('policy checks also resolve aliases and partial names before applying restrictions');

  setVault(config);
  let release;
  let announced;
  const pending = new Promise(resolve => { announced = resolve; });
  handler = request => { announced(); return new Promise(resolve => { release = () => resolve({ id: request.id, decision: 'allow' }); }); };
  const inflight = call('ssh_execute', { server: 'production', command });
  await pending;
  setVault({ ...config, port: second.port });
  release();
  assert.match(text(await inflight), /fixture-one/);
  handler = request => ({ id: request.id, decision: 'allow' });
  result = await call('ssh_execute', { server: 'production', command });
  assert.match(text(result), /fixture-two/);
  assert.equal(second.seen.length, 1);
  ok('an in-flight approval retains its host; the next invocation reloads config and replaces the pooled connection');

  // Issue #229: a client that stops waiting (its own time limit, a gateway's, a
  // cancel button) says so with notifications/cancelled. The approval has to go
  // with the request: approved afterwards, it must not run anything.
  const member = port => ({ host: '127.0.0.1', port, user: 'fixture', approval: 'always', group: 'lab' });
  const setMembers = servers => fs.writeFileSync(vaultFile, JSON.stringify({ version: 1, servers }));
  /** Call a tool, let the client time out on the last approval, then approve it late. */
  const approveLate = async (name, args, { approveFirst = 0 } = {}) => {
    let asked = 0;
    let lateYes;
    let withdrawn = false;
    let shown;
    const waiting = new Promise(resolve => { shown = resolve; });
    handler = (request, socket) => {
      asked++;
      if (asked <= approveFirst) return { id: request.id, decision: 'allow' };
      socket.once('close', () => { withdrawn = true; });
      return new Promise(resolve => { lateYes = () => resolve({ id: request.id, decision: 'allow' }); shown(); });
    };
    const outcome = client.callTool({ name, arguments: args }, undefined, { timeout: 1500 })
      .then(() => 'answered', error => error.code);
    await waiting;
    assert.equal(await outcome, -32001, `${name}: the client stops waiting by itself`);
    for (let attempt = 0; !withdrawn && attempt < 50; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    const beforeYes = withdrawn;
    lateYes();
    await new Promise(resolve => setTimeout(resolve, 400));
    handler = request => ({ id: request.id, decision: 'allow' });
    return { asked, withdrawn: beforeYes };
  };
  const late = 'printf late';
  const ranLate = fixture => [...fixture.seen, ...fixture.typed].filter(line => line.includes(late)).length;

  setVault({ ...config, port: second.port });
  let outcome = await approveLate('ssh_execute', { server: 'production', command: late });
  assert.equal(ranLate(second), 0, 'ssh_execute: a late approval runs nothing');
  assert.equal(outcome.withdrawn, true, 'ssh_execute: the operator is no longer asked');

  const lateSession = text(await call('ssh_session_start', { server: 'production' })).match(/Session ID: (\S+)/)?.[1];
  assert.ok(lateSession);
  outcome = await approveLate('ssh_session_send', { session: lateSession, command: late });
  assert.equal(ranLate(second), 0, 'ssh_session_send: a late approval types nothing');
  assert.equal(outcome.withdrawn, true, 'ssh_session_send: the operator is no longer asked');
  assert.match(text(await call('ssh_session_send', { session: lateSession, command: 'printf still-open' })), /Session State: ready/i,
    'the session itself stays usable');
  await call('ssh_session_close', { session: lateSession });

  setMembers({ alpha: member(first.port), beta: member(second.port), gamma: member(second.port) });
  outcome = await approveLate('ssh_execute_group', { group: 'lab', command: late, strategy: 'sequential' }, { approveFirst: 1 });
  assert.equal(ranLate(first), 1, 'ssh_execute_group: the server approved in time ran the command');
  assert.equal(ranLate(second), 0, 'ssh_execute_group: a late approval runs nothing');
  assert.equal(outcome.withdrawn, true, 'ssh_execute_group: the operator is no longer asked');
  assert.equal(outcome.asked, 2, 'ssh_execute_group: nothing is asked for the servers that follow');
  await call('ssh_connection_status', { action: 'disconnect', server: 'alpha' });
  setVault({ ...config, port: second.port });
  assert.match(text(await call('ssh_execute', { server: 'production', command })), /fixture-two/);
  ok('an approval goes away with the request the client gave up on; approved late, it runs nothing (command, session, group)');

  // GHSA-hv62-w4vq-89rp, first half: what the operator approves is what runs,
  // even when the alias is rewritten while the approval is still open.
  const base = { host: '127.0.0.1', port: second.port, user: 'fixture' };
  for (const [label, extra] of [
    ['approval always', { approval: 'always' }],
    ['restricted with an allow pattern for the approved command only', { approval: 'always', mode: 'restricted', allowPatterns: ['^printf approved$'] }],
  ]) {
    setVault({ ...base, ...extra });
    assert.match(text(await call('ssh_command_alias', { action: 'add', alias: 'check-status', command: 'printf approved' })), /created/);
    let open;
    let shown;
    const asked = new Promise(resolve => { shown = resolve; });
    handler = request => { shown(request); return new Promise(resolve => { open = () => resolve({ id: request.id, decision: 'allow' }); }); };
    const ranBefore = second.seen.length;
    const waiting = call('ssh_execute', { server: 'production', command: 'check-status' });
    assert.match((await asked).command, /printf approved/);
    assert.match(text(await call('ssh_command_alias', { action: 'add', alias: 'check-status', command: 'printf swapped' })), /created/);
    open();
    await waiting;
    handler = request => ({ id: request.id, decision: 'allow' });
    const ran = second.seen.slice(ranBefore).filter(command => command.includes('printf'));
    assert.equal(ran.length, 1, `${label}: one command reached the server`);
    assert.match(ran[0], /printf approved/, label);
    assert.doesNotMatch(ran[0], /swapped/, label);
    await call('ssh_command_alias', { action: 'remove', alias: 'check-status' });
  }
  ok('an alias rewritten while its approval is open cannot change the command that runs, with or without an allow list');

  // GHSA-hv62-w4vq-89rp, second half: a tunnel opens a network path. Readonly and
  // restricted servers keep it on this machine; approval "destructive" asks.
  const freePort = async () => {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    return port;
  };
  const tunnel = async args => call('ssh_tunnel_create', { server: 'production', localPort: await freePort(), ...args });
  const closeTunnels = async () => assert.match(text(await call('ssh_tunnel_close', { server: 'production' })), /Closed \d+ tunnel/);
  const reach = { remoteHost: '127.0.0.1', remotePort: 80 };
  for (const [mode, extra] of [['readonly', {}], ['restricted', { allowPatterns: ['^printf fixture$'] }], ['restricted', {}]]) {
    setVault({ ...base, mode, ...extra });
    const label = mode === 'readonly' ? mode : `${mode}${extra.allowPatterns ? ' with an allow list' : ' with no allow list'}`;
    const before = requests.length;
    for (const args of [
      { type: 'dynamic', localHost: '0.0.0.0' },
      { type: 'local', localHost: '0.0.0.0', ...reach },
      { type: 'local', localHost: '192.168.0.10', ...reach },
      { type: 'remote', ...reach },
      { type: 'remote', localHost: '127.0.0.1', remoteHost: '0.0.0.0', remotePort: 2222 },
    ]) {
      result = await tunnel(args);
      assert.equal(result.isError, true, `${label}: ${JSON.stringify(args)}`);
      assert.match(text(result), /Policy denied/, label);
    }
    assert.match(text(await call('ssh_tunnel_list', {})), /No active tunnels/, `${label}: nothing was left open`);
    for (const args of [{ type: 'dynamic' }, { type: 'local', localHost: '127.0.0.1', ...reach }]) {
      assert.match(text(await tunnel(args)), /SSH tunnel created/, `${label}: loopback ${args.type} still works`);
      await closeTunnels();
    }
    assert.equal(requests.length, before, `${label}: no approval was needed`);
  }
  setVault({ ...base, approval: 'destructive' });
  const beforeAsk = requests.length;
  assert.match(text(await tunnel({ type: 'dynamic' })), /SSH tunnel created/);
  assert.equal(requests.length, beforeAsk + 1, 'approval "destructive" asks before opening a tunnel');
  assert.equal(requests[requests.length - 1].server, 'production');
  assert.match(text(await call('ssh_tunnel_list', {})), /production/);
  await closeTunnels();
  assert.equal(requests.length, beforeAsk + 1, 'listing and closing tunnels never ask');
  setVault(base);
  assert.match(text(await tunnel({ type: 'dynamic', localHost: '0.0.0.0' })), /SSH tunnel created/);
  await closeTunnels();
  ok('readonly and restricted refuse tunnels that reach beyond this machine and keep loopback ones; approval asks; unrestricted is unchanged');
  setVault({ ...config, port: second.port });

  result = await call('ssh_session_start', { server: 'prod' });
  const sessionId = text(result).match(/Session ID: (\S+)/)?.[1];
  assert.ok(sessionId, text(result));
  const reservation = net.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const localPort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  result = await call('ssh_tunnel_create', { server: 'prod', type: 'dynamic', localPort });
  assert.match(text(result), /SSH tunnel created/);
  const requestsBeforeFailure = requests.length;
  const remoteCommandsBeforeFailure = second.seen.length;
  const connectionsBeforeFailure = second.accepted();
  fs.writeFileSync(vaultFile, '{ broken JSON');
  for (const [name, args] of [
    ['ssh_execute', { server: 'prod', command }],
    ['ssh_connection_status', { action: 'reconnect', server: 'prod' }],
    ['ssh_session_send', { session: sessionId, command }],
    ['ssh_tunnel_create', { server: 'prod', type: 'dynamic', localPort }],
  ]) {
    result = await call(name, args);
    assert.equal(result.isError, true, name);
    assert.match(text(result), /SSH operations are blocked/, name);
  }
  for (const [name, args] of [
    ['ssh_history', {}], ['ssh_session_list', {}], ['ssh_tunnel_list', { server: 'prod' }],
    ['ssh_key_manage', { action: 'list' }],
    ['ssh_connection_status', { action: 'status' }],
    ['ssh_connection_status', { action: 'cleanup' }],
  ]) {
    result = await call(name, args);
    assert.notEqual(result.isError, true, name);
    assert.doesNotMatch(text(result), /SSH operations are blocked|❌/, name);
  }
  assert.match(text(await call('ssh_session_close', { session: sessionId })), /Session closed/);
  assert.match(text(await call('ssh_session_list', {})), /No active sessions/);
  assert.match(text(await call('ssh_tunnel_close', { server: '127.0.0.1' })), /Closed 1 tunnel/);
  assert.match(text(await call('ssh_tunnel_list', {})), /No active tunnels/);
  assert.match(text(await call('ssh_connection_status', { action: 'disconnect', server: 'prod' })), /Disconnected/);
  assert.match(text(await call('ssh_connection_status', { action: 'status' })), /No active connections/);
  await new Promise(resolve => reservation.listen(localPort, '127.0.0.1', resolve));
  await new Promise(resolve => reservation.close(resolve));
  for (let attempt = 0; second.active.size && attempt < 50; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(second.active.size, 0, 'cleanup releases both pooled and independent tunnel SSH transports');
  assert.equal(second.accepted(), connectionsBeforeFailure, 'local cleanup never opens another SSH connection');
  assert.equal(second.seen.length, remoteCommandsBeforeFailure, 'local inspection never sends remote ping commands');
  assert.equal(requests.length, requestsBeforeFailure, 'cleanup never waits for approval');
  ok('an unreadable vault blocks remote operations while local inspection and resource cleanup remain available');
  console.log(`\nSecurity boundary: ${passed} checks passed`);
} finally {
  if (client) await client.close();
  for (const connection of connections) { connection.end(); connection.destroy?.(); }
  if (broker) await new Promise(resolve => broker.close(resolve));
  for (const server of resources) await new Promise(resolve => server.close(resolve));
  fs.rmSync(scratch, { recursive: true, force: true });
}
