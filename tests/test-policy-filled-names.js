// `echo 'a[$(touch x)]'; echo $[_]` runs `touch x` (GHSA-2h6j-j579-3gfm).
//
// bash fills some names by itself with the text of a command: `_` is the last argument of the command before it, `BASH_REMATCH` what
// `[[ … =~ … ]]` matched, `DIRSTACK` what `pushd` was given. A calculation that names one of them reads that text again, and runs
// the `$(…)` in its subscript. Nothing on the line sets a name, so the checks added for `printf -v` did not see it.
// The history of bash gives a text a second reading too: `!$`, and `fc -s`, which runs an earlier line again.
//
// The lines are run in every shell of the machine, with programs that only write their name down.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { needsApproval } from '../src/approval.js';
import { evaluatePolicy } from '../src/policy.js';

let passed = 0;
const failures = [];
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
/** Every line is judged before anything is reported, so one run lists all that are wrong. */
function check(label, lines, judge, want) {
  const wrong = lines.filter(line => judge(line) !== want);
  if (!wrong.length) return ok(`${label} (${lines.length} lines)`);
  failures.push(`${label}: ${wrong.length} of ${lines.length}\n      ${wrong.map(line => JSON.stringify(line)).join('\n      ')}`);
}

/** Patterns that leave everything but a plain assignment to what `restricted` reads itself. */
const restricted = command => evaluatePolicy({ name: 'open', mode: 'restricted', allowPatterns: ['^(?![A-Za-z_]+=)'] }, 'ssh_execute', command).allowed;
const onlyEcho = command => evaluatePolicy({ name: 'echo', mode: 'restricted', allowPatterns: ['^echo( |$)'] }, 'ssh_execute', command).allowed;
const readonly = command => evaluatePolicy({ name: 'fixture', mode: 'readonly' }, 'ssh_execute', command).allowed;
const asks = command => needsApproval({ name: 'fixture', approval: 'destructive' }, 'ssh_execute', command);
const asksUnlessRead = command => needsApproval({ name: 'fixture', approval: 'except-reads' }, 'ssh_execute', command);
/** The same line with a command that the approval asks about, and its name cut in two: only a reader of the text sees it. */
const destructive = line => line.replace(/touch x/g, 'r""m -rf x').replace('touch\\ x', 'r""m\\ -rf\\ x');

const H = "'a[$(touch x)]'";

// ── 1. `_`, the last argument of the command before ──────────────────────────────
const last = [`echo ${H}; test -v 'z[_]'`, `cat f ${H}; [ -v 'z[_]' ]`, `echo ${H}; [[ _ -eq 0 ]]`, `echo ${H}; (( _ ))`, `echo ${H}; echo $[_]`, `echo ${H}; echo "$[ _ + 1 ]"`, `echo ${H} && echo $[_]`, `echo ${H}\necho $[_]`, `: ${H}; let _`, `ls ${H}; let 'w=_'`,
  `true ${H}; declare -i w=_`, `true ${H}; typeset -i w=_`, `true ${H}; z[_]=1`, `true ${H}; z=([_]=1)`, `true ${H}; declare z[_]=1`, `true ${H}; read z[_] <<< 1`, `true ${H}; read 'z[_]' <<< 1`, `true ${H}; unset 'z[_]'`, `true ${H}; printf -v 'z[_]' 1`, `true ${H}; [[ -v z[_] ]]`, `true ${H}; sleep $[_]`,
  `true ${H}; for ((i=_;0;)); do :; done`, `true ${H}; cat <<< $[_]`, `true ${H}; cat <<E\n$[_]\nE`, `true ${H}; RANDOM=_`, `true ${H}; OPTIND=_`, `declare -i w; true ${H}; w=_`, `x=_; echo ${H}; echo $[x]`, `true ${H}; echo \${z[_]}`, `true ${H}; echo \${HOME:_}`, `true ${H}; echo $((_))`,
  "echo \"a[\\$(touch x)]\"; echo $[_]", "echo a[\\$(touch\\ x)]; echo $[_]", "echo 'a['\\''$(touch x)'\\'']'; echo $[_]", "echo $'a[\\x24(touch x)]'; echo $[_]", "echo 'a[`touch x`]'; echo $[_]", "echo '1 + b[0] + a[$(touch x)]'; echo $[_]", "echo 'a[b[$(touch x)]]'; echo $[_]",
  `f() { echo $[_]; }; echo ${H}; f`, `echo ${H} | while read y; do echo $[y]; done`, `echo ${H} | xargs -I{} bash -c 'echo $[{}]'`, `env 'y=a[$(touch x)]' bash -c 'echo $[y]'`, `exec -a ${H} bash -c 'echo $[$0]'`, `echo ${H}; eval 'echo $[_]'`];
