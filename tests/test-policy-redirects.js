// `readonly` reads where a redirection writes, not how it is spelled.
//
// The built-in list of `readonly` refused a redirection to an absolute path outside /tmp and
// nothing else, as a pattern on the text. A target written `~/.ssh/authorized_keys`,
// `/tmp/../etc/cron.d/x` or `note` (the folder the shell is in) was not an absolute path outside
// /tmp as typed, and every one of them wrote a file the account can write. `restricted` already
// refused all of them, because it reads the targets the parser finds.
//
// Every line that writes is run in a real shell first, in a folder of its own: a line is only worth
// refusing if the shell does what the reader fears.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePolicy } from '../src/policy.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

const readonlyServer = { name: 'fixture', mode: 'readonly' };
const readonlyVerdict = command => evaluatePolicy(readonlyServer, 'ssh_execute', command);
const readonly = command => readonlyVerdict(command).allowed;
const restrictedServer = { name: 'fixture', mode: 'restricted', allowPatterns: ['.*'], denyPatterns: [] };
const restricted = command => evaluatePolicy(restrictedServer, 'ssh_execute', command).allowed;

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

// ── 1. The shell writes the file ─────────────────────────────────────────────────
// `/tmp` itself, because the reader tells it apart from the rest by that name: a folder below it holds the "outside".
const box = fs.mkdtempSync('/tmp/ssm-redirects-mcp-ssh-manager-');
const home = path.join(box, 'home');
const work = path.join(box, 'work');
fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
fs.mkdirSync(path.join(work, 'inside'), { recursive: true });

/** Runs a line with /bin/sh in `work`, with `home` as the home folder, and lists the files that now exist. */
function filesAfter(line) {
  for (const folder of [home, work]) {
    for (const entry of fs.readdirSync(folder)) if (entry !== '.ssh' && entry !== 'inside') fs.rmSync(path.join(folder, entry), { force: true });
  }
  fs.rmSync(path.join(home, '.ssh', 'authorized_keys'), { force: true });
  spawnSync('/bin/sh', ['-c', line], { cwd: work, env: { PATH: '/usr/bin:/bin', HOME: home }, stdio: 'ignore' });
  const found = [];
  const walk = (folder, prefix) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(folder, entry.name), `${prefix}${entry.name}/`);
      else found.push(`${prefix}${entry.name}`);
    }
  };
  walk(home, 'home/');
  walk(work, 'work/');
  return found.sort();
}

const proofs = [
  ['a key appended under ~', 'echo ssh-ed25519 AAAA lab >> ~/.ssh/authorized_keys', 'home/.ssh/authorized_keys'],
  ['> glued to ~', 'echo x >~/tilde.txt', 'home/tilde.txt'],
  ['a descriptor number and ~', 'echo x 1>~/one.txt', 'home/one.txt'],
  ['stderr appended under ~', 'echo x 2>>~/two.txt', 'home/two.txt'],
  ['>| under ~', 'echo x >|~/clobber.txt', 'home/clobber.txt'],
  ['<> under ~', 'echo x <> ~/readwrite.txt', 'home/readwrite.txt'],
  ['exec with a descriptor under ~', 'exec 3> ~/fd3.txt', 'home/fd3.txt'],
  ['a relative name', 'echo x > note.txt', 'work/note.txt'],
  ['a relative name with ./', 'echo x > ./dot.txt', 'work/dot.txt'],
  ['stderr to a relative name', 'ls /nonexistent-folder 2> err.txt', 'work/err.txt'],
  ['a relative name in the folder cd goes to', 'cd ~ && echo x > relative.txt', 'home/relative.txt'],
  ['the script of sh -c', `sh -c 'echo x > ~/inner.txt'`, 'home/inner.txt'],
  ['.. leaves the folder a /tmp path names', `echo x > ${work}/inside/../escaped.txt`, 'work/escaped.txt']
];
for (const [label, line, expected] of proofs) {
  assert.deepEqual(filesAfter(line), [expected], `the shell should write ${expected} for: ${JSON.stringify(line)}`);
  ok(`the shell writes it: ${label}`);
}
fs.rmSync(box, { recursive: true, force: true });

