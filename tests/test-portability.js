// Getting servers in and out.
//
// The guarantee worth protecting here is not "the parser works" — it is that an
// import never invents a server and an export never leaks a secret. Both are the
// kind of thing that is fine until one day it silently is not, which is what a
// test is for.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
import TOML from '@iarna/toml';
import dotenv from 'dotenv';
import { readSheet, writeSheet } from '../src/xlsx.js';
import { importFile, plan } from '../src/server-import.js';
import { toCsv, toXlsx, template } from '../src/server-export.js';
import { ConfigLoader } from '../src/config-loader.js';

let passed = 0;
function ok(label) { console.log(`\x1b[32m✓\x1b[0m ${passed + 1}. ${label}`); passed++; }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'portability-'));
const write = (name, content) => {
  const file = path.join(scratch, name);
  fs.writeFileSync(file, content);
  return file;
};

function testSpreadsheetRoundTrip() {
  const rows = [
    ['name', 'host', 'port'],
    ['prod', 'a.example.com', '22'],
    // The characters that break a naive XML writer, and one that breaks a naive
    // reader: an empty cell in the middle, which makes the row sparse.
    ['odd "quoted" & <angled>', '', 'é'],
  ];
  const back = readSheet(writeSheet(rows));
  assert.deepStrictEqual(back, rows, 'a sheet must survive being written and read');
  ok('a spreadsheet survives a round trip, entities and gaps included');
}

function testTemplateImportsAsItself() {
  const file = write('t.xlsx', template());
  const { servers, warnings } = importFile(file);
  assert.deepStrictEqual(servers.map(s => s.name), ['production', 'staging', 'internal']);
  assert.deepStrictEqual(warnings, [],
    'the notes at the bottom of the template must not read as broken servers');
  assert.strictEqual(servers[2].proxyJump, 'production');
  assert.strictEqual(servers[2].port, 2222);
  ok('the template imports as exactly the three examples in it');
}

function testCsv() {
  const file = write('s.csv', [
    'name,host,user,description',
    'web,10.0.0.1,deploy,"a comment, with a comma"',
    'semi;separated;ignored;here',
  ].join('\n'));
  const { servers } = importFile(file);
  assert.strictEqual(servers[0].description, 'a comment, with a comma',
    'quoted commas belong to the cell, not the row');
  ok('CSV respects quoting');

  // A file Excel wrote in a locale that uses semicolons.
  const semi = write('fr.csv', 'name;host;user\nweb;10.0.0.2;deploy\n');
  assert.strictEqual(importFile(semi).servers[0].host, '10.0.0.2');
  ok('a semicolon-separated CSV is read too — Excel writes those in half of Europe');
}

function testSshConfig() {
  const file = write('config', `
Host *
  ServerAliveInterval 60

Host prod production
  HostName prod.example.com
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519

Host internal
  HostName 10.0.0.5
  ProxyJump jumpuser@prod

Include ~/.ssh/conf.d/*
`);
  const { servers, warnings } = importFile(file);
  assert.deepStrictEqual(servers.map(s => s.name), ['prod', 'internal'],
    'Host * is defaults, not a server, and aliases are one machine');
  assert.strictEqual(servers[0].port, 2222);
  assert.ok(servers[0].keyPath.startsWith(os.homedir()), '~ is expanded');
  assert.strictEqual(servers[1].proxyJump, 'prod', 'the user is stripped from a ProxyJump');
  assert.ok(warnings.some(w => w.includes('Include')),
    'an Include that was not followed has to be said out loud');
  ok('~/.ssh/config: wildcards skipped, aliases collapsed, ProxyJump and Include handled');
}

/**
 * `ssh-manager export` for every format, end to end, on servers whose secrets
 * come from the two places they live: the encrypted vault and the environment.
 * The .csv and .xlsx writers never had a secret; the .env and .toml writers
 * are the loader's own, and wrote all three while the command said it did not.
 */
