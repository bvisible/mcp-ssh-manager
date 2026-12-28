// Renaming a server (#257): its settings stay, and everything that knew it by its old name still
// reaches it. A server is also found by a part of its name, and files (.env, TOML) keep declaring it
// under the old name: forgetting that name would send a command to a neighbour, or bring the server
// back from the file without the approval set in the vault.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-'));
const home = path.join(scratch, 'h');
for (const key of Object.keys(process.env)) if (/^SSH_/.test(key)) delete process.env[key];
Object.assign(process.env, {
  HOME: scratch, SSH_MANAGER_HOME: home, SSH_MANAGER_KEY_SOURCE: 'file', SSH_LOG_FILE: path.join(scratch, 'log'),
  SSH_CONFIG_PATH: path.join(scratch, 'none.toml'), SSH_ENV_PATH: path.join(scratch, 'none.env'),
  SSH_MANAGER_APPROVAL_SOCKET: path.join(scratch, 'a.sock'),
});
const { SecretStore } = await import('../src/secret-store.js');
const { ConfigLoader } = await import('../src/config-loader.js');
const { resolveServerName, addAlias, listAliases } = await import('../src/server-aliases.js');
const { ControlPlane } = await import('../src/control-plane.js');
const { RemoteEngine } = await import('../src/remote-engine.js');
const { PairingFile } = await import('../src/engine-pairing.js');
const { createGroup, getGroup } = await import('../src/server-groups.js');
const { saveCommand, listSavedCommands } = await import('../src/saved-commands.js');

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
let vaults = 0;
/** A vault of its own holding `servers`. */
function vault(servers) {
  const store = new SecretStore(path.join(scratch, `vault-${vaults++}.json`));
  for (const [name, config] of Object.entries(servers)) store.setServer(name, { host: `${name}.test`, user: 'u', ...config });
  return store;
}
const file = (name, text) => { const at = path.join(scratch, name); fs.writeFileSync(at, text); return at; };
const load = async (store, files = {}) => Object.fromEntries(await new ConfigLoader().load({
  envPath: path.join(scratch, 'none.env'), tomlPath: path.join(scratch, 'none.toml'), vaultPath: store.vaultPath, ...files,
}));
const code = expected => error => error.code === expected;

