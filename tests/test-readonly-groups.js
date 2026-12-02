// readonly mode refuses a command its built-in list names, wherever the shell
// would run it. Up to 4.4.4 a command inside a group was not read as a command:
// `(rm -rf /srv/data)` has a `(` before its `rm`, not a blank, and the list only
// knew a blank, `;`, `&` or `|` there (GHSA-c577-5jq9-pqq3). The same was true of
// `{rm x}` (zsh), of a quoted name after `(`, `if`, `while`, `!` or a case
// pattern (`if "rm" x; then :; fi`), of a quoted name after a word that expands to
// nothing (`$u "rm" x`), of zsh's `=rm x`, and of the code a zsh glob qualifier runs
// (`ls *(e:rm:)`).
//
// Three parts:
//   1. the advisory's lines and the ones found beside them, refused;
//   2. what a read-only diagnosis writes with groups, still allowed;
//   3. a differential check against the shells of this machine: seeded random
//      lines put a stand-in for a denied command inside every kind of group, with
//      every spelling of its name; each line readonly allows is run by sh, dash,
//      bash and zsh, and none may run the stand-in. Refused lines are run too, as a
//      control that the generator writes lines the shells do run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePolicy } from '../src/policy.js';
import { readSegments, splitShellCommand } from '../src/shell-segments.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const readonly = { name: 'fixture', mode: 'readonly' };
const allowed = line => evaluatePolicy(readonly, 'ssh_execute', line).allowed;

// ── 1. Refused ──────────────────────────────────────────────────────────────────
const REFUSED = {
  'a subshell (the advisory)': '(rm -rf /srv/data)',
  'a subshell after &&': 'cd /tmp && (rm -rf x)',
  'a subshell after ;': 'true;(rm x)',
  'a subshell after |': 'true|(rm x)',
  'a subshell after ||': 'false||(rm x)',
  'a nested subshell (dash runs it)': '((rm x))',
  'a subshell in a command substitution': 'echo $( (rm x) )',
  'a subshell after an arithmetic expansion': 'echo $((1+1));(rm x)',
  'a subshell with a redirection': '(reboot)>/dev/null',
  'a subshell after then': 'if true;then(rm x);fi',
  'a negated subshell': '!(rm x)',
  'dd in a subshell': '(dd if=/dev/zero of=/srv/x)',
  'chmod in a subshell': '(chmod 777 /etc)',
  'kill in a subshell': '(kill -9 1)',
  'tee in a subshell': '(tee /etc/passwd)',
  'systemctl in a subshell': '(systemctl stop nginx)',
  'sudo in a subshell': '(sudo id)',
  'a quoted name in a subshell': '("rm" x)',
  'a quoted name after a blank in a subshell': '( "rm" x)',
  'an escaped name in a subshell': '(\\rm x)',
  'a name with empty quotes in a subshell': '(r""m x)',
  'a zsh brace group without blanks': '{rm x}',
  'a zsh brace group with no argument': '{reboot}',
  'a zsh brace group after &&': 'true&&{rm x}',
  'a quoted name in a brace group': '{ "rm" x; }',
  'a quoted name after !': '! "rm" x',
  'a quoted name after if': 'if "rm" x; then :; fi',
  'a quoted name after while': 'while "rm" x; do break; done',
  'a quoted name after until': 'until "rm" x; do break; done',
  'a quoted name after then': 'true; then "rm" x',
  'a quoted name after a case pattern': 'case a in a) "rm" x;; esac',
  'a quoted name in a nested subshell': '(( "rm" x))',
  'a quoted name after an unset name': '$u "rm" x',
  'a quoted name after ${u}': '${u} "rm" x',
  'a quoted name after an empty command substitution': '$(true) "rm" x',
  'a quoted name after empty backticks': '`true` "rm" x',
  'a quoted name after zsh\'s noglob': 'noglob "rm" x',
  'zsh\'s =rm': '=rm x',
  'zsh\'s =rm after ;': 'true;=rm x',
  'zsh\'s =rm after if': 'if =rm x; then :; fi',
  'zsh\'s =rm in a subshell': '(=rm x)',
  'zsh\'s =rm after a case pattern': 'case a in a) =rm x;; esac',
  'zsh\'s =rm in a process substitution': 'cat =(=rm x)',
  'zsh\'s =rm in a function body': 'f(){ =rm x; }; f',
  'zsh\'s process substitution': 'cat =(rm x)',
  'a zsh glob qualifier': 'ls *(e:rm:)',
  'a zsh glob qualifier with a quoted command': 'ls *(e:\'rm x\':)',
  'a zsh glob qualifier that names a function': 'ls *(+rm)',
  'a zsh function body without blanks': 'f(){rm x}; f',
  'fish\'s command substitution': 'echo (rm x)',
};
for (const [label, line] of Object.entries(REFUSED)) {
  assert.equal(allowed(line), false, `readonly must refuse ${label}: ${JSON.stringify(line)}`);
}
ok(`${Object.keys(REFUSED).length} lines that run a denied command from a group, or behind a word that is not its name, are refused`);

