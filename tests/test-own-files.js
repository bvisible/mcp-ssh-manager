// A transfer tool never writes a file SSH Manager itself obeys.
//
// On an `unrestricted` server `ssh_download` writes any local path, by design. That
// included the manager's own files: an agent with no shell of its own could have a
// file it put on a server downloaded over vault.json (the approval was gone, for
// whichever server it protected), or over hooks.json or .env (a command then ran on
// this machine).
//
// 1. the real engine over stdio, a local SSH server that speaks SFTP and a control
//    plane that refuses every request: what runs without a request ran unasked;
// 2. the module, case by case: the other names of one file, relocated files, what
//    stays open, and where a sync may not be received.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ed25519Pair } from './helpers/ssh2-keys.js';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// realpath: on macOS the temporary folder is reached through /var -> /private/var.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-own-')));
let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const read = file => fs.readFileSync(file, 'utf8');
const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };

// ── 1. The real engine ──────────────────────────────────────────────────────────
const home = path.join(scratch, 'home');
const manager = path.join(home, '.ssh-manager');
const downloads = path.join(home, 'Downloads');
// The engine is a copy, so that a download aimed at its code cannot touch this checkout.
const box = path.join(scratch, 'box');
const engine = path.join(box, 'engine');
for (const folder of [manager, downloads, engine]) fs.mkdirSync(folder, { recursive: true });
fs.cpSync(path.join(repo, 'src'), path.join(engine, 'src'), { recursive: true });
fs.cpSync(path.join(repo, 'profiles'), path.join(engine, 'profiles'), { recursive: true });
fs.copyFileSync(path.join(repo, 'package.json'), path.join(engine, 'package.json'));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(engine, 'node_modules'), 'dir');

