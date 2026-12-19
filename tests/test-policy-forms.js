// A command is judged by what the shell runs, in nine more spellings
// (GHSA-fvqx-3723-q9wg).
//
// After 4.4.10 each of these still ran on a server where the same command, spelled
// plainly, is refused or asked about: a redirection with `|`, a redirection cut by a
// backslash and a newline, an assignment with a blank in front of the command, a
// launcher called by its path or followed by `--`, `docker container stop`, a
// parameter the line itself sets (`v=clean; git $v -fd`, `for`, `set --`, `read`),
// `rm --recursive --force`, and a quoted name inside the script of `sh -c`.
//
// Every line is run in a real shell first, with `git`, `docker` and `rm` replaced by
// programs that only write down how they were called: a line is only worth refusing if
// the shell does what the reader fears.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePolicy } from '../src/policy.js';
import { needsApproval } from '../src/approval.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

const readonlyServer = { name: 'fixture', mode: 'readonly' };
const readonly = command => evaluatePolicy(readonlyServer, 'ssh_execute', command).allowed;
const restrictedServer = { name: 'fixture', mode: 'restricted', allowPatterns: ['.*'], denyPatterns: ['^git\\s+clean', '^rm\\s'] };
const restricted = command => evaluatePolicy(restrictedServer, 'ssh_execute', command).allowed;
const asks = command => needsApproval({ name: 'fixture', approval: 'destructive' }, 'ssh_execute', command);


const failures = [];
/** Every line is judged before anything is reported, so one run lists all that are wrong. */
function check(label, lines, judge, want) {
  const wrong = lines.filter(line => judge(line) !== want);
  if (wrong.length) {
    failures.push(`${label}: ${wrong.length} of ${lines.length} lines judged the other way\n      ${wrong.map(line => JSON.stringify(line)).join('\n      ')}`);
    console.log(`\x1b[31m✗\x1b[0m ${label} (${wrong.length} of ${lines.length} wrong)`);
    return;
  }
  ok(`${label} (${lines.length} lines)`);
}

/** A backslash that ends a line: the shell removes both before reading on. */
const N = '\\\n';