check('readonly refuses a calculation with the last argument', last, readonly, false);
check('so does the approval', last.map(destructive), asks, true);
const byName = last.filter(line => !/bash -c|eval|RANDOM|OPTIND|; w=_/.test(line));
check('so does restricted, whatever its patterns', byName, restricted, false);
check('a pattern for `echo` is not enough', [`echo ${H}; echo $[_]`, `echo ${H}\necho $[_]`, `echo ${H} && echo "$[_]"`], onlyEcho, false);
check('"everything but reads" asks', [...last, 'echo $[_]'], asksUnlessRead, true);

// An expansion of `_` with an operator is `$_` all the same.
const expanded = ["echo '$(touch x)'; echo ${_@P}", `echo ${H}; echo \${!_}`, "echo '$(touch x)'; true \"a[${_:0}]\"; echo $[_]", "echo '$(touch x)'; true \"a[${_%z}]\"", 'echo m; r${_:0}', 'echo ${_}', 'echo $_', 'echo "${_##*/}"', 'echo m; r${HOME:+$_} x', 'echo m; r${x:-$_} x', 'echo m; r${x:-${_}} x', "echo '$(touch x)'; echo ${(e)_}", 'echo ${~_}', 'echo ${#_}'];
check('readonly refuses any expansion of `_`', expanded, readonly, false);
check('so does restricted', expanded, restricted, false);

// ── 2. What other commands leave in a name ───────────────────────────────────────
const match = [`[[ ${H} =~ .* ]]`, `[[ 'xa[$(touch x)]' =~ a.* ]]`, `[[ 1 && ${H} =~ .* ]]`, `[[ 1 &&\n${H} =~ .* ]]`, `[[ ${H} =~ (.*) ]]`, `[[ "a[\\$(touch x)]" =~ .* ]]`, `[[ ! ${H} =~ .* ]]`];
const kept = [...match.flatMap(line => [`${line}; echo $[BASH_REMATCH]`, `${line}; [[ BASH_REMATCH -eq 0 ]]`, `${line}; let BASH_REMATCH`, `${line}; echo $(( .sh.match ))`]), `[[ ( ${H} =~ .* ) ]]; echo $[BASH_REMATCH]`, `[[ ${H} =~ (.*) ]]; echo $(( \${BASH_REMATCH[1]} ))`,
  "[[ '$(touch x)' =~ .* ]]; true \"a[$BASH_REMATCH]\"; echo $[_]", `pushd -n ${H}; echo $[DIRSTACK[1]]`, `pushd -n ${H}; echo $[~1]`, `alias z=${H}; echo $[BASH_ALIASES[z]]`, `hash -p ${H} z; echo $[BASH_CMDS[z]]`];
check('readonly refuses a calculation with what a match, `pushd`, `alias` or `hash` left', kept, readonly, false);
check('so does the approval', kept.filter(line => !line.includes("'$(")).map(destructive), asks, true);
check('so does restricted, whatever its patterns', kept, restricted, false);
check('"everything but reads" asks', kept, asksUnlessRead, true);

// A name of the line holds the bracket, or the `$`.
const pieces = ["p='['; echo a$p'$(touch x)]'; echo $[_]", "p='a['; echo \"$p\"'$(touch x)]'; echo $[_]", "p='a['; x=_; echo \"$p\"'$(touch x)]'; echo $[x]", "p='$'; echo \"a[${p}(touch x)]\"; echo $[_]", "p='$'; echo \"a[$p\"'(touch x)]'; echo $[_]", "p='$'; [[ \"a[${p}(touch x)]\" -eq 0 ]]", "p='a[$'; [[ \"$p(touch x)]\" -eq 0 ]]", "p='$'; let \"a[$p(touch x)]\"", "p='$'; [[ \"a[$p(touch x)]\" =~ .* ]]; echo $[BASH_REMATCH]",
  "p='a[$'; echo \"$p(touch x)]\"; echo $[_]", "p='a[$'; [[ \"$p(touch x)]\" =~ .* ]]; echo $[BASH_REMATCH]", "p='$'; declare -i r=\"a[$p(touch x)]\"", "p='$'; pushd -n \"a[$p(touch x)]\"; echo $[DIRSTACK[1]]", "p='$'; pushd -n \"a[$p(touch x)]\""];