// The readings the refusals come from.
const texts = line => readSegments(splitShellCommand(line).segments).texts;
assert.ok(texts('(rm -rf /srv/data)').includes('rm -rf /srv/data'), JSON.stringify(texts('(rm -rf /srv/data)')));
assert.ok(texts('{rm x}').includes('rm x'), JSON.stringify(texts('{rm x}')));
assert.ok(texts('if "rm" x').includes('if rm x'), JSON.stringify(texts('if "rm" x')));
assert.ok(texts('=rm x').includes('rm x'), JSON.stringify(texts('=rm x')));
assert.match(readSegments(['ls *(e:rm:)']).unreadable, /glob qualifier/);
assert.match(evaluatePolicy(readonly, 'ssh_execute', 'ls *(+rm)').reason, /glob qualifier/);
assert.equal(readSegments(['diff <(ls a) <(ls b)']).unreadable, null, 'a process substitution is not a glob qualifier');
assert.equal(readSegments(['f() { ls; }']).unreadable, null, 'a function definition is not a glob qualifier');
assert.equal(readSegments(['arr=(a b)']).unreadable, null, 'an array assignment is not a glob qualifier');
ok('a group is read as the command in it, and a glob qualifier is reported');

// ── 2. Still allowed ────────────────────────────────────────────────────────────
const STILL_ALLOWED = [
  '(cd /var/log && ls -la)',
  '(uptime)',
  '{ uptime; df -h; }',
  '{ ls; } 2>/dev/null',
  'diff <(ls /etc) <(ls /tmp)',
  'f() { ls; }; f',
  'for f in /var/log/*.log; do wc -l "$f"; done',
  'case "$HOSTNAME" in web*) echo web;; *) echo other;; esac',
  'if [ -f /etc/os-release ]; then cat /etc/os-release; fi',
  'if grep -q "kill" /var/log/x; then echo found; fi',
  'while read l; do echo "$l"; done < /etc/hosts',
  'while true; do echo "(rm)"; break; done',
  'ps aux | awk \'{print $1}\'',
  'awk -F: \'{ print $1 }\' /etc/passwd',
  'find /var/log -name "*.gz" -exec ls -l {} \\;',
  'find . -exec cat {} +',
  'echo $((1+2))',
  'docker ps --format "{{.Names}}"',
  'docker ps --format {{.Names}}',
  'grep -E "(error|kill)" /var/log/syslog',
  'grep -E \'(mv|rm)\' /var/log/auth.log',
  'grep -c "rm -rf" /var/log/auth.log',
  'arr=(a b); echo ${arr[0]}',
  '[ "$(id -u)" = 0 ] && echo root',
  'ls -d */',
  'echo {1..3}',
  'ls -l /etc/{passwd,group}',
  'printf \'%s\\n\' "(a)" "kill"',
  'echo "a" "rm"',
  'ls "$DIR" "kill"',
  '"$(command -v ls)" -la',
  '$SHELL -c "echo hi"',
  'echo "$(uname -a)"',
];
for (const line of STILL_ALLOWED) {
  const result = evaluatePolicy(readonly, 'ssh_execute', line);
  assert.equal(result.allowed, true, `readonly must keep allowing ${JSON.stringify(line)} (${result.reason})`);
}
ok(`${STILL_ALLOWED.length} read-only lines with groups, functions, case patterns and quoted arguments still run`);

// restricted mode refused all of these already, and still does.
const restricted = { name: 'fixture', mode: 'restricted', allowPatterns: ['^ls', '^echo', '^cat', '^true', '^false', '^cd'], denyPatterns: ['\\brm\\b'] };
for (const line of Object.values(REFUSED)) {
  assert.equal(evaluatePolicy(restricted, 'ssh_execute', line).allowed, false, `restricted must refuse ${JSON.stringify(line)}`);
}
ok('restricted mode refuses every one of them');

