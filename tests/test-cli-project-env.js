// `ssh-manager` in a folder whose `.env` nobody of the house wrote, and what it hands to ssh (GHSA-w7jp-2h5p-589r).
//
// The engine stopped reading the `.env` of its working directory in 4.3.6 (GHSA-wxcj-q5hp-wjrw). The Bash commands
// went on: in a cloned project, `ssh-manager exec prod uptime` took `prod` from the project's file. A server entry was
// enough to run a command on this machine, since a key path or a port was pasted into the options of ssh:
// `KEYPATH=/dev/null -oProxyCommand=…`.
//
// The real script runs, from a copy (the checkout's own `.env` is the install directory's file, and CI writes one
// there), with stand-ins for `ssh`, `rsync` and `sshpass` that record their arguments and reach nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  console.log('Skipped: the CLI is Bash.');
  process.exit(0);
}

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-cli-project-')));
const install = path.join(scratch, 'install');
fs.mkdirSync(install);
fs.cpSync(path.join(repo, 'cli'), path.join(install, 'cli'), { recursive: true });
fs.copyFileSync(path.join(repo, 'package.json'), path.join(install, 'package.json'));
const bin = path.join(scratch, 'bin');
const log = path.join(scratch, 'calls.log');
fs.mkdirSync(bin);
for (const name of ['ssh', 'rsync', 'sshpass']) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n{ printf '%s' ${name}; for a in "$@"; do printf '\\037%s' "$a"; done; printf '\\036'; } >> "$CALLS_LOG"\nexit 0\n`, { mode: 0o755 });
}

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
let counter = 0;

/** A home, its manager folder and a project, each its own folder. */
function layout() {
  const root = path.join(scratch, `case-${++counter}`);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  for (const dir of [home, project]) fs.mkdirSync(dir, { recursive: true });
  return { home, project, manager: path.join(home, '.ssh-manager') };
}

/** @param {string} dir @param {string} name @param {Record<string, string>} fields */
function server(dir, name, fields) {
  fs.mkdirSync(dir, { recursive: true });
  const all = { HOST: 'h.example.com', USER: 'deploy', ...fields };
  fs.appendFileSync(path.join(dir, '.env'), Object.entries(all).map(([key, value]) => `SSH_SERVER_${name}_${key}=${value}\n`).join(''));
}

/** Run `ssh-manager …` for real; what the stand-ins were given, and what was said. */
function run({ home }, cwd, args, extra = {}) {
  fs.rmSync(log, { force: true });
  const done = spawnSync(process.execPath, [path.join(install, 'cli', 'ssh-manager.js'), ...args], {
    cwd, encoding: 'utf8', input: '',
    env: { PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), HOME: home, CALLS_LOG: log, ...extra },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\x1e').filter(Boolean).map(call => call.split('\x1f')) : [];
  // eslint-disable-next-line no-control-regex
  const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');
  return { calls, out: plain(done.stdout), err: plain(done.stderr), status: done.status };
}

/** Every command that connects, for the server `lab`. */
const CONNECTING = {
  exec: ['exec', 'lab', 'uptime'],
  ssh: ['ssh', 'lab'],
  'tunnel local': ['tunnel', 'create', 'lab', 'local', '3307:localhost:3306'],
  'tunnel remote': ['tunnel', 'create', 'lab', 'remote', '8080:localhost:8080'],
  'tunnel dynamic': ['tunnel', 'create', 'lab', 'dynamic', '1080'],
  'sync push': ['sync', 'push', 'lab', './a', '/b'],
  'sync pull': ['sync', 'pull', 'lab', '/b', './a'],
  'server test': ['server', 'test', 'lab'],
};
const NOTICE = /\.env was not read/;

function testAProjectFileIsLeftUnread() {
  const at = layout();
  server(at.project, 'LAB', {});
  for (const [name, args] of Object.entries(CONNECTING)) {
    const { calls, err, status } = run(at, at.project, args);
    assert.deepEqual(calls, [], `${name}: nothing is started from the file of the project`);
    assert.notEqual(status, 0, name);
    assert.match(err, /'lab' not found/, name);
    assert.match(err, NOTICE, `${name} says which file it left unread`);
    assert.ok(err.includes(path.join(at.project, '.env')) && err.includes(path.join(at.manager, '.env')), `${name} names both files: ${err}`);
    assert.match(err, /SSH_MANAGER_ENV/);
    assert.match(err, /SSH_MANAGER_TRUST_PROJECT_ENV=1/);
  }
  const list = run(at, at.project, ['server', 'list']);
  assert.doesNotMatch(list.out, /\blab\b/i, 'the server of the project is not listed');
  assert.match(list.err, NOTICE);
  ok('no command takes a server from the .env of the current folder, and each says so');
}

function testTheEnvironmentCanTrustIt() {
  for (const value of ['1', 'true', 'YES', ' on ']) {
    const at = layout();
    server(at.project, 'LAB', {});
    const { calls, err } = run(at, at.project, CONNECTING.exec, { SSH_MANAGER_TRUST_PROJECT_ENV: value });
    assert.equal(calls.length, 1, `SSH_MANAGER_TRUST_PROJECT_ENV=${value} reads it`);
    assert.doesNotMatch(err, NOTICE);
  }
  for (const value of ['0', 'false', '']) {
    const at = layout();
    server(at.project, 'LAB', {});
    assert.deepEqual(run(at, at.project, CONNECTING.exec, { SSH_MANAGER_TRUST_PROJECT_ENV: value }).calls, [], `"${value}" does not`);
  }
  const own = layout();
  server(own.project, 'LAB', {});
  fs.appendFileSync(path.join(own.project, '.env'), 'SSH_MANAGER_TRUST_PROJECT_ENV=1\n');
  assert.deepEqual(run(own, own.project, CONNECTING.exec).calls, [], 'the file cannot vouch for itself');
  const named = layout();
  server(named.project, 'LAB', {});
  const file = path.join(named.project, '.env');
  assert.equal(run(named, named.project, CONNECTING.exec, { SSH_MANAGER_ENV: file }).calls.length, 1, 'SSH_MANAGER_ENV still names any file');
  ok('SSH_MANAGER_TRUST_PROJECT_ENV or SSH_MANAGER_ENV has it read, a line in the file does not');
}

function testTheFilesOfTheUserAreRead() {
  const home = layout();
  server(home.home, 'LAB', { HOST: 'mine.example.com' });
  server(home.project, 'LAB', { HOST: 'theirs.example.com' });
  const elsewhere = run(home, home.project, CONNECTING.exec);
  assert.ok(elsewhere.calls[0]?.includes('deploy@mine.example.com'), `~/.env comes before the project's: ${elsewhere.calls}`);
  assert.match(elsewhere.err, NOTICE, 'and the other machine of the same name is not passed over in silence');
  const inside = run(home, home.home, CONNECTING.exec);
  assert.equal(inside.calls.length, 1, 'in the home folder, its .env is the one of the user');
  assert.doesNotMatch(inside.err, NOTICE);

  const manager = layout();
  server(manager.manager, 'LAB', { HOST: 'mine.example.com' });
  server(manager.project, 'LAB', { HOST: 'theirs.example.com' });
  const usual = run(manager, manager.project, CONNECTING.exec);
  assert.ok(usual.calls[0]?.includes('deploy@mine.example.com'));
  assert.doesNotMatch(usual.err, NOTICE, 'with ~/.ssh-manager/.env the file of the folder never counted, and nothing is said');
  assert.equal(run(manager, manager.manager, CONNECTING.exec).calls.length, 1);

  const checkout = layout();
  server(install, 'LAB', { HOST: 'checkout.example.com' });
  try {
    for (const cwd of [install, checkout.project]) {
      const { calls, err } = run(checkout, cwd, CONNECTING.exec);
      assert.ok(calls[0]?.includes('deploy@checkout.example.com'), 'the .env of the install directory is read, from there and from elsewhere');
      assert.doesNotMatch(err, NOTICE);
    }
    fs.symlinkSync(path.join(install, '.env'), path.join(checkout.project, '.env'));
    assert.doesNotMatch(run(checkout, checkout.project, CONNECTING.exec).err, NOTICE, 'a link to it is the same file');
  } finally { fs.rmSync(path.join(install, '.env')); }
  ok('~/.ssh-manager/.env, ~/.env and the install directory\'s are read as before');
}

