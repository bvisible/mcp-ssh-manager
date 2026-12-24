#!/usr/bin/env node
// Issue #231. ssh_deploy ended with `rm -f` on every server. In Windows PowerShell `rm` is Remove-Item and
// `-f` could be -Filter or -Force: the command failed, the temporary file stayed on the server, and the
// deploy was reported as failed although the file was already in place.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ssh2 from 'ssh2';
import { ed25519Pair } from './helpers/ssh2-keys.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-dw-'));
let sent = [];
const { STATUS_CODE } = ssh2.utils.sftp;

const sshd = new ssh2.Server({ hostKeys: [ed25519Pair().private] }, (client) => {
  client.on('error', () => {});
  client.on('authentication', context => context.accept());
  client.on('session', (acceptSession) => {
    const session = acceptSession();
    session.on('exec', (accept, reject, { command }) => {
      const encoded = command.split('-EncodedCommand ')[1];
      const text = encoded ? Buffer.from(encoded, 'base64').toString('utf16le') : command;
      sent.push(text);
      const channel = accept();
      // What Windows PowerShell 5.1 answers, as quoted in the issue.
      const ambiguous = encoded && / rm -f /.test(text);
      if (ambiguous) channel.stderr.write('Remove-Item : Parameter cannot be processed because the parameter name \'f\' is ambiguous.');
      channel.exit(ambiguous ? 1 : 0);
      channel.end();
    });
    session.on('sftp', (accept) => {
      const sftp = accept();
      const attributes = { mode: 0o100644, size: 5, uid: 0, gid: 0, atime: 0, mtime: 0 };
      sftp.on('OPEN', request => sftp.handle(request, Buffer.from('1')));
      for (const event of ['WRITE', 'CLOSE', 'FSETSTAT', 'SETSTAT']) sftp.on(event, request => sftp.status(request, STATUS_CODE.OK));
      for (const event of ['STAT', 'LSTAT', 'FSTAT']) sftp.on(event, request => sftp.attrs(request, attributes));
    });
  });
});
await new Promise(resolve => sshd.listen(0, '127.0.0.1', resolve));

const server = (name, fields = {}) => Object.fromEntries(Object.entries({
  HOST: '127.0.0.1', PORT: String(sshd.address().port), USER: 'ops', PASSWORD: 'x', ...fields,
}).map(([key, value]) => [`SSH_SERVER_${name}_${key}`, value]));
const state = path.join(home, 'state');
fs.mkdirSync(state);
fs.writeFileSync(path.join(state, 'server-aliases.json'), JSON.stringify({ 'win-alias': 'win' }));
const local = path.join(home, 'app.txt');
fs.writeFileSync(local, 'hello');

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
  stderr: 'ignore',
  env: {
    PATH: process.env.PATH, HOME: home, SSH_MANAGER_HOME: state, SSH_MANAGER_KEY_SOURCE: 'file',
    SSH_MANAGER_APPROVAL_SOCKET: path.join(home, 'a.sock'), ...server('WIN', { PLATFORM: 'windows' }), ...server('LINUX'),
  },
});
const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });

try {
  await client.connect(transport);
  const deploy = async(name, remote) => {
    sent = [];
    const result = await client.callTool({ name: 'ssh_deploy', arguments: { server: name, files: [{ local, remote }] } });
    assert.ok(!result.isError, `${name}: ${result.content[0].text}`);
    return sent.at(-1);
  };

  for (const name of ['win', 'win-alias']) {
    assert.match(await deploy(name, 'C:/apps/app.txt'), /; Remove-Item -Force -LiteralPath '\/tmp\/app_\w+\.txt'$/, name);
  }
  console.log('✓ a deploy to a Windows server, by name or by alias, removes its temporary file with Remove-Item');

  assert.match(await deploy('linux', '/srv/app.txt'), /rm -f .*\/tmp\/app_\w+\.txt/);
  console.log('✓ a deploy to a Linux server still removes it with rm -f');
} finally {
  await client.close();
  sshd.close();
  fs.rmSync(home, { recursive: true, force: true });
}

console.log('\n✅ 2 checks passed');
process.exit(0);
