// Tests for the v4 approval broker.
//
// This is the only place in the engine that waits on a human, so the failure
// modes matter more than the happy path. Three of them would each be worse than
// having no approval at all:
//
//   * waiting forever because the control plane crashed mid-review
//   * leaking a password into the request the UI displays and logs
//   * changing anything for the users who never asked for approval
//
// Each test drives a real socket with a fake control plane, so what is exercised
// is the actual protocol, not a mock of it.
import assert from 'assert';
import { getEventListeners } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  needsApproval,
  isDestructive,
  approvalMode,
  requestDecision,
  buildRequest,
  isControlPlaneListening,
  VALID_APPROVAL_MODES
} from '../src/approval.js';
import { sanitize } from '../src/audit.js';
import { ConfigLoader } from '../src/config-loader.js';
import { SecretStore } from '../src/secret-store.js';

let passed = 0;
function ok(label) { console.log(`\x1b[32m✓\x1b[0m ${passed + 1}. ${label}`); passed++; }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-mgr-approval-'));
const servers = [];

/**
 * Start a fake control plane.
 * @param {(request: any) => any|null} handler - Returns the reply, or null to stay silent
 * @returns {Promise<string>} The socket path
 */
function startControlPlane(handler) {
  const socketPath = path.join(scratch, `cp-${servers.length}.sock`);
  const server = net.createServer(socket => {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(buffer.slice(0, newline));
      const reply = handler(request);
      if (reply !== null) socket.write(`${JSON.stringify(reply)}\n`);
    });
    socket.on('error', () => {});
  });
  servers.push(server);
  return new Promise(resolve => server.listen(socketPath, () => resolve(socketPath)));
}

function testDefaultIsOff() {
  // The single most important property: someone who never heard of approval
  // must not be prompted, ever.
  assert.strictEqual(approvalMode({}), 'never');
  assert.strictEqual(approvalMode(undefined), 'never');
  assert.strictEqual(needsApproval({}, 'ssh_execute_sudo', 'rm -rf /var'), false,
    'a server with no approval setting must never require approval');
  ok('approval is off by default, even for a destructive command');

  // Only absent/never is opt-out. A malformed explicit setting cannot silently
  // remove the operator's approval requirement.
  assert.strictEqual(approvalMode({ approval: 'sometimes' }), 'always');
  ok('an unknown explicit approval mode requires approval');
}

function testModes() {
  const always = { approval: 'always' };
  const destructive = { approval: 'destructive' };

  assert.strictEqual(needsApproval(always, 'ssh_execute', 'uptime'), true,
    '"always" must prompt even for a harmless command');
  assert.strictEqual(needsApproval(destructive, 'ssh_execute', 'uptime'), false,
    '"destructive" must not prompt for a read-only command');
  assert.strictEqual(needsApproval(destructive, 'ssh_execute', 'rm -rf /var/log'), true,
    '"destructive" must prompt for rm -rf');
  assert.strictEqual(needsApproval(destructive, 'ssh_deploy', undefined), true,
    'a state-changing tool is destructive whatever its arguments');
  ok('never / destructive / always each behave as named');

  // `except-reads` has a file of its own: test-approval-reads.js.
  assert.deepStrictEqual([...VALID_APPROVAL_MODES].sort(), ['always', 'destructive', 'except-reads', 'never']);
  ok('the mode list is exactly the four documented values');
}

function testDestructiveClassification() {
  const shouldPrompt = [
    'rm -rf /var/www', 'rm -f important.db', 'dd if=/dev/zero of=/dev/sda',
    'mkfs.ext4 /dev/sdb1', 'shutdown -h now', 'reboot',
    'systemctl stop nginx', 'DROP TABLE users;', 'truncate table logs',
    'chown -R nobody /srv', 'chmod -R 777 /etc', 'iptables -F',
  ];
  for (const command of shouldPrompt) {
    assert.strictEqual(isDestructive('ssh_execute', command), true,
      `must be treated as destructive: ${command}`);
  }
  ok(`destructive commands are recognised (${shouldPrompt.length} checked)`);

  // A list that cries wolf gets clicked through without reading, which is worse
  // than no prompt at all — so ordinary work must stay silent.
  const shouldNotPrompt = [
    'uptime', 'ls -la /var/log', 'systemctl status nginx', 'systemctl restart nginx',
    'tail -n 100 /var/log/syslog', 'df -h', 'cat /etc/hostname', 'grep error app.log',
    'SELECT * FROM users', 'git pull', 'docker ps',
  ];
  for (const command of shouldNotPrompt) {
    assert.strictEqual(isDestructive('ssh_execute', command), false,
      `must NOT interrupt for: ${command}`);
  }
  ok(`everyday commands do not interrupt (${shouldNotPrompt.length} checked)`);
}

