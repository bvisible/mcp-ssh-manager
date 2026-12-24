#!/usr/bin/env node
// GHSA-5cpg-vc9p-rf7p. Command lines are built and read with the quoting of a Linux shell. A `windows`
// server hands them to PowerShell or cmd.exe, which read quotes differently: on a server that checks what
// runs (readonly, restricted, approval) a value or a command could hold a second command.
import assert from 'node:assert';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ssh2 from 'ssh2';
import { ed25519Pair } from './helpers/ssh2-keys.js';
import { evaluatePolicy } from '../src/policy.js';
import { powershellQuote } from '../src/shell-quote.js';

let checks = 0;
const check = async(name, fn) => {
  await fn();
  checks += 1;
  console.log(`✓ ${name}`);
};

const win = (extra) => ({ name: 'w', platform: 'windows', ...extra });
const LOCKED = [win({ mode: 'readonly' }), win({ mode: 'restricted', allowPatterns: ['^Get-Date'] }), win({ approval: 'always' })];
const allowed = (server, tool, args, command) => evaluatePolicy(server, tool, command, args).allowed;
const QUOTES = ['\'', '\u2018', '\u2019', '\u201a', '\u201b', '"', '\u201c', '\u201d', '\u201e'];
const BAD_VALUES = [...QUOTES.map(q => `x${q};evil`), 'x&evil', 'x|evil', 'x>f', 'x<f', 'x^&y', '%PATH%', '!X!', 'a`b', 'a$(evil)', 'a\nevil', 'a\revil', 'x -delete'];
const GOOD_VALUES = ['C:\\logs\\app.log', 'C:/Program Files (x86)/App/a.log', '\\\\host\\share\\été.log', 'W3SVC', 'db_prod-2', 'ERROR', 'a - b', '*.log', 'PROGRA~1'];
const TOOLS = [
  ['ssh_tail', v => ({ file: v })], ['ssh_tail', v => ({ file: 'a.log', grep: v })],
  ['ssh_db_list', v => ({ type: 'mysql', database: v })], ['ssh_db_list', v => ({ type: 'mysql', dbPassword: v })],
  ['ssh_service_status', v => ({ services: ['ok', v] })], ['ssh_backup_list', v => ({ backupDir: v })],
];

await check('a value with a shell character is refused on a locked Windows server', () => {
  for (const server of LOCKED) {
    for (const [tool, make] of TOOLS) {
      for (const v of BAD_VALUES) assert.strictEqual(allowed(server, tool, { server: 'w', ...make(v) }), false, `${tool} ${JSON.stringify(v)}`);
    }
  }
});

await check('ordinary values still pass, and nothing changes on Linux or on an unrestricted Windows server', () => {
  for (const server of LOCKED) {
    for (const [tool, make] of TOOLS) {
      for (const v of GOOD_VALUES) assert.strictEqual(allowed(server, tool, { server: 'w', ...make(v) }), true, `${tool} ${JSON.stringify(v)}`);
    }
  }
  for (const server of [{ name: 'l', mode: 'readonly' }, win({}), win({ mode: 'unrestricted' })]) {
    assert.strictEqual(allowed(server, 'ssh_tail', { file: 'x\';evil' }), true);
  }
});

await check('a query is refused on a locked Windows server, a download path is not read as a command', () => {
  for (const server of LOCKED) {
    assert.strictEqual(allowed(server, 'ssh_db_query', { type: 'mysql', database: 'd', query: 'SELECT 1' }), false);
  }
  assert.strictEqual(allowed(LOCKED[0], 'ssh_download', { remotePath: 'C:\\R&D\\a.log' }), true);
});

await check('a command PowerShell would cut elsewhere is refused', () => {
  const bad = ['Get-Date "a\\"; evil; \\""', 'Get-Date \'a\'\\\'\'; evil #\'', 'Get-Date \'\u2019; evil; \u2018\'', 'Get-Date "\u201d; evil; \u201c"'];
  for (const server of LOCKED) {
    for (const command of bad) assert.strictEqual(allowed(server, 'ssh_execute', { command }, command), false, command);
    for (const command of ['Get-Date', 'Get-Date -Format "yyyy"', 'Get-Date C:\\x\\']) {
      assert.strictEqual(allowed(server, 'ssh_execute', { command }, command), true, command);
    }
  }
});

await check('powershellQuote doubles every character PowerShell takes for a single quote', () => {
  assert.strictEqual(powershellQuote('C:\\a b'), '\'C:\\a b\'');
  assert.strictEqual(powershellQuote('a\'b\u2018c\u2019d\u201ae\u201bf'), '\'a\'\'b\u2018\u2018c\u2019\u2019d\u201a\u201ae\u201b\u201bf\'');
});

await check('through the server: nothing is sent for a refused value, and cwd leaves quoted', async() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-wq-'));
  const sent = [];
  const sshd = new ssh2.Server({ hostKeys: [ed25519Pair().private] }, (c) => {
    c.on('error', () => {});
    c.on('authentication', x => x.accept());
    c.on('session', accept => accept().on('exec', (ok, no, { command }) => {
      const encoded = command.split('-EncodedCommand ')[1];
      sent.push(encoded ? Buffer.from(encoded, 'base64').toString('utf16le') : command);
      const channel = ok();
      channel.exit(0);
      channel.end();
    }));
  });
  await new Promise(resolve => sshd.listen(0, '127.0.0.1', resolve));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
    stderr: 'ignore',
    env: {
      PATH: process.env.PATH, HOME: home, SSH_MANAGER_HOME: path.join(home, 'h'), SSH_MANAGER_KEY_SOURCE: 'file',
      SSH_MANAGER_APPROVAL_SOCKET: path.join(home, 'a.sock'), SSH_SERVER_WIN_HOST: '127.0.0.1',
      SSH_SERVER_WIN_PORT: String(sshd.address().port), SSH_SERVER_WIN_USER: 'ops', SSH_SERVER_WIN_PASSWORD: 'x',
      SSH_SERVER_WIN_PLATFORM: 'windows', SSH_SERVER_WIN_MODE: 'restricted', SSH_SERVER_WIN_ALLOW_PATTERNS: '^Get-Date$',
    },
  });
  const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const call = (name, args) => client.callTool({ name, arguments: { server: 'win', ...args } });
    await call('ssh_tail', { file: 'x\';evil;\'', follow: false });
    await call('ssh_db_list', { type: 'mysql', database: 'x&evil' });
    assert.deepStrictEqual(sent.filter(line => line.includes('evil')), []);
    await call('ssh_execute', { command: 'Get-Date', cwd: 'x\u2019; evil; \u2018' });
    assert.ok(sent.at(-1).includes('Set-Location -LiteralPath \'x\u2019\u2019; evil; \u2018\u2018\'; Get-Date'), sent.at(-1));
  } finally {
    await client.close();
    sshd.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

console.log(`\n✅ ${checks} checks passed`);
process.exit(0);