// ── 1. The shell does what each line says ────────────────────────────────────────
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-forms-mcp-ssh-manager-'));
const stubs = path.join(box, 'bin');
const work = path.join(box, 'work');
const calls = path.join(box, 'calls.log');
fs.mkdirSync(stubs);
fs.mkdirSync(work);
for (const name of ['git', 'docker', 'rm']) {
  fs.writeFileSync(path.join(stubs, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n`, { mode: 0o755 });
}
/** Runs a line with /bin/sh and returns what the stand-ins were called with, one call a line. */
function shellRuns(line) {
  fs.rmSync(calls, { force: true });
  fs.rmSync(path.join(work, 'out.txt'), { force: true });
  spawnSync('/bin/sh', ['-c', line], { cwd: work, env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: box }, stdio: 'ignore' });
  return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
}

const proofs = [
  ['git clean after a redirection cut by a backslash', `git 2>${N} /dev/null clean -fd`, 'git clean -fd'],
  ['git clean after an assignment with a blank', 'x="a b" git clean "-fd"', 'git clean -fd'],
  ['git reset with a word read from input', 'echo reset | { read v; git $v --hard; }', 'git reset --hard'],
  ['rm behind env, its path and --', '/usr/bin/env -- "rm" -rf target', 'rm -rf target'],
  ['docker container stop', 'docker container stop nginx', 'docker container stop nginx'],
  ['git clean through set -- after then', 'if true; then set -- clean; fi; git $1 -fd', 'git clean -fd'],
  ['git clean through an assignment', 'v=clean; git $v -fd', 'git clean -fd'],
  ['git clean through a for loop', 'for v in clean; do git $v -fd; done', 'git clean -fd'],
  ['rm with long options', 'rm --recursive --force target', 'rm --recursive --force target'],
  ['rm with a quoted name inside sh -c', `sh -c 'r""m -rf target'`, 'rm -rf target']
];
for (const [label, line, expected] of proofs) {
  assert.deepEqual(shellRuns(line), [expected], `the shell should run ${expected} for: ${JSON.stringify(line)}`);
  ok(`the shell runs it: ${label}`);
}
shellRuns('echo x >|out.txt');
assert.equal(fs.readFileSync(path.join(work, 'out.txt'), 'utf8'), 'x\n');
ok('the shell runs it: a file written through >|');
fs.rmSync(box, { recursive: true, force: true });

// ── 2. readonly refuses them ─────────────────────────────────────────────────────
const refusedByReadonly = {
  'a redirection written with | or &': [
    'echo x >|/srv/data/out', 'echo x >| /srv/data/out', 'echo x >|"/srv/data/out"', 'echo x 2>|/srv/data/err',
    'echo x >&/srv/data/out', 'echo x >& /srv/data/out', 'cat f >|/etc/cron.d/x'
  ],
  'a redirection cut by a backslash and a newline': [
    `git 2>${N} /dev/null clean -fd`, `git 2>${N}/dev/null clean -fd`, `git >${N} /dev/null clean -fd`,
    `git reset 2>${N} /dev/null --hard`, `systemctl 2>${N} /dev/null stop nginx`
  ],
  'an assignment with a blank in front of the command': [
    'x="a b" git clean "-fd"', "x='a b' git clean '-fd'", 'x="a b" y=1 git "clean" -fd', 'x="a b" git reset "--hard"',
    'x="a b" systemctl "stop" nginx'
  ],
  'a parameter filled from input, standing as the command or the verb': [
    'echo reset | { read v; git $v --hard; }', 'echo reset | while read v; do git $v --hard; done',
    'read v < f; git $v --hard', 'v=$(cat f); git $v --hard', 'for v in $(cat f); do git $v --hard; done',
    'cat f | while read c; do $c; done', 'read c; nice $c', 'read c; env "$c"', 'getopts a v; git "$v" --hard',
    'read v; docker $v x', 'read v; systemctl ${v} nginx', 'read -p "which: " v; git $v --hard',
    'f() { git $1 --hard; }; f reset', 'f() { git "$1" --hard; }; f reset', 'function f { git $1 --hard; }; f reset',
    'f () { docker $1 x; }; f stop', 'read v; sh -c "$v"', 'x=$(cat f); eval $x', 'read v; bash -lc $v', 'read v; sh -c "echo $v"'
  ],
  'a launcher called by its path, followed by --, options or a quoted name': [
    '/usr/bin/env -- "rm" -rf target', 'env -i "rm" -rf t', 'env -u X "rm" -rf t', 'env FOO=1 "rm" x',
    '/usr/bin/nice -n 5 "rm" x', '/usr/sbin/runuser -u nobody -- "rm" x', 'timeout 5 "rm" x', 'timeout -s KILL 5 "rm" x',
    'nohup "rm" x', 'xargs -I {} "rm" {}', '/usr/bin/xargs "rm"', 'find . -exec "rm" {} \\;', 'env -S "rm -rf x"',
    'env nice "rm" x', 'sudo -u root -- "rm" x', 'stdbuf -o0 "rm" x', 'env -- \'rm\' x',
    `cat <<E\n'\nE\n/usr/bin/env -- "rm" x`
  ],
  'a docker command through a management group, a compose command or a global option': [
    'docker container stop nginx', 'docker container rm x', 'docker container kill x', 'docker container restart x',
    'docker container prune -f', 'docker image rm x', 'docker image prune', 'docker volume rm v', 'docker volume prune',
    'docker network rm n', 'docker network prune', 'docker compose down', 'docker compose stop', 'docker compose rm',
    'docker-compose down', 'docker -H tcp://h stop x', 'docker --context prod rm x', '/usr/bin/docker container stop x',
    'docker service rm s', 'docker stack rm s', 'docker swarm leave', 'docker --host=tcp://h container stop x'
  ],
  'a package, service or git command written with options in front of its verb': [
    'apt-get -y install x', 'apt -y remove x', 'yum -y install x', 'dnf -y remove x', 'pip --quiet install x',
    'npm --global install x', 'systemctl --user stop x', 'systemctl -H host restart x', 'git -C /srv/app reset --hard',
    'git -c a=b clean -fd', 'git --no-pager reset --hard', 'git -C /srv push --force', 'git clean -df', 'git clean -xfd',
    'git clean --force', 'git clean -d -f', 'git push -f origin main', 'git push origin main -f'
  ],
  'a parameter the line sets to a plain word': [
    'v=reset; git $v --hard', 'for v in a reset; do git $v --hard; done', 'set -- reset; git $1 --hard',
    'x=--hard; git reset $x', 'set -- reset --hard; git "$@"', 'set -- reset --hard; git $*', 'v=rm; $v -rf x',
    'v=reset; git "${v}" --hard', 'if true; then set -- reset; fi; git $1 --hard', 'x=m; r${x} -rf t',
    'v=docker; w=stop; $v container $w x', 'x=a; set -- reset; git $1 --hard; echo $x'
  ],
  'the script of sh -c': [
    `sh -c 'r""m -rf target'`, `bash -c "r''m -rf t"`, `sh -lc 'r""m -rf t'`, '/bin/sh -c \'git "clean" -fd\'',
    `sudo sh -c 'r""m x'`, `env sh -c 'r""m x'`, `nohup sh -c 'r""m x'`, `sh -c "sh -c 'r\\"\\"m -rf t'"`,
    `sh -c 'v=reset; git $v --hard'`, `eval 'r""m -rf t'`
  ]
};
for (const [family, lines] of Object.entries(refusedByReadonly)) check(`readonly refuses ${family}`, lines, readonly, false);

// ── 3. restricted, with a broad allowlist and a deny list, refuses them too ──────
const refusedByRestricted = [
  `git 2>${N} /dev/null clean -fd`, 'x="a b" git clean "-fd"', 'x="a b" git clean -fd', 'if true; then set -- clean; fi; git $1 -fd',
  'set -- clean; git $1 -fd', 'v=clean; git $v -fd', 'v=clean; git "$v" -fd', 'for v in clean; do git $v -fd; done',
  'set -- clean -fd; git "$@"', 'x=-fd; v=clean; git $v $x', `sh -c 'r""m x'`, `sh -c 'git "clean" -fd'`, 'echo x >|out.txt',
  'read v; git $v --hard; git clean -fd'
];
check('restricted refuses, against a broad allowlist', refusedByRestricted, restricted, false);

// ── 4. approval asks about them ──────────────────────────────────────────────────
const askedAbout = [
  'rm --recursive --force target', 'rm --force x', 'rm --recursive x', 'rm --rec x', 'rm x --force', 'rm --no-preserve-root -r /',
  'rm -v --recursive x', 'rm --recursive=yes x',
  `sh -c 'r""m -rf target'`, `bash -c "r''m -rf t"`, `sh -lc 'r""m -rf t'`, '/bin/sh -c \'r""m -rf t\'', `sudo sh -c 'r""m -rf x'`,
  `sh -c 'trun""cate table v'`, 'v=rm; $v -rf x', 'v=-rf; rm $v x', 'for v in rm; do $v -rf x; done',
  '/usr/bin/env -- "rm" -rf target', `x="a b" rm "-rf" y`
];
check('approval asks about', askedAbout, asks, true);

// ── 5. What is allowed stays allowed ─────────────────────────────────────────────
const stillAllowed = [
  // redirections
  'echo x >|/dev/null', 'echo x >|/tmp/out', 'echo x >&2', 'echo x 2>&1', 'echo x >& /dev/null', 'ls 2>${N}/dev/null'.replace('${N}', N),
  `git status 2>${N} /dev/null`, 'echo x > /tmp/out.txt', 'echo x >| /tmp/out.txt',
  // git
  'git status', 'git log -n 5 --oneline', 'git -C /srv/app log', 'git diff --stat', 'git -c a=b log', 'git clean -n',
  'git push --dry-run', 'git log --follow-tags', 'x="a b" git status', 'git log --grep "reset --hard"',
  // docker
  'docker ps', 'docker ps -a', 'docker logs --tail 50 web', 'docker container ls', 'docker container inspect x',
  'docker container logs x', 'docker image ls', 'docker images', 'docker volume ls', 'docker network ls',
  'docker network inspect n', 'docker compose ps', 'docker compose logs web', 'docker-compose ps', 'docker stats --no-stream',
  'docker inspect x', 'docker -H tcp://h ps', 'docker --context prod ps -a',
  // packages and services
  'systemctl status nginx', 'systemctl --user status x', 'systemctl is-active x', 'apt list --installed', 'apt-cache policy x',
  'yum list installed', 'pip list', 'pip --version', 'npm ls', 'npm --global ls', 'service nginx status',
  // launchers
  'env FOO=1 ls', 'env -i ls', '/usr/bin/env grep "kill" f', 'find . | xargs grep "kill" f', 'timeout 5 grep "rm" f',
  'xargs -I {} grep "reset --hard" {}', 'nice -n 5 ls', 'find . -name "rm" -exec ls {} \\;',
  // parameters
  'v=log; git $v -n 5', 'for v in status log; do git $v; done', 'x=hello; echo $x', 'set -- a b; echo $1', 'dir=/var/log; ls $dir',
  'for s in nginx mysql; do systemctl status $s; done', 'f() { echo "$1"; }; f hi', 'f() { ls "$1"; }; f /var', 'cat services | while read s; do systemctl status $s; done',
  'for f in /var/log/*.log; do wc -l $f; done', 'while read l; do echo "$l"; done < file', 'read v; echo $v',
  'dir=$(pwd); ls $dir', 'x=a; y=b; echo $x $y', 'set -- clean; echo $1', 'v=reset; echo git $v', 'v=status; docker $v',
  // sh -c
  `sh -c 'echo hi'`, `bash -c 'ls -l /var'`, `sh -c 'grep "kill" f'`, 'x=1; sh -c "echo $x"', `sh -c 'x=1; echo $x'`, `sh -c 'for f in a b; do echo $f; done'`
];
check('readonly still allows', stillAllowed, readonly, true);

const notAsked = [
  'rm x', 'rm --verbose x', 'rm --interactive x', 'rm -i x', 'rm --preserve-root x', 'ls --recursive', 'rmdir x',
  `sh -c 'echo hi'`, 'v=a; echo $v', 'grep -r --force x f'
];
check('approval still lets ordinary lines through', notAsked, asks, false);

const restrictedAllowed = [
  'git status', 'git log -n 5', 'x=hello; echo $x', 'v=log; git $v -n 5', 'for v in status log; do git $v; done',
  `sh -c 'echo hi'`, 'echo x >&2', 'git -C /srv log'
];
check('restricted still allows', restrictedAllowed, restricted, true);

// ── 6. A long line is read in time ───────────────────────────────────────────────
const longLines = {
  'docker, repeated': 'docker -H x '.repeat(3000) + 'ps',
  'git, repeated': 'git -c a=b '.repeat(3000) + 'log',
  'rm, repeated': 'rm a '.repeat(5000) + 'b',
  'assignments, repeated': 'v=a; '.repeat(3000) + 'echo $v',
  'for loops, repeated': 'for v in a b c; do echo $v; done; '.repeat(500),
  'sh -c, nested': "sh -c 'echo hi'",
  'set --, repeated': 'set -- a b c; '.repeat(2000) + 'echo $1'
};
for (const [label, line] of Object.entries(longLines)) {
  const started = Date.now();
  readonly(line);
  asks(line);
  restricted(line);
  const took = Date.now() - started;
  assert.ok(took < 3000, `${label}: ${took} ms`);
}
ok('a long line is read in time');

// A launcher is followed for a bounded number of words, so that thousands of option-like words are read once and
// not once for each launcher among them (a line of 60 kB took 3 s a check in 4.4.13). A line that goes past the
// limit is refused rather than taken for one without a command, and a command behind many options is still found.
const manyOptions = `echo ${'-exec '.repeat(20000)}`;
const startedOptions = Date.now();
assert.equal(readonly(manyOptions), false);
assert.equal(restricted(manyOptions), false);
assert.equal(asks(manyOptions), true);
assert.ok(Date.now() - startedOptions < 3000, `a line of 20000 launchers took ${Date.now() - startedOptions} ms`);
const behindOptions = `env ${'-i '.repeat(100)}rm -rf target`;
assert.equal(readonly(behindOptions), false);
assert.equal(asks(behindOptions), true);
ok('a launcher followed by thousands of options is read in time and refused; a command behind a hundred is still found');

if (failures.length) {
  console.log(`\n${failures.length} checks failed:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log(`\n${passed} checks passed`);