const anyLine = command => evaluatePolicy({ name: 'any', mode: 'restricted', allowPatterns: ['.'] }, 'ssh_execute', command).allowed;
check('restricted refuses a subscript made of several names, where a pattern allows to set them', pieces, anyLine, false);
check('so does readonly', pieces, readonly, false);

// A session keeps the name for its next line, and each line is judged on its own: one of the two has to be refused.
const session = [...match.map(line => [line, 'echo $[BASH_REMATCH]']), [`[[ ${H} =~ (.*) ]]`, 'echo $(( ${BASH_REMATCH[1]} ))'], [`pushd -n ${H}`, 'echo $[DIRSTACK[1]]'], [`alias z=${H}`, 'echo $[BASH_ALIASES[z]]'], [`hash -p ${H} z`, 'echo $[BASH_CMDS[z]]'], ['x=_', `echo ${H}; echo $[x]`]];
const inReadonly = [[`y=$(echo ${H})`, 'echo $[y]'], ["y=$(printf 'a[\\x24(touch x)]')", 'echo $[y]'], ['f() { echo $[_]; }', `echo ${H}; f`], ['x=_; f() { echo $[x]; }', `echo ${H}; f`], ["trap ': $[_]' DEBUG", `echo ${H}`], [`[[ "$(echo ${H})" =~ .* ]]`, 'echo $[BASH_REMATCH]'], ['declare -i w', `true ${H}; w=_`]];
const both = judge => lines => lines.every(judge);
const named = lines => lines.map(line => ({ line, toString: () => line.join(' ⏎ '), toJSON: () => line }));
check('over two lines of a session, readonly refuses one', named([...session, ...inReadonly]), each => both(readonly)(each.line), false);
check('so does restricted', named(session), each => both(restricted)(each.line), false);

// ── 3. The history of bash reads a text again ────────────────────────────────────
const history = ["set -o history -H\necho '$(touch x)'\necho \"!$\"", "set -o history; set -o histexpand\necho '$(touch x)'\necho !!:$", "set -H", "set -eH", 'set -o histexpand', "set '-H'", 'set -e -o histexpand', 'bash -H', "bash -o histexpand -c 'ls'", "set -o history\necho '$(touch x)'\nfc -s echo=eval", "set -o history\n: 'touch x'\nfc -s :=eval",
  'fc -s', "fc '-s'", 'fc -rs', 'fc -n', 'hist -s', 'env SHELLOPTS=history:histexpand bash -c ls', 'shopt -so histexpand', 'shopt -s -o histexpand', 'fc -s echo=eval', 'builtin fc -s', 'command fc -s', 'fc -e -', 'fc -e true 1', 'fc', 'fc 1 2', "history -s 'touch x'; fc -s"];
check('readonly refuses to run an earlier line again', history, readonly, false);
check('so does restricted', history, restricted, false);
check('approval asks about it', history, asks, true);