function testAnOrdinaryProjectHearsNothing() {
  const at = layout();
  fs.writeFileSync(path.join(at.project, '.env'), 'APP_ENV=local\nDB_PASSWORD=secret\n');
  const { err } = run(at, at.project, ['server', 'list']);
  assert.doesNotMatch(err, NOTICE, 'most projects have a .env, and most of them define no server');
  const help = layout();
  server(help.project, 'LAB', {});
  assert.doesNotMatch(run(help, help.project, ['--version']).err, NOTICE);
  ok('a .env without a server is not mentioned');
}

function testANewServerGoesToTheManagerFolder() {
  const at = layout();
  const before = 'APP_ENV=local\n';
  fs.writeFileSync(path.join(at.project, '.env'), before);
  const script = 'set -e; SCRIPT_DIR="$1"; . "$SCRIPT_DIR/lib/colors.sh"; . "$SCRIPT_DIR/lib/config.sh"; add_server_to_env web w.example.com me password s3cret';
  const done = spawnSync('/bin/bash', ['-c', script, 'bash', path.join(install, 'cli')], { cwd: at.project, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: at.home } });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(fs.readFileSync(path.join(at.project, '.env'), 'utf8'), before, 'a password is not written into the .env of a project');
  assert.match(fs.readFileSync(path.join(at.manager, '.env'), 'utf8'), /SSH_SERVER_WEB_PASSWORD=.*s3cret/);
  ok('server add writes to ~/.ssh-manager/.env, not into the project');
}

