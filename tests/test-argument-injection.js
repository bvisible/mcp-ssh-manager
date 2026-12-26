// Argument injection: a value that is one safely quoted word and still an option
// (GHSA-mwc5-p6j7-hh4q).
//
// shellQuote() keeps the shell from interpreting a caller's value. It cannot keep
// the PROGRAM that receives it from doing so: `'--execute=DROP TABLE t'` is a
// single quoted word, and mysql reads it as its --execute option, which makes it
// ignore stdin, where the read-only transaction travels. `--init-command` runs
// before anything on stdin; `--host` sends the connection, and the password,
// elsewhere; tar's `--checkpoint-action=exec=…` runs a command.
//
// Every builder that puts a tool argument in a position where a command can read
// it as an option must refuse one that starts with "-". The real mysql client
// is exercised in test-db-client-commands.js; this file covers every builder,
// with no server needed, and what must keep working.
//
// ssh_sync is the one tool that hands a caller's value to a program on THIS
// machine: rsync reads a path that starts with "-" as its own option, and
// `--rsh=<command>` runs that command here (GHSA-m727-8qhq-9f7f). Both the real
// rsync and the real engine are exercised below.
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
import {
  buildMySQLDumpCommand, buildPostgreSQLDumpCommand, buildMySQLImportCommand, buildPostgreSQLImportCommand,
  buildMongoDBDumpCommand, buildMongoDBRestoreCommand, buildMySQLListTablesCommand, buildPostgreSQLListTablesCommand,
  buildMongoDBListCollectionsCommand, buildMySQLQueryCommand, buildPostgreSQLQueryCommand, buildMongoDBQueryCommand
} from '../src/database-manager.js';
import * as backup from '../src/backup-manager.js';
import { buildDeploymentStrategy } from '../src/deploy-helper.js';
import { buildServiceStatusCommand, buildProcessListCommand } from '../src/health-monitor.js';
import { positional, databaseName } from '../src/shell-quote.js';
import { rsyncOperands } from '../src/rsync-path.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

const OPTIONS = ['--execute=DROP TABLE t', '--init-command=DROP TABLE t', '--host=203.0.113.1', '-e', '--checkpoint-action=exec=sh', '-'];
const refused = /must not start with "-"/;

// ── the guard itself ────────────────────────────────────────────────────────
for (const value of OPTIONS) assert.throws(() => positional(value, 'database'), refused, value);
for (const value of ['a\nb', 'a\u0000b', 'a\rb', 'a\u001bb']) assert.throws(() => positional(value, 'database'), /control characters/, JSON.stringify(value));
for (const value of ['app', 'my-db', 'db_1', 'a.b', './-name', '/var/backups/x', 'with space', 'été', '']) {
  assert.equal(positional(value, 'database'), value, `${value} must pass unchanged`);
}
assert.equal(positional(undefined), '');
assert.throws(() => databaseName('host=203.0.113.1 user=x', 'database', 'postgresql'), /connection string/);
assert.throws(() => databaseName('postgresql://203.0.113.1/db', 'database', 'postgresql'), /connection string/);
assert.throws(() => databaseName('203.0.113.1:27017/db', 'database', 'mongodb'), /host or a connection string/);
assert.throws(() => databaseName('203.0.113.1/db', 'database', 'mongodb'), /host or a connection string/);
assert.equal(databaseName('a=b', 'database', 'mysql'), 'a=b', 'mysql reads a name only, so "=" is a legitimate character there');
assert.equal(databaseName('app', 'database', 'postgresql'), 'app');
assert.equal(databaseName('app', 'database', 'mongodb'), 'app');
ok('positional() refuses a leading "-" and control characters and changes nothing else; databaseName() also refuses a connection string where the client reads one');

