#!/usr/bin/env node
// ssh_deploy said "✅ backup" whatever became of the backup. On a file the SSH user cannot write next to (all of
// /etc, for an account that uses sudo) or on a Windows server there was no copy, and the file was replaced all the same.
import assert from 'node:assert';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ssh2 from 'ssh2';
import { ed25519Pair } from './helpers/ssh2-keys.js';
import { buildDeploymentStrategy, describeBackup } from '../src/deploy-helper.js';
import { powershellQuote } from '../src/shell-quote.js';

let checks = 0;
const ok = (name) => { checks += 1; console.log(`✓ ${name}`); };
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-db-')));
const copiesOf = file => fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(`${path.basename(file)}.bak.`));

if (process.platform === 'win32') {
  // The three commands of a deploy, in the PowerShell that a Windows server runs them in.
  try {
    const words = command => ['-NoProfile', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(
      `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`, 'utf16le').toString('base64')];
    const run = command => spawnSync('powershell', words(command), { encoding: 'utf8' });
    const folder = path.join(home, `it's [1] a folder with a long name ${'x'.repeat(60)}`);
    fs.mkdirSync(folder);
    const target = path.join(folder, 'app.conf').replaceAll('\\', '/');
    const temp = path.join(home, 'temp.conf');
    const deploy = (content) => {
      fs.writeFileSync(temp, content);
      return Object.fromEntries(buildDeploymentStrategy(target, { platform: 'windows' }).steps
        .map(step => [step.type, run(step.command.replace('{{tempFile}}', () => powershellQuote(temp)))]));
    };
    const first = deploy('one');
    assert.deepEqual(Object.values(first).map(result => result.status), [0, 0, 0], JSON.stringify(first));
    assert.equal(first.backup.stdout.trim(), '');
    assert.deepEqual(copiesOf(target), []);
    const second = deploy('two');
    assert.deepEqual(Object.values(second).map(result => result.status), [0, 0, 0], JSON.stringify(second));
    assert.equal(copiesOf(target).length, 1);
    assert.equal(second.backup.stdout.trim(), `${target}.bak.${copiesOf(target)[0].split('.bak.')[1]}`);
    assert.equal(fs.readFileSync(path.join(folder, copiesOf(target)[0]), 'utf8'), 'one');
    assert.equal(fs.readFileSync(target, 'utf8'), 'two');
    assert.ok(!fs.readdirSync(home).includes(path.basename(temp)));
    ok('Windows PowerShell keeps a copy, replaces the file and removes the temporary one');

    // Two deploys in the same second: a function named like the cmdlet stands in for the clock.
    const clock = 'function Get-Date { \'20261224_210000\' }; ';
    const [again] = buildDeploymentStrategy(target, { platform: 'windows' }).steps;
    const [one, two] = [run(clock + again.command), run(clock + again.command)].map(result => result.stdout.trim());
    assert.deepEqual([one, two], ['', '_2'].map(end => `${target}.bak.20261224_210000${end}`));
    for (const copy of [one, two]) fs.rmSync(copy);
    ok('Windows PowerShell gives a second copy made in the same second a name of its own');

    // A file that another program holds open cannot be copied.
    const holder = spawn('powershell', words(`$ErrorActionPreference='Stop'; $held=[IO.File]::Open(${powershellQuote(target)},'Open','ReadWrite','None'); [Console]::Out.WriteLine('held'); Start-Sleep 60; $held.Close()`));
    const heard = await new Promise((resolve) => {
      let text = '';
      for (const stream of [holder.stdout, holder.stderr]) stream.on('data', (data) => { text += data; if (/held/.test(text)) resolve('held'); });
      holder.on('close', () => resolve(text));
    });
    assert.equal(heard, 'held');
    const [backup, copy] = buildDeploymentStrategy(target, { platform: 'windows' }).steps;
    fs.writeFileSync(temp, 'three');
    const locked = run(backup.command);
    const refused = run(copy.command.replace('{{tempFile}}', () => powershellQuote(temp)));
    holder.kill();
    assert.notEqual(locked.status, 0, `a copy that failed is a failure: ${JSON.stringify({ ...locked, copies: copiesOf(target) })}`);
    assert.match(describeBackup(target, { ...locked, code: locked.status }), /^⚠️ backup: no copy of [^<]* was kept \([^<]+\)$/);
    assert.equal(copiesOf(target).length, 1, 'only the copy of the deploy before');
    assert.notEqual(refused.status, 0, `the file was not replaced: ${JSON.stringify(refused)}`);
    ok('Windows PowerShell reports a copy that failed');
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(`\n✅ ${checks} checks passed`);
  process.exit(0);
}

// Copies made in the same second: `date` answers the same each time, and `cp` fails when told to.
{
  const folder = path.join(home, 'same second');
  const tools = path.join(folder, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  fs.writeFileSync(path.join(tools, 'date'), '#!/bin/sh\necho 20261224_210000\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tools, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tools, 'cp'), '#!/bin/sh\n[ -z "$CP_FAILS" ] || { for last; do :; done; echo half > "$last"; exit 1; }\nexec /bin/cp "$@"\n', { mode: 0o755 });
  const target = path.join(folder, 'app.conf');
  const [{ command, retry }] = buildDeploymentStrategy(target, { owner: 'nobody' }).steps;
  for (const [name, line] of [['the account', command], ['sudo', retry.command]]) {
    const run = env => spawnSync('sh', ['-c', line], { env: { PATH: `${tools}:${process.env.PATH}`, ...env }, encoding: 'utf8' });
    const kept = () => copiesOf(target).sort().map(copy => [copy.split('.bak.')[1], fs.readFileSync(path.join(folder, copy), 'utf8')]);
    fs.writeFileSync(target, 'one');
    assert.equal(run().stdout.trim(), `${target}.bak.20261224_210000`);
    fs.writeFileSync(target, 'two');
    assert.equal(run().stdout.trim(), `${target}.bak.20261224_210000_2`, name);
    assert.deepEqual(kept(), [['20261224_210000', 'one'], ['20261224_210000_2', 'two']], name);
    assert.equal(run({ CP_FAILS: '1' }).status, 1);
    assert.deepEqual(kept(), [['20261224_210000', 'one'], ['20261224_210000_2', 'two']], `${name}: a copy that fails leaves the others`);
    for (const copy of copiesOf(target)) fs.rmSync(path.join(folder, copy));
  }
  ok('a copy made in the same second as another keeps it, and so does one that fails');
}

// `sudo` for the test: it reads the password when asked to, and may then write in the closed folder.
const bin = path.join(home, 'bin');
const closed = path.join(home, 'closed');
const open = path.join(home, 'open it\'s');
for (const folder of [bin, closed, open]) fs.mkdirSync(folder);
fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh
if [ "$1" = -S ]; then read -r password; [ "$password" = pass-1 ] || exit 1; shift 4; fi
chmod 755 '${closed}'; "$@"; status=$?; chmod "$(cat '${home}/mode')" '${closed}'; exit $status
`, { mode: 0o755 });
const close = (mode) => { fs.writeFileSync(path.join(home, 'mode'), mode); execFileSync('chmod', [mode, closed]); };

const sftpServer = (sftp) => {
  const { STATUS_CODE } = ssh2.utils.sftp;
  const files = [];
  sftp.on('OPEN', (request, name) => { files.push(fs.openSync(name, 'w')); sftp.handle(request, Buffer.from([files.length - 1])); });
  sftp.on('WRITE', (request, handle, offset, data) => { fs.writeSync(files[handle[0]], data, 0, data.length, offset); sftp.status(request, STATUS_CODE.OK); });
  sftp.on('CLOSE', (request, handle) => { fs.closeSync(files[handle[0]]); sftp.status(request, STATUS_CODE.OK); });
  for (const event of ['FSETSTAT', 'SETSTAT']) sftp.on(event, request => sftp.status(request, STATUS_CODE.OK));
  for (const event of ['STAT', 'LSTAT', 'FSTAT']) sftp.on(event, request => sftp.attrs(request, { mode: 0o100644, size: 5, uid: 0, gid: 0, atime: 0, mtime: 0 }));
};
const sshd = new ssh2.Server({ hostKeys: [ed25519Pair().private] }, (connection) => {
  connection.on('error', () => {});
  connection.on('authentication', context => context.accept());
  connection.on('session', (acceptSession) => {
    const session = acceptSession();
    session.on('sftp', accept => sftpServer(accept()));
    session.on('exec', (accept, reject, { command }) => {
      const channel = accept();
      // The line a talkative login file prints must not pass for the name of a copy.
      const child = spawn('sh', ['-c', `echo Welcome; ${command}`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      child.stdin.on('error', () => {});
      channel.pipe(child.stdin);
      child.stdout.on('data', data => channel.write(data));
      child.stderr.on('data', data => channel.stderr.write(data));
      child.on('close', (code) => { channel.exit(code ?? 1); channel.end(); });
    });
  });
});
await new Promise(resolve => sshd.listen(0, '127.0.0.1', resolve));

const local = path.join(home, 'app.txt');
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
  stderr: 'ignore',
  env: {
    PATH: process.env.PATH, HOME: home, SSH_MANAGER_HOME: path.join(home, 'state'), SSH_MANAGER_KEY_SOURCE: 'file',
    SSH_MANAGER_APPROVAL_SOCKET: path.join(home, 'a.sock'), SSH_SERVER_BOX_HOST: '127.0.0.1',
    SSH_SERVER_BOX_PORT: String(sshd.address().port), SSH_SERVER_BOX_USER: 'ops', SSH_SERVER_BOX_PASSWORD: 'x',
  },
});
const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });

try {
  await client.connect(transport);
  const deploy = async(remote, content, options) => {
    fs.writeFileSync(local, content);
    const result = await client.callTool({ name: 'ssh_deploy', arguments: { server: 'box', files: [{ local, remote }], ...(options && { options }) } });
    const text = result.content[0].text;
    assert.ok(!result.isError, text);
    return text.split('\n').filter(line => line.includes('backup:')).join('\n');
  };

  const plain = path.join(open, 'app.conf');
  let said = await deploy(plain, 'one');
  assert.equal(said, `ℹ️ backup: no file at ${plain} yet, nothing to copy`);
  assert.deepEqual(copiesOf(plain), []);
  ok('a new file is not said to be backed up');

  said = await deploy(plain, 'two');
  assert.equal(copiesOf(plain).length, 1);
  assert.equal(said, `✅ backup: ${plain} → ${path.join(open, copiesOf(plain)[0])}`);
  assert.equal(fs.readFileSync(path.join(open, copiesOf(plain)[0]), 'utf8'), 'one');
  assert.equal(fs.readFileSync(plain, 'utf8'), 'two');
  ok('a copy that was made is named');

  assert.equal(await deploy(plain, 'three', { backup: false }), '');
  assert.equal(copiesOf(plain).length, 1);
  ok('backup: false still makes none, and says nothing of it');

  if (process.getuid() === 0) {
    console.log('- skipped as root, whom no folder is closed to: the copies made with sudo and the ones that fail');
  } else {
    const owner = `${os.userInfo().uid}`;
    // 555: the file is seen but nothing can be written next to it. 000: it is not even seen.
    for (const mode of ['555', '000']) {
      for (const options of [{ owner }, { owner, sudoPassword: 'pass-1' }]) {
        execFileSync('chmod', ['755', closed]);
        const file = path.join(closed, `${mode}-${options.sudoPassword ? 'password' : 'free'}.conf`);
        fs.writeFileSync(file, 'one');
        fs.chmodSync(file, 0o666); // a new file would lose some of it to the umask
        close(mode);
        said = await deploy(file, 'two', options);
        execFileSync('chmod', ['755', closed]);
        const [copy] = copiesOf(file);
        assert.ok(copy, `${mode}: ${said}`);
        assert.equal(said, `✅ backup: ${file} → ${path.join(closed, copy)}`);
        assert.equal(fs.readFileSync(path.join(closed, copy), 'utf8'), 'one');
        assert.equal(fs.statSync(path.join(closed, copy)).mode & 0o777, 0o666);
        assert.equal(fs.readFileSync(file, 'utf8'), 'two');
      }
    }
    ok('a file that needs sudo is copied with sudo, with or without a password, and keeps its mode');

    // The folder takes no new file, but the file itself can be written: the deploy works, the copy does not.
    const alone = path.join(closed, 'alone.conf');
    fs.writeFileSync(alone, 'one');
    close('555');
    said = await deploy(alone, 'two');
    assert.match(said, /^⚠️ backup: no copy of .*alone\.conf was kept .*denied/i);
    assert.doesNotMatch(said, /✅/);
    assert.equal(fs.readFileSync(alone, 'utf8'), 'two', 'the deploy goes on, as before');
    execFileSync('chmod', ['755', closed]);
    assert.deepEqual(copiesOf(alone), []);
    ok('a copy that failed is said to have failed, with the reason');

    // An account whose sudo allows only some commands loses nothing where it can copy by itself.
    const [backup] = buildDeploymentStrategy(plain, { owner }).steps;
    assert.doesNotMatch(backup.command, /sudo/, 'the account tries by itself first');
    ok('sudo is used for the copy only after the account failed by itself');
  }
} finally {
  await client.close();
  sshd.close();
  spawnSync('chmod', ['755', closed]);
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(`\n✅ ${checks} checks passed`);
process.exit(0);
