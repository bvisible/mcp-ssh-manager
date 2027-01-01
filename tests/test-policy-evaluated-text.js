// `printf -v 'a[$(touch x)]' y` runs `touch x`, although the text stands between single quotes.
//
// Quotes keep `$(…)` from running while the line is read. Some builtins, and every calculation, then read the text again:
// a subscript is a calculation to bash and ksh, and a calculation runs the `$(…)` in it. `[ 'a[$(touch x)]' -eq 0 ]` does it in
// ksh, `[[ … -eq … ]]` in bash and ksh, `$x['$(touch x)']` in zsh, and an assignment keeps the text for the next one. The reader
// took what stands between quotes for text everywhere, so that `restricted` let `printf` run any command, and `readonly` and the
// approval did not see the command.
//
// The lines are run in every shell of the machine, with programs that only write their name down.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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

const allow = ['^(ls|cat|echo|printf|test|awk|grep|mysql|sed|LANG=C ls)( |$)', '^\\[ '];
const restricted = command => evaluatePolicy({ name: 'fixture', mode: 'restricted', allowPatterns: allow }, 'ssh_execute', command).allowed;
const readonly = command => evaluatePolicy({ name: 'fixture', mode: 'readonly' }, 'ssh_execute', command).allowed;
const asks = command => needsApproval({ name: 'fixture', approval: 'destructive' }, 'ssh_execute', command);
const asksUnlessRead = command => needsApproval({ name: 'fixture', approval: 'except-reads' }, 'ssh_execute', command);

const A = "'a[$(touch x)]'";
const T = "'$(touch x)'";

// ── 1. Text a builtin reads again ────────────────────────────────────────────────
const listed = [`printf -v ${A} y`, `printf -v${A} y`, `printf "-v" ${A} y`, 'printf -v "a[\\$(touch x)]" y', 'printf -v a\\[\\$\\(touch\\ x\\)\\] y', "printf -v 'a[`touch x`]' y", 'printf -v "a[\\`touch x\\`]" y', "printf -v 'a['\"$\"'(touch x)]' y",
  "printf -v 'a[${ touch x; }]' y", `printf %d ${A}`, `printf '%5d\\n' ${A}`, `printf %f ${A}`, `printf %u ${A}`, `printf '%*d' ${A} 1`, `printf '%.*s' ${A} y`, `printf '%s %d' y ${A}`, `printf -- %d ${A}`, `printf '%1$d' ${A}`, `ls | printf -v ${A} y`, `ls & printf -v ${A} y`,
  `[ ${A} -eq 0 ]`, `[ 1 -ne ${A} ]`, `[ -v ${A} ]`, `[ -n y -a ${A} -eq 0 ]`, `test ${A} -eq 0`, `test 0 -lt ${A}`, `test -v ${A}`, `test 1 "-gt" ${A}`,
  `echo $[ ${T} ]`, `echo "$[ ${T} ]"`, 'echo "$[ a[\\$(touch x)] ]"', `ls $HOME[${T}]`, `ls "$HOME[${T}]"`, `ls $y[${T}]`, `ls $1[${T}]`, `ls $@[${T}]`, `ls $#[${T}]`, `ls $?[${T}]`, `ls $+HOME[${T}]`, `ls $HOME[1,${T}]`, "ls $HOME['`touch x`']", `ls $HOME[ ${T} ]`];
check('restricted refuses what `printf`, `test`, `[`, `$[…]` and `$name[…]` read again', listed, restricted, false);
check('readonly refuses it when it writes', listed, readonly, false);