function testTunnelsPrompt() {
  // A tunnel opens a network path: listed with the destructive classes so that
  // approval "destructive" asks, without joining the tools readonly blocks.
  assert.strictEqual(isDestructive('ssh_tunnel_create'), true);
  assert.strictEqual(needsApproval({ name: 'prod', approval: 'destructive' }, 'ssh_tunnel_create'), true);
  assert.strictEqual(needsApproval({ name: 'prod', approval: 'always' }, 'ssh_tunnel_create'), true);
  assert.strictEqual(needsApproval({ name: 'prod', approval: 'never' }, 'ssh_tunnel_create'), false);
  assert.strictEqual(needsApproval({ name: 'prod' }, 'ssh_tunnel_create'), false, 'servers that never asked are unchanged');
  for (const closing of ['ssh_tunnel_list', 'ssh_tunnel_close']) {
    assert.strictEqual(isDestructive(closing), false, `${closing} must not interrupt`);
  }
  ok('creating a tunnel asks under "destructive"; listing and closing never do; "never" is unchanged');
}

async function testOperatorDecisions() {
  const allowPath = await startControlPlane(req => ({ id: req.id, decision: 'allow' }));
  const allowed = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'uptime'),
    { socketPath: allowPath, timeoutMs: 3000 });
  assert.strictEqual(allowed.decision, 'allow');
  assert.strictEqual(allowed.source, 'operator');
  ok('an approval from the control plane is honoured');

  const denyPath = await startControlPlane(req => ({ id: req.id, decision: 'deny', reason: 'not tonight' }));
  const denied = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'rm -rf /'),
    { socketPath: denyPath, timeoutMs: 3000 });
  assert.strictEqual(denied.decision, 'deny');
  assert.strictEqual(denied.reason, 'not tonight');
  ok('a refusal is honoured, with the operator’s reason preserved');
}

async function testFailureModesAllDeny() {
  // Silent control plane: the deadline must fire, and quickly enough to matter.
  const silentPath = await startControlPlane(() => null);
  const started = Date.now();
  const timedOut = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath: silentPath, timeoutMs: 400 });
  const elapsed = Date.now() - started;
  assert.strictEqual(timedOut.decision, 'deny', 'a silent control plane must end in a refusal');
  assert.strictEqual(timedOut.source, 'timeout');
  assert.ok(elapsed < 3000, `the deadline must actually fire, waited ${elapsed}ms`);
  ok(`a control plane that never answers is refused at the deadline (${elapsed}ms)`);

  // Socket that is not there at all.
  const missing = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath: path.join(scratch, 'nothing-here.sock'), timeoutMs: 2000 });
  assert.strictEqual(missing.decision, 'deny');
  assert.strictEqual(missing.source, 'error');
  ok('an unreachable socket is refused rather than waited on');

  // Connection dropped mid-review, as a crashing UI would do.
  const dropPath = path.join(scratch, 'drop.sock');
  const dropper = net.createServer(socket => socket.destroy());
  servers.push(dropper);
  await new Promise(resolve => dropper.listen(dropPath, () => resolve(undefined)));
  const dropped = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath: dropPath, timeoutMs: 2000 });
  assert.strictEqual(dropped.decision, 'deny');
  ok('a control plane that hangs up without deciding is refused');

  // A reply about someone else's request must not be accepted: it would let a
  // confused or hostile control plane approve the wrong action.
  const wrongIdPath = await startControlPlane(() => ({ id: 'not-the-one', decision: 'allow' }));
  const wrongId = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath: wrongIdPath, timeoutMs: 2000 });
  assert.strictEqual(wrongId.decision, 'deny', 'a mismatched id must not approve anything');
  ok('a reply carrying the wrong request id is refused');

  // Garbage on the wire.
  const garbagePath = path.join(scratch, 'garbage.sock');
  const garbage = net.createServer(socket => socket.write('this is not json\n'));
  servers.push(garbage);
  await new Promise(resolve => garbage.listen(garbagePath, () => resolve(undefined)));
  const unreadable = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath: garbagePath, timeoutMs: 2000 });
  assert.strictEqual(unreadable.decision, 'deny');
  ok('an unreadable reply is refused');
}

