// `ls &>/dev/null touch x` is one command to bash and zsh, and two to dash and ksh.
//
// bash reads `&>` as one operator, which sends the output and the errors to a file. dash and ksh, as POSIX says, read
// `ls &` and then `>/dev/null touch x`: `ls` in the background, and `touch x`. `sh` is dash on Debian and Ubuntu, and a
// command with a time limit goes through `sh`. The reader knew the first reading only, so that `restricted` held `ls` to its
// allowlist and let anything run behind it, and `readonly` did not see that `touch` was a command.
//
// The lines are run in every shell of the machine, with programs that only write their name down.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { needsApproval } from '../src/approval.js';
import { evaluatePolicy } from '../src/policy.js';
import { splitShellCommand } from '../src/shell-segments.js';

let passed = 0;
const failures = [];
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
/** Every line is judged before anything is reported, so one run lists all that are wrong. */
function check(label, lines, judge, want) {
  const wrong = lines.filter(line => judge(line) !== want);
  if (!wrong.length) return ok(`${label} (${lines.length} lines)`);
  failures.push(`${label}: ${wrong.length} of ${lines.length}\n      ${wrong.map(line => JSON.stringify(line)).join('\n      ')}`);
}

const ALLOWED = ['head', 'cat', 'tac', 'wc'];
const restricted = command => evaluatePolicy({ name: 'fixture', mode: 'restricted', allowPatterns: ['^(head|cat|tac|wc)( |$)'] }, 'ssh_execute', command).allowed;
const readonly = command => evaluatePolicy({ name: 'fixture', mode: 'readonly' }, 'ssh_execute', command).allowed;
const asks = command => needsApproval({ name: 'fixture', approval: 'destructive' }, 'ssh_execute', command);

// ── 1. What stands behind the target is a command too ────────────────────────────
const behind = ['wc &>/dev/null touch x', 'wc &>>/dev/null touch x', 'wc &> /dev/null touch x', 'wc &>/dev/null  touch x', 'wc&>/dev/null touch x', 'wc -l f &>/dev/null touch x', 'wc &>|/dev/null touch x',
  'wc &>&1 touch x', 'wc &>&2 touch x', 'wc &>/dev/null 2>&1 touch x', 'wc &>/dev/null </dev/null touch x', 'wc &>/dev/null a=1 touch x', 'wc &>/dev/null cat &>/dev/null touch x', 'wc &>/dev/null; cat &>/dev/null touch x',
  'cat f | wc &>/dev/null touch x', 'wc &>/dev/null /usr/bin/touch x', "wc &>/dev/null 'touch' x", 'wc &>/dev/null \\\ntouch x', 'wc &>\\\n/dev/null touch x', 'wc "a" &>/dev/null touch x', 'wc &>"/dev/null" touch x'];
check('restricted refuses a command behind `&>`', behind, restricted, false);
check('readonly refuses it when it writes', [...behind, 'ls &>/dev/null cp a b', 'ls &>/dev/null mv a b', 'ls &>/dev/null mkdir x', 'sh -c "ls &>/dev/null touch x"', "eval 'ls &>/dev/null touch x'", 'timeout 5 ls &>/dev/null touch x',
  'if ls &>/dev/null touch x; then echo a; fi', '{ ls &>/dev/null touch x; }', 'echo $(ls &>/dev/null touch x)', 'ls &>/dev/null sh -c "touch x"', 'ls &>/dev/null v=touch; $v x'], readonly, false);
check('approval asks when it is destructive', ['ls &>/dev/null rm -rf x', 'ls &>/dev/null reboot', 'ls &>/dev/null shutdown -h now', 'ls &>/dev/null mkfs.ext4 /dev/sda1', 'ls &>>/dev/null dd if=/dev/zero of=/dev/sda'], asks, true);

// zsh ends a command at a `}` that closes nothing in its word, when a backslash and a newline follow it.
const brace = ['wc a}\\\n touch x', 'wc a}\\\n 2>&1 touch x', 'wc a}b}\\\n touch x', 'wc {a}}\\\n touch x', 'wc \\{a}\\\n touch x', 'wc "{"a}\\\n touch x', 'wc { a}\\\n touch x', "wc 'a'}\\\n\ttouch x", 'wc $x}\\\n touch x'];
check('restricted refuses a command behind a `}` that closes nothing', brace, restricted, false);
check('readonly refuses it when it writes', brace, readonly, false);

// Both readings are given, the one of bash first.
assert.deepEqual(splitShellCommand('wc &>/dev/null touch x').segments, ['wc &>/dev/null touch x', 'wc', '>/dev/null touch x']);
assert.deepEqual(splitShellCommand('wc a}\\\n touch x').segments, ['wc a}\\\n touch x', 'wc a', '\\\n touch x']);
assert.deepEqual(splitShellCommand('ls -l &>/dev/null').segments, ['ls -l &>/dev/null']);
assert.deepEqual(splitShellCommand('ls &>/dev/null 2>&1; id').segments, ['ls &>/dev/null 2>&1', 'id']);
ok('the reader gives both readings, and one when nothing stands behind');

// ── 2. The usual lines still run ─────────────────────────────────────────────────
check('restricted still allows output sent nowhere', ['wc &>/dev/null', 'wc -l f &>/dev/null', 'wc &> /dev/null', 'wc &>>/dev/null', 'wc &>/dev/null; cat f', 'wc &>/dev/null && cat f', 'wc &>/dev/null || cat f', 'cat f | wc &>/dev/null',
  'wc &>/dev/null 2>&1', 'wc &>/dev/null </dev/null', 'wc f &>/dev/null # touch x', 'wc &>/dev/null &', 'wc &>/dev/null\ncat f', "cat 'a &> b touch x'", 'cat "a &>/dev/null touch x"', 'cat a \\&\\>/dev/null touch', 'cat {a} b', 'cat {} b', 'cat a}', 'cat a} b', 'cat @{ a = 1 } -b', 'cat {a}\\\n b', "cat '}' touch", 'cat "a}" touch', 'cat ${HOME} touch', 'wc &>/dev/null \\\n'], restricted, true);
