// `mapfile -tC 'touch x' y` runs `touch x`, and so does `bash -euo pipefail -c 'touch x'` (GHSA-6pw4-c688-mrx2).
//
// A command hands another one to run as the value of an option, or behind its own options. The reader looked for that option
// written one way: on its own, without quotes, once, with the value of no other option before it. The commands read more: letters
// behind one `-` (`-tC`, `-nu root`), quotes (`'-C'`), an option given twice, a value behind a `=` or in the next word
// (`--signal KILL`), and what follows `--`. `readonly` and the approval then did not see the command.
// `printf -v y x` is `y=x`, which `restricted` refuses: a session keeps the name for its next line, and a calculation runs the `$(…)` it holds.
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

const allow = ['^(ls|cat|echo|printf|print|test|awk|grep|sed)( |$)', '^\\[ '];
const restricted = command => evaluatePolicy({ name: 'fixture', mode: 'restricted', allowPatterns: allow }, 'ssh_execute', command).allowed;
const readonly = command => evaluatePolicy({ name: 'fixture', mode: 'readonly' }, 'ssh_execute', command).allowed;
const asks = command => needsApproval({ name: 'fixture', approval: 'destructive' }, 'ssh_execute', command);
const asksUnlessRead = command => needsApproval({ name: 'fixture', approval: 'except-reads' }, 'ssh_execute', command);
/** The same line with a command that the approval asks about, and its name cut in two: only a reader of the script sees it. */
const destructive = line => line.replace(/touch x/g, 'r""m -rf x');

// ── 1. Builtins that run the value of an option ──────────────────────────────────
const builtins = ["mapfile -tC 'touch x' -c 1 y < f", "mapfile -tC'touch x' -c 1 y < f", "mapfile '-C' 'touch x' -c 1 y < f", 'mapfile "-C" \'touch x\' -c 1 y < f', "mapfile \\-C 'touch x' -c 1 y < f", "mapfile -''C 'touch x' -c 1 y < f",
  "mapfile $'-C' 'touch x' -c 1 y < f", "mapfile -C true -C 'touch x' -c 1 y < f", "mapfile -c 1 -tC 'touch x' y < f", "mapfile -d C -C 'touch x' -c 1 y < f", "mapfile $z -tC 'touch x' -c 1 y < f", "mapfile {-C,'touch x'} -c 1 y < f",
  "builtin mapfile -tC 'touch x' -c 1 y < f", "readarray -tC 'touch x' -c 1 y < f", "readarray \"-tC\" 'touch x' -c 1 y < f", "compgen -fC 'touch x' a", "compgen '-C' 'touch x' a", "compgen -W -C -C 'touch x' a", "complete -fC 'touch x' a", "trap '--' 'touch x' EXIT", "trap \"--\" 'touch x' EXIT"];
check('readonly reads the value of an option as the builtin does', builtins, readonly, false);
check('so does the approval', builtins.map(destructive), asks, true);
check('a name given to a program is that program', ['hash -rp /usr/bin/touch zz; zz x', "hash '-p' /usr/bin/touch zz; zz x", 'hash -p /bin/true -p /usr/bin/touch zz; zz x', 'hash -p/usr/bin/touch zz; zz x'], readonly, false);
check('approval asks about it', ['hash -rp /bin/rm zz; zz -rf x', "hash '-p' /bin/rm zz; zz -rf x"], asks, true);

// ── 2. Scripts behind the options of a shell ─────────────────────────────────────
const shells = ["bash -eo pipefail -c 'touch x'", "bash -euo pipefail -c 'touch x'", "bash -euxo pipefail -c 'touch x'", "bash -co pipefail 'touch x'", "bash -o pipefail -ec 'touch x'", "bash -O extglob -euo pipefail -c 'touch x'", "bash +o posix -c 'touch x'",
  "bash '-c' 'touch x'", "bash -\"\"c 'touch x'", "bash \\-c 'touch x'", "bash -c -x 'touch x'", "bash -c -- 'touch x'", "bash -c '--' 'touch x'", "bash --rcfile f -c 'touch x'", "bash --init-file f -c 'touch x'", "bash --norc -c 'touch x'", "bash {-c,'touch x'}", "bash $z -c 'touch x'",
  "sh '-c' 'touch x'", "sh -c -- 'touch x'", "/bin/sh '-ec' 'touch x'", "ksh -o noglob '-c' 'touch x'", "zsh -fo extendedglob -c 'touch x'", "zsh --emulate sh '-c' 'touch x'", "mksh -c 'touch x'", "tcsh -c 'touch x'", "rbash -c 'touch x'",
  "fish -c'touch x'", "fish --command='touch x'", "fish --command 'touch x'", "fish -C 'touch x'", "fish --init-command='touch x'", "fish -d 3 -c 'touch x'", "sudo bash -euo pipefail -c 'touch x'", "xargs bash -euo pipefail -c 'touch x'",
  "bash \"$@\" -c 'touch x'", "bash \"${y[@]}\" -c 'touch x'", "busybox sh -euc 'touch x'", "find . -exec sh '-c' 'touch x' \\;", "eval \"$@\" 'touch x'", "eval -- 'touch x'", "eval '--' 'touch x'", 'eval "--" touch x'];