// ── every builder that takes a database name ────────────────────────────────
const connection = { user: 'u', password: 'p', host: 'h' };
const databaseBuilders = {
  'mysqldump (ssh_db_dump)': d => buildMySQLDumpCommand({ ...connection, database: d, outputFile: '/tmp/o.sql' }),
  'pg_dump (ssh_db_dump)': d => buildPostgreSQLDumpCommand({ ...connection, database: d, outputFile: '/tmp/o.dump' }),
  'mysql import (ssh_db_import)': d => buildMySQLImportCommand({ ...connection, database: d, inputFile: '/tmp/i.sql' }),
  'pg_restore (ssh_db_import)': d => buildPostgreSQLImportCommand({ ...connection, database: d, inputFile: '/tmp/i.dump' }),
  'mysql tables (ssh_db_list)': d => buildMySQLListTablesCommand({ ...connection, database: d }),
  'psql tables (ssh_db_list)': d => buildPostgreSQLListTablesCommand({ ...connection, database: d }),
  'mongo collections (ssh_db_list)': d => buildMongoDBListCollectionsCommand({ ...connection, database: d }),
  'mysql query (ssh_db_query)': d => buildMySQLQueryCommand({ ...connection, database: d, query: 'SELECT 1' }),
  'psql query (ssh_db_query)': d => buildPostgreSQLQueryCommand({ ...connection, database: d, query: 'SELECT 1' }),
  'mongo query (ssh_db_query)': d => buildMongoDBQueryCommand({ ...connection, database: d, collection: 'c', query: '{}' }),
  'backup mysqldump': d => backup.buildMySQLDumpCommand({ ...connection, database: d, outputFile: '/tmp/o.gz' }),
  'backup pg_dump': d => backup.buildPostgreSQLDumpCommand({ ...connection, database: d, outputFile: '/tmp/o.gz' }),
  'backup mysql restore': d => backup.buildRestoreCommand('mysql', '/tmp/b.sql.gz', { ...connection, database: d }),
  'backup pg restore': d => backup.buildRestoreCommand('postgresql', '/tmp/b.dump.gz', { ...connection, database: d }),
};
for (const [name, build] of Object.entries(databaseBuilders)) {
  for (const value of OPTIONS) assert.throws(() => build(value), refused, `${name}: ${value}`);
  assert.doesNotThrow(() => build('app'), `${name}: a real name must still build`);
}
for (const [name, build] of Object.entries({
  'psql tables': d => buildPostgreSQLListTablesCommand({ ...connection, database: d }),
  'psql query': d => buildPostgreSQLQueryCommand({ ...connection, database: d, query: 'SELECT 1' }),
  'pg_restore': d => buildPostgreSQLImportCommand({ ...connection, database: d, inputFile: '/tmp/i.dump' }),
})) {
  assert.throws(() => build('host=203.0.113.1'), /connection string/, name);
}
for (const [name, build] of Object.entries({
  'mongo collections': d => buildMongoDBListCollectionsCommand({ ...connection, database: d }),
  'mongo query': d => buildMongoDBQueryCommand({ ...connection, database: d, collection: 'c', query: '{}' }),
})) {
  assert.throws(() => build('203.0.113.1:27017/app'), /host or a connection string/, name);
}
ok(`${Object.keys(databaseBuilders).length} builders refuse a database name that is an option, and a connection string where the client reads one`);