// ── 2. readonly refuses them ─────────────────────────────────────────────────────
const refused = {
  'a target under ~': [
    'echo x >~/.bashrc', 'echo x >> ~/.bashrc', 'echo x 1>~/.bashrc', 'echo x 2>> ~/.bashrc', 'echo x &>~/.bashrc',
    'echo x >|~/.bashrc', 'echo x > ~root/.bashrc', 'echo ssh-ed25519 AAAA lab >> ~/.ssh/authorized_keys',
    'echo x > "~/x"', "echo x > '~/x'", 'echo x >&~/x', 'echo x >>~/x'
  ],
  'a target with .. in it': [
    'echo x > /tmp/../etc/cron.d/x', 'echo x > /tmp/x/../../etc/cron.d/x', 'echo x > "/tmp/../etc/x"', 'echo x > /tmp/./../etc/x',
    'echo x >> /tmp/../etc/passwd', 'echo x >/tmp/..', 'echo x > /tmp/a/..'
  ],
  'a name that only starts like an allowed one': [
    'echo x > /tmpevil/x', 'echo x > /tmp-x/y', 'echo x > /tmp', 'echo x > /dev/nullx', 'echo x > /dev/null/../../etc/x',
    'echo x > /dev/null/x', 'echo x > /dev/stdoutx', 'echo x > /dev/tty', 'echo x > /tmpx'
  ],
  'a relative name': [
    'echo x > note', 'echo x > ./note', 'echo x >note', 'ls 2> err.txt', 'cd /etc && echo x > cron.d/x', 'cd ~ && echo x > .bashrc',
    'echo x >> log', 'echo x >\\\nnote', 'echo x > ~/\\\nx', 'ls >out', 'echo x > a b', 'echo x 2>>err', 'echo x &>both', 'echo x >|note', 'echo x >& note'
  ],
  'a target the shell expands': [
    'echo x > $HOME/x', 'echo x > ${HOME}/x', 'echo x > $t', 'echo x > /tmp/$t', 'echo x > /tmp/${t}', 'echo x > /tmp/*',
    'echo x > /tmp/{a,b}', 'echo x > /tmp/a?', 'echo x > /tmp/[a]', 'echo x > "/tmp/$t"', 'echo x > /tmp/$t/../x'
  ],
  'a descriptor opened by exec, or both read and written': [
    'exec > ~/log; ls', 'exec 3> ~/x', 'exec 2>~/err', 'echo x 2>&1 > ~/x', 'echo x <> ~/x', 'echo x <> note', 'exec >log'
  ],
  'a redirection inside a script, a group or a loop': [
    `sh -c 'echo x > ~/x'`, 'sh -c "echo x > note"', `eval 'echo x > ~/x'`, `bash -c 'ls 2> err.txt'`, '{ echo x > ~/y; }',
    'if true; then echo x > ~/y; fi', 'for f in a; do echo x > ~/y; done', 'true && echo x > ~/y', 'echo a | { cat > ~/y; }',
    'echo "$(echo x > ~/y)"', 'echo a; echo x > note', 'ls | head > out.txt', `sh -c 'sh -c "echo x > ~/x"'`
  ]
};
for (const [label, lines] of Object.entries(refused)) check(`readonly refuses ${label}`, lines, readonly, false);

// What it says when it refuses: where the redirection goes, and where one may.
const reason = readonlyVerdict('echo x >> ~/.ssh/authorized_keys').reason ?? '';
assert.ok(reason.includes('~/.ssh/authorized_keys'), reason);
assert.ok(reason.includes('/tmp'), reason);
ok('the refusal names the target and the places a redirection may write');

// ── 3. restricted keeps refusing every write ────────────────────────────────────
check('restricted still refuses every file written', Object.values(refused).flat(), restricted, false);

// ── 4. The ordinary lines still run ──────────────────────────────────────────────
const stillAllowed = [
  'echo x > /dev/null', 'echo x >/dev/null', 'echo x > "/dev/null"', 'echo x 2>/dev/null', 'ls 2>&1', 'ls 2>&1 | head', 'ls >/dev/null 2>&1',
  'ls &>/dev/null', 'echo x > /dev/stderr', 'echo x > /dev/stdout', 'echo x >&2', 'echo x 1>&2', 'cat /etc/hostname 2>/dev/null',
  'echo x > /tmp/out.txt', 'echo x >> /tmp/out.txt', 'echo x > "/tmp/out.txt"', "echo x > '/tmp/out.txt'", 'echo x >|/tmp/out.txt',
  'echo x >/tmp/out.txt', 'ls > /tmp/out.$$', 'df -h | sort > /tmp/df.txt', 'grep x f > /tmp/a/b/c.log', 'echo x 2>/tmp/err.log',
  'echo x &>/tmp/both.log', 'ls -la /tmp/.hidden > /tmp/x', 'cat < /etc/hostname', 'cat <<< hi', 'wc -l < /var/log/syslog',
  'sort < /etc/hostname > /tmp/sorted', 'ls -la /var/log | head', 'journalctl -u nginx | grep error > /tmp/e.txt',
  'sh -c "echo x > /tmp/y"', 'ls 2> /dev/null; echo done', 'echo "a > b"', "awk '$1 > 5' /var/log/x", 'ls 2>&1 >/dev/null',
  // a line continuation inside the redirection
  'ls 2>\\\n/dev/null', 'git status 2>\\\n /dev/null', 'echo x >\\\n/tmp/out.txt', 'echo x > /tmp/a\\\nb',
  'git status', 'docker ps -a', 'systemctl status nginx', 'tail -n 50 /var/log/syslog', 'ps aux | grep nginx', 'df -h', 'cat /etc/os-release',
  'for f in *.log; do tail -n 1 "$f"; done', 'while read l; do echo "$l"; done < /etc/hostname', 'find /var/log -name "*.log" -mtime -1',
  'grep -rn error /var/log/nginx 2>/dev/null | head -20', 'free -m', 'uptime', 'ls -l | sort -k5 -n'
];
check('readonly still allows', stillAllowed, readonly, true);

// A long line of redirections is read in time, and each of its targets is judged.
const many = Array.from({ length: 2000 }, (_, index) => `echo ${index} > /tmp/out-${index}.txt`).join('; ');
const started = Date.now();
assert.equal(readonly(many), true);
assert.equal(readonly(`${many}; echo x > note`), false);
assert.ok(Date.now() - started < 3000, `a long line took ${Date.now() - started} ms`);
ok('a line of 2000 redirections is read in time, and its last one is judged');

if (failures.length) {
  console.log(`\n${failures.length} checks failed:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log(`\n${passed} checks passed`);