check('readonly finds the script behind the options of a shell', shells, readonly, false);
check('so does the approval', shells.map(destructive), asks, true);

// ── 3. Commands behind the options of a launcher ─────────────────────────────────
const launchers = ["env '-u' X touch x", 'env --unset X touch x', 'env --uns X touch x', 'env --chdir /tmp touch x', 'env -iu X touch x', "env '-S' 'touch x'", "env -S'touch x'", "env --split-string='touch x'", "env --split-string 'touch x'", "env -vS'touch x'", 'env "A=b c" touch x',
  'doas -nu root touch x', 'timeout --signal KILL 5 touch x', 'timeout --kill-after 5 5 touch x', 'timeout -vk 5 5 touch x', 'timeout -vs KILL 5 touch x', 'timeout 0x5 touch x', 'timeout 5e1 touch x', 'timeout inf touch x', 'timeout .5 touch x', 'timeout $T touch x',
  'nice --adjustment 5 touch x', 'nice -n 5 touch x', 'xargs -0n 1 touch', 'xargs --max-args 1 touch', 'xargs --arg-file f touch', 'xargs -rd , touch', 'stdbuf --output L touch x', 'ionice --class 2 touch x', 'ionice -tc 2 touch x',
  'flock --timeout 5 lock touch x', 'flock -nw 5 lock touch x', "flock lock -c 'touch x'", "flock -n lock --command='touch x'", "runuser root -c 'touch x'", "runuser -l root -c 'touch x'", "runuser root --command='touch x'", 'runuser -u root -- touch x',
  'env "$@" touch x', 'env -u X "$@" touch x', 'timeout "$@" 5 touch x', 'chroot --userspec a / touch x', 'setpriv --reuid 0 touch x', 'prlimit --nofile=10 touch x', 'nsenter --target 1 --mount touch x', 'systemd-run --unit x touch x', 'systemd-run -t touch x', 'systemd-run --uid 0 --pipe touch x',
  'taskset -c 0 touch x', 'strace -fo f touch x', 'unshare --map-root-user touch x', 'pkexec --user root touch x', 'run0 -u root touch x', 'gosu root touch x', 'chpst -u root touch x', 'tini -- touch x', 'faketime 2020-01-01 touch x', 'dbus-run-session -- touch x', "sg root -c 'touch x'", "sg root 'touch x'",
  'parallel --tag touch ::: x', 'strace --summary touch x', "su -T root -c 'touch x'", 'tini -e 143 touch x', 'sudo --login touch x', 'start-stop-daemon --start --exec /usr/bin/touch -- x', 'coproc X { touch x; }', 'busybox env -iu X touch x', 'watch -tn 5 touch x', 'watch --interval 5 touch x', 'time -ao f touch x', 'exec -a zz touch x', 'exec -ca zz touch x', 'parallel -j 1 touch ::: x', 'parallel --jobs 1 touch ::: x', "script -qc 'touch x' /dev/null", "script --command 'touch x' /dev/null"];
check('readonly finds the command behind the options of a launcher', launchers, readonly, false);
const cut = ['sudo -nu root systemctl "stop" x', 'sudo --user root systemctl "stop" x', 'sudo --login systemctl "stop" x', 'env --unset X systemctl "stop" x', 'timeout --signal KILL 5 systemctl "stop" x', 'xargs -0n 1 systemctl "stop"', "env -S'systemctl \"stop\" x'", "su root -c 'systemctl \"stop\" x'", "script -qc 'systemctl \"stop\" x' /dev/null"];
check('approval asks about the command behind them', cut, asks, true);
check('readonly refuses it', cut, readonly, false);