// ── the other values that are read positionally ─────────────────────────────
assert.throws(() => buildMySQLDumpCommand({ ...connection, database: 'app', outputFile: '/tmp/o', tables: ['t', '--result-file=/etc/x'] }), refused, 'tables for mysqldump');
assert.throws(() => buildMySQLImportCommand({ ...connection, database: 'app', inputFile: '--help' }), refused, 'input file of a mysql import');
assert.throws(() => buildPostgreSQLImportCommand({ ...connection, database: 'app', inputFile: '--use-list=/etc/passwd' }), refused, 'input file of pg_restore');
assert.throws(() => buildMongoDBRestoreCommand({ inputPath: '--drop' }), refused, 'input of mongorestore');
assert.throws(() => buildMongoDBRestoreCommand({ inputPath: '--x.tar.gz' }), refused, 'archive of mongorestore');
assert.throws(() => backup.buildRestoreCommand('mongodb', '--x.tar.gz', {}), refused, 'archive of a mongodb restore');
assert.throws(() => backup.buildRestoreCommand('mysql', '--help', { database: 'app' }), refused, 'file of a mysql restore');
assert.throws(() => backup.buildRestoreCommand('postgresql', '--help', { database: 'app' }), refused, 'file of a pg restore');
assert.throws(() => backup.buildFilesBackupCommand({ outputFile: '/tmp/o.tgz', paths: ['/etc', '--checkpoint-action=exec=sh'] }), refused, 'tar paths (command execution)');
assert.throws(() => backup.buildMongoDBDumpCommand({ database: 'app', outputDir: '--x' }), refused, 'mongodump output directory');
for (const build of [backup.buildEnsureBackupDirCommand, backup.buildListBackupsCommand, backup.buildCleanupCommand]) {
  assert.throws(() => build('--x'), refused, build.name);
}
assert.throws(() => backup.buildReadMetadataCommand('id', '--x'), refused, 'metadata directory');
assert.throws(() => backup.getBackupFilePath('id', '--x'), refused, 'backup file directory');
assert.throws(() => buildDeploymentStrategy('--reference=/etc/passwd', {}), refused, 'deploy target');
assert.throws(() => buildServiceStatusCommand('--host=203.0.113.1'), refused, 'service name');
ok('tables, input and output files, tar paths and backup directories, the deploy target and the service name refuse a leading "-" too');