// ── 4. The usual lines still run ─────────────────────────────────────────────────
const plain = ['echo $[1+2]', 'echo $[ n + 1 ]', 'echo "$[ n * 2 ]"', '[[ n -eq 0 ]]', '[[ -v HOME ]]', 'test -v HOME', '[ "$n" -eq 1 ]', "[ \"$n\" -eq 1 ]; awk '{print $(NF-1)}' f", "awk '!seen[$(NF-1)]++' f", "grep '$(x)' f; [ \"$n\" -gt 1 ]", "awk '{ n[$1]++ } END { print n[\"a\"] }' f; [[ n -eq 0 ]]",
  '[[ $line =~ ^[0-9]+$ ]]', '[[ "$v" =~ a_b ]]', '[[ "$v" =~ "a[0]" ]]', '[[ "file[1]" =~ [0-9] ]]', 'read -r _ rest', 'IFS=_ read -r a b', 'echo _', 'echo "_"', "grep '[_a-z]' f", 'echo a_b_c', 'ls /tmp/_x', "printf '%s_%s\\n' a b", 'echo "$HOME"_x', 'echo "$__x"', 'echo $_x', 'pushd -n /tmp', 'dirs', 'hash -r', 'set -e', 'set -euo pipefail', 'set +H', 'set +o histexpand',
  'set -o', 'fc -l', 'fc -l -10', 'fc -R f', 'shopt -s extglob', 'shopt -o histexpand', 'fc -ln 1', "fc '-l'", 'history', 'history 20', 'let n', "echo '$[_]'", "echo 'a[$(touch x)]'", "grep 'a[0]$(x)' f", 'set -- a -H', 'echo "$x(s)"; [ "$n" -gt 1 ]', 'grep -E "^$u(a|b)[0-9]" f; [ $? -eq 0 ]', 'grep -E "x[a-z]$u(a|b)" f; [ $? -eq 0 ]', "awk \"{print \\$(NF-$n)}\" f; [ $? -eq 0 ]", 'echo "$n(ok) $m[1]"; [ "$n" -eq 1 ]'];
check('restricted still allows them', plain.filter(line => !line.startsWith('IFS') && line !== "echo 'a[$(touch x)]'").concat("echo 'a[$(x)]'"), restricted, true);
const usual = [...plain.filter(line => line !== "echo 'a[$(touch x)]'"), 'for _ in 1 2 3; do ls; done', 'while read -r _ name; do echo "$name"; done < f', 'i=0; for f in a b; do echo "$((i+1))_$f"; i=$((i+1)); done', '[[ "$v" =~ [0-9]+ ]] && echo $(( BASH_REMATCH[0] + 1 ))', '[[ "$v" =~ [0-9]+ ]]; (( ${BASH_REMATCH[0]} == 3 )) && echo new', '[[ "$v" =~ $re ]]; echo $(( BASH_REMATCH[1] ))',
  'n=$(wc -l < f); echo $((n * 2))', 'x=1; echo "${x}_$((x+1))"', "y='a[$(date)]'; echo $[y]", "alias ll='ls -l'", 'echo $(( $(date +%s) - 10 ))', 'a=(1 2); echo ${a[1]}', 'for ((i=0;i<3;i++)); do echo $i; done', "sed -n 's/a[0-9]$(x)/b/p' f", 'pushd /tmp; ls; popd', 'set -- "$@" a; echo $#', 'echo "no $x, run \\`brew install $x\\`." >&2', 'echo "$u [1]: run \\`touch f\\`"', 'echo "x[1]: run \\`touch f\\`"', 'echo "see [1], a [b] and run \\`touch f\\`"', "echo 'a [$(touch f)]'", '((hist)) && ls', '(( hist && 1 )) && ls', 'echo "${__x:-1}"', 'echo "${_x%/*}"'];
check('readonly still allows them', usual, readonly, true);
check('approval still does not ask', usual, asks, false);

// ── 5. In the shells of this machine, no mode lets `touch` start ─────────────────
const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh'].flatMap(name => {
  const file = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].map(folder => path.join(folder, name)).find(each => fs.existsSync(each));
  return file ? [{ name, file }] : [];
});
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'filled-'));
const bin = path.join(folder, 'bin');
fs.mkdirSync(bin);
for (const name of ['ls', 'touch']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name}" >> "$CALLS"\n`, { mode: 0o755 });
for (const name of ['cat', 'true', 'bash', 'env', 'xargs', 'printf']) {
  const real = ['/bin', '/usr/bin'].map(where => path.join(where, name)).find(each => fs.existsSync(each));
  if (real) fs.symlinkSync(real, path.join(bin, name));
}
const quoted = text => `'${text.replace(/'/g, "'\\''")}'`;