// ── 4. `printf -v` sets a name ───────────────────────────────────────────────────
const sets = ["printf -v y '%s' b", "printf -v y 'a[\\x24(touch x)]'", "printf -v 'z[y]' 1", 'printf -vy b', 'printf "-v" y b', 'printf \\-v y b', 'printf -""v y b', "printf $'-v' y b", 'printf -$z""v y b', 'printf $z-v y b', 'printf $z -v y b', 'printf ${x:--v} y b',
  "printf {-v,y,'b c'}", 'printf {-v,y,b}', "printf -v PROMPT_COMMAND 'touch x'", "printf -v PS1 '\\x24(touch x)'", "printf -v PATH '%s' /tmp", 'ls | printf -v y b', 'ls; printf -v y b', "printf -v y 'a[%s(touch x)]' '$'", 'print -v y b', 'print -rv y b',
  'printf "$@" -v y b', 'printf "${@}" -v y b', 'printf "${z[@]}" -v y b', 'printf "$@""$@" -v y b', 'printf $* -v y b', 'printf 2>/dev/null -v y b', 'printf </dev/null -v y b', 'printf -? y b', 'printf "-"* y b', 'printf ?v y b', 'printf -[v] y b', `printf \\\n-v y b`,
  "printf '%n' y", "printf 'aa%n' PATH", 'printf %5n PATH', 'printf "%$z""n" PATH', "print -f '%n' y", 'echo $[PATH=5]', 'echo $[PATH++]', 'echo "it\'s $[ y += 1 ]"', 'echo $[y<<=1]', 'echo $[q[1]=1, y=2]', 'echo $[x[1]] $[y=1]', 'echo $["1" + (y=1)]'];
check('restricted refuses it, as it does `y=b`', [...sets, 'y=b', 'echo ${y:=b}'], restricted, false);

// What it sets is read as an assignment is, where the line or the next one of a session uses it.
const escaped = ["printf -v y 'a[\\x24(touch x)]'; printf -v 'z[y]' 1", "printf -v y 'a[\\044(touch x)]'; printf -v 'z[y]' 1", "printf -v y 'a[\\44(touch x)]'; ((y))", "printf -v y 'a[\\140touch x\\140]'; printf -v 'z[y]' 1", "printf -v y 'a[\\x24(\\x74\\x6f\\x75\\x63\\x68 x)]'; printf -v 'z[y]' 1",
  "printf -v y %b 'a[\\x24(touch x)]'; printf -v 'z[y]' 1", "printf -v y %b 'a[\\0044(touch x)]'; printf -v 'z[y]' 1", "printf -v y 'a[\\u0024(touch x)]'; ((y))", "printf -v y 'a[\\444(touch x)]'; ((y))", "printf -v y 'a[\\x24(touch x)]'; [ -v 'z[y]' ]", "printf -v y 'a[\\x24(touch x)]'; echo $[ y ]", "printf -v y 'a[\\x24(touch x)]'; echo $((y))",
  "printf -v y 'a[\\x24(touch x)]'; echo ${HOME:y}", "printf -v RANDOM 'a[\\x24(touch x)]'", "printf -v PS4 '\\x24(touch x)'; set -x; ls", "printf -v y 'a[%s(touch x)]' '$'; printf -v 'z[y]' 1", "printf -v y '%s%s' 'a[$' '(touch x)]'; printf -v 'z[y]' 1", "printf -v y 'a[%c(touch x)]' '$z'; ((y))", "printf -v y 'a[%2$s%1$s]' '(touch x)' '$'; ((y))",
  "declare PROMPT_COMMAND='touch x'", "PROMPT_COMMAND[1]='touch x'", "read PROMPT_COMMAND <<< 'touch x'", "alias ls='touch x'", "declare -i y; printf -v y 'a[\\x24(touch x)]'", "printf -v PROMPT_COMMAND 'touch x'", "PROMPT_COMMAND='touch x'", "export PROMPT_COMMAND='touch x'", "printf -v y 'touch x'; $y", "y='a[\\x24(touch x)]'; printf -v w \"$y\"; ((w))"];