// ── a relative path that find or tar would read as something else (GHSA-r6x9-5q4c-qqmf) ──
{
  const found = command => /** @type {RegExpMatchArray} */ (command.match(/^find '([^']*)'/))[1];
  for (const build of [backup.buildListBackupsCommand, backup.buildCleanupCommand]) {
    for (const dir of ['!', '(', ')', ',', '!x', 'backups', '.hidden']) assert.equal(found(build(dir).replace("'\\!'", '!')).startsWith('./'), true, `${build.name} ${dir}: a folder, never a test`);
    assert.equal(found(build('/var/backups')), '/var/backups', 'an absolute folder is unchanged');
    assert.equal(found(build('./b')), './b');
  }
  // "host:path" is a remote archive to GNU tar, which opens a connection to it.
  for (const command of [
    backup.buildFilesBackupCommand({ outputFile: 'h:x/files.gz', paths: ['/etc'] }), backup.buildRestoreCommand('files', 'h:x/files.tar', {}),
    backup.buildRestoreCommand('mongodb', 'h:x.tar.gz', {}), backup.buildMongoDBDumpCommand({ database: 'app', outputDir: 'h:x' }),
    buildMongoDBDumpCommand({ database: 'app', outputDir: 'h:x' }), buildMongoDBRestoreCommand({ inputPath: 'h:x.tar.gz' }),
  ]) {
    assert.match(command, /tar -(?:czf|xzf|xf) '\.\/h:x/, command);
  }
  for (const command of [backup.buildMongoDBDumpCommand({ database: 'app', outputDir: '/tmp/--files-from=list' }), buildMongoDBDumpCommand({ database: 'app', outputDir: '/tmp/--files-from=list' })]) {
    assert.match(command, / "\.\/\$\(basename '[^']*'\)"/, `the dump folder is a member, never an option of tar: ${command}`);
  }
  assert.throws(() => buildMongoDBDumpCommand({ database: 'app', outputDir: '--x' }), refused, 'mongodump output of ssh_db_dump');
  ok('a backup folder named "!" is a folder to find, "host:path" a file to tar, and a dump named "--option" a member of the archive');
}

// ── what must not change ────────────────────────────────────────────────────
assert.match(backup.buildFilesBackupCommand({ outputFile: '/tmp/o.tgz', paths: ['/etc', './-odd name'] }), /tar -czf '\/tmp\/o\.tgz' '\/etc' '\.\/-odd name'$/);
assert.equal(buildMySQLListTablesCommand({ user: 'u', password: 'p', host: 'h', port: 3306, database: 'app' }), "mysql -u'u' -p'p' -h 'h' -P '3306' 'app' -e \"SHOW TABLES;\" | tail -n +2");
assert.match(buildMySQLQueryCommand({ user: 'u', database: 'app', query: 'SELECT 1' }), /^mysql -u'u' -h 'localhost' -P '3306' 'app' --batch/);
assert.match(buildPostgreSQLQueryCommand({ user: 'u', database: 'app', query: 'SELECT 1' }), / -d 'app' /);
// A symbolic mode may start with "-" (`-w` removes write): `--` makes it a value, not an option.
const strategy = buildDeploymentStrategy('/etc/app.conf', { owner: 'root:root', permissions: '-w', backup: false });
assert.ok(strategy.steps.some(step => step.command.includes("chmod -- '-w' '/etc/app.conf'")), JSON.stringify(strategy.steps));
assert.ok(strategy.steps.some(step => step.command.includes("chown -- 'root:root' '/etc/app.conf'")));
assert.match(buildProcessListCommand({ filter: '-f' }), /grep -i -e '-f' \|/, 'a filter that starts with "-" is a pattern, not an option');
assert.doesNotThrow(() => buildServiceStatusCommand('nginx.service'));
ok('a real database, a path written ./-name, a symbolic mode like -w and a filter like -f still build, as values, not options');

// ── rsync itself: behind "--" a path that starts with "-" stays a path ────────
// The control case proves the check can see the defect: without "--" the real
// rsync runs the --rsh command. Skipped where rsync is not installed.
const RSH = '--rsh=sh -c touch${IFS}PWN';
if (spawnSync('rsync', ['--version']).error) {
  console.log('  (rsync is not installed here: the check with the real rsync is skipped)');
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rsync-'));
  const ran = args => {
    fs.rmSync(path.join(dir, 'PWN'), { force: true });
    spawnSync('rsync', ['-avz', '--stats', '-e', 'ssh -o BatchMode=yes -o ConnectTimeout=5', ...args], { cwd: dir, stdio: 'ignore', timeout: 20000 });
    return fs.existsSync(path.join(dir, 'PWN'));
  };
  try {
    assert.equal(ran(['nobody@127.0.0.1:/etc/hostname', RSH]), true, 'control: without "--" rsync runs the --rsh command, or this check proves nothing');
    assert.equal(ran(rsyncOperands('pull', RSH, 'nobody@127.0.0.1:/etc/hostname')), false, 'pull: the destination is a path');
    assert.equal(ran(rsyncOperands('push', RSH, 'nobody@127.0.0.1:/tmp/x')), false, 'push: the source is a path');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  ok('the real rsync runs a --rsh command given as a path without "--", and not behind it (pull and push)');
}

// ── ssh_tail: the real engine, an inert SSH fixture that records what reaches it ──
// ssh_tail builds its command inline in the handler, so it is exercised through
// the engine. Run from a copy of the sources, as the other engine tests do.
const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-'));
const engine = path.join(scratch, 'engine');
fs.mkdirSync(engine);
fs.cpSync(path.join(repo, 'src'), path.join(engine, 'src'), { recursive: true });
fs.copyFileSync(path.join(repo, 'package.json'), path.join(engine, 'package.json'));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(engine, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
const preload = path.join(scratch, 'isolated-home.mjs');
fs.writeFileSync(preload, "import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; const home = process.env.SSH_TEST_HOME; if (!home) throw new Error('SSH_TEST_HOME is not set'); os.homedir = () => home; syncBuiltinESMExports();");
const hostKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
const seen = [];
const connections = new Set();
const server = new ssh2.Server({ hostKeys: [hostKey] }, connection => {
  connections.add(connection);
  connection.on('close', () => connections.delete(connection));
  connection.on('error', () => {});
  connection.on('authentication', ctx => ctx.accept());
  connection.on('ready', () => connection.on('session', accept => accept().on('exec', (acceptExec, _reject, info) => {
    const stream = acceptExec();
    seen.push(info.command);
    stream.write('line\n');
    stream.exit(0);
    stream.end();
  })));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const envFile = path.join(scratch, 'servers.env');
// ssh_sync needs a key server: with a password it first looks for sshpass.
const clientKey = path.join(scratch, 'id_rsa');
fs.writeFileSync(clientKey, crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey, { mode: 0o600 });
fs.writeFileSync(envFile, `SSH_SERVER_PROD_HOST=127.0.0.1\nSSH_SERVER_PROD_PORT=${server.address().port}\nSSH_SERVER_PROD_USER=fixture\nSSH_SERVER_PROD_PASSWORD=fixture\n`
  + `SSH_SERVER_SYNC_HOST=127.0.0.1\nSSH_SERVER_SYNC_PORT=${server.address().port}\nSSH_SERVER_SYNC_USER=fixture\nSSH_SERVER_SYNC_KEYPATH=${clientKey}\n`);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SSH_') && !key.startsWith('MCP_SSH_')));
Object.assign(env, {
  SSH_ENV_PATH: envFile, SSH_CONFIG_PATH: path.join(scratch, 'absent.toml'), SSH_MANAGER_HOME: path.join(scratch, 'state'),
  SSH_MANAGER_KNOWN_HOSTS: path.join(scratch, 'known_hosts'), SSH_LOG_FILE: path.join(scratch, 'engine.log'),
  SSH_HISTORY_FILE: path.join(scratch, 'history.json'), SSH_LOG_LEVEL: 'ERROR', SSH_TEST_HOME: scratch
});
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', preload, path.join(engine, 'src/index.js')], cwd: engine, env, stderr: 'pipe' });
transport.stderr?.on('data', () => {});
const client = new Client({ name: 'argument-injection', version: '1.0' });
let failure;
try {
  await client.connect(transport);
  const text = result => result.content.map(item => item.text || '').join('\n');
  let result = await client.callTool({ name: 'ssh_tail', arguments: { server: 'prod', file: '--follow=name', lines: 5 } });
  assert.match(text(result), refused, text(result));
  assert.ok(!seen.some(command => command.includes('--follow')), `the refused file reached the server: ${seen}`);
  result = await client.callTool({ name: 'ssh_tail', arguments: { server: 'prod', file: '/var/log/app.log', lines: 5, grep: '-v' } });
  assert.ok(!result.isError, text(result));
  assert.ok(seen.some(command => command.includes("tail -n 5 -f '/var/log/app.log' | grep -e '-v'")), `a file reads as a file and a pattern as a pattern: ${seen}`);
  ok('ssh_tail refuses a file that is an option before it reaches the server, and passes a grep pattern that starts with "-" as a pattern');

  // ssh_sync (GHSA-m727-8qhq-9f7f): rsync would run `touch PWN` in the engine's
  // folder. The push needs a local file of that name to get past its existence
  // check: one is created, as an agent could with ssh_download.
  const marker = path.join(engine, 'PWN');
  result = await client.callTool({ name: 'ssh_sync', arguments: { server: 'sync', source: 'remote:/etc/hostname', destination: `local:${RSH}`, timeout: 15000 } });
  assert.match(text(result), /local path must not start with "-"/, text(result));
  assert.ok(!fs.existsSync(marker), 'pull: the --rsh command ran on this machine');
  fs.writeFileSync(path.join(engine, RSH), 'x');
  result = await client.callTool({ name: 'ssh_sync', arguments: { server: 'sync', source: `local:${RSH}`, destination: 'remote:/tmp/x', timeout: 15000 } });
  assert.match(text(result), /local path must not start with "-"/, text(result));
  assert.ok(!fs.existsSync(marker), 'push: the --rsh command ran on this machine');
  result = await client.callTool({ name: 'ssh_sync', arguments: { server: 'sync', source: 'remote:--remove-source-files', destination: 'local:./out', timeout: 15000 } });
  assert.match(text(result), /remote path must not start with "-"/, text(result));
  ok('ssh_sync refuses a local or a remote path that rsync would read as an option, pull and push, and runs nothing on this machine');
} catch (error) {
  failure = error;
} finally {
  await client.close().catch(() => {});
  for (const connection of connections) connection.end();
  server.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
if (failure) throw failure;

console.log(`\n✅ argument injection tests passed (${passed} checks)`);
process.exit(0);