async function testCancelledRequest() {
  // The client gave up while the operator was still reading (issue #229).
  let hungUp = null;
  const socketPath = path.join(scratch, 'cancelled.sock');
  const plane = net.createServer(socket => {
    hungUp = new Promise(resolve => socket.once('close', () => resolve(true)));
    socket.on('error', () => {});
    socket.once('data', () => client.abort());
  });
  servers.push(plane);
  await new Promise(resolve => plane.listen(socketPath, () => resolve(undefined)));
  const client = new AbortController();
  const cancelled = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath, timeoutMs: 3000, signal: client.signal });
  assert.strictEqual(cancelled.decision, 'deny');
  assert.strictEqual(cancelled.source, 'cancelled', 'the audit log can tell it from a refusal');
  assert.strictEqual(await hungUp, true, 'the control plane is told by the closed connection');
  ok('a request its client cancelled is refused, and withdrawn from the control plane');

  // Cancelled before anything was asked: nobody is disturbed.
  let asked = 0;
  const quietPath = await startControlPlane(req => { asked++; return { id: req.id, decision: 'allow' }; });
  const early = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath: quietPath, timeoutMs: 3000, signal: AbortSignal.abort() });
  assert.strictEqual(early.decision, 'deny');
  assert.strictEqual(early.source, 'cancelled');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.strictEqual(asked, 0, 'the operator is not asked about a request nobody waits for');
  ok('a request already cancelled is refused without asking anyone');

  // An open signal changes nothing, and leaves nothing behind on it.
  const steady = new AbortController();
  const allowed = await requestDecision(buildRequest({ name: 'prod' }, 'ssh_execute', {}, 'x'),
    { socketPath: quietPath, timeoutMs: 3000, signal: steady.signal });
  assert.strictEqual(allowed.decision, 'allow');
  assert.strictEqual(getEventListeners(steady.signal, 'abort').length, 0);
  ok('a request nobody cancelled is decided as before');
}

async function testNoSecretInTheRequest() {
  const SECRET = 'prod-sudo-password-42';
  let received = null;
  const socketPath = await startControlPlane(req => {
    received = req;
    return { id: req.id, decision: 'allow' };
  });

  const args = { command: 'systemctl restart app', password: SECRET, nested: { sudoPassword: SECRET } };
  await requestDecision(
    buildRequest({ name: 'prod', host: 'p.internal', password: SECRET }, 'ssh_execute_sudo', sanitize(args), 'systemctl restart app'),
    { socketPath, timeoutMs: 3000 }
  );

  const serialized = JSON.stringify(received);
  assert.ok(!serialized.includes(SECRET),
    'no secret may reach the control plane, which displays and logs what it receives');
  assert.ok(serialized.includes('systemctl restart app'), 'the command must be shown — that is the point');
  assert.ok(serialized.includes('p.internal'), 'the target host must be shown');
  ok('the request shows the command and host but carries no secret');
}

async function testDeployRequestCarriesWhatItDoes() {
  // A deploy has no command line. What the person approves is in its arguments:
  // the files, the target paths and the command it runs afterwards. The
  // interface shows them when there is no command, so the request must carry them
  // (and, as always, carry no secret).
  const SECRET = 'deploy-sudo-password-7';
  const restart = 'sudo systemctl restart app && touch /tmp/after-deploy';
  let received = null;
  const socketPath = await startControlPlane(req => {
    received = req;
    return { id: req.id, decision: 'deny' };
  });
  const args = {
    server: 'prod',
    files: [{ local: '/work/app.js', remote: '/srv/app/app.js' }],
    options: { owner: 'deploy:deploy', backup: true, restart, sudoPassword: SECRET },
  };
  await requestDecision(
    buildRequest({ name: 'prod', host: 'p.internal' }, 'ssh_deploy', sanitize(args), undefined),
    { socketPath, timeoutMs: 3000 }
  );

  assert.strictEqual(received.command, undefined, 'a deploy has no command of its own');
  assert.strictEqual(received.args.options.restart, restart, 'the command it runs afterwards must reach the person');
  assert.deepStrictEqual(received.args.files, [{ local: '/work/app.js', remote: '/srv/app/app.js' }], 'the files and their targets must reach the person');
  assert.ok(!JSON.stringify(received).includes(SECRET), 'and still no secret');
  assert.strictEqual(received.destructive, true, 'a deploy is asked about under "destructive"');
  ok('a deploy request carries its files, paths and restart command, and no secret');
}

