#!/usr/bin/env node
/**
 * The SSH server hands every command to the account's login shell, which is not always a POSIX one.
 *
 * Inside single quotes sh takes every character as it is. fish reads \' and \\ there as escapes, csh and
 * tcsh replace a `!`, and a line break ends the command for them. A value quoted for sh could therefore end
 * its quotes early and run what follows, also on a readonly or restricted server (GHSA-3rg9-2f73-2843).
 *
 * Three checks: a rule on the text (nothing inside quotes that these shells read differently), the shells
 * this machine has, and the lines the real engine sends for the tools a locked server still allows.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ssh2 from 'ssh2';
import fc from 'fast-check';
import { shellQuote, forAnyLoginShell } from '../src/shell-quote.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

/**
 * What some login shell reads differently from sh in this line, or null. Walks the quotes as sh does: as
 * long as nothing below turns up, every shell sees the same quotes at the same places.
 */
function readDifferently(line) {
  if (/[\r\n]/.test(line)) return 'a line break';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '!') return `a bare ! at ${i}`;
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\'') {
      const end = line.indexOf('\'', i + 1);
      if (end < 0) return 'an open quote';
      if (line.slice(i, end).includes('!')) return `! inside single quotes at ${i}`;
      // A backslash alone inside quotes is itself in every shell. fish escapes only with \\ and \'.
      if (/\\(?:\\|$)/.test(line.slice(i + 1, end))) return `a backslash fish reads as an escape at ${i}`;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      while (end < line.length && line[end] !== '"') {
        if (line[end] === '!') return `! inside double quotes at ${end}`;
        end += line[end] === '\\' ? 2 : 1;
      }
      i = end + 1;
      continue;
    }
    i++;
  }
  return null;
}
assert.ok(readDifferently("tail '/x\\'\\''; rm -f keep #'"), 'control: the walk sees the quoting of 4.6.0');

const hostile = fc.string({
  unit: fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom('\'', '\\', '!', '"', ';', ' ', '#', '$', '`', '%', '0', 'n') },
    { weight: 2, arbitrary: fc.constantFrom("\\'", '\\\\', '!#:2', '!!', "'\\''", '; echo HIT;', '\\0101', '\\n') },
    { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) },
  ),
  maxLength: 40,
}).filter(text => !/[\0\r\n]/.test(text));
const anyText = fc.array(fc.oneof({ weight: 5, arbitrary: hostile }, { weight: 2, arbitrary: fc.constant('\n') }), { maxLength: 6 }).map(parts => parts.join(''));

fc.assert(fc.property(hostile, hostile, (a, b) => {
  assert.equal(readDifferently(`tail ${shellQuote(a)} ${shellQuote(b)}`), null);
  assert.equal(readDifferently(`sh -c ${shellQuote(`tail ${shellQuote(a)}`)} sh ${shellQuote(b)}`), null, 'quoted twice');
}), { numRuns: 3000 });
fc.assert(fc.property(anyText, text => { assert.equal(readDifferently(forAnyLoginShell(text)), null); }), { numRuns: 3000 });
ok('a quoted value, a value quoted twice, and a whole line written for any login shell hold nothing that a shell reads differently');

if (process.platform === 'win32') {
  console.log('Skipped on Windows: the rest needs shells.');
  process.exit(0);
}

// ── the shells this machine has ─────────────────────────────────────────────
const shells = ['sh', 'bash', 'dash', 'zsh', 'ksh', 'tcsh', 'csh', 'fish']
  .map(name => ({ name, file: spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim() })).filter(shell => shell.file);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const show = path.join(scratch, 'show.cjs');
fs.writeFileSync(show, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
/** What a program started by this login shell gets as its arguments. */
const seenBy = (shell, line) => spawnSync(shell.file, ['-c', line], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: scratch, SHELL: shell.file } });
const program = `${shellQuote(process.execPath)} ${shellQuote(show)}`;
const nasty = fc.sample(hostile, { numRuns: 150, seed: 20261226 });
const nastyLines = fc.sample(anyText, { numRuns: 12, seed: 20261226 });
for (const shell of shells) {
  for (let at = 0; at < nasty.length; at += 30) {
    const values = nasty.slice(at, at + 30);
    const result = seenBy(shell, `${program} ${values.map(shellQuote).join(' ')}`);
    assert.deepEqual(JSON.parse(result.stdout || 'null'), values, `${shell.name}: ${result.stderr}`);
  }
  for (const value of ['x\necho HIT\n', '\n\n', ...nastyLines]) {
    const result = seenBy(shell, forAnyLoginShell(`${program} ${shellQuote(value)} b`));
    assert.deepEqual(JSON.parse(result.stdout || 'null'), [value, 'b'], `${shell.name}, line break: ${result.stderr}`);
  }
}
ok(`${shells.map(shell => shell.name).join(', ')}: every value reaches the program as it was, line breaks included`);

{
  const bash = shells.find(shell => shell.name === 'bash');
  if (bash) assert.equal(seenBy(bash, forAnyLoginShell('[[ abc == a* ]] &&\necho yes')).stdout, 'yes\n', 'bash still reads the lines of a bash account');
  const other = shells.find(shell => /csh|fish/.test(shell.name));
  if (other) assert.equal(seenBy(other, forAnyLoginShell('X=1;\nif [ "$X" = 1 ]; then echo yes; fi')).stdout, 'yes\n', 'sh reads them where the login shell is another');
  const piped = spawnSync('sh', ['-c', forAnyLoginShell('cat;\necho end')], { input: 'from stdin\n', encoding: 'utf8' });
  assert.equal(piped.stdout, 'from stdin\nend\n');
  assert.equal(seenBy(shells[0], forAnyLoginShell('true\nexit 7')).status, 7);
  ok('the account\'s own shell still reads the line when it is a POSIX one, sh otherwise; standard input and the exit code are kept');
}