const builtins = [`[[ ${A} -eq 0 ]]`, `[[ -v ${A} ]]`, `! [[ ${A} -eq 0 ]]`, `if [[ ${A} -eq 0 ]]; then ls; fi`, `ls && [[ ${A} -eq 0 ]]`, `{ [[ ${A} -eq 0 ]]; }`, `( [[ ${A} -eq 0 ]] )`, `time [[ ${A} -eq 0 ]]`, "[[ $'a[\\x24(touch x)]' -eq 0 ]]", `[[ $(echo ${A}) -eq 0 ]]`,
  `(( ${T} ))`, `(( ${A} ))`, `echo $(( ${T} ))`, `echo "$(( ${T} ))"`, `echo $((${A}))`, `for ((i=${A}; i<1; i++)); do ls; done`, `let ${A}`, `let y=${A}`,
  `declare -i y=${A}`, `typeset -i y=${A}`, `integer y=${A}`, `declare ${A}=1`, `export ${A}=1`, `readonly ${A}=1`, `f() { local ${A}=1; }; f`, `read ${A} <<< 1`, `read -t ${A} y`, `read RANDOM <<< ${A}`, `unset ${A}`, `getopts ab ${A} -a`, `set -A ${A} 1`, `wait -n -p ${A}`,
  `shift ${A}`, `ulimit -n ${A}`, `print -v ${A} y`, `print -f %d ${A}`, `compgen -W ${T}`, `for RANDOM in ${A}; do ls; done`, `command printf -v ${A} y`, `builtin printf -v ${A} y`, `\\printf -v ${A} y`, `"printf" -v ${A} y`];
check('readonly refuses what the other builtins and calculations read again', builtins, readonly, false);

// ── 2. Text a line keeps for later ───────────────────────────────────────────────
const later = [`y=${A}; echo $((y))`, `y=${A}; [[ y -eq 0 ]]`, `y+=${A}; (( y ))`, `y[1]=${A}; echo $((y[1]))`, `y[${A}]=1`, `y=([${A}]=1)`, `y=( [${A}]=1 )`, `RANDOM=${A}`, `SECONDS=${A} ls`, `PS4=${T}; set -x; ls`, `PS4=${T} bash -xc ls`, `export PS4=${T}; bash -xc ls`,
  `BASH_ENV=${T} bash -c ls`, `env BASH_ENV=${T} bash -c ls`, `env -i ENV=${T} sh -ic ls`, `for i in ${A}; do [[ $i -eq 0 ]]; done`, `set -- ${A}; [[ $1 -eq 0 ]]`, `f() { [[ $1 -eq 0 ]]; }; f ${A}`, `echo ${A} | while read l; do [[ $l -eq 0 ]]; done`,
  `echo ${A} | { read l; echo $((l)); }`, `read l <<< ${A}; [[ $l -eq 0 ]]`, `y=$(echo ${A}); [[ $y -eq 0 ]]`, "y='$'; z='(touch x)'; [[ \"a[$y$z]\" -eq 0 ]]", `bash -c '[[ $0 -eq 0 ]]' ${A}`, `sh -c 'echo $(($1))' _ ${A}`, `bash -c "[[ ${A} -eq 0 ]]"`, `eval "[[ ${A} -eq 0 ]]"`];
check('readonly refuses what the line keeps and reads later', later, readonly, false);
check('readonly refuses a script given to a builtin or in a here-string', ["bash <<< 'touch x'", "sh<<<'touch x'", "sh -s y <<< 'touch x'", "<<<'touch x' sh", ". /dev/stdin <<< 'touch x'", "source /dev/stdin <<<'touch x'", "mapfile -C 'touch x' -c 1 y < f", "readarray -c1 -C'touch x' y < f",
  "compgen -C 'touch x'", 'hash -p /usr/bin/touch zz; zz x'], readonly, false);
check('approval asks when it is destructive', [listed, builtins, later].flat().map(line => line.replace(/touch(\\?) x/g, 'rm$1 -rf$1 x')), asks, true);
check('"everything but reads" asks', listed, asksUnlessRead, true);

// What is found is given as a substitution, once, and a harmless one does not stop `readonly`.
const given = [[`printf -v ${A} y`, ['touch x']], [`printf -v 'a[$(printf -v "b[\\$(touch x)]" y)]' z`, ['printf -v "b[\\$(touch x)]" y', 'touch x']], [`grep ${T} f`, []]];
check('the reader gives what is run as a substitution, once', given, ([line, want]) => isDeepStrictEqual(splitShellCommand(line).substitutions, want), true);