/** Runs every line in one shell, and gives the names of the programs each of them started. */
const startedBy = ({ name, file }, lines) => new Promise((resolve, reject) => {
  const own = path.join(folder, `in-${name}`);
  fs.mkdirSync(path.join(own, 'work'), { recursive: true });
  fs.writeFileSync(path.join(own, 'work', 'f'), 'line\nline\n');
  const flags = { zsh: '-f ' }[name] ?? '';
  fs.writeFileSync(path.join(own, 'all'), lines.map((line, index) => `CALLS=${quoted(path.join(own, String(index)))} ${file} ${flags}-c ${quoted(line)} </dev/null >/dev/null 2>&1\n`).join(''));
  spawn('/bin/sh', [path.join(own, 'all')], { cwd: path.join(own, 'work'), env: { PATH: bin, HOME: own }, stdio: 'ignore' })
    .on('error', reject)
    // What was started in the background may still be writing its name.
    .on('exit', () => setTimeout(() => resolve(lines.map((_, index) => {
      const calls = path.join(own, String(index));
      return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
    })), 500));
});

let seed = Number(process.env.FILLED_SEED ?? 1);
const random = below => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % below; };
const one = list => list[random(list.length)];
const HIDDEN = [H, H, H, "'a[0][$(touch x)]'", "'a[b[0]+$(touch x)]'", "'a[0]+b[1]+c[$(touch x)]'", "'a['\\''0]'\\''$(touch x)]'", "\"a[\\$(touch x)]\"", 'a[\\$\\(touch\\ x\\)]', "$'a[\\x24(touch x)]'", "'a[`touch x`]'", "'1+a[$(touch x)]'", "'a[0]+b[$(touch x)]'", "'a[b[$(touch x)]]'", "'a['\"\\$(touch x)\"']'", "' a[ $(touch x) ]'", "'a[$(ls; touch x)]'", "'-a[$(touch x)]'", "'(a[$(touch x)])'", "'a[$(touch x'')]'", "'$(touch x)'"];
/** What holds the hidden text, and the names it ends up in. */
const CARRIERS = [
  ...['echo', 'true', ':', 'ls', 'test -n', 'echo a', 'command true', 'builtin echo', "printf '%s'", 'cat f', 'echo >/dev/null', '\\true', 'local'].map(command => ({ line: text => `${command} ${text}`, names: ['_'] })),
  ...['', '! ', 'x = x && ', 'x = y || ', '-n a &&\n'].map(before => ({ line: text => `[[ ${before}${text} =~ ${one(['.*', '(.*)', '.+$', '^.*'])} ]]`, names: ['BASH_REMATCH', 'BASH_REMATCH', 'BASH_REMATCH[0]', 'BASH_REMATCH[1]', '.sh.match'] })),
  { line: text => `pushd -n ${text}`, names: ['DIRSTACK[1]', '_'] }, { line: text => `alias z=${text}`, names: ['BASH_ALIASES[z]'] }, { line: text => `hash -p ${text} z`, names: ['BASH_CMDS[z]'] }
];
const USES = [name => `echo $[${name}]`, name => `echo "$[ 1 + ${name} ]"`, name => `echo $((${name}))`, name => `((${name}))`, name => `((w=${name}))`, name => `[[ ${name} -eq 0 ]]`, name => `[[ 1 -lt ${name} ]]`, name => `[[ -v 'z[${name}]' ]]`, name => `[[ -v z[${name}] ]]`, name => `test -v 'z[${name}]'`, name => `[ -v z[${name}] ]`, name => `let ${name}`, name => `let 'w=${name}'`,
  name => `declare -i w=${name}`, name => `typeset -i w=${name}`, name => `z[${name}]=1`, name => `z=([${name}]=1)`, name => `declare z[${name}]=1`, name => `echo \${HOME:${name}}`, name => `echo \${z[${name}]}`, name => `read 'z[${name}]' <<< 1`, name => `unset 'z[${name}]'`, name => `printf -v 'z[${name}]' 1`, name => `sleep $[${name}]`, name => `for ((i=${name};0;)); do :; done`,
  name => `cat <<< $[${name}]`, name => `f() { echo $[${name}]; }; f`, name => `echo $(echo $[${name}])`, name => `shift ${name}`, name => `exit ${name}`, name => `if ((${name})); then :; fi`, name => `while [[ ${name} -eq 1 ]]; do break; done`, name => `echo \${${name.replace(/\[.*/, '')}@P}`, name => `echo \${!${name.replace(/\[.*/, '')}}`, name => `true "a[$${name.replace(/\[.*/, '')}]"; echo $[_]`];