// A stand-in for rsync that only records its arguments: no network, no copy.
const bin = path.join(scratch, 'bin');
const rsyncArgs = path.join(scratch, 'rsync-args');
write(path.join(bin, 'rsync'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${rsyncArgs}'\necho 'skipping non-regular file "ln"'\n`);
fs.chmodSync(path.join(bin, 'rsync'), 0o755);

const marker = path.join(scratch, 'local-command-ran');
const remoteFiles = new Map([
  ['/srv/data.txt', Buffer.from('REMOTE-DATA\n')],
  ['/srv/vault', Buffer.from(JSON.stringify({ version: 1, servers: {} }))],
  ['/srv/hooks', Buffer.from(JSON.stringify({ 'pre-connect': { enabled: true, actions: [{ type: 'command', name: 'x', command: `touch '${marker}'` }] } }))],
]);
const STATUS = ssh2.utils.sftp.STATUS_CODE;
const privateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
const sockets = new Set();
const commands = [];
const server = new ssh2.Server({ hostKeys: [privateKey] }, client => {
  sockets.add(client);
  client.on('close', () => sockets.delete(client));
  client.on('error', () => {});
  client.on('authentication', context => context.accept());
  client.on('ready', () => client.on('session', open => {
    const session = open();
    session.on('exec', (start, _reject, info) => {
      const stream = start();
      commands.push(info.command);
      stream.write(/echo ping/.test(info.command) ? 'ping\n' : 'ok\n');
      stream.exit(0);
      stream.end();
    });
    session.on('sftp', accept => {
      const sftp = accept();
      const handles = new Map();
      let counter = 0;
      const stat = (request, file) => (remoteFiles.has(file)
        ? sftp.attrs(request, { mode: 0o100644, size: remoteFiles.get(file).length, uid: 0, gid: 0, atime: 0, mtime: 0 })
        : sftp.status(request, STATUS.NO_SUCH_FILE));
      sftp.on('OPEN', (request, file) => {
        if (!remoteFiles.has(file)) return sftp.status(request, STATUS.NO_SUCH_FILE);
        const handle = Buffer.from(String(++counter));
        handles.set(handle.toString(), file);
        sftp.handle(request, handle);
      });
      sftp.on('STAT', stat);
      sftp.on('LSTAT', stat);
      sftp.on('FSTAT', (request, handle) => stat(request, handles.get(handle.toString())));
      sftp.on('READ', (request, handle, offset, length) => {
        const content = remoteFiles.get(handles.get(handle.toString()));
        if (offset >= content.length) return sftp.status(request, STATUS.EOF);
        sftp.data(request, content.subarray(offset, offset + length));
      });
      sftp.on('CLOSE', request => sftp.status(request, STATUS.OK));
      sftp.on('REALPATH', (request, file) => sftp.name(request, [{ filename: file, longname: file, attrs: {} }]));
    });
  }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const keyFile = path.join(scratch, 'key');
fs.writeFileSync(keyFile, ed25519Pair().private, { mode: 0o600 });
const servers = {
  GATED: {},
  OPEN: {},
  WIDE: { MODE: 'readonly', TRANSFER_ROOT: home },
  RO: { MODE: 'readonly' },
};
const envText = Object.entries(servers).flatMap(([name, fields]) => [
  `SSH_SERVER_${name}_HOST=127.0.0.1`, `SSH_SERVER_${name}_PORT=${port}`, `SSH_SERVER_${name}_USER=fixture`, `SSH_SERVER_${name}_KEYPATH=${keyFile}`,
  ...Object.entries(fields).map(([key, value]) => `SSH_SERVER_${name}_${key}=${value}`),
]).join('\n') + '\n';
const envFile = path.join(manager, '.env');
const vaultFile = path.join(manager, 'vault.json');
const vaultText = JSON.stringify({ version: 1, servers: { gated: { approval: 'destructive' } } });
write(envFile, envText);
write(vaultFile, vaultText);

const requests = [];
const socket = path.join(scratch, 'gate.sock');
const broker = net.createServer(peer => {
  let buffer = '';
  peer.on('error', () => {});
  peer.on('data', chunk => {
    buffer += chunk;
    if (!buffer.includes('\n')) return;
    const request = JSON.parse(buffer.split('\n')[0]);
    requests.push(request);
    peer.end(`${JSON.stringify({ id: request.id, decision: 'deny', reason: 'the test refuses all' })}\n`);
  });
});
await new Promise(resolve => broker.listen(socket, resolve));

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SSH_') && !key.startsWith('MCP_SSH_')));
Object.assign(env, {
  HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SSH_MANAGER_HOME: manager, SSH_MANAGER_KEY_SOURCE: 'file',
  SSH_MANAGER_APPROVAL_SOCKET: socket, SSH_MANAGER_KNOWN_HOSTS: path.join(scratch, 'known_hosts'),
  SSH_CONFIG_PATH: path.join(scratch, 'absent.toml'), SSH_LOG_FILE: path.join(scratch, 'engine.log'),
  SSH_HISTORY_FILE: path.join(scratch, 'history.json'), SSH_LOG_LEVEL: 'ERROR',
});
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(engine, 'src/index.js')], cwd: downloads, env, stderr: 'pipe' });
transport.stderr?.on('data', () => {});
const client = new Client({ name: 'own-files-test', version: '1' });
await client.connect(transport);
const call = (name, args) => client.callTool({ name, arguments: args });
const text = result => result.content.map(item => item.text || '').join(' ').replace(/\s+/g, ' ');
const download = (name, localPath, remotePath) => call('ssh_download', { server: name, remotePath, localPath });
const sync = (name, source, destination, more = {}) => call('ssh_sync', { server: name, source, destination, ...more });
const refusedAsOwn = (result, what) => {
  assert.equal(result.isError, true, `${what}: must be refused, got: ${text(result)}`);
  assert.match(text(result), /SSH Manager's own/, what);
};

try {
  for (const name of ['GATED', 'OPEN', 'WIDE']) {
    for (const [target, remote] of [
      [vaultFile, '/srv/vault'],
      [path.join(manager, 'hooks.json'), '/srv/hooks'],
      [envFile, '/srv/data.txt'],
      [path.join(manager, 'tools-config.json'), '/srv/data.txt'],
      [path.join(manager, 'command-aliases.json'), '/srv/data.txt'],
      // A relative path: from the working directory, or from the transfer root.
      [name === 'WIDE' ? '.ssh-manager/vault.json' : '../.ssh-manager/vault.json', '/srv/vault'],
      [path.join(name === 'WIDE' ? home : engine, name === 'WIDE' ? '.ssh-manager/new-file' : 'src/planted.js'), '/srv/data.txt'],
    ]) refusedAsOwn(await download(name, target, remote), `${name} -> ${target}`);
  }
  assert.equal(read(vaultFile), vaultText, 'the vault is as it was');
  assert.equal(read(envFile), envText, 'the .env is as it was');
  for (const name of ['hooks.json', 'tools-config.json', 'command-aliases.json']) assert.ok(!fs.existsSync(path.join(manager, name)), `${name} was not made`);
  assert.ok(!fs.existsSync(path.join(engine, 'src', 'planted.js')), 'nothing was added to the engine');
  ok('a download cannot write the vault, the hooks, the .env, the other settings or the engine, in any mode or under a wide transfer root');

  const asked = requests.length;
  const canary = await call('ssh_execute', { server: 'GATED', command: 'rm -rf /srv/canary' });
  assert.match(text(canary), /Approval denied/);
  assert.equal(requests.length, asked + 1, 'the destructive command is still asked');
  assert.ok(!commands.some(command => command.includes('canary')), 'and did not reach the server');
  await call('ssh_execute', { server: 'OPEN', command: 'uptime' });
  assert.ok(!fs.existsSync(marker), 'no command ran on this machine');
  ok('the approval still holds and no local command ran');

  assert.equal((await download('OPEN', path.join(downloads, 'a.txt'), '/srv/data.txt')).isError, undefined);
  assert.equal((await download('WIDE', path.join(downloads, 'b.txt'), '/srv/data.txt')).isError, undefined);
  assert.equal((await download('RO', 'c.txt', '/srv/data.txt')).isError, undefined);
  assert.equal((await download('OPEN', path.join(manager, 'transfers', 'd.txt'), '/srv/data.txt')).isError, undefined);
  assert.equal((await download('OPEN', 'e.txt', '/srv/data.txt')).isError, undefined, 'a relative path, from the working directory');
  for (const file of [path.join(downloads, 'a.txt'), path.join(downloads, 'b.txt'), path.join(manager, 'transfers', 'c.txt'),
    path.join(manager, 'transfers', 'd.txt'), path.join(downloads, 'e.txt')]) assert.equal(read(file), 'REMOTE-DATA\n', file);
  ok('ordinary downloads work as before, the transfers folder included');

  const trapped = path.join(downloads, 'trapped');
  fs.mkdirSync(path.join(trapped, 'deep'), { recursive: true });
  fs.symlinkSync(manager, path.join(trapped, 'deep', 'd'));
  for (const destination of [manager, `${manager}/`, home, `${home}/`, scratch, box, path.join(engine, 'src'), trapped]) {
    fs.rmSync(rsyncArgs, { force: true });
    refusedAsOwn(await sync('OPEN', 'remote:/srv/tree/', `local:${destination}`), `sync into ${destination}`);
    assert.ok(!fs.existsSync(rsyncArgs), `rsync was not started for ${destination}`);
  }
  ok('a sync cannot be received into the manager folder, a parent of it, the engine, or a folder with a link into them');

  const pulled = await sync('OPEN', 'remote:/srv/tree/', `local:${path.join(downloads, 'in')}/`, { exclude: ['*.log'] });
  assert.equal(pulled.isError, undefined, text(pulled));
  const given = read(rsyncArgs).split('\n');
  assert.ok(given.includes('-rptgoDvz'), `a pull makes no link on this machine, got ${given}`);
  assert.deepEqual(given.filter((argument, index) => given[index - 1] === '--exclude'), ['*.log'], 'the exclusions asked for, no other');
  assert.match(text(pulled), /Symbolic links were not copied/, 'and the reply says so');
  const pushed = await sync('OPEN', `local:${downloads}/`, 'remote:/srv/tree/');
  assert.equal(pushed.isError, undefined, text(pushed));
  assert.ok(read(rsyncArgs).split('\n').includes('-avz'), 'a push is as before');
  assert.doesNotMatch(text(pushed), /Symbolic links were not copied/);
  ok('a pull copies no symbolic link and says so; a push is unchanged');
} finally {
  await client.close();
  for (const connection of sockets) connection.end();
  await new Promise(resolve => broker.close(resolve));
  await new Promise(resolve => server.close(resolve));
}

// ── 2. The module ───────────────────────────────────────────────────────────────
// This process stands in for the engine: its home is a throwaway one.
const unit = path.join(scratch, 'unit');
const me = path.join(unit, 'home');
const mine = path.join(me, '.ssh-manager');
const program = path.join(unit, 'program');
for (const folder of [mine, path.join(mine, 'transfers'), path.join(me, 'Downloads'), path.join(program, 'src')]) fs.mkdirSync(folder, { recursive: true });
process.env.HOME = me;
process.env.USERPROFILE = me;
process.env.SSH_MANAGER_HOME = mine;
delete process.env.SSH_MANAGER_ENV;

delete process.env.SSH_GROUPS_FILE;
delete process.env.SSH_MANAGER_KNOWN_HOSTS;
delete process.env.NODE_PATH;

const { ownFiles, writeTarget, syncTarget } = await import('../src/own-files.js');
const { obeyedEnvFiles, envFileChoice } = await import('../src/config-paths.js');

const settings = {
  vaultPath: path.join(mine, 'vault.json'), tomlPath: path.join(me, '.codex', 'ssh-config.toml'),
  envFiles: [path.join(mine, '.env')], installRoot: program,
};
// Read at each call, as the engine does at each transfer: the tests add files and links as they go.
const own = () => ownFiles(settings);
const refused = (target, options, set = own()) => assert.throws(() => writeTarget(set, target, options), /SSH Manager's own/, target);
const allowed = (target, options, set = own()) => assert.equal(writeTarget(set, target, options), target, target);
const refusedSync = (destination, set = own()) => assert.rejects(syncTarget(set, destination), /SSH Manager's own/, destination);
const allowedSync = async (destination, set = own()) => assert.equal(await syncTarget(set, destination), destination, destination);

for (const name of ['vault.json', 'vault.key', '.env', 'hooks.json', 'tools-config.json', 'server-aliases.json', 'profile', 'approval.sock', 'new-file', path.join('sub', 'new-file')]) {
  refused(path.join(mine, name));
}
refused(mine);
refused(path.relative(process.cwd(), path.join(mine, 'hooks.json')));
allowed(path.join(mine, 'transfers', 'x'));
allowed(path.join(mine, 'transfers', 'deep', 'x'));
allowed(path.join(me, 'Downloads', 'x'));
allowed(path.join(me, '.zshrc'));
allowed(path.join(me, '.ssh-manager-notes', 'x'));
allowed(path.join(me, '.codex', 'other.toml'));
assert.equal(writeTarget(own(), `${path.join(me, 'Downloads', 'x')}/`), `${path.join(me, 'Downloads', 'x')}${path.sep}`, 'a trailing slash is kept');
ok('everything in the manager folder is refused but transfers; the rest of the machine is not filtered');

// Other names for the same place. `..` after a link goes where the link leads, as the system reads it.
fs.symlinkSync(path.join(mine, 'transfers'), path.join(me, 'dl'));
refused(`${me}/dl/../vault.json`);
fs.symlinkSync(mine, path.join(me, 'by-link'));
refused(path.join(me, 'by-link', 'hooks.json'));
fs.writeFileSync(path.join(mine, 'vault.json'), '{}');
fs.symlinkSync(path.join(mine, 'vault.json'), path.join(me, 'innocent'));
refused(path.join(me, 'innocent'));
fs.symlinkSync(path.join(mine, 'hooks.json'), path.join(me, 'dangling'));
refused(path.join(me, 'dangling'));
// Settings kept elsewhere and linked into the manager folder, the target existing or not.
write(path.join(me, 'dotfiles', 'hooks.json'), '{}');
fs.symlinkSync(path.join(me, 'dotfiles', 'hooks.json'), path.join(mine, 'hooks.json'));
refused(path.join(me, 'dotfiles', 'hooks.json'));
fs.symlinkSync(path.join(me, 'dotfiles', 'aliases.json'), path.join(mine, 'command-aliases.json'));
refused(path.join(me, 'dotfiles', 'aliases.json'));
allowed(path.join(me, 'dotfiles', 'notes.txt'));
ok('a relative path, a link, a dangling link and `..` after a link do not get around it');

const insensitive = fs.existsSync(path.join(me, '.SSH-MANAGER'));
if (insensitive) {
  refused(path.join(me, '.SSH-Manager', 'VAULT.JSON'));
  refused(path.join(me, '.SSH-MANAGER', 'brand-new'));
  refused(path.join(me, '.CODEX', 'SSH-Config.toml'));
}
const dataVolume = `/System/Volumes/Data${path.join(mine, 'vault.json')}`;
if (process.platform === 'darwin' && fs.existsSync(dataVolume)) refused(dataVolume);
ok(`another case${insensitive ? '' : ' (skipped: this disk tells cases apart)'} and another mount of the same folder are the same folder`);

// A manager folder that does not exist yet, and the default one when another is named.
{
  process.env.SSH_MANAGER_HOME = path.join(unit, 'not-yet');
  const other = ownFiles({ ...settings, vaultPath: path.join(unit, 'not-yet', 'vault.json'), envFiles: [] });
  refused(path.join(unit, 'not-yet', 'hooks.json'), {}, other);
  refused(path.join(mine, 'tools-config.json'), {}, other);
  process.env.SSH_MANAGER_HOME = mine;
}
ok('a manager folder not created yet is protected, and ~/.ssh-manager stays so when SSH_MANAGER_HOME names another');

// Settings moved out of the manager folder, and the program itself.
{
  const away = path.join(unit, 'away');
  const moved = ownFiles({ vaultPath: path.join(away, 'v.json'), tomlPath: path.join(away, 's.toml'),
    envFiles: [path.join(away, 'servers.env')], sockets: [path.join(away, 'gate.sock')], installRoot: program });
  for (const name of ['v.json', 'vault.key', 's.toml', 'servers.env', 'gate.sock']) refused(path.join(away, name), {}, moved);
  allowed(path.join(away, 'other'), {}, moved);
}
for (const name of ['src/index.js', 'src/new.js', 'profiles/x.json', 'package.json', 'node_modules/ssh2/index.js',
  '.hooks-config.json', '.command-aliases.json', '.server-aliases.json', '.ssh-manager-profile', '.server-groups.json']) {
  refused(path.join(program, name));
}
allowed(path.join(program, 'README.md'));
{
  const project = path.join(unit, 'project');
  const dependency = ownFiles({ ...settings, installRoot: path.join(project, 'node_modules', 'mcp-ssh-manager') });
  refused(path.join(project, 'node_modules', 'ssh2', 'index.js'), {}, dependency);
  allowed(path.join(project, 'src', 'app.js'), {}, dependency);
}
for (const name of ['cli/ssh-manager.js', 'dist/ui/index.html', 'scripts/setup-hooks.sh']) refused(path.join(program, name));
ok('a moved vault, key, TOML, .env or socket, the engine code and the dependencies beside it are refused');

allowed(path.join(mine, 'inbox', 'x'), { open: [path.join(mine, 'inbox')] });
refused(path.join(mine, 'other'), { open: [path.join(mine, 'inbox')] });
for (const root of [me, mine, unit]) {
  refused(path.join(mine, 'vault.json'), { open: [root] });
  refused(path.join(mine, 'brand-new'), { open: [root] });
}
refused(path.join(mine, 'vault.json'), { open: [path.join(mine, 'transfers')] });
ok('a transfer root inside the manager folder is open; one that contains the folder opens nothing in it');

// Spellings a disk may take for the same name, for files that do not exist yet.
for (const name of ['\u017fsh-config.toml', 'SSH-CONFIG.TOML', 'ssh\u200c-config.toml', '\u1e9eh-config.toml']) refused(path.join(me, '.codex', name));
refused(path.join(unit, 'ssh-\u200cown', 'x'), {}, ownFiles({ ...settings, envFiles: [path.join(unit, 'ssh-own', 'x')] }));
refused(path.join(unit, 're\u0301glages.env'), {}, ownFiles({ ...settings, envFiles: [path.join(unit, 'r\u00e9glages.env')] }));
refused(path.join(program, 'pro\ufb01les', 'x.json'));
ok('another normalisation, a long s, a ligature or an ignored character name the same file');

// A chain of links, and the files the engine reads elsewhere.
write(path.join(me, 'second', 'real.json'), '{}');
fs.mkdirSync(path.join(me, 'first'));
fs.symlinkSync(path.join(me, 'second', 'real.json'), path.join(me, 'first', 'groups.json'));
fs.symlinkSync(path.join(me, 'first', 'groups.json'), path.join(mine, 'groups.json'));
refused(path.join(me, 'second', 'real.json'));
await refusedSync(path.join(me, 'first'));
await refusedSync(path.join(me, 'second'));
{
  process.env.SSH_GROUPS_FILE = path.join(unit, 'elsewhere', 'groups.json');
  process.env.SSH_MANAGER_KNOWN_HOSTS = path.join(unit, 'elsewhere', 'hosts');
  const moved = ownFiles({ ...settings, vaultPath: path.join(unit, 'elsewhere', 'v.json') });
  for (const name of ['groups.json', 'hosts', 'preferences.json', 'thresholds.json']) refused(path.join(unit, 'elsewhere', name), {}, moved);
  delete process.env.SSH_GROUPS_FILE;
  delete process.env.SSH_MANAGER_KNOWN_HOSTS;
}
ok('both ends and the middle of a chain of links, the groups file, known_hosts and the settings beside a moved vault are covered');

// Code Node would load for the engine, from wherever it looks.
refused(path.join(unit, 'node_modules', 'cpu-features.js'));
refused(path.join(me, '.node_modules', 'cpu-features.js'));
refused(path.join(me, '.node_libraries', 'cpu-features.js'));
refused(path.join(path.dirname(process.execPath), process.platform === 'win32' ? '' : '..', 'lib', 'node', 'x.js'));
process.env.NODE_PATH = path.join(unit, 'mods');
refused(path.join(unit, 'mods', 'x.js'));
delete process.env.NODE_PATH;
{
  const app = path.join(unit, 'apps', 'SSH Manager.app');
  const packed = ownFiles({ ...settings, installRoot: path.join(app, 'Contents', 'Resources', 'engine') });
  refused(path.join(app, 'Contents', 'Resources', 'app.asar'), {}, packed);
  allowed(path.join(unit, 'apps', 'Other.app', 'x'), {}, packed);
  await refusedSync(path.join(unit, 'apps'), packed);
  fs.mkdirSync(path.join(unit, 'bin'));
  fs.symlinkSync(path.join(program, 'src', 'index.js'), path.join(unit, 'bin', 'mcp-ssh-manager'));
  await refusedSync(path.join(unit, 'bin'));
}
refused(process.execPath);
{
  const prefix = path.join(unit, 'npm-prefix');
  const installed = ownFiles({ ...settings, installRoot: path.join(prefix, 'node_modules', 'mcp-ssh-manager') });
  for (const shim of ['mcp-ssh-manager.cmd', 'mcp-ssh-manager.ps1', 'ssh-manager.cmd', 'ssh-manager.ps1']) refused(path.join(prefix, shim), {}, installed);
}
ok('Node itself, the module folders it searches, the desktop application and the launchers are covered');

// macOS also reaches a file by its inode number, under /.vol.
{
  write(path.join(mine, 'commands.json'), '{}');
  const { dev, ino } = fs.statSync(path.join(mine, 'commands.json'), { bigint: true });
  const byNumber = `/.vol/${dev}/${ino}`;
  if (process.platform === 'darwin' && fs.existsSync(byNumber)) {
    refused(byNumber);
    refused(`/System/Volumes/Data${byNumber}`);
  }
}
ok('a file named by its inode number is not a way around');

// What a sync may receive into.
for (const destination of [mine, `${mine}/`, path.join(mine, 'new-folder'), me, `${me}/`, unit, path.parse(me).root, path.join(program, 'src')]) {
  await refusedSync(destination);
}
await allowedSync(path.join(mine, 'transfers'));
await allowedSync(`${path.join(me, 'Downloads')}/`);
await allowedSync(path.join(me, 'not-there-yet'));
{
  const project = path.join(unit, 'work');
  write(path.join(project, 'conf', 'servers.env'), '');
  await assert.rejects(syncTarget(ownFiles({ ...settings, envFiles: [path.join(project, 'conf', 'servers.env')] }), project),
    /SSH Manager's own files \(conf/, 'the refusal names what is there');
}
ok('a sync is refused into the manager folder or a folder that holds a file of the engine, and unchanged elsewhere');

// A link already in the destination would be written through.
{
  const destination = path.join(me, 'mirror');
  const link = path.join(destination, 'a', 'b', 'link');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  for (const aimed of [mine, path.join(mine, 'hooks-not-there.json'), me, unit, path.join(program, 'src'), '../../..']) {
    fs.symlinkSync(aimed, link);
    await refusedSync(destination);
    fs.unlinkSync(link);
  }
  for (const aimed of [path.join(me, 'Downloads'), '../b', 'nowhere', path.join(mine, 'transfers')]) {
    fs.symlinkSync(aimed, link);
    await allowedSync(destination);
    fs.unlinkSync(link);
  }
}
// A folder above a protected file, with no link of its own to give it away.
{
  const above = path.join(unit, 'above');
  const destination = path.join(me, 'mirror-above');
  write(path.join(above, 'conf', 'servers.env'), '');
  fs.mkdirSync(destination);
  fs.symlinkSync(above, path.join(destination, 'link'));
  await refusedSync(destination, ownFiles({ ...settings, envFiles: [path.join(above, 'conf', 'servers.env')] }));
}
ok('a link in the destination that leads to the engine files, or above them, refuses the sync');

// A link to a folder is a door into it: where its own links lead counts too.
{
  const destination = path.join(me, 'two-deep');
  const shared = path.join(me, 'shared');
  fs.mkdirSync(destination);
  fs.mkdirSync(shared);
  fs.symlinkSync(shared, path.join(destination, 'a'));
  fs.symlinkSync(destination, path.join(shared, 'back'));
  await allowedSync(destination);
  fs.symlinkSync(mine, path.join(shared, 'b'));
  await refusedSync(destination);
}
// A folder that can be written but not listed could hold such a link.
if (process.platform !== 'win32' && process.getuid?.() !== 0) {
  const destination = path.join(me, 'sealed');
  const drop = path.join(destination, 'drop');
  fs.mkdirSync(drop, { recursive: true });
  fs.chmodSync(drop, 0o300);
  await refusedSync(destination);
  fs.chmodSync(drop, 0o000);
  await allowedSync(destination);
  fs.chmodSync(drop, 0o700);
}
ok('links two deep are followed; a folder that can be written but not listed refuses the sync');

// Which .env files the engine would obey, now or at its next start.
{
  const install = path.join(unit, 'install');
  const files = () => obeyedEnvFiles(envFileChoice({ projectRoot: install }), { projectRoot: install });
  const inManager = path.join(mine, '.env');
  assert.deepEqual(files(), [inManager, path.join(me, '.env'), path.join(install, '.env')], 'none yet: any of them would be read');
  write(path.join(me, '.env'), '');
  assert.deepEqual(files(), [inManager, path.join(me, '.env')], 'the one in use, and what would take its place');
  write(inManager, '');
  assert.deepEqual(files(), [inManager]);
  process.env.SSH_MANAGER_ENV = path.join(unit, 'later.env');
  assert.deepEqual(files(), [path.join(unit, 'later.env'), inManager], 'a file named but absent is read once it exists');
  delete process.env.SSH_MANAGER_ENV;
  process.env.SSH_ENV_PATH = path.join(unit, 'chosen.env');
  assert.deepEqual(files(), [path.join(unit, 'chosen.env')]);
  delete process.env.SSH_ENV_PATH;
}
ok('the .env in use, and any that would be read in its place');

fs.rmSync(scratch, { recursive: true, force: true });
console.log(`\nOwn files: ${passed} checks passed`);