function testListeningDetection() {
  assert.strictEqual(isControlPlaneListening(path.join(scratch, 'absent.sock')), false);
  // A regular file is not a control plane, and connecting to one would hang.
  const regular = path.join(scratch, 'not-a-socket');
  fs.writeFileSync(regular, 'x');
  assert.strictEqual(isControlPlaneListening(regular), false,
    'a regular file must not be mistaken for a listening control plane');
  ok('a missing socket and a regular file both read as "nobody listening"');

  // A path over the sun_path limit can never host a socket, and bind() reports
  // it as EADDRINUSE on an empty path — an hour of confusion the first time.
  const tooLong = path.join(scratch, 'x'.repeat(120), 'approval.sock');
  assert.strictEqual(isControlPlaneListening(tooLong), false,
    'an over-long socket path must read as "nobody listening", not be attempted');
  ok('a socket path over the 104-byte limit is rejected with a clear warning');
}

/**
 * Approval must not be settable from anywhere an agent can write.
 *
 * This is the one setting whose whole purpose is to constrain the agent, so the
 * agent must not be able to turn it off. A `.env` sitting in the project is the
 * first thing a shell can reach; the vault is not.
 */
async function testApprovalCannotComeFromAFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-src-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath,
    'SSH_SERVER_PROD_HOST=prod.example.com\n'
    + 'SSH_SERVER_PROD_USER=deploy\n'
    + 'SSH_SERVER_PROD_APPROVAL=never\n');

  const previous = { ...process.env };
  process.env.SSH_MANAGER_HOME = dir;
  process.env.SSH_MANAGER_KEY_SOURCE = 'file';
  delete process.env.SSH_MANAGER_APPROVAL;

  try {
    const loaded = await new ConfigLoader().load(
      { envPath, tomlPath: path.join(dir, 'none.toml'), vaultPath: path.join(dir, 'vault.json') });
    assert.strictEqual(loaded.get('prod').approval, undefined,
      'a .env must not be able to set approval');
    assert.strictEqual(approvalMode(loaded.get('prod')), 'never',
      'and the effective mode falls back to the default');
    ok('approval in a .env is ignored, not honoured');

    // The environment is even easier to set from a compromised shell.
    process.env.SSH_MANAGER_APPROVAL = 'never';
    assert.strictEqual(approvalMode({ name: 'prod', approval: 'always' }), 'always',
      'the environment must not override a stored setting');
    delete process.env.SSH_MANAGER_APPROVAL;
    assert.strictEqual(approvalMode({ name: 'prod' }), 'never');
    ok('SSH_MANAGER_APPROVAL cannot weaken or set a mode');

    // The vault is the one source that counts.
    const store = new SecretStore(path.join(dir, 'vault.json'));
    store.setServer('prod', { host: 'prod.example.com', user: 'deploy', approval: 'destructive' });
    const withVault = await new ConfigLoader().load(
      { envPath, tomlPath: path.join(dir, 'none.toml'), vaultPath: path.join(dir, 'vault.json') });
    assert.strictEqual(approvalMode(withVault.get('prod')), 'destructive',
      'the vault is where approval lives, and it must be honoured');
    ok('approval set in the vault — which only the control plane writes — is honoured');
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  try {
    await testApprovalCannotComeFromAFile();
    testDefaultIsOff();
    testModes();
    testDestructiveClassification();
    testTunnelsPrompt();
    await testOperatorDecisions();
    await testFailureModesAllDeny();
    await testCancelledRequest();
    await testNoSecretInTheRequest();
    await testDeployRequestCarriesWhatItDoes();
    testListeningDetection();
    console.log(`\n✅ approval tests passed (${passed} checks)`);
  } finally {
    for (const server of servers) server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