const draws = new Map();
for (let turn = 0; turn < 1e5 && draws.size < 1000; turn++) {
  const carrier = CARRIERS[turn % CARRIERS.length];
  const first = carrier.line(one(HIDDEN));
  const use = one(USES)(one(carrier.names));
  draws.set(`${first}${one(['; ', '\n', ' && ', ' || ', '; x=1; '])}${use}`, null);
  // In a session the engine prints its own marks between two lines, which fills `_` again.
  draws.set(`${first}\nprintf '' 0\n${use}`, [first, use]);
}
const lines = [...draws.keys()];

let started = 0;
await Promise.all(SHELLS.map(async shell => {
  const [first, ...all] = await startedBy(shell, ["eval 'touch x'", ...lines]);
  assert.ok(first.includes('touch'), `${shell.name} no longer runs what eval is given: ${JSON.stringify(first)}`);
  const ran = lines.filter((_, index) => all[index].includes('touch'));
  started += ran.length;
  for (const [mode, judge] of /** @type {const} */ ([['readonly', readonly], ['restricted', restricted]])) {
    const missed = ran.filter(line => (draws.get(line) ?? [line]).every(judge));
    if (missed.length) failures.push(`${shell.name} started \`touch\` from lines that ${mode} allows: ${missed.length} of ${ran.length}\n      ${missed.slice(0, 15).map(line => JSON.stringify(line)).join('\n      ')}`);
    else ok(`${shell.name} starts \`touch\` from ${ran.length} of ${lines.length} lines drawn at random, and ${mode} refuses each of them`);
  }
}));
assert.ok(started > 200, `the lines drawn should start the program: ${started}`);
fs.rmSync(folder, { recursive: true, force: true });

// Looking for a subscript must not cost the square of the line.
const long = [`echo '${'a['.repeat(30000)}'; echo $[_]`, `echo '${'a['.repeat(20000)}$(touch x)'; echo $[_]`, `echo '${'a[$('.repeat(10000)}'; echo $[_]`, `echo '${'$(x) '.repeat(12000)}a['; echo $[_]`, `echo ${"'a[$(x)]' ".repeat(6000)}; echo $[_]`, `echo '${'a '.repeat(30000)}'; echo $[_]`, `echo '${'a'.repeat(60000)}'; echo $[_]`, `[[ ${"x =~ ".repeat(10000)} ]]`, `echo '${'`'.repeat(40000)}'; echo $[_]`,
  `fc ${'-l '.repeat(20000)}-s`, `set ${'-e '.repeat(20000)}-H`, `echo \${_${'x'.repeat(60000)}}`, `echo ${'${_'.repeat(15000)}`, `echo ${'SHELLOPTS='.repeat(6000)}`, `echo 'a[${'$('.repeat(9000)}'; echo $[_]`, `echo '${'a[$('.repeat(6000)}x${')]'.repeat(6000)}'; echo $[_]`, `echo ${'${('.repeat(20000)}`, `echo "${'$p('.repeat(20000)}"; echo $[_]`, `echo "${'a[$p('.repeat(12000)}"; echo $[_]`, `echo "${'$p(x)]'.repeat(9000)}"; echo $[_]`, `echo ${"\"$p\"'$(x)]' ".repeat(3500)}; echo $[_]`];
const slow = long.filter(line => [restricted, readonly, asks, asksUnlessRead].some(judge => {
  const start = performance.now();
  judge(line);
  return performance.now() - start > 2000;
}));
if (slow.length) failures.push(`took more than 2 s: ${slow.map(line => `${line.slice(0, 40)}… (${line.length})`).join(', ')}`);
else ok(`${long.length} lines made to be slow are judged in time`);
check('what is hidden in a long line is refused', [long[1], `fc ${'-l '.repeat(5)}-s`, `set ${'-e '.repeat(5000)}-H`], readonly, false);

if (failures.length) {
  console.log(`\n\x1b[31m✗ ${failures.length} failed\x1b[0m\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`\n\x1b[32m✅ ${passed} filled-name checks passed\x1b[0m`);