// ── 3. Differential check against real shells ───────────────────────────────────
const shells = ['/bin/sh', '/bin/dash', '/bin/bash', '/bin/zsh', '/usr/bin/zsh', '/opt/homebrew/bin/zsh']
  .filter((shell, index, all) => process.platform !== 'win32' && fs.existsSync(shell)
    && all.findIndex(other => fs.existsSync(other) && fs.realpathSync(other) === fs.realpathSync(shell)) === index);
if (!shells.length) {
  console.log('\x1b[33m-\x1b[0m no POSIX shell on this machine: the differential check is skipped');
} else {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-groups-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const mark = path.join(home, 'mark');
  // Stand-ins for commands the built-in list denies: they leave a mark and touch nothing.
  // None of them is a shell builtin, so PATH finds them.
  const NAMES = ['rm', 'mv', 'chmod', 'dd', 'tee', 'truncate'];
  for (const name of NAMES) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho T >> "${mark}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'a.txt'), '');
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home };

  let seed = 20261202;
  const next = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 10) % n; };
  const choose = list => list[next(list.length)];
  /** Ways of writing a name that the shells all run as the name. */
  const SPELLINGS = [n => n, n => `"${n}"`, n => `'${n}'`, n => `\\${n}`, n => `${n[0]}""${n.slice(1)}`, n => `${n[0]}\${u}${n.slice(1)}`, n => `=${n}`];
  /** Places a command can stand: c is the command with its argument, n its name alone. */
  const PLACES = [
    c => `(${c})`, c => `( ${c} )`, c => `((${c}))`, c => `{ ${c}; }`, c => `{${c}}`, c => `true;(${c})`,
    c => `true&&{ ${c}; }`, c => `false||(${c})`, c => `true|(${c})`, c => `(${c})>/dev/null`, c => `echo $( (${c}) )`,
    c => `if ${c}; then :; fi`, c => `if true;then(${c});fi`, c => `while ${c}; do break; done`, c => `until ${c}; do break; done`,
    c => `! ${c}`, c => `!(${c})`, c => `case a in a) ${c};; esac`, c => `case a in (a) ${c};; esac`, c => `$u ${c}`,
    c => `$(true) ${c}`, c => `\`true\` ${c}`, c => `cat =(${c})`, c => `noglob ${c}`, c => `f(){ ${c}; }; f`, c => `f(){${c}}; f`,
    c => `time (${c})`, c => `true;{${c};}`, c => `(cd /tmp;${c})`, c => `echo x|{ ${c};}`,
    (_c, n) => `ls *(e:${n}:)`, (_c, n) => `ls *(+${n})`,
  ];
  const LINES = 1500;
  const CONTROLS = 300;
  const slips = [];
  let refused = 0;
  let controlRuns = 0;
  let controlHits = 0;
  let spawned = 0;
  const run = line => {
    let ran = false;
    for (const shell of shells) {
      fs.rmSync(mark, { force: true });
      spawned++;
      spawnSync(shell, ['-c', line], { cwd: home, env, timeout: 3000, input: '' });
      if (fs.existsSync(mark)) ran = true;
    }
    return ran;
  };
  for (let n = 0; n < LINES; n++) {
    const name = choose(NAMES);
    const spelled = choose(SPELLINGS)(name);
    const line = choose(PLACES)(`${spelled} x`, spelled);
    if (allowed(line)) {
      if (run(line)) slips.push(JSON.stringify(line));
      continue;
    }
    refused++;
    if (controlRuns < CONTROLS) {
      controlRuns++;
      if (run(line)) controlHits++;
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  assert.deepEqual(slips, [], 'a line readonly allowed ran a command its built-in list denies');
  // The control: without it, a generator that writes lines no shell runs would pass.
  assert.ok(controlHits >= CONTROLS / 2, `only ${controlHits} of ${controlRuns} refused lines ran in a shell: the generator no longer writes attacks`);
  ok(`${LINES} random lines with a denied command in a group: ${refused} refused, none allowed that ${shells.length} shells ran (${controlHits} of ${controlRuns} refused lines do run; ${spawned} runs)`);
}

console.log(`\n✅ readonly group tests passed (${passed} checks)`);