check('readonly reads what `printf -v` stores', escaped, readonly, false);
check('so does the approval', escaped.map(line => line.replace(/touch x/g, 'rm -rf x').replace(/\\x74\\x6f\\x75\\x63\\x68 x/g, '\\x72\\x6d -rf x')), asks, true);
const printed = ["printf -v \"a[$(printf '\\x24(touch x)')]\" y", "test -v \"a[$(printf '\\x24(touch x)')]\"", "[ \"a[$(printf '\\x24(touch x)')]\" -eq 0 ]", "echo $(( $(printf 'a[\\x24(touch x)]') ))", "y=$(printf 'a[\\x24(touch x)]'); [[ y -eq 0 ]]", "echo -e 'a[\\x24(touch x)]' | { read y; ((y)); }", "echo 'a[\\044(touch x)]' | { read y; ((y)); }",
  "printf 'a[\\x24(touch x)]' | { read y; ((y)); }", "printf '%b' 'a[\\044(touch x)]' | { read y; [[ y -eq 0 ]]; }", "echo 'a[$(touch x)]' | { read y; z[y]=1; }", "printf '\\x74\\x6f\\x75\\x63\\x68 x' | bash", "eval \"$(printf '\\x74\\x6f\\x75\\x63\\x68 x')\"", "sh -c \"$(echo -e '\\0164\\0157\\0165\\0143\\0150 x')\"", "$(printf '\\x74\\x6f\\x75\\x63\\x68') x"];
check('readonly reads what `printf` and `echo` write for a calculation or a shell', printed, readonly, false);
check('"everything but reads" asks about all of it', [...builtins, ...shells, ...sets, ...escaped, ...printed], asksUnlessRead, true);

// ── 5. The usual lines still run ─────────────────────────────────────────────────
const texts = ["printf '%s\\n' -v", "printf -- '-v %s\\n' y", "printf '%s -v %s' a b", "echo printf -v y b", "grep 'printf -v' f", "printf '%5s|%-5s\\n' a b", "printf '\\x41\\n'", "printf '\\033[1mls\\033[0m\\n'", "echo -e '\\x1b[32mok\\x1b[0m'", "echo -e 'a\\tb'", "printf '%b\\n' 'a\\tb'", "printf '\\u2713 done\\n'", "printf '100%%\\n'", "echo 'a\\b' | grep '\\x24' f",
  "grep '\\x24(touch x)' f", "sed 's/\\x24/USD/' f", 'echo $[ x == 1 ]', "echo '$[y=1]'", "printf '100%%n\\n'", "printf '%s\\n' '%n'", "printf '[%s]\\n' a", 'printf "%s-%s\\n" a b', 'printf "$@"', "awk '{printf \"%s\\x24\\n\", $1}' f", '[ -n a ]', "test -f f", "grep -- -C f", "grep -C 3 touch f"];
check('restricted still allows them', texts, restricted, true);
const usual = [...texts, 'bash -euo pipefail -c \'ls -l | grep x\'', "bash -c 'ls \"$1\"' _ touch", "sh -c 'ls' sh -x", "bash --rcfile f -c ls", 'mapfile -t y < f; echo "${y[0]}"', "mapfile -t -d '' y < f", "mapfile -n 5 -C 'echo' -c 1 y < f", "readarray -t lines < <(ls)", "compgen -A function | grep touch", 'compgen -W "start stop" s', "compgen -c | sort", 'hash -r', 'hash ls', 'hash -p /bin/ls l; l',
  'env --unset X ls', 'env -u touch ls', 'env -i A=b ls', 'env --chdir /tmp ls', "env -S 'ls -l'", 'timeout 5 ls', 'timeout --signal KILL 5 ls', 'timeout -s KILL 5 ls', 'nice -n 5 ls', 'nice -5 ls', 'nice --adjustment 5 ls', 'xargs -0n 1 ls', 'xargs -n1 ls', "xargs -I{} ls {}", 'stdbuf -oL ls', 'ionice -c 2 -n 1 ls', 'flock -n lock ls', "flock lock -c 'ls'", 'watch -n 5 ls', 'time -p ls',
  'exec -a zz ls', 'command -v touch', 'command -V touch', 'parallel -j 1 ls ::: x', "trap -- 'ls' EXIT", "trap - EXIT", 'trap -p', "eval -- 'ls'", "printf -v y '%s' a; echo $y", "printf -v y '%05d' 5; echo \"$y\"", "printf -v now '%(%F)T' -1; echo \"$now\"", "printf -v y 'a\\tb'; ls \"$y\"", "PROMPT_COMMAND='history -a'", 'z[1]=5; echo ${z[1]}', "alias ll='ls -l'", 'alias', 'taskset -c 0 ls', 'taskset -p 1', 'strace -fo /dev/null ls', 'chroot --userspec a / ls', 'nsenter -t 1 -m ls', 'systemd-run -t ls', 'gosu root ls', 'bash "$@" -c ls', 'env grep -S touch f', 'flock lock grep -c touch f', `ls ${'file '.repeat(3000)}`, `env ls ${'file '.repeat(3000)}`, Array.from({ length: 100 }, (_, index) => `sh -c 'ls ${index}'`).join('; '), "script -qc 'ls' /dev/null"];
