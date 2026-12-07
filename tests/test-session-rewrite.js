// What was checked is what the shell reads (GHSA-m8j2-5c59-g666).
//
// A session used to type each command into an interactive shell behind a
// terminal, and both could change a line after the policy and the approval card
// had seen it. A server whose commands are checked now gets a shell without a
// terminal, and each command is handed to it as one quoted word.
//
// These checks run real shells, started the way sshd starts them: over pipes as
// a login shell, or on a real pseudo-terminal (Python's pty module) for the
// servers that keep one.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSession, closeSession } from '../src/session-manager.js';

const has = program => spawnSync(program, ['-c', program === 'python3' ? 'import pty' : 'exit 0']).status === 0;

if (process.platform === 'win32' || !has('python3') || !has('bash')) {
  console.log('skipped: needs bash and python3 with the pty module (POSIX)');
  process.exit(0);
}

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const TIMEOUT = 8000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-'));
const children = [];

// Each home holds the file a login shell of that kind reads.
function makeHome(label, profile = 'export FROM_PROFILE=yes\n') {
  const home = fs.mkdtempSync(path.join(root, `${label}-`));
  for (const file of ['.profile', '.zprofile']) fs.writeFileSync(path.join(home, file), profile);
  return home;
}

const shells = {
  bash: { program: 'bash', terminal: ['bash', '--norc', '--noprofile', '-i'] },
  ...(has('zsh') ? { zsh: { program: 'zsh', terminal: ['zsh', '-f', '-i'] } } : {}),
  ...(has('dash') ? { dash: { program: 'dash', terminal: ['dash', '-i'] } } : {})
};

/** An ssh2-like object whose shell is a real one. */
function realShell(shell, config, home = makeHome(shell.program), extra = {}) {
  const server = {
    config,
    terminal: null,
    signals: [],
    async requestShell(options) {
      const env = { PATH: process.env.PATH, HOME: home, ZDOTDIR: home, USER: 'fixture', TERM: 'xterm-256color', ...extra };
      server.terminal = options !== false;
      const child = server.terminal
        ? spawn('python3', ['-I', '-c', 'import pty, sys; pty.spawn(sys.argv[1:])', ...shell.terminal], { env })
        : spawn(shell.program, shell.args ?? [], { env, argv0: `-${shell.program}`, cwd: home });
      children.push(child);
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      child.stdout.on('data', data => stream.emit('data', data));
      child.stderr.on('data', data => stream.stderr.emit('data', data));
      child.on('exit', () => stream.emit('close'));
      child.stdin.on('error', () => {});
      stream.write = text => child.stdin.write(text);
      stream.signal = name => server.signals.push(name);
      stream.end = () => child.kill();
      return stream;
    }
  };
  return server;
}

// bash 3.2 (macOS) now and then reports a job-control race of its own.
const run = async (session, command) => {
  const result = await session.execute(command, { timeout: TIMEOUT });
  result.output = result.output.split('\n').filter(line => !line.includes('child setpgid')).join('\n');
  return result;
};

// A history reference: a shell that expands it prints something else.
const BANG = 'echo aXb ; echo !#:1:s/X//';
const LITERAL = 'aXb\n!#:1:s/X//';
// Each shell is only told what it knows: zsh drops the rest of a line on an unknown option.
const HISTORY_ON = 'if [ -n "${BASH_VERSION:-}" ]; then set -o history; set -o histexpand; elif [ -n "${ZSH_VERSION:-}" ]; then setopt bang_hist; fi; true';
const IS_TERMINAL = 'if [ -t 0 ] || [ -t 1 ]; then echo terminal; else echo none; fi';

const checked = {
  readonly: { name: 'fixture', mode: 'readonly' },
  restricted: { name: 'fixture', mode: 'restricted', allowPatterns: ['.*'] },
  approval: { name: 'fixture', approval: 'destructive' }
};
const unchecked = {
  plain: { name: 'fixture' },
  audited: { name: 'fixture', auditLog: path.join(root, 'audit.log') }
};