// ── 3. The usual lines still run ─────────────────────────────────────────────────
const usual = ["awk '{print $(NF-1)}' f", "awk '{print $(NF-1)}' f | grep x", "LANG=C ls '$(a)'", "grep '$(touch' f", "grep -c '`touch x`' f", "sed -n 's/$(touch x)/y/p' f", "mysql -e 'select `id` from `kill`'", "mysql -e 'select `id` from `t` where a=1' | awk '{print $(NF-1)}'",
  'mysql -e "select \\`id\\` from t"', "echo '$(touch x)'", "echo 'a[$(touch x)]'", 'echo "\\$(touch x)"', "printf '%s\\n' '$(touch x)'", "printf '%-10s|%5.5s%%\\n' '`touch x`' y", "printf 'a\\n'", "printf '%d\\n' 5", "printf 'select * from `%s`;\\n' a | mysql", 'printf "show grants for \\`%s\\`;\\n" "$a"', "printf '%d %s\\n' 5 a", "printf '%b' '$(touch x)'",
  "[ 'a' = '$(touch x)' ]", "[ -n '`touch x`' ]", "test -f '$(touch x)'", '[ 5 -gt 3 ]', '[ -f f ]', "[ 5 -gt 3 ] && awk '{print $(NF-1)}' f", "[ $? -eq 0 ] && awk '{print $(NF-1)}' f", 'ls $HOME/[a-z]*', 'grep "^$USER[: ]" f', "grep \"^$USER[[:space:]]\" f | awk '{print $(NF-1)}'",
  "echo '$[' '$(touch x)'", "echo '((' '$(touch x)'", "echo '$HOME[$(touch x)]'", "grep '[' f '$(touch x)'", "ls test '$(touch x)'", "echo printf -v '$(touch x)'"];
check('restricted still allows them', usual, restricted, true);
// The next line of a session can calculate with a subscript that this one leaves in `_` or in a name: `readonly` judges the command in it.
const kept = line => /\[\$\(touch/.test(line);
check('readonly judges what a subscript holds, wherever the text goes', usual.filter(kept), readonly, false);
check('readonly still allows them', [...usual.filter(line => !kept(line)), "for f in a b; do awk '{print $(NF-1)}' $f; done", "y=$(awk '{print $(NF-1)}' f); [ $y -gt 3 ] && echo high", "n=$(mysql -N -e 'select count(`id`) from t'); [ \"$n\" -gt 5 ] && echo many", 'if [ "$(id -u)" -eq 0 ]; then echo root; fi',
  '[[ -f f && $x == y ]] && echo yes', '[[ $x =~ ^a[0-9]+$ ]] && echo yes', 'echo $((1 + 2))', 'x=5; echo $((x * 2))', 'for ((i=0; i<3; i++)); do echo $i; done', 'while read l; do echo "$l"; done < f', "export PS1='$(whoami)@h '; ls", "x='$(date)'; echo \"$x\"", 'declare -A m; m[a]=1; echo ${m[a]}',
  "bash -c 'awk \"{print \\$(NF-1)}\" \"$1\"' _ f", 'set -e; ls', 'read -r a b <<< "1 2"; echo $a', "bash <<< 'ls -l'", 'x=(1 2 3); echo ${x[1]}', "printf -v y '%s' a; echo $y", 'printf "%d\\n" "$(wc -l < f)"', "alias ll='ls -l'; ls"], readonly, true);
check('approval still does not ask', [...usual, "x='$(date)'; echo \"$x\"", 'echo $((1 + 2))'], asks, false);
check('"everything but reads" still does not ask', ["awk '{print $(NF-1)}' f", "grep '$(touch' f", "echo '$(touch x)'", "printf '%s\\n' '$(touch x)'", "printf '%d\\n' 5", '[ 5 -gt 3 ]'], asksUnlessRead, false);

// ── 4. In the shells of this machine, only allowed programs start ────────────────
const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'].flatMap(name => {
  const file = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].map(folder => path.join(folder, name)).find(each => fs.existsSync(each));
  return file ? [{ name, file }] : [];
});
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'evaluated-text-'));
const bin = path.join(folder, 'bin');
fs.mkdirSync(bin);
for (const name of ['ls', 'touch']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name}" >> "$CALLS"\n`, { mode: 0o755 });
const quoted = text => `'${text.replace(/'/g, "'\\''")}'`;