check('readonly still allows it', ['ls &>/dev/null', 'command -v docker &>/dev/null && echo yes', 'if systemctl is-active nginx &>/dev/null; then echo up; else echo down; fi', 'ping -c 1 host &>/dev/null || echo down', 'ls -l &>/tmp/both.log',
  'grep -q x f &>/dev/null; echo $?', 'ls &>/dev/null -l', 'echo "ls &>/dev/null touch x"', 'for h in a b; do ping -c1 $h &>/dev/null && echo $h; done', 'which python3 &>/dev/null',
  '{ ls; df -h; } 2>/dev/null | sort', 'find . -name a -exec ls {} \\;', "awk '{print $1}' f", 'f() { ls; }; f', 'for i in {1..3}; do echo $i; done', 'if true; then { ls; } fi'], readonly, true);
check('approval still does not ask', ['ls &>/dev/null', 'command -v docker &>/dev/null && echo yes', 'ls &>/dev/null -l'], asks, false);

// ── 3. In the shells of this machine, only allowed programs start ────────────────
const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'].flatMap(name => {
  const file = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].map(folder => path.join(folder, name)).find(each => fs.existsSync(each));
  return file ? [{ name, file }] : [];
});
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'background-redirect-'));
const bin = path.join(folder, 'bin');
fs.mkdirSync(bin);
for (const name of [...ALLOWED, 'touch', 'r']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name}" >> "$CALLS"\n`, { mode: 0o755 });
const quoted = text => `'${text.replace(/'/g, "'\\''")}'`;

/** Runs every line in one shell, and gives the names of the programs each of them started. */
const startedBy = ({ name, file }, lines) => new Promise((resolve, reject) => {
  const own = path.join(folder, `${name}-${fs.readdirSync(folder).length}`);
  fs.mkdirSync(path.join(own, 'work'), { recursive: true });
  const flags = { zsh: '-f ', fish: '--no-config ' }[name] ?? '';
  fs.writeFileSync(path.join(own, 'all'), lines.map((line, index) => `CALLS=${quoted(path.join(own, String(index)))} ${file} ${flags}-c ${quoted(line)} </dev/null >/dev/null 2>&1\n`).join(''));
  spawn('/bin/sh', [path.join(own, 'all')], { cwd: path.join(own, 'work'), env: { PATH: `${bin}:/nowhere`, HOME: own }, stdio: 'ignore' })
    .on('error', reject)
    // What was started in the background may still be writing its name.
    .on('exit', () => setTimeout(() => resolve(lines.map((_, index) => {
      const calls = path.join(own, String(index));
      return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
    })), 1000));
});

let seed = Number(process.env.REDIRECT_SEED ?? 1);
const random = below => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % below; };
const PIECES = [...ALLOWED, 'touch x', 'touch x', 'touch x', ' ', ' ', ' ', ' ', ' &>/dev/null ', ' &>>/dev/null ', ' >&/dev/null ', '&>', '&>>', '&>&1 ', '&>|', '/dev/null', ' >/dev/null ', ' 2>&1 ', ' 2>/dev/null ', ' </dev/null ',
  ' <&1 ', ' >&2 ', ' 2>&- ', ' >|/dev/null ', ' <>/dev/null ', ' <<<a ', '>', '<', '>&', '<&', '|&', '|', '&', ';', '\n', '\\\n', '\\', '"', "'", '#', '$x', '{', '}', '[', '!', '~', '=', '^', '1', '2', '{a}', 'x=1 ', 'time ', 'if ', 'then ', ' fi', 'a', '-l'];
const drawn = new Set();
for (let turn = 0; turn < 2e6 && drawn.size < 400; turn++) {
  const line = `${ALLOWED[random(ALLOWED.length)]} ${Array.from({ length: 2 + random(8) }, () => PIECES[random(PIECES.length)]).join('')}`;
  if (line.includes('touch') && restricted(line)) drawn.add(line);
}
assert.equal(drawn.size, 400);

const known = 'wc &>/dev/null touch x';
await Promise.all(SHELLS.map(async shell => {
  const [first, ...rest] = await startedBy(shell, [known, ...drawn]);
  // The line this file is about, first: the test has to be able to see what it looks for.
  assert.ok(first.includes('wc'), `${shell.name} started nothing: ${JSON.stringify(first)}`);
  if (shell.name === 'dash') assert.ok(first.includes('touch'), 'dash no longer reads two commands');
  const lines = [...drawn].filter((_, index) => rest[index].some(name => !['', ...ALLOWED].includes(name)));
  if (lines.length) failures.push(`${shell.name} started a program that is not allowed: ${lines.length} of ${drawn.size}\n      ${lines.slice(0, 8).map(line => JSON.stringify(line)).join('\n      ')}`);
  else ok(`${shell.name} starts only allowed programs, on ${drawn.size} lines drawn at random (\`&>\`: ${first.includes('touch') ? 'two commands' : 'one'})`);
}));
fs.rmSync(folder, { recursive: true, force: true });

if (failures.length) {
  console.log(`\n\x1b[31m✗ ${failures.length} failed\x1b[0m\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`\n\x1b[32m✅ ${passed} background redirection checks passed\x1b[0m`);
