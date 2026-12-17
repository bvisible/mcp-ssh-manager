// `ssh-manager sync` in the terminal: what it hands to rsync.
//
// A pull is rsync's `-a` without `-l`. The server chooses what it sends, and rsync
// writes through a link it has just been sent, so a hostile server could place
// files anywhere the local user can write (GHSA-6hxv-f7w2-f858 for the engine's
// ssh_sync, fixed in 4.4.9; the terminal command had the same `-avz`).
// The real script runs, with a stand-in `rsync` that records its arguments and
// transfers nothing.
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
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-cli-sync-'));
let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

const home = path.join(scratch, 'home');
const bin = path.join(scratch, 'bin');
const work = path.join(scratch, 'work');
const log = path.join(scratch, 'rsync.log');
fs.mkdirSync(path.join(home, '.ssh-manager'), { recursive: true });
fs.mkdirSync(bin);
fs.mkdirSync(work);
fs.writeFileSync(path.join(home, '.ssh-manager', '.env'),
  'SSH_SERVER_PROD_HOST=prod.example.com\nSSH_SERVER_PROD_USER=deploy\nSSH_SERVER_PROD_PORT=2222\n');
fs.writeFileSync(path.join(bin, 'rsync'), '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done >> "$RSYNC_LOG"\nexit 0\n', { mode: 0o755 });

/** Run `ssh-manager sync …` for real; return what rsync was given and what was said. */
function sync(...args) {
  fs.rmSync(log, { force: true });
  const run = spawnSync(process.execPath, [path.join(repo, 'cli', 'ssh-manager.js'), 'sync', ...args], {
    cwd: work, encoding: 'utf8',
    env: {
      PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      HOME: home, SSH_MANAGER_HOME: path.join(home, '.ssh-manager'), RSYNC_LOG: log,
    },
  });
  const given = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  // eslint-disable-next-line no-control-regex
  return { given, said: `${run.stdout}${run.stderr}`.replace(/\x1b\[[0-9;]*m/g, ''), status: run.status };
}

function testAPullMakesNoLink() {
  const { given, said, status } = sync('pull', 'prod', '/var/www/site', './backup');
  assert.equal(status, 0, said);
  assert.ok(given.includes('-rptgoDvz'), `a pull is -a without -l, got ${given}`);
  // Any bundled option that carries -a, -l or --links would create them again.
  const archive = given.filter(arg => /^-[A-Za-z]*[al][A-Za-z]*$/.test(arg) && arg !== '-e');
  assert.deepEqual(archive, [], `no -a and no -l on a pull, got ${archive}`);
  assert.ok(!given.includes('--links'), 'and not --links either');
  assert.ok(given.includes('deploy@prod.example.com:/var/www/site') && given.includes('./backup'), `operands stay as typed, got ${given}`);
  assert.ok(given.includes('ssh -p 2222'), 'the port still reaches ssh');
  assert.match(said, /symbolic links are not copied/i, 'and the command says so');
  ok('sync pull runs rsync without -a and without -l, and says that links are not copied');
}

function testAPushIsUnchanged() {
  const { given, said, status } = sync('push', 'prod', './site', '/var/www/site');
  assert.equal(status, 0, said);
  assert.ok(given.includes('-avz'), `a push keeps -avz, got ${given}`);
  assert.ok(given.includes('./site') && given.includes('deploy@prod.example.com:/var/www/site'));
  assert.doesNotMatch(said, /symbolic links/i, 'a push does not talk about links');
  ok('sync push is unchanged');
}

function testAnUnknownServerIsStillRefused() {
  const { given, said, status } = sync('pull', 'nowhere', '/a', './b');
  assert.notEqual(status, 0);
  assert.deepEqual(given, [], 'rsync is not run for a server that is not there');
  assert.match(said, /not found/i);
  ok('an unknown server is refused before rsync runs');
}

try {
  testAPullMakesNoLink();
  testAPushIsUnchanged();
  testAnUnknownServerIsStillRefused();
  console.log(`\n✅ CLI sync tests passed (${passed} checks)`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