function testCliExportKeepsSecretsOut() {
  const home = path.join(scratch, 'export-home');
  fs.mkdirSync(home, { recursive: true });
  // Nothing of the real machine: no SSH_* variable, a home of its own, no keychain.
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SSH_')));
  const env = {
    ...base, HOME: home, USERPROFILE: home,
    SSH_MANAGER_HOME: path.join(home, '.ssh-manager'), SSH_MANAGER_KEY_SOURCE: 'file',
  };
  const secrets = ['vault-password-7', 'vault-phrase-7', 'vault-sudo-7', 'env-password-7', 'env-phrase-7', 'env-sudo-7'];

  const store = new URL('../src/secret-store.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { SecretStore } = await import(${JSON.stringify(store)});
    new SecretStore().setServer('vaulted', { host: 'vault.example.com', user: 'deploy',
      password: 'vault-password-7', passphrase: 'vault-phrase-7', sudoPassword: 'vault-sudo-7' });
  `], { env, cwd: scratch, stdio: 'pipe' });

  const cli = fileURLToPath(new URL('../cli/ssh-manager.js', import.meta.url));
  const runExport = file => execFileSync(process.execPath, [cli, 'export', file], {
    env: {
      ...env,
      SSH_SERVER_FROMENV_HOST: 'env.example.com', SSH_SERVER_FROMENV_USER: 'deploy',
      SSH_SERVER_FROMENV_PASSWORD: 'env-password-7', SSH_SERVER_FROMENV_PASSPHRASE: 'env-phrase-7',
      SSH_SERVER_FROMENV_SUDO_PASSWORD: 'env-sudo-7',
    },
    cwd: scratch, encoding: 'utf8', stdio: 'pipe',
  });

  for (const extension of ['env', 'toml', 'csv', 'xlsx']) {
    const file = path.join(scratch, `exported.${extension}`);
    const said = runExport(file);
    const text = extension === 'xlsx'
      ? readSheet(fs.readFileSync(file)).flat().join('\n')
      : fs.readFileSync(file, 'utf8');
    for (const secret of secrets) {
      assert.ok(!text.includes(secret),
        `the .${extension} export wrote "${secret}" while saying that no password is included`);
    }
    for (const host of ['vault.example.com', 'env.example.com']) {
      assert.ok(text.includes(host), `the .${extension} export must still carry ${host}`);
    }
    assert.ok(said.includes('No passwords or passphrases are included.'), `the .${extension} export says what it did`);
  }
  ok('ssh-manager export writes no secret in .env, .toml, .csv or .xlsx, from the vault or the environment');

  // The loader's writers keep their own default: the conversion of a .env to
  // TOML for Codex needs the secrets, and only the CLI export asks to leave them out.
  const loader = new ConfigLoader();
  loader.servers.set('x', { host: 'x.example.com', user: 'u', password: 'pw', passphrase: 'ph', sudoPassword: 'su' });
  const toml = TOML.parse(loader.exportToToml()).ssh_servers.x;
  const dotEnv = dotenv.parse(loader.exportToEnv());
  assert.deepStrictEqual([toml.password, toml.passphrase, toml.sudo_password], ['pw', 'ph', 'su']);
  assert.deepStrictEqual([dotEnv.SSH_SERVER_X_PASSWORD, dotEnv.SSH_SERVER_X_PASSPHRASE, dotEnv.SSH_SERVER_X_SUDO_PASSWORD],
    ['pw', 'ph', 'su']);
  const bare = TOML.parse(loader.exportToToml({ includeSecrets: false })).ssh_servers.x;
  assert.ok(!('password' in bare) && !('passphrase' in bare) && !('sudo_password' in bare),
    'without secrets the TOML holds none of the three');
  assert.strictEqual(bare.host, 'x.example.com', 'and it still holds the server');
  const bareEnv = dotenv.parse(loader.exportToEnv({ includeSecrets: false }));
  assert.ok(!('SSH_SERVER_X_PASSWORD' in bareEnv) && !('SSH_SERVER_X_PASSPHRASE' in bareEnv)
    && !('SSH_SERVER_X_SUDO_PASSWORD' in bareEnv), 'without secrets the .env holds none of the three');
  ok('the loader still writes secrets by default, and leaves them out when asked');
}

function testFileZillaKeepsOnlySftp() {
  const file = write('sitemanager.xml', `<?xml version="1.0"?>
<FileZilla3><Servers>
<Server><Host>sftp.example.com</Host><Port>22</Port><Protocol>1</Protocol>
<User>deploy</User><Name>prod</Name></Server>
<Server><Host>ftp.example.com</Host><Port>21</Port><Protocol>0</Protocol>
<User>anon</User><Name>oldftp</Name></Server>
</Servers></FileZilla3>`);
  const { servers, warnings } = importFile(file);
  assert.deepStrictEqual(servers.map(s => s.name), ['prod'],
    'an FTP site is not an SSH server and must not be imported as one');
  assert.ok(warnings.some(w => w.includes('oldftp')), 'and the skip is reported');
  ok('FileZilla: SFTP entries only, FTP reported and skipped');
}

/** A site manager holding one SFTP site called "web", with these elements added to it. */
const siteManager = elements => write('sitemanager.xml', `<?xml version="1.0" encoding="UTF-8"?>
<FileZilla3 version="3.71.0" platform="*nix"><Servers>
<Server><Host>sftp.example.com</Host><Port>22</Port><Protocol>1</Protocol>
<User>deploy</User><Name>web</Name>${elements}</Server>
</Servers></FileZilla3>`);

function testFileZillaRemoteDir() {
  const read = {
    '1 0 3 var 3 www 4 html': '/var/www/html',
    '1 0': '/',
    // Type 0 was "default" in old versions; 9 is Cygwin.
    '0 0 3 var': '/var',
    '9 0 8 cygdrive 1 c': '/cygdrive/c',
    // Only the lengths tell these names from the numbers around them.
    '1 0 4 home 7 my site 4 2024 5 3 var': '/home/my site/2024/3 var',
    '1 0 4 www  3  a ': '/www / a ',
    // The lengths count characters after the XML entities are read, not bytes.
    '1 0 3 R&amp;D 4 it&apos;s 3 &lt;a&#62;': '/R&D/it\'s/<a>',
    '1 0 1 웹 3 사이트': '/웹/사이트',
    // An emoji is one character to FileZilla on Linux and macOS, two on Windows.
    '1 0 3 a😀b 3 www': '/a😀b/www',
    '1 0 4 a😀b 3 www': '/a😀b/www',
    // Written by hand rather than by FileZilla.
    ' /var/www ': '/var/www',
    '~/site': '~/site',
    '': undefined,
  };
  for (const [written, expected] of Object.entries(read)) {
    const { servers, warnings } = importFile(siteManager(`<RemoteDir>${written}</RemoteDir>`));
    assert.strictEqual(servers[0].defaultDir, expected, `RemoteDir "${written}"`);
    assert.deepStrictEqual(warnings, [], `RemoteDir "${written}"`);
  }
  ok('FileZilla: the remote directory is read as the path it stands for');
}

function testFileZillaUnreadableRemoteDir() {
  for (const written of [
    '3 0 2 C: 7 inetpub', '2 5 DKA0: 3 WWW', '4 0 3 WWW', '11 0 3 var', // not Unix paths
    '1 1 / 3 var', // a prefix, which a Unix path does not have
    '1 0 3 var 4 ww', '1 0 3 var 3', '1 0 3', '1', // cut short
    '1 0 3 var 2 www', '1 0 4 var 3 www', '1 0 0  3 var', '1 0 var www', // lengths that do not fit
    '1 0 3 &#9999999;ab', // no such character
    // Two emoji, then either "1 a" (Windows) or the end of the first name and "a" (elsewhere).
    '1 0 4 😀😀 3 1 a',
  ]) {
    const { servers, warnings } = importFile(siteManager(`<RemoteDir>${written}</RemoteDir>`));
    assert.deepStrictEqual(servers, [{ name: 'web', host: 'sftp.example.com', user: 'deploy' }],
      `the server is kept, without a directory made up from "${written}"`);
    assert.strictEqual(warnings.length, 1, `"${written}" is reported once`);
    assert.ok(warnings[0].includes('"web"') && warnings[0].includes(written), warnings[0]);
  }
  ok('FileZilla: a remote directory that is not a Unix path is reported, not guessed');
}

function testFileZillaBookmarkIsNotTheSite() {
  const bookmark = '<Bookmark><Name>logs</Name><RemoteDir>1 0 3 var 3 log</RemoteDir></Bookmark>';
  assert.strictEqual(importFile(siteManager(bookmark)).servers[0].defaultDir, undefined,
    'a site without a directory of its own does not take one from a bookmark');
  assert.strictEqual(
    importFile(siteManager(`${bookmark}<RemoteDir>1 0 3 srv</RemoteDir>${bookmark}`)).servers[0].defaultDir, '/srv');
  ok('FileZilla: the directory of a bookmark is not the directory of the site');
}

function testPuttyWarnsAboutPpk() {
  const file = write('putty.reg', `Windows Registry Editor Version 5.00

[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\my%20prod]
"HostName"="prod.example.com"
"PortNumber"=dword:0000089c
"UserName"="deploy"
"PublicKeyFile"="C:\\\\keys\\\\id.ppk"
"Protocol"="ssh"

[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\serial]
"Protocol"="serial"
`);
  const { servers, warnings } = importFile(file);
  assert.strictEqual(servers.length, 1, 'a serial session is not an SSH server');
  assert.strictEqual(servers[0].name, 'my_prod', 'the percent-encoded name is decoded');
  assert.strictEqual(servers[0].port, 2204);
  assert.strictEqual(servers[0].keyPath, undefined,
    'a .ppk path would fail at connection time, so it is not stored');
  assert.ok(warnings.some(w => w.includes('puttygen')),
    'and the conversion command is given rather than left to be searched for');
  ok('PuTTY: names decoded, dword ports, .ppk refused with the fix');
}

function testTermiusAndMobaXterm() {
  const termius = write('termius.json', JSON.stringify({
    groups: [{ id: 7, label: 'Production' }],
    hosts: [{ label: 'web', address: 'w.example.com', port: 22, username: 'deploy', group: 7 }],
  }));
  const fromTermius = importFile(termius).servers[0];
  assert.strictEqual(fromTermius.host, 'w.example.com');
  assert.strictEqual(fromTermius.group, 'production', 'the group label follows the host');
  ok('Termius: hosts and their group');

  const moba = write('s.mxtsessions', [
    '[Bookmarks_1]', 'SubRep=Prod',
    'web=#109#0%m.example.com%2222%deploy%%-1%',
    'rdp=#91#4%win.example.com%3389%user%',
  ].join('\n'));
  const { servers, warnings } = importFile(moba);
  assert.deepStrictEqual(servers.map(s => s.name), ['web'], 'an RDP bookmark is not an SSH server');
  assert.strictEqual(servers[0].port, 2222);
  assert.strictEqual(servers[0].group, 'prod');
  assert.ok(warnings.some(w => w.includes('rdp')));
  ok('MobaXterm: SSH bookmarks only, folder becomes the group');
}

function testHostShorthands() {
  const file = write('short.csv', 'name,host\na,deploy@example.com:2222\nb,[2001:db8::1]\n');
  const { servers } = importFile(file);
  assert.strictEqual(servers[0].user, 'deploy', 'user@host in one cell is understood');
  assert.strictEqual(servers[0].host, 'example.com');
  assert.strictEqual(servers[0].port, 2222);
  assert.strictEqual(servers[1].host, '[2001:db8::1]',
    'an IPv6 literal is full of colons and none of them is a port');
  ok('user@host:port is split, and IPv6 is left alone');
}

function testNoSecretEverLeaves() {
  // Everything a server can carry, including the things that must not come out.
  const servers = [{
    name: 'prod', host: 'p.example.com', user: 'deploy', port: 22,
    password: 'hunter2', passphrase: 'open sesame', sudoPassword: 'root-please',
    keyPath: '/home/deploy/.ssh/id_ed25519', group: 'production',
  }];

  const csv = toCsv(servers);
  const sheet = readSheet(toXlsx(servers)).flat().join('\n');
  for (const [format, text] of [['CSV', csv], ['spreadsheet', sheet]]) {
    for (const secret of ['hunter2', 'open sesame', 'root-please']) {
      assert.ok(!text.includes(secret),
        `the ${format} export leaked "${secret}" — an export is a file people email`);
    }
    const cells = text.split(/[\r\n,]/).map(cell => cell.trim().replace(/^"(.*)"$/, '$1'));
    const carries = value => cells.some(cell => cell === value);
    assert.ok(carries('p.example.com'), `the ${format} export must still carry the host`);
    assert.ok(carries('/home/deploy/.ssh/id_ed25519'), 'a key *path* is not a secret and is useful');
  }
  ok('no export carries a password, a passphrase or a sudo password');

  assert.strictEqual(csv.charCodeAt(0), 0xfeff,
    'without a BOM, Excel on Windows reads UTF-8 as Latin-1');
  ok('the CSV starts with a BOM, so Excel does not mangle accented text');
}

function testImportIsAdditive() {
  const incoming = [
    { name: 'prod', host: 'a' }, { name: 'new', host: 'b' }, { name: 'prod', host: 'c' },
  ];
  const { fresh, conflicts } = plan(incoming, ['prod', 'other']);
  assert.deepStrictEqual(conflicts.map(s => s.name), ['prod'],
    'a name that already exists is a conflict, never a silent overwrite');
  assert.deepStrictEqual(fresh.map(s => s.name), ['new', 'prod_2'],
    'and two rows with the same name do not collapse into one');
  ok('import is additive: nothing is overwritten and nothing is lost to a name clash');
}

function testOversizedArchiveIsRefused() {
  // A cell of 60 MB of one letter deflates to a few dozen kilobytes: the shape
  // of a file that is small on disk and enormous once read.
  const big = writeSheet([['name'], ['a'.repeat(60 * 1024 * 1024)]]);
  assert.ok(big.length < 1024 * 1024, 'the fixture is small on disk');
  assert.throws(() => readSheet(big), /more than 50 MB/,
    'an archive whose declared size is past the limit is refused before inflating');

  // The same file with every declared size zeroed: the limit must still hold
  // while inflating, since a declared size is only what the file says.
  const lying = Buffer.from(big);
  for (let i = 0; i + 4 <= lying.length; i++) {
    if (lying.readUInt32LE(i) === 0x02014b50) lying.writeUInt32LE(0, i + 24);
  }
  assert.throws(() => readSheet(lying), /more than 50 MB/,
    'an archive that understates its size is still stopped at the limit');
  ok('an archive that expands past 50 MB is refused, whatever it declares');
}

/** An .xlsx made of the parts given as they are, to write what writeSheet never would. */
function rawXlsx(parts) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, xml] of Object.entries(parts)) {
    const data = Buffer.from(xml);
    const packed = zlib.deflateRawSync(data);
    const label = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(label.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, label, packed);
    central.push(entry, label);
    offset += local.length + label.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const sheetOf = rows => rawXlsx({ 'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${rows}</sheetData></worksheet>` });