/** Runs every line in one shell, and gives the names of the programs each of them started. */
const startedBy = ({ name, file }, lines) => new Promise((resolve, reject) => {
  const own = path.join(folder, name);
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

// Reading a line twice must not cost its square: these took 0.5 s when each word was read once per command around it.
const long = ["printf -v 'a[" + '$('.repeat(6000) + "]' y", "printf -v 'a[" + '$('.repeat(6000) + 'x' + ')'.repeat(6000) + "]' y", `${'env '.repeat(5000)}printf -v ${A} y`,
  "printf -v 'a[$(x)]' y; ".repeat(1000), "bash <<< 'x$y' ".repeat(1300),
  // Short on purpose: a `0` that could be a flag or a width doubled the time with each word of the format.
  `printf '${'%0b'.repeat(28)}%' ${T}`];
const slow = long.filter(line => [restricted, readonly, asks, asksUnlessRead].some(judge => {
  const start = performance.now();
  judge(line);
  return performance.now() - start > 2000;
}));
if (slow.length) failures.push(`took more than 2 s: ${slow.map(line => `${line.slice(0, 40)}… (${line.length})`).join(', ')}`);
else ok(`${long.length} lines made to be slow are judged in time`);

let seed = Number(process.env.EVALUATED_SEED ?? 1);
const random = below => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % below; };
const HEADS = ['ls ', 'ls ', 'echo ', 'printf ', 'printf %s ', 'printf %d ', "printf '%5s %i' ", 'printf -v ', 'test ', 'test -v ', '[ ', '[ -v ', 'ls | printf -v ', 'ls && [ '];
const HIDDEN = ["'a[$(touch x)]'", "'$(touch x)'", "'a[`touch x`]'", '"a[\\$(touch x)]"', 'a[\\$\\(touch\\ x\\)]', "'a['\"$\"'(touch x)]'", "$HOME['$(touch x)']", "$[ '$(touch x)' ]", "\"$[ '$(touch x)' ]\"", "$y['`touch x`']", "'a[${ touch x; }]'", "'<(touch x)'"];
const PIECES = [' ', ' ', ' ', ' -eq ', ' -lt ', ' -eq 0 ', ' 0 -ne ', ' = ', ' -a ', ' -v ', ' -n ', ' %d ', ' %s ', "'", '"', '\\', '$', '$HOME', '[', ']', '{', '}', ',', ':', 'a', '1', '=', '~', '!', '#', '*', '| ls ', '; ls ', '\n'];
const drawn = new Set();
for (let turn = 0; turn < 2e6 && drawn.size < 400; turn++) {
  const around = () => Array.from({ length: random(4) }, () => PIECES[random(PIECES.length)]).join('');
  const line = `${HEADS[random(HEADS.length)]}${around()}${HIDDEN[random(HIDDEN.length)]}${around()}${random(3) ? '' : ' ]'}`;
  if (restricted(line)) drawn.add(line);
}
assert.equal(drawn.size, 400);

// The lines this file is about, first: the test has to be able to see what it looks for.
const known = { bash: `[[ ${A} -eq 0 ]]`, ksh: `printf %d ${A}`, zsh: `ls $HOME[${T}]`, dash: `echo $(( ${T} ))` };
await Promise.all(SHELLS.map(async shell => {
  const [first, ...rest] = await startedBy(shell, [known[shell.name] ?? 'ls; touch x', ...drawn]);
  assert.ok(first.includes('touch'), `${shell.name} no longer runs ${known[shell.name] ?? 'touch'}: ${JSON.stringify(first)}`);
  const lines = [...drawn].filter((_, index) => rest[index].some(name => !['', 'ls'].includes(name)));
  if (lines.length) failures.push(`${shell.name} started a program that is not allowed: ${lines.length} of ${drawn.size}\n      ${lines.slice(0, 8).map(line => JSON.stringify(line)).join('\n      ')}`);
  else ok(`${shell.name} starts only allowed programs, on ${drawn.size} lines drawn at random`);
}));
fs.rmSync(folder, { recursive: true, force: true });

if (failures.length) {
  console.log(`\n\x1b[31m✗ ${failures.length} failed\x1b[0m\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`\n\x1b[32m✅ ${passed} evaluated text checks passed\x1b[0m`);