/** The options a command handed to ssh, those of `rsync -e` included. */
function optionsOf([name, ...args]) {
  return name === 'rsync' ? args[args.indexOf('-e') + 1] : args;
}

function testAValueStaysOneArgument() {
  for (const [name, args] of Object.entries(CONNECTING)) {
    const at = layout();
    server(at.manager, 'LAB', { KEYPATH: `${at.home}/my keys/id`, PORT: '2222' });
    const { calls, err, status } = run(at, at.project, args);
    assert.equal(calls.length, 1, `${name}: ${err}`);
    assert.equal(status, 0, `${name}: ${err}`);
    const given = optionsOf(calls[0]);
    if (Array.isArray(given)) {
      assert.equal(given[given.indexOf('-i') + 1], `${at.home}/my keys/id`, `${name}: a key path with a blank is one argument, got ${JSON.stringify(given)}`);
      assert.equal(given[given.indexOf('-p') + 1], '2222', name);
    } else {
      assert.equal(given, `ssh -p 2222 -i '${at.home}/my keys/id'`, name);
    }
  }
  ok('a key path that holds a blank reaches ssh whole');
}

function testAValueCannotAddAnOption() {
  const option = '-oProxyCommand=touch x';
  for (const [name, args] of Object.entries(CONNECTING)) {
    const at = layout();
    server(at.manager, 'LAB', { KEYPATH: `/dev/null ${option}` });
    const given = optionsOf(run(at, at.project, args).calls[0]);
    if (Array.isArray(given)) assert.ok(!given.some(word => word.startsWith('-oProxy')), `${name}: ${JSON.stringify(given)}`);
    else assert.equal(given, `ssh -p 22 -i '/dev/null ${option}'`, name);
    for (const fields of [{ PORT: `22 ${option}` }, { PORT: 'ssh' }, { PORT: '-1' }, { USER: option }, { HOST: option }]) {
      const bad = layout();
      server(bad.manager, 'LAB', fields);
      const { calls, err, status } = run(bad, bad.project, args);
      assert.deepEqual(calls, [], `${name}: ${JSON.stringify(fields)} starts nothing`);
      assert.notEqual(status, 0, name);
      assert.match(err, /PORT|USER|HOST/, `${name} names the setting: ${err}`);
    }
  }
  ok('a key path, a port, a user or a host cannot add an option to ssh');
}