const inline = (reference, text) => `<c r="${reference}" t="inlineStr"><is><t>${text}</t></is></c>`;

function testStyledEmptyCellKeepsItsNeighbour() {
  // Excel writes `<c r="A2" s="1"/>` for a cell that only has a format. It was
  // read as an opening tag, and swallowed the value of the cell after it.
  const rows = readSheet(sheetOf(
    `<row r="1">${inline('A1', 'name')}${inline('B1', 'host')}</row>`
    + `<row r="2"><c r="A2" s="1"/>${inline('B2', 'a.example.com')}</row>`));
  assert.deepStrictEqual(rows, [['name', 'host'], ['', 'a.example.com']]);
  ok('an empty cell that only carries a style does not swallow the next one');
}

function testOversizedTableIsRefused() {
  const header = `<row r="1">${inline('A1', 'host')}</row>`;
  assert.throws(() => readSheet(sheetOf(header + `<row r="2">${inline('ZZZZZ2', 'x')}</row>`)),
    /Spreadsheet too large/, 'a value millions of columns away is refused');
  assert.throws(() => readSheet(sheetOf(`<row>${inline('ALJ1', 'x')}</row>`.repeat(2100))),
    /Spreadsheet too large/, 'too many cells once the rows are padded');
  assert.throws(() => readSheet(sheetOf(header.repeat(100001))), /Spreadsheet too large/, 'too many rows');

  // What a formatted sheet looks like: empty styled cells to the last column and far below the table.
  const formatted = sheetOf(header.replace('</row>', '<c r="XFD1" s="1"/></row>')
    + `<row r="2">${inline('A2', 'a.example.com')}</row>`
    + '<row><c r="A3" s="1"/></row>'.repeat(150000));
  assert.deepStrictEqual(readSheet(formatted), [['host'], ['a.example.com']]);
  // A blank row inside the table stays where it is.
  assert.deepStrictEqual(readSheet(sheetOf(`${header}<row r="2"></row><row r="3">${inline('A3', 'b')}</row>`)),
    [['host'], [''], ['b']]);
  ok('a table past the limits is refused, and formatting past the table costs nothing');
}