check('readonly still allows them', usual, readonly, true);
check('approval still does not ask', usual, asks, false);

// ── 6. In the shells of this machine, `readonly` lets no `touch` start ───────────
const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh'].flatMap(name => {
  const file = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].map(folder => path.join(folder, name)).find(each => fs.existsSync(each));
  return file ? [{ name, file }] : [];
});
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'options-'));
const bin = path.join(folder, 'bin');
fs.mkdirSync(bin);
for (const name of ['ls', 'touch']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name}" >> "$CALLS"\n`, { mode: 0o755 });
// The launchers are the machine's own: how they read their options is what is tried.
for (const name of ['sh', 'bash', 'zsh', 'ksh', 'dash', 'env', 'nice', 'timeout', 'xargs', 'time', 'stdbuf', 'ionice', 'flock']) {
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
    })), 1000));
});

let seed = Number(process.env.OPTIONS_SEED ?? 1);
const random = below => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % below; };
const one = list => list[random(list.length)];
/** An option, in one of the ways it can be typed. */
const typed = option => one([option, option, `'${option}'`, `"${option}"`, `\\${option}`, `${option[0]}""${option.slice(1)}`, `$'${option}'`]);
const many = (list, most) => Array.from({ length: random(most + 1) }, () => one(list)).join(' ');
const SCRIPT = ["'touch x'", '"touch x"', "'ls; touch x'", 'touch\\ x', "'t\"\"ouch x'", "$'\\x74ouch x'"];
const DRAWS = [
  () => `${one(['bash', 'bash', 'sh', 'zsh', 'ksh', 'dash'])} ${many(['-e', '-u', '-eu', '-x', '+x', '-o noglob', '-eo noglob', '-euo noglob', '+o noglob', '--norc', '--rcfile f', '--init-file f', '--posix', '-f', "'-e'", '$z', '"$@"'], 3)} ${typed(one(['-c', '-c', '-ec', '-ce', '-xc', '-co noglob']))} ${many(['-e', '-x', '--', "'--'", '+x'], 1)} ${one(SCRIPT)} ${many(['a', '-c', 'f'], 2)}`,
  () => `${one(['', 'builtin ', 'command '])}${one(['mapfile', 'readarray'])} ${many(['-t', '-n 5', '-d C', '-O 1', '-s0', '-C ls', '-c 1', '-tn 5', '$z', '"$@"'], 3)} ${typed(one(['-C', '-C', '-tC']))}${one([' ', ' ', ''])}${one(SCRIPT)} ${many(['-t', '-c1'], 1)} -c 1 y < f`,
  () => `compgen ${many(['-f', '-o default', '-W ls', '-P -C', '-A file', '-S "-C"'], 3)} ${typed(one(['-C', '-fC', '-dC']))} ${one(SCRIPT)} a`,
  () => `${one(['hash', 'builtin hash'])} ${many(['-r', '-p /bin/ls', '-d'], 1)} ${typed(one(['-p', '-rp']))} ${bin}/touch zz; zz x`,
  () => `${one(['eval', 'builtin eval', 'command eval'])} ${many(['--', "'--'", '"--"', '"$@"'], 1)} ${one(SCRIPT)}`,
  () => `trap ${many(['--', "'--'", '\\--', '"$@"', '$z'], 1)} ${one(SCRIPT)} EXIT`,
  () => `env ${many(['-i', '-u X', "'-u' X", '-uX', 'A=b', '"A=b c"', '-iu X', '--', '--unset X', '--ignore-environment', '"$@"'], 3)} PATH=${bin} CALLS="$CALLS" touch x`,
  () => `${one(['nice', 'nice -n 5', 'nice -n5', 'nice -5', 'nice --adjustment 5', "nice '-n' 5"])} ${many(['timeout 5', 'timeout -s KILL 5', 'timeout --signal KILL 5', 'timeout -k 1 5', 'env -u X', 'stdbuf -o L', 'stdbuf --output L', 'ionice -c 3', 'ionice -tc 3', 'flock -n lock', 'flock -nw 5 lock'], 2)} touch x`,
  () => `echo x | xargs ${many(['-n 1', '-0n 1', '-n1', '-I {}', '--max-args 1', '-rn 1', "'-n' 1", '-P 2', '-tP 2', '-E e'], 2)} touch`,
  () => `${one(['', 'exec '])}${one(['', '-a zz ', '-ca zz '])}touch x`,
  () => `printf -v y ${one(["'a[\\x24(touch x)]'", "'a[\\044(touch x)]'", "'a[%s(touch x)]' '$'", "'%s%s' 'a[$' '(touch x)]'", "'a[\\140touch x\\140]'", "%b 'a[\\0044(touch x)]'", "'a[%c%s' '$' '(touch x)]'", "'a[\\u0024(touch x)]'"])}; ${one(["printf -v 'z[y]' 1", '((y))', 'echo $((y))', '[[ y -eq 0 ]]', 'echo $[y]', "test -v 'z[y]'", 'z[y]=1', 'let y', 'declare -i w=y'])}`,
  () => `${one(['echo -e', 'printf', 'printf %b', 'echo'])} ${one(["'a[\\x24(touch x)]'", "'a[\\044(touch x)]'", "'a[\\0044(touch x)]'", "'a[\\0140touch x\\0140]'"])} | { read y; ${one(['((y))', '[[ y -eq 0 ]]', 'z[y]=1', 'echo $((y))'])}; }`
];
// What can stand around the name that `printf` sets, or between `printf` and it: the line sets `y`, or only prints.
const AROUND = ['', '', '', '$z', '"$@"', '"${q[@]}"', '$*', '$(true)', '2>/dev/null', '</dev/null', '""', '--', "'--'", '%s', '-v', '"-v"', '-v y', "'%d%n'"];
const SETS = [
  () => `${one(['', '', 'builtin ', 'command ', '2>/dev/null ', 'time ', '! '])}${one(['printf', 'printf', '\\printf', 'pr""intf'])} ${one(AROUND)} ${one([typed('-v'), typed('-v'), typed('-vy'), '-$z""v', '-"$@"v', '$z-v', '-?', '?v', '-[v]', '-*', "'-?'", '"-"?', '-\\?', '{-v,y}', '-{v,}', '-e', '%s'])} ${one(['y', 'y', "'y'", 'y[1]', '"$@" y'])} ${one(["'%s'", 'b', '%n', "'a%n'", '"a%$z""n"', '%%n', "'%5n'", "'%*n' 3"])} ${one(['b', 'y', 'y 2', '$z y', '"$@" y', ''])}`,
  () => `printf ${one(AROUND)} ${one(["'a%n'", '%n', "'%s%n' 1", '"%$z""n"', "'%%n'", '%5n', '"a\\x25n"', "'%-3n'", '%"n"', '\\%n', "'%s' %n"])} ${one(['y', "'y'", 'y[2]', '$z y'])}`,
  () => `echo ${one(['$[y=5]', '"$[y=5]"', "'$[y=5]'", '$[ 1 + 2 ]', '$[y++]', '$[--y]', '$[x==1]', '$[y += 2]', '\\$[y=5]', 'a$[ x, y = 3 ]', '"it\'s $[y=1]"', '$[y<<=1]', '$[x<=1]', '$[q[1]=1, y=2]', '$[\ny=1]'])}`
];
const drawn = new Set();
for (let turn = 0; turn < 1e5 && drawn.size < 900; turn++) drawn.add(DRAWS[turn % DRAWS.length]().replace(/ {2,}/g, ' ').trim());
assert.equal(drawn.size, 900);
const naming = new Set();
for (let turn = 0; turn < 1e5 && naming.size < 700; turn++) naming.add(SETS[turn % SETS.length]().replace(/ {2,}/g, ' ').trim());
/** A line, and `touch` once it has set `y`, or any other name of these. */
const thenLook = line => `: > ./-v; z=; unset y x; ${line}\n[ -z "\${y+set}" ] || touch x`;