try {
  for (const [label, shell] of Object.entries(shells)) {
    for (const [kind, config] of Object.entries(checked)) {
      const server = realShell(shell, config);
      const session = await createSession('fixture', server);
      assert.equal(server.terminal, false, `${label}/${kind}: no terminal was asked for`);
      assert.equal((await run(session, IS_TERMINAL)).output, 'none');
      assert.equal((await run(session, BANG)).output, LITERAL, `${label}/${kind}: a history reference reaches the program as typed`);
      closeSession(session.id);
    }
    ok(`${label}: a readonly, restricted or approval server gets a shell without a terminal`);

    const session = await createSession('fixture', realShell(shell, checked.readonly));

    // The session cannot give itself history expansion back.
    await run(session, HISTORY_ON);
    await run(session, 'histchars=\'!^#\'');
    await run(session, 'unset histchars');
    await run(session, 'HISTCHARS=\'!^#\'');
    assert.equal((await run(session, BANG)).output, LITERAL, `${label}: turning history on changes nothing`);
    const several = await run(session, `${HISTORY_ON}\n${BANG}`);
    assert.ok(several.output.endsWith(LITERAL), `${label}: nor within one command of several lines: ${several.output}`);
    await run(session, 'echo alpha');
    const quick = await run(session, '^alpha^beta');
    assert.ok(!/^beta$/m.test(quick.output), `${label}: quick substitution does not rerun the line above: ${quick.output}`);
    ok(`${label}: history expansion cannot be brought back`);

    // Nor can a line be kept and run again with a change (`fc`).
    await run(session, HISTORY_ON);
    await run(session, 'false && echo aXb');
    for (const again of [
      'fc -s "false && echo aX=echo a" command',
      'history -s "echo aXb"\nfc -s X=',
      'print -s "echo aXb"\nfc -s X=',
      'print -s "echo aXb"\nfc -e - X='
    ]) {
      const result = await run(session, again);
      assert.ok(!/^ab$/m.test(result.output), `${label}: ${JSON.stringify(again)} ran a changed copy of a line: ${result.output}`);
      assert.equal((await run(session, 'echo alive')).output, 'alive');
    }
    ok(`${label}: no stored line can be run again with a change`);

    // A broken line is reported, and neither ends the shell nor eats what follows.
    for (const broken of ['echo a )', 'echo "unfinished', 'cat <<END\nno terminator']) {
      await run(session, broken);
      assert.equal((await run(session, 'echo alive')).output, 'alive', `${label}: the session survives ${JSON.stringify(broken)}`);
    }
    assert.equal((await run(session, 'echo a )')).success, false);
    ok(`${label}: a syntax error, an open quote or an unfinished here-document leave the session usable`);

    // No program can read the lines sent after its own.
    const pid = (await run(session, 'echo $$')).output;
    assert.equal((await run(session, 'cat; echo after-cat')).output, 'after-cat', `${label}: cat reads nothing`);
    assert.equal((await run(session, 'read x; echo "x=$x"')).output, 'x=', `${label}: read gets nothing`);
    await run(session, shell.program);
    assert.equal((await run(session, 'echo $$')).output, pid, `${label}: a shell started alone ends at once`);
    ok(`${label}: no program or nested shell takes over the session's input`);

    // What sessions are for still works.
    await run(session, 'cd /tmp');
    await run(session, 'export KEPT=yes');
    assert.match(session.context.cwd, /\/tmp$/);
    assert.equal((await run(session, 'echo "$KEPT"')).output, 'yes');
    assert.equal((await run(session, 'cat <<DONE\nfirst line\n#!/bin/sh\nit\'s\nDONE')).output, 'first line\n#!/bin/sh\nit\'s');
    assert.equal((await run(session, 'false')).exitCode, 1);
    assert.equal((await run(session, '[ ! -e /nonexistent ] && echo absent')).output, 'absent');
    assert.equal((await run(session, `echo ${'a'.repeat(5000)} | wc -c`)).output.trim(), '5001', `${label}: a long line arrives whole`);
    assert.match((await run(session, 'ls /nonexistent-folder')).output, /nonexistent-folder/, `${label}: errors are part of the output`);
    assert.equal((await run(session, 'echo "$FROM_PROFILE"')).output, 'yes', `${label}: the login profile is read`);
    await run(session, 'set -eu');
    assert.equal((await run(session, 'echo still here')).output, 'still here', `${label}: set -eu does not break the session`);
    ok(`${label}: cd, export, here-documents, exit codes, long lines and the profile work`);
    closeSession(session.id);

    // Servers that check nothing keep the shell they had.
    for (const [kind, config] of Object.entries(unchecked)) {
      const server = realShell(shell, config);
      const open = await createSession('fixture', server);
      assert.equal(server.terminal, true, `${label}/${kind}: the terminal is kept`);
      assert.equal((await run(open, IS_TERMINAL)).output, 'terminal');
      closeSession(open.id);
    }
    ok(`${label}: an unrestricted or audit-only server is left as before`);
  }

  // Without a terminal nothing hangs up on a command the session leaves behind.
  const idle = realShell(shells.bash, checked.readonly);
  closeSession((await createSession('fixture', idle)).id);
  assert.deepEqual(idle.signals, [], 'a session with nothing running sends no signal');
  const busy = realShell(shells.bash, checked.readonly);
  const slow = await createSession('fixture', busy);
  await assert.rejects(slow.execute('sleep 30', { timeout: 500 }), /Timeout/);
  closeSession(slow.id);
  assert.deepEqual(busy.signals, ['HUP'], 'closing hangs up on the command still running');
  ok('a command still running when its session is closed is sent SIGHUP');

  // A profile that sets or locks the history keeps working, and changes nothing.
  // Debian's bash reads it by itself, before the session sends anything, and
  // macOS's does not: `-l` makes every build do it.
  for (const [how, shell] of Object.entries({ 'when asked to': shells.bash, 'by itself': { ...shells.bash, args: ['-l'] } })) {
    const hardened = makeHome('hardened', 'HISTSIZE=1000\nreadonly HISTSIZE=500\nreadonly histchars=\'!^#\'\nexport FROM_PROFILE=yes\n');
    const strict = await createSession('fixture', realShell(shell, checked.readonly, hardened));
    assert.equal((await run(strict, 'echo "$FROM_PROFILE $HISTSIZE"')).output, 'yes 0', `profile read ${how}`);
    assert.equal((await run(strict, BANG)).output, LITERAL, `profile read ${how}`);
    closeSession(strict.id);
    ok(`bash reading a hardened profile ${how}: the session opens, and the history settings are its own`);
  }

  // A shell that already holds them is not used for checked commands.
  const preset = path.join(root, 'preset');
  fs.writeFileSync(preset, 'readonly histchars=\'!^#\'\n');
  const started = Date.now();
  await assert.rejects(
    createSession('fixture', realShell(shells.bash, checked.readonly, makeHome('preset'), { BASH_ENV: preset })),
    /cannot keep commands as typed/
  );
  assert.ok(Date.now() - started < 10000, 'the refusal does not wait for a timeout');
  ok('bash with read-only histchars of its own: the session is refused, not opened unprotected');

  console.log(`\n${passed} checks passed`);
} finally {
  for (const child of children) child.kill();
  fs.rmSync(root, { recursive: true, force: true });
}
process.exit(0);