function testUnclosedTagsAreReadInOnePass() {
  const started = Date.now();
  for (const tag of ['<t>', '<t ', '<v>', '<c ']) {
    const junk = tag.repeat(200000);
    readSheet(rawXlsx({
      'xl/sharedStrings.xml': `<sst><si>${junk}</si></sst>`,
      'xl/worksheets/sheet1.xml': `<worksheet><row r="1"><c r="A1" t="inlineStr">${junk}</c></row>`
        + `<row r="2"><c r="A2">${junk}</row></worksheet>`,
    }));
  }
  assert.ok(Date.now() - started < 5000, `unclosed tags took ${Date.now() - started} ms`);
  ok('hundreds of thousands of tags that never close are read in seconds');
}

function main() {
  try {
    testSpreadsheetRoundTrip();
    testTemplateImportsAsItself();
    testCsv();
    testSshConfig();
    testFileZillaKeepsOnlySftp();
    testFileZillaRemoteDir();
    testFileZillaUnreadableRemoteDir();
    testFileZillaBookmarkIsNotTheSite();
    testPuttyWarnsAboutPpk();
    testTermiusAndMobaXterm();
    testHostShorthands();
    testNoSecretEverLeaves();
    testCliExportKeepsSecretsOut();
    testImportIsAdditive();
    testOversizedArchiveIsRefused();
    testStyledEmptyCellKeepsItsNeighbour();
    testOversizedTableIsRefused();
    testUnclosedTagsAreReadInOnePass();
    console.log(`\n✅ portability tests passed (${passed} checks)`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main();