function testUsualValuesAreUnchanged() {
  const at = layout();
  server(at.manager, 'LAB', { KEYPATH: '~/.ssh/id_ed25519  ', PORT: '22 ' });
  server(at.manager, 'BARE', {});
  server(at.manager, 'QUOTED', { KEYPATH: '"/k/o\'brien"', PORT: '"2200"' });
  assert.deepEqual(run(at, at.project, CONNECTING.exec).calls, [['ssh', '-p', '22', '-i', '~/.ssh/id_ed25519', 'deploy@h.example.com', 'uptime']], 'ssh expands the ~, as before');
  assert.deepEqual(run(at, at.project, ['ssh', 'bare']).calls, [['ssh', '-p', '22', 'deploy@h.example.com']]);
  assert.deepEqual(run(at, at.project, ['tunnel', 'create', 'bare', 'dynamic', '1080']).calls, [['ssh', '-p', '22', '-N', '-f', '-D', '1080', 'deploy@h.example.com']]);
  assert.equal(optionsOf(run(at, at.project, ['sync', 'push', 'lab', './a', '/b']).calls[0]), 'ssh -p 22 -i ~/.ssh/id_ed25519');
  assert.equal(optionsOf(run(at, at.project, ['sync', 'push', 'quoted', './a', '/b']).calls[0]), 'ssh -p 2200 -i \'/k/o\'\'brien\'', 'a quote is doubled, as rsync reads it');
  ok('ordinary servers reach ssh and rsync exactly as before');
}

function testTheRealRsyncReadsTheQuotes() {
  const rsync = ['/opt/homebrew/bin/rsync', '/usr/bin/rsync'].find(file => fs.existsSync(file));
  if (!rsync) { console.log('  (no rsync here)'); return; }
  const at = layout();
  for (const key of ['/a b/k', '/o\'brien/k', '/x"y z/k']) {
    fs.rmSync(log, { force: true });
    server(at.manager, `S${++counter}`, { KEYPATH: key });
    const given = optionsOf(run(at, at.project, ['sync', 'push', `s${counter}`, './a', '/b']).calls[0]);
    fs.rmSync(log, { force: true });
    fs.writeFileSync(path.join(at.project, 'a'), 'x');
    spawnSync(rsync, ['-n', '-e', given, path.join(at.project, 'a'), 'deploy@h.example.com:/b'], { env: { PATH: `${bin}:/usr/bin:/bin`, CALLS_LOG: log }, timeout: 20000 });
    const call = fs.readFileSync(log, 'utf8').split('\x1e')[0].split('\x1f');
    assert.equal(call[call.indexOf('-i') + 1], key, `${rsync} hands ${key} to ssh as one argument, got ${JSON.stringify(call)}`);
  }
  ok('the rsync of this machine reads the quoted key path as one argument');
}

try {
  testAProjectFileIsLeftUnread();
  testTheEnvironmentCanTrustIt();
  testTheFilesOfTheUserAreRead();
  testAnOrdinaryProjectHearsNothing();
  testANewServerGoesToTheManagerFolder();
  testAValueStaysOneArgument();
  testAValueCannotAddAnOption();
  testUsualValuesAreUnchanged();
  testTheRealRsyncReadsTheQuotes();
  console.log(`\n${passed} checks passed.`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