// ── the engine ──────────────────────────────────────────────────────────────
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const hostKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey;
const sent = [];
const server = new ssh2.Server({ hostKeys: [hostKey] }, connection => {
  connection.on('error', () => {});
  connection.on('authentication', context => context.accept());
  connection.on('ready', () => connection.on('session', accept => {
    accept().on('exec', (acceptExec, _reject, info) => {
      sent.push(info.command);
      const stream = acceptExec();
      stream.write('ok\n');
      stream.exit(0);
      stream.end();
    });
  }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve()));
const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
fs.writeFileSync(path.join(scratch, 'empty.env'), '');
const env = { PATH: process.env.PATH, HOME: scratch, SSH_MANAGER_HOME: path.join(scratch, 'h'), SSH_MANAGER_KEY_SOURCE: 'file',
  SSH_MANAGER_APPROVAL_SOCKET: path.join(scratch, 'a.sock'), SSH_ENV_PATH: path.join(scratch, 'empty.env'), SSH_MANAGER_KNOWN_HOSTS: path.join(scratch, 'known_hosts') };
for (const mode of ['readonly', 'restricted', 'unrestricted']) {
  Object.assign(env, { [`SSH_SERVER_${mode.toUpperCase()}_HOST`]: '127.0.0.1', [`SSH_SERVER_${mode.toUpperCase()}_PORT`]: String(port),
    [`SSH_SERVER_${mode.toUpperCase()}_USER`]: 'u', [`SSH_SERVER_${mode.toUpperCase()}_PASSWORD`]: 'p', [`SSH_SERVER_${mode.toUpperCase()}_MODE`]: mode });
}
env.SSH_SERVER_RESTRICTED_ALLOW_PATTERNS = '^uptime( |$)';
const client = new Client({ name: 'login-shells', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src/index.js')], env, cwd: scratch, stderr: 'ignore' }));
/** The lines the engine sent for one call, without the ping of a connection it takes up again. */
const linesFor = async (name, args) => {
  sent.length = 0;
  await client.callTool({ name, arguments: args });
  return sent.filter(line => line !== 'echo ping');
};

const VALUES = ["x\\'; rm -f keep; echo \\'", 'x!#:2y', 'x\\'];
const calls = VALUES.flatMap(value => [
  ['ssh_tail', { file: `/${value}`, follow: false }],
  ['ssh_tail', { file: `/${value}`, follow: true }],
  ['ssh_tail', { file: '/x', follow: false, grep: value }],
  ...['mysql', 'postgresql'].flatMap(type => [
    ['ssh_db_list', { type, database: value }],
    ['ssh_db_list', { type, dbUser: value, dbPassword: value, dbHost: value }],
    ['ssh_db_query', { type, database: value, query: 'SELECT 1' }],
    ['ssh_db_query', { type, database: 'app', query: `SELECT 'it''s', "${value.replace(/[;"']/g, '')}"\nFROM t` }],
  ]),
  ['ssh_db_query', { type: 'mongodb', database: 'app', collection: value, query: '{}' }],
  ['ssh_service_status', { services: [value] }],
  ['ssh_backup_list', { backupDir: `/${value}` }],
]);
calls.push(
  ['ssh_tail', { file: '/x', follow: false, grep: 'a\nrm -f keep\n' }],
  ['ssh_tail', { file: '/x', follow: true, grep: 'a\nrm -f keep\n' }],
  ['ssh_execute', { command: 'uptime "x\\\'; rm -f keep; echo \\\'"' }],
  ['ssh_execute', { command: "uptime 'a\nrm -f keep\n'" }],
  // Without the remote `timeout` around it, the line used to go to the login shell as it was typed.
  ['ssh_execute', { command: "uptime 'a\\'b'; touch MARK #'", timeout: 300000 }],
  ['ssh_execute', { command: "uptime 'a\\'b'; touch MARK #'", timeout: 0 }],
  ['ssh_execute', { command: "uptime 'a\ntouch MARK\n'", timeout: 300000 }],
);
let looked = 0;
for (const mode of ['readonly', 'restricted']) {
  let some = 0;
  for (const [name, args] of calls) {
    for (const line of await linesFor(name, { server: mode, ...args })) {
      assert.equal(readDifferently(line), null, `${mode}, ${name} ${JSON.stringify(args)} sent:\n${line}`);
      some++;
    }
  }
  assert.ok(some >= 40, `${mode}: only ${some} lines were sent, the calls no longer reach the server`);
  looked += some;
}
ok(`${looked} lines the engine sends to readonly and restricted servers hold nothing that a login shell reads differently`);

{
  // Nothing changes for a server without a mode: what the caller typed goes to the account's own shell.
  const typed = "[[ -f a ]] &&\necho 'a\\' !x";
  assert.deepEqual(await linesFor('ssh_execute', { server: 'unrestricted', command: typed, timeout: 300000 }), [typed]);
  assert.deepEqual(await linesFor('ssh_execute', { server: 'unrestricted', command: 'uptime', timeout: 300000 }), ['uptime']);
  const [plain] = await linesFor('ssh_tail', { server: 'readonly', file: '/var/log/a b.log', follow: true });
  assert.equal(plain, "tail -n 10 -f '/var/log/a b.log'");
  ok('an ordinary line, and a long command on an unrestricted server, are sent as before');
}

await client.close();
server.close();
console.log(`\n✅ Login shell tests passed (${passed})`);
process.exit(0);