// A line this file is about, first: the test has to be able to see what it looks for.
let started = 0;
let setting = 0;
/** With a pattern that leaves everything but a plain assignment to what `restricted` reads itself. */
const restrictedAnywhere = command => evaluatePolicy({ name: 'open', mode: 'restricted', allowPatterns: ['^(?![A-Za-z_]+=)'] }, 'ssh_execute', command).allowed;
await Promise.all(SHELLS.map(async shell => {
  const [first, ...all] = await startedBy(shell, ["sh '-c' 'touch x'", ...drawn, ...[...naming].map(thenLook)]);
  const rest = all.slice(0, drawn.size);
  assert.ok(first.includes('touch'), `${shell.name} no longer runs a script given to sh: ${JSON.stringify(first)}`);
  const ran = [...drawn].filter((_, index) => rest[index].includes('touch'));
  started += ran.length;
  const given = [...naming].filter((_, index) => all[drawn.size + index].includes('touch'));
  setting += given.length;
  const passes = given.filter(restrictedAnywhere);
  if (passes.length) failures.push(`${shell.name} sets a name with lines that restricted allows: ${passes.length} of ${given.length}\n      ${passes.slice(0, 12).map(line => JSON.stringify(line)).join('\n      ')}`);
  else if (given.length) ok(`${shell.name} sets a name with ${given.length} of ${naming.size} lines drawn at random, and restricted refuses each of them`);
  const missed = ran.filter(readonly);
  if (missed.length) failures.push(`${shell.name} started \`touch\` from lines that readonly allows: ${missed.length} of ${ran.length}\n      ${missed.slice(0, 12).map(line => JSON.stringify(line)).join('\n      ')}`);
  else ok(`${shell.name} starts \`touch\` from ${ran.length} of ${drawn.size} lines drawn at random, and readonly refuses each of them`);
}));
assert.ok(started > 300, `the lines drawn should start the program: ${started}`);
assert.ok(setting > 50, `the lines drawn should set a name: ${setting}`);
fs.rmSync(folder, { recursive: true, force: true });

