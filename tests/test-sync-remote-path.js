#!/usr/bin/env node
/**
 * The remote path of ssh_sync and the shell of the target.
 *
 * rsync starts itself on the target through ssh, with the path in the command line. GNU rsync has escaped it
 * since 3.2.4; the rsync of macOS and older ones send it as it is, and the login shell of the target runs
 * what it holds (GHSA-5473-m7mp-jw9g). Such a path is refused where rsync does not escape, and only there.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { rsyncEscapesPaths, checkRemotePath, rsyncOperands } from '../src/rsync-path.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

const GNU = v => `rsync  version ${v}  protocol version 31\nCopyright (C) 1996-2024 by Andrew Tridgell\n`;
for (const v of ['3.2.4', '3.2.7', '3.3.0', '3.4.1', '4.0.0', 'v3.2.7']) assert.equal(rsyncEscapesPaths(GNU(v), {}), true, v);
for (const v of ['2.6.9', '3.0.9', '3.1.3', '3.2.3']) assert.equal(rsyncEscapesPaths(GNU(v), {}), false, v);
assert.equal(rsyncEscapesPaths('openrsync: protocol version 29\nrsync version 2.6.9 compatible\n', {}), false);
assert.equal(rsyncEscapesPaths('openrsync 4.0: protocol version 29\nrsync version 3.4.1 compatible\n', {}), false, 'a compatible version is not GNU rsync');
assert.equal(rsyncEscapesPaths('', {}), false);
assert.equal(rsyncEscapesPaths(GNU('3.4.1'), { RSYNC_OLD_ARGS: '1' }), false, 'RSYNC_OLD_ARGS brings the old behaviour back');
assert.equal(rsyncEscapesPaths(GNU('3.4.1'), { RSYNC_OLD_ARGS: '0' }), true);
ok('which rsync escapes the path itself is read from its version (GNU 3.2.4 and later)');

const COMMANDS = ['data/$(touch MARK)x', 'data/`touch MARK`', 'data; touch MARK', 'data&touch MARK', 'data|touch MARK', "data'; touch MARK; echo '", 'data\\\\; touch MARK', 'data/(touch MARK)',
  '${X:-$(touch MARK)}', '$((1))', '"$(touch MARK)"', 'data>MARK', 'data <MARK', '$\'x\'', '${X}${Y:=1}'];
const OPTIONS = ['data --log-file=MARK', "data '--log-file=MARK'", 'data "-"-log-file=MARK', 'data \\--log-file=MARK', 'data $X--log-file=MARK', 'data {--log-file=MARK,x}', 'data ^MARK', "data ''--log-file=MARK"];
const ORDINARY = ['/var/www/site/', 'data', '~/site', '~user/x', '/logs/*.log', '/a/[ab]?.txt', '/my\\ folder/x', "'/my folder/x'", '"/my folder/x"', '$HOME/app', '${HOME}/app', '/a /b', '/été/ü',
  '/a,b=c@d%e+f:g', '/a#b', '/My\\ Dir\\ -\\ old/', "'/My Dir - old/'", '/{a,b}/x', '', '.', '/a!b'];
for (const p of [...COMMANDS, ...OPTIONS]) {
  assert.throws(() => checkRemotePath(p, () => false), /ssh_upload/, `refused where rsync does not escape: ${p}`);
  assert.equal(checkRemotePath(p, () => true), p, `kept as it is where rsync escapes: ${p}`);
}
for (const p of ORDINARY) {
  assert.equal(checkRemotePath(p, () => false), p, `still accepted: ${p}`);
}
for (const p of ['/var/www/site/', '~/site', '/logs/x-y.log']) assert.equal(checkRemotePath(p, () => { throw new Error('asked'); }), p, 'an ordinary path does not even ask which rsync is there');
ok(`${COMMANDS.length} paths that start a command and ${OPTIONS.length} that add an option are refused, ${ORDINARY.length} ordinary ones are not`);

// ── with the rsync of this machine, and a target that is a folder here ───────
const version = spawnSync('rsync', ['--version'], { encoding: 'utf8' });
if (version.error || process.platform === 'win32') {
  console.log('  (no rsync here: the check with the real one is skipped)');
} else {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'srp-'));
  try {
    const target = path.join(scratch, 'target');
    fs.mkdirSync(path.join(target, 'data'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'f.txt'), 'x');
    // What sshd does with the line: the login shell reads it, in the account's folder.
    fs.writeFileSync(path.join(scratch, 'ssh'), `#!/bin/sh\nwhile [ "$1" != host ]; do shift; done; shift\ncd "${target}" && exec sh -c "$*"\n`, { mode: 0o755 });
    const escapes = rsyncEscapesPaths(version.stdout, {});
    const env = { PATH: process.env.PATH, HOME: target };
    const attempt = (direction, p) => {
      fs.rmSync(path.join(target, 'MARK'), { force: true });
      const run = spawnSync('rsync', ['-a', '-e', path.join(scratch, 'ssh'), ...rsyncOperands(direction, direction === 'push' ? path.join(scratch, 'f.txt') : path.join(scratch, 'out/'), `host:${p}`)], { env, encoding: 'utf8', timeout: 20000 });
      return { marked: fs.existsSync(path.join(target, 'MARK')), status: run.status, stderr: run.stderr };
    };
    if (!escapes) assert.equal(attempt('push', 'data/$(touch MARK)x').marked, true, 'control: this rsync sends the path as it is, or the check proves nothing');
    let tried = 0;
    for (const p of [...COMMANDS, ...OPTIONS, ...ORDINARY]) {
      let accepted = true;
      try { checkRemotePath(p, () => escapes); } catch { accepted = false; }
      if (!accepted) continue;
      for (const direction of /** @type {const} */ (['push', 'pull'])) { assert.equal(attempt(direction, p).marked, false, `${direction} ${p}`); tried++; }
    }
    const plain = attempt('push', 'data/');
    assert.equal(plain.status, 0, plain.stderr);
    assert.ok(fs.existsSync(path.join(target, 'data', 'f.txt')));
    ok(`the rsync of this machine (${escapes ? 'escapes' : 'does not escape'}): ${tried} transfers of accepted paths started nothing on the target`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const indexSource = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
assert.match(indexSource, /checkRemotePath\(direction === 'push' \? cleanDest : cleanSource, /, 'ssh_sync must check the remote path before rsync starts');
ok('ssh_sync checks the remote path');

console.log(`\n✅ Sync remote path tests passed (${passed})`);