const closers = [];
try {
  // ── The vault ──────────────────────────────────────────────────────────────
  {
    const store = vault({
      first: {}, web: { password: 'pw-1', sudoPassword: 'pw-2', approval: 'always', mode: 'readonly', auditLog: '/a.jsonl' },
      web_backup: { proxyJump: 'WEB' }, last: { proxyJump: 'first' },
    });
    const before = store.getAllDecrypted();
    const sealed = store.read().servers.web.password;
    store.renameServer('web', 'pilot');
    const after = store.getAllDecrypted();
    assert.deepEqual(Object.keys(after), ['first', 'pilot', 'web_backup', 'last'], 'it keeps its place');
    assert.deepEqual(after.pilot, { ...before.web, formerNames: ['web'] });
    assert.deepEqual(store.read().servers.pilot.password, sealed, 'no secret is decrypted for a rename');
    ok('a rename keeps the credentials, the mode, the approval and the audit log of the server');

    assert.equal(after.web_backup.proxyJump, 'pilot');
    assert.equal(after.last.proxyJump, 'first');
    ok('a server that jumps through it follows the new name');

    assert.throws(() => store.renameServer('web', 'other'), code('NO_SUCH_SERVER'));
    assert.throws(() => store.renameServer('pilot', 'last'), code('NAME_TAKEN'));
    assert.deepEqual(store.getAllDecrypted(), after, 'a refused rename changes nothing');
    ok('an unknown server or a name already used is refused, and nothing changes');

    store.setServer('pilot', { host: 'new.test', user: 'u', formerNames: ['last'] });
    assert.deepEqual(store.getAllDecrypted().pilot, { host: 'new.test', user: 'u', formerNames: ['web'] });
    ok('saving the server later keeps its former names, and nobody else can write them');

    store.renameServer('pilot', 'web');
    assert.deepEqual(store.getAllDecrypted().web.formerNames, ['pilot']);
    ok('it can take its first name back');
  }

  // ── Which server a name leads to ───────────────────────────────────────────
  {
    const servers = { pilot: { host: 'p', formerNames: ['web'] }, web_backup: { host: 'b' }, db: { host: 'd' } };
    assert.equal(resolveServerName('web', servers), 'pilot');
    assert.equal(resolveServerName('WEB', servers), 'pilot');
    ok('the old name leads to the renamed server, not to a neighbour whose name contains it');

    assert.throws(() => resolveServerName('we', servers), /Ambiguous.*pilot.*web_backup|Ambiguous.*web_backup.*pilot/);
    assert.equal(resolveServerName('we', { pilot: servers.pilot, db: servers.db }), 'pilot');
    ok('a part of the old name is read as it was before the rename');

    addAlias('web', 'db');
    addAlias('shop', 'web');
    assert.equal(resolveServerName('web', servers), 'pilot', 'an alias that slept behind the name must not wake up');
    assert.equal(resolveServerName('shop', servers), 'pilot', 'an alias of the old name still works');
    ok('aliases do not take the old name over, and those that point to it still work');

    assert.equal(resolveServerName('web', { ...servers, web: { host: 'n' } }), 'web');
    assert.throws(() => resolveServerName('web', { ...servers, other: { host: 'o', formerNames: ['web'] } }), /Ambiguous/);
    ok('a server that takes the name has it; two that both had it are ambiguous, not guessed');
  }

  // ── What the files still say ───────────────────────────────────────────────
  {
    const store = vault({ web: { host: 'vault.test', password: 'pw', approval: 'always', mode: 'readonly' }, web_backup: {} });
    store.renameServer('web', 'pilot');
    const envPath = file('old.env', 'SSH_SERVER_WEB_HOST=file.test\nSSH_SERVER_WEB_USER=file\nSSH_SERVER_WEB_DESCRIPTION=from file\n');
    const servers = await load(store, { envPath });
    assert.deepEqual(Object.keys(servers).sort(), ['pilot', 'web_backup']);
    assert.equal(servers.pilot.host, 'vault.test');
    assert.equal(servers.pilot.name, 'pilot');
    assert.equal(servers.pilot.approval, 'always');
    assert.equal(servers.pilot.mode, 'readonly');
    assert.equal(servers.pilot.description, 'from file', 'what only the file says is still read');
    ok('a .env that still names the old server does not bring it back without its approval');

    const tomlPath = file('old.toml', '[ssh_servers.Web]\nhost = "toml.test"\nuser = "t"\ndescription = "from toml"\n');
    const fromToml = await load(store, { tomlPath });
    assert.deepEqual(Object.keys(fromToml).sort(), ['pilot', 'web_backup']);
    assert.equal(fromToml.pilot.description, 'from toml');
    ok('neither does a TOML file');

    process.env.SSH_SERVER_WEB_HOST = 'process.test';
    const overridden = await load(store);
    delete process.env.SSH_SERVER_WEB_HOST;
    assert.deepEqual(Object.keys(overridden).sort(), ['pilot', 'web_backup']);
    assert.equal(overridden.pilot.host, 'process.test', 'the environment keeps its precedence');
    assert.equal(overridden.pilot.approval, 'always');
    ok('nor the environment, which still overrides the connection and still cannot lift the approval');

    const both = file('both.env', 'SSH_SERVER_WEB_HOST=a\nSSH_SERVER_WEB_DESCRIPTION=old\nSSH_SERVER_PILOT_HOST=b\nSSH_SERVER_PILOT_DESCRIPTION=new\n');
    assert.equal((await load(store, { envPath: both })).pilot.description, 'new');
    ok('a file updated to the new name is the one that counts');

    // prod becomes prod_old, then prod_new becomes prod: the file still describes the first machine.
    const swapped = vault({ prod: { host: 'one' }, prod_new: { host: 'two' } });
    swapped.renameServer('prod', 'prod_old');
    swapped.renameServer('prod_new', 'prod');
    const swapEnv = file('swap.env', 'SSH_SERVER_PROD_HOST=one\nSSH_SERVER_PROD_SUDO_PASSWORD=of-one\nSSH_SERVER_PROD_NEW_HOST=two\n');
    const swap = await load(swapped, { envPath: swapEnv });
    assert.deepEqual(Object.keys(swap).sort(), ['prod', 'prod_old']);
    assert.equal(swap.prod.host, 'two');
    assert.equal(swap.prod.sudoPassword, undefined, 'the password of one machine must not reach the other');
    assert.equal(swap.prod_old.sudoPassword, 'of-one');
    ok('when another server takes the name, the file still speaks about the one it described');
  }

  {
    const importHome = path.join(scratch, 'i');
    fs.mkdirSync(importHome);
    fs.copyFileSync(path.join(home, 'vault.key'), path.join(importHome, 'vault.key'));
    const store = new SecretStore(path.join(importHome, 'vault.json'));
    store.setServer('web', { host: 'web.test', user: 'u', approval: 'always' });
    store.renameServer('web', 'pilot');
    const { stdout } = spawnSync(process.execPath, [path.join(repo, 'cli/vault.js'), 'import', '--from',
      file('import.env', 'SSH_SERVER_WEB_HOST=web.test\nSSH_SERVER_FRESH_HOST=fresh.test\n')], {
      input: 'y\n', encoding: 'utf8', env: { ...process.env, SSH_MANAGER_HOME: importHome } });
    assert.match(stdout, /web is skipped: it is pilot in the vault now/);
    assert.deepEqual(store.listServers(), ['fresh', 'pilot'], stdout);
    ok('ssh-manager vault import does not bring the old server back either');

    const removeFrom = (name, envPath) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(repo, 'cli/vault.js'), 'remove', name],
        { encoding: 'utf8', env: { ...process.env, SSH_MANAGER_HOME: importHome, SSH_ENV_PATH: envPath } });
      assert.equal(status, 0, stderr);
      return stdout;
    };
    const stillThere = file('still.env', 'SSH_SERVER_WEB_HOST=web.test\n');
    const said = removeFrom('pilot', stillThere);
    assert.match(said, /"pilot" removed from the vault/);
    assert.ok(said.includes(`${stillThere} still declares this server`), said);
    assert.match(said, /without approval/);
    assert.doesNotMatch(removeFrom('fresh', stillThere), /still declares/);
    ok('ssh-manager vault remove says when a file still declares the server');
  }

  // ── The control plane ──────────────────────────────────────────────────────
  {
    const auditLog = path.join(scratch, 'audit.jsonl');
    const store = vault({
      web: { password: 'pw-1', approval: 'always', mode: 'readonly', auditLog, port: 22 }, web_backup: { proxyJump: 'web' }, db: {},
    });
    createGroup('fleet', ['web', 'db']);
    createGroup('others', ['db']);
    createGroup('stale', ['web', 'pilot']);
    saveCommand({ name: 'Uptime', command: 'uptime', serverNames: ['web', 'db'] });
    addAlias('front', 'web');
    /** @type {string[][]} */
    const told = [];
    const remoteEngine = /** @type {any} */ ({
      snapshot: () => ({}), subscribe: () => () => {}, renameServer: (from, to) => told.push([from, to]),
    });
    const plane = new ControlPlane({ socketPath: path.join(scratch, 'p.sock'), port: 0, vaultPath: store.vaultPath, remoteEngine });
    closers.push(() => plane.stop());
    const base = new URL((await plane.start()).url);
    const api = async (at, body, method = body ? 'POST' : 'GET') => {
      const response = await fetch(`${base.origin}${at}${at.includes('?') ? '&' : '?'}token=${plane.token}`, {
        method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
      return { status: response.status, ...(await response.json()) };
    };
    const saved = { host: 'web.test', user: 'u' };

    const taken = await api('/api/servers', { ...saved, name: 'db', renamedFrom: 'web', port: 2222 });
    assert.equal(taken.status, 409);
    assert.equal(taken.code, 'NAME_TAKEN');
    const missing = await api('/api/servers', { ...saved, name: 'pilot', renamedFrom: 'nobody' });
    assert.equal(missing.status, 404);
    assert.equal(store.getAllDecrypted().web.port, 22);
    assert.ok(!store.listServers().includes('pilot'));
    ok('a name already used, or a server that is gone, is refused before anything is saved');

    const renamed = await api('/api/servers', { ...saved, name: 'pilot', renamedFrom: 'web', port: 2222 });
    assert.equal(renamed.status, 200, JSON.stringify(renamed));
    const servers = store.getAllDecrypted();
    assert.deepEqual(Object.keys(servers), ['pilot', 'web_backup', 'db']);
    assert.deepEqual([servers.pilot.password, servers.pilot.approval, servers.pilot.mode, servers.pilot.port], ['pw-1', 'always', 'readonly', 2222]);
    ok('one save renames the server and changes what else was edited');

    assert.deepEqual(getGroup('fleet').servers, ['pilot', 'db']);
    assert.deepEqual(getGroup('others').servers, ['db']);
    assert.deepEqual(getGroup('stale').servers, ['pilot'], 'a group must not run its command twice on one server');
    assert.deepEqual(listSavedCommands()[0].serverNames, ['pilot', 'db']);
    assert.equal(listAliases().find(({ alias }) => alias === 'front')?.target, 'pilot');
    assert.deepEqual(told, [['web', 'pilot']]);
    ok('groups, saved commands, aliases and the remote engine follow');

    const lines = fs.readFileSync(auditLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0].server, lines[0].tool, lines[0].args, lines[0].allowed], ['pilot', 'server_rename', { from: 'web', to: 'pilot' }, true]);
    ok('the rename has its line in the audit log of the server');

    assert.equal((await api('/api/commands?server=web')).commands.length, 1);
    const terminal = await api('/api/terminal', { server: 'web' });
    assert.notEqual(terminal.status, 404, 'a tab opened before the rename still finds its server');
    ok('a tab that was open under the old name still finds the server');

    const intact = fs.readFileSync(store.vaultPath);
    fs.writeFileSync(store.vaultPath, 'damaged');
    const commands = await api('/api/commands?server=pilot').catch(error => ({ status: error.message, commands: [] }));
    fs.writeFileSync(store.vaultPath, intact);
    assert.deepEqual([commands.status, commands.commands.length], [200, 1]);
    ok('the saved commands are listed even while the vault cannot be read');

    process.env.SSH_ENV_PATH = file('pending.env', 'SSH_SERVER_WEB_HOST=web.test\nSSH_SERVER_FRESH_HOST=fresh.test\n');
    const migration = await api('/api/migration');
    assert.deepEqual(migration.pending.map(server => server.name), ['fresh']);
    assert.deepEqual((await api('/api/migration', { servers: ['web', 'fresh'] })).imported, ['fresh']);
    ok('the .env is not offered for import again under the old name');

    // Deleting a server from the vault leaves the file that declares it: agents then reach it through
    // that file, without its approval. The interface has to know before it deletes (#261).
    assert.deepEqual(migration.declared, { pilot: process.env.SSH_ENV_PATH });
    process.env.SSH_CONFIG_PATH = file('declared.toml', '[ssh_servers.db]\nhost="db.test"\n[ssh_servers.nowhere]\nhost="n.test"\n');
    assert.deepEqual((await api('/api/migration')).declared,
      { pilot: process.env.SSH_ENV_PATH, fresh: process.env.SSH_ENV_PATH, db: process.env.SSH_CONFIG_PATH });
    process.env.SSH_CONFIG_PATH = path.join(scratch, 'none.toml');
    process.env.SSH_ENV_PATH = path.join(scratch, 'none.env');
    process.env.SSH_SERVER_DB_HOST = 'db.test';
    assert.deepEqual((await api('/api/migration')).declared, { db: null }, 'the environment is not a file');
    delete process.env.SSH_SERVER_DB_HOST;
    assert.deepEqual((await api('/api/migration')).declared, {});
    ok('the interface is told which servers a file or the environment still declares, by the name they have now');

    const preview = await api('/api/import/preview', { filename: 'config', format: 'ssh-config',
      content: Buffer.from('Host web\n  HostName web.test\n  User u\n').toString('base64') });
    assert.deepEqual([preview.fresh, preview.conflicts.map(server => server.name)], [[], ['pilot']]);
    ok('an import that names the old server is seen as this one');
  }

  // ── The engine followed on another machine ─────────────────────────────────
  {
    const pairing = new PairingFile({ seal: text => text, open: text => text });
    pairing.save({ server: 'web', port: 8080, id: 'id', enginePort: 8080, fixedPort: true, engineKey: 'k', privateKey: 'p' });
    const remote = new RemoteEngine({ loadServers: () => ({}), pairing });
    remote.renameServer('db', 'other');
    assert.equal(remote.snapshot().paired?.server, 'web');
    remote.renameServer('web', 'pilot');
    assert.equal(remote.snapshot().paired?.server, 'pilot');
    assert.equal(pairing.read()?.server, 'pilot');
    assert.equal(pairing.read()?.privateKey, 'p');
    ok('the pairing with a remote engine follows its server');
  }

  // ── A running engine ───────────────────────────────────────────────────────
  {
    const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
    const host = async answer => {
      const server = new ssh2.Server({ hostKeys: [key] }, client => {
        client.on('error', () => {});
        client.on('authentication', context => context.accept());
        client.on('ready', () => client.on('session', accept => accept().on('exec', (start, _reject, info) => {
          const stream = start();
          stream.write(/echo ping/.test(info.command) ? 'ping\n' : `${answer}\n`);
          stream.exit(0);
          stream.end();
        })));
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
      closers.push(() => server.close());
      return { host: '127.0.0.1', port: server.address().port, user: 'u', password: 'p' };
    };
    // A home of its own, with the key the vaults above are encrypted with.
    const engineHome = path.join(scratch, 'e');
    fs.mkdirSync(engineHome);
    fs.copyFileSync(path.join(home, 'vault.key'), path.join(engineHome, 'vault.key'));
    const web = await host('i am web');
    const store = new SecretStore(path.join(engineHome, 'vault.json'));
    store.setServer('web', web);
    store.setServer('web_backup', await host('i am web_backup'));
    store.setServer('guarded', { ...web, approval: 'always' });
    const envFile = file('engine.env', `SSH_SERVER_WEB_HOST=127.0.0.1\nSSH_SERVER_WEB_PORT=${web.port}\nSSH_SERVER_WEB_USER=u\nSSH_SERVER_WEB_PASSWORD=p\n`
      + `SSH_SERVER_GUARDED_HOST=127.0.0.1\nSSH_SERVER_GUARDED_PORT=${web.port}\nSSH_SERVER_GUARDED_USER=u\nSSH_SERVER_GUARDED_PASSWORD=p\n`);
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'src/index.js')], cwd: repo, stderr: 'pipe',
      env: { PATH: process.env.PATH ?? '', HOME: scratch, SSH_MANAGER_HOME: engineHome, SSH_MANAGER_KEY_SOURCE: 'file', SSH_ENV_PATH: envFile,
        SSH_CONFIG_PATH: path.join(scratch, 'none.toml'), SSH_MANAGER_KNOWN_HOSTS: path.join(scratch, 'known_hosts'),
        SSH_LOG_FILE: path.join(scratch, 'engine.log'), SSH_HISTORY_FILE: path.join(scratch, 'history.json'), SSH_LOG_LEVEL: 'ERROR',
        SSH_MANAGER_APPROVAL_SOCKET: path.join(scratch, 'none.sock') } });
    transport.stderr?.on('data', () => {});
    const client = new Client({ name: 'rename', version: '1.0' });
    await client.connect(transport);
    closers.push(() => client.close());
    const tool = async (name, args = {}) => /** @type {any} */ (await client.callTool({ name, arguments: args })).content.map(item => item.text).join('\n');
    const run = server => tool('ssh_execute', { server, command: 'whoami' });

    assert.match(await run('web'), /i am web\b(?!_)/);
    store.renameServer('web', 'pilot');
    store.renameServer('guarded', 'sealed');
    assert.deepEqual(JSON.parse(await tool('ssh_list_servers')).map(server => server.name).sort(), ['pilot', 'sealed', 'web_backup']);
    assert.match(await run('pilot'), /i am web\b(?!_)/);
    assert.match(await run('web'), /i am web\b(?!_)/, 'the old name must not reach web_backup');
    ok('a running engine sees the new name without a restart, and the old one reaches the same machine');

    assert.match(await run('guarded'), /Approval is required/);
    ok('the old name does not go around the approval, even when the .env still has the server');

    assert.match(await tool('ssh_alias', { action: 'list' }), /web -> pilot/);
    assert.match(await tool('ssh_alias', { action: 'remove', alias: 'web' }), /former name of "pilot"/);
    assert.match(await tool('ssh_alias', { action: 'add', alias: 'web', server: 'web_backup' }), /former name of "pilot"/);
    assert.match(await run('web'), /i am web\b(?!_)/);
    ok('ssh_alias shows the old name and does not pretend to change it');
  }
  console.log(`\n${passed} server rename checks passed`);
} finally {
  for (const close of closers.reverse()) await Promise.resolve(close()).catch(() => {});
  fs.rmSync(scratch, { recursive: true, force: true });
}