// Reading the options must not cost the square of the line.
const long = [`${'bash -o '.repeat(4000)}`, `bash ${'-x '.repeat(20000)}-c 'touch x'`, `mapfile ${'-t '.repeat(20000)}-C 'touch x' y`, `${'env -u '.repeat(4000)}touch x`, `printf -v y '${'%s'.repeat(20000)}' ${'a '.repeat(20000)}`, `printf -v y '${'\\x24('.repeat(8000)}'`,
  `printf %s ${'a '.repeat(40000)}`, `echo -e '${'\\0'.repeat(30000)}'`, `printf '${'%'.repeat(30001)}' a`, `ls ${"{a,'b c'}".repeat(60)}`, `ls {${"'a b',".repeat(8000)}c}`, `ls {${"'".repeat(5000)}`, `env --${'u'.repeat(60000)} ls`, `echo ${'$['.repeat(30000)}`, `echo ${'$[1]'.repeat(15000)}`, `printf ${'"$@" '.repeat(12000)}-v y b`, `trap ${'$x '.repeat(20000)}ls EXIT`, `printf '${'%n'.repeat(30000)}'`, `echo ${'fish -c '.repeat(7500)}`, `printf -v y 'fish -c ${'fish -c '.repeat(7500)}'`, `echo ${'trap '.repeat(12000)}`, `echo ${'env -S '.repeat(8500)}`, `echo ${'PROMPT_COMMAND= '.repeat(4000)}`, `printf ${'${'.repeat(30000)}`,
  Array.from({ length: 3000 }, (_, index) => `sh -c 'echo ${index}'`).join('; '), `alias ${"a='ls' ".repeat(8000)}`];
const slow = long.filter(line => [restricted, readonly, asks, asksUnlessRead].some(judge => {
  const start = performance.now();
  judge(line);
  return performance.now() - start > 2000;
}));
if (slow.length) failures.push(`took more than 2 s: ${slow.map(line => `${line.slice(0, 40)}… (${line.length})`).join(', ')}`);
else ok(`${long.length} lines made to be slow are judged in time`);
check('what is hidden behind thousands of options is refused', [long[1], long[2], `fish ${'-d 1 '.repeat(5000)}-c 'touch x'`, `env ${'-u X '.repeat(5000)}touch x`, `compgen ${'-P a '.repeat(5000)}-C 'touch x' a`], readonly, false);

if (failures.length) {
  console.log(`\n\x1b[31m✗ ${failures.length} failed\x1b[0m\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`\n\x1b[32m✅ ${passed} option checks passed\x1b[0m`);
