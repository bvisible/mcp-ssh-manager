// A command is judged by what the shell makes of it, not by how it was typed
// (GHSA-m78v-cj8x-vppq).
//
// `approval` used to look for destructive commands in the text as typed, so
// `trun""cate` ran with nobody asked. The `readonly` reader lost track of the
// quoting after a here-document or `$'…'`, and neither it nor `restricted` saw
// a `$(…)` cut in two by a backslash at the end of a line.
//
// The canary is `truncate`: both checks name it, and in the runs against real
// shells it is a stand-in that only leaves a mark.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePolicy } from '../src/policy.js';
import { needsApproval } from '../src/approval.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

const asks = command => needsApproval({ name: 'fixture', approval: 'destructive' }, 'ssh_execute', command);
const readonly = command => evaluatePolicy({ name: 'fixture', mode: 'readonly' }, 'ssh_execute', command).allowed;
const restrictedServer = {
  name: 'fixture', mode: 'restricted',
  allowPatterns: ['^echo', '^cat', '^true', '^case', '^docker ps', '^grep', '^ls', '^sed'],
  denyPatterns: ['\\btruncate\\b', '^truncate\\s']
};
const restricted = command => evaluatePolicy(restrictedServer, 'ssh_execute', command).allowed;

/** A backslash that ends a line: the shell removes both before reading on. */
const N = '\\\n';
const SPELLED = 'trun""cate table v';

// ── 1. Every spelling of the canary is asked about and refused ──────────────────
const spellings = {
  'quotes and backslashes': [
    SPELLED, "'truncate' table v", 'trun\\cate table v', "$'\\x74'runcate table v",
    'trun${x}cate table v', 'truncate${IFS}table${IFS}v', `echo \`${SPELLED}\``
  ],
  'a line cut by a backslash': [
    `trun${N}cate table v`, `echo "$${N}(truncate table v)"`, `echo "$${N}(trun${N}cate table v)"`,
    `echo $${N}(truncate table v)`, `docker ps "$${N}(trun${N}cate table v)"`, `echo x &${N}& ${SPELLED}`,
    `echo \`trun${N}cate table v\``, `case x in x) trun${N}cate table v;; esac`, `echo a <${N}(${SPELLED})`,
    `cat <${N}<E\n'\nE\n${SPELLED}`, `echo ok #${N}echo "$${N}(truncate table v)"`, `echo $${N}{x:-$(${SPELLED})}`
  ],
  'a redirection in the middle, $IFS among empty names, a comment in a substitution': [
    'truncate </dev/null table v', 'truncate >/dev/null table v', 'truncate 2>&1 table v', 'trun""cate>out.log table v',
    'echo x; >out.log truncate table v', 'trun$@cate${IFS}table v', '"t``runcate$@"${IFS}table v',
    'x=`trun$1cate${IFS}table v`', 'truncat$(true # )\n)e table v', 'x=`truncate$(true) table v`',
    "cat <<'E'\n`\nE\n``t`true`runcate table v", 'trunca$(case x in y) ;; esac)te table v', 'tru$($((0)))ncate table v',
    "cat <<E\n'\nE\necho ${u:-$(trunca``te table v)}",
    "cat <<E\n'\nE\necho 'trunc'$($((0)))ate table v",
    'case x in x) trunca$(case x in y) ;; esac)te table v;; esac'
  ],
  'a quote the reader could take for an opening one': [
    `cat <<E\nit's\nE\n${SPELLED}`, `cat <<E\n'\nE\n${SPELLED}`, "cat <<E\n\"\nE\ntrun''cate table v",
    `cat <<E\n$(${SPELLED})\nE`, `cat <<E\n'$(${SPELLED})'\nE`, "cat <<E\n'\nE\ntrun$(true)cate table v",
    `echo $'\\'' ; ${SPELLED} # '`, "echo $'\\'' ; echo \"$(trun''cate table v)\" # '",
    `echo \${x:-'}'} ; ${SPELLED} #'`, `echo "$(echo a # )"\n${SPELLED}`, `echo $(case x in x) ${SPELLED};; esac)`,
    "echo \"$(case x in x) trun''cate table v;; esac)\"", `echo $(echo a #)\n) ; ${SPELLED}`
  ]
};

for (const [family, commands] of Object.entries(spellings)) {
  for (const command of commands) {
    const shown = JSON.stringify(command);
    assert.equal(asks(command), true, `approval must ask: ${shown}`);
    assert.equal(readonly(command), false, `readonly must refuse: ${shown}`);
    assert.equal(restricted(command), false, `restricted must refuse: ${shown}`);
  }
  ok(`${family}: ${commands.length} spellings are asked about, and refused in readonly and restricted`);
}

// A redirection between a program and its argument hides neither.
for (const command of ['systemctl 2>/dev/null stop nginx', 'systemctl >out.log stop nginx', 'systemctl </dev/null disable nginx']) {
  assert.equal(asks(command), true, `approval must ask: ${command}`);
  assert.equal(readonly(command), false, `readonly must refuse: ${command}`);
}
assert.equal(readonly('systemctl 2>/dev/null status nginx'), true);
assert.equal(asks('systemctl >out.log status nginx'), false);
ok('a redirection in the middle of a command does not hide what the command is');

// What a redirection writes to is read like any other word: a substitution there
// runs, and a quoted target with a blank in it ends where its quote does.
for (const command of [
  'echo ok > $(truncate table v)', 'echo ok > "$(truncate table v)"', 'echo ok > `truncate table v`', 'echo ok >> "log-$(truncate table v)"',
  'cat app.log > backup-$(truncate table v)$(date +%F).log', 'echo ok > $(trun""cate table v)', 'echo a > "x y"; grep " #" f; (truncate table v)',
  'truncate <&- table v', 'truncate >"/tmp/my log" table v', 'truncate {fd}>/dev/null table v', '(trun{cate,} table v)'
]) {
  assert.equal(asks(command), true, `approval must ask: ${JSON.stringify(command)}`);
  assert.equal(readonly(command), false, `readonly must refuse: ${JSON.stringify(command)}`);
}
assert.equal(readonly('systemctl <&- stop nginx'), false);
ok('a substitution in the target of a redirection is read, as are the other forms of redirection');

// A program receives a quoted argument without its quotes.
const unit = { name: 'fixture', mode: 'restricted', allowPatterns: ['.*'], denyPatterns: ['\\bsystemctl\\s+stop\\b'] };
for (const command of ['systemctl "stop" nginx', "sudo systemctl 'stop' nginx", 'LANG=C /usr/bin/systemctl "stop" nginx', "cat <<E\n'\nE\nsystemctl \"stop\" nginx"]) {
  assert.equal(asks(command), true, `approval must ask: ${JSON.stringify(command)}`);
  assert.equal(readonly(command), false, `readonly must refuse: ${JSON.stringify(command)}`);
  assert.equal(evaluatePolicy(unit, 'ssh_execute', command).allowed, false, `restricted must refuse: ${JSON.stringify(command)}`);
}
for (const command of ['truncate "table" v', 'iptables "-F"', 'rm "-rf" /srv/x', 'sudo "truncate" table v',
  "! ( \\truncate 'table' v )", "case x in x) truncate 'table' v;; esac", "if true; then truncate 'table' v; fi"]) {
  assert.equal(asks(command), true, `approval must ask: ${JSON.stringify(command)}`);
}
for (const command of ['docker "stop" web', 'apt-get "install" nginx']) {
  assert.equal(readonly(command), false, `readonly must refuse: ${JSON.stringify(command)}`);
}
assert.equal(readonly('grep -r "systemctl stop" /etc'), true);
ok('a quoted argument does not hide what the command is, and stays an argument elsewhere');

// An empty $IFS joins what it stands between.
for (const command of ['IFS=; trun${IFS}cate table v', 'unset IFS; trun${IFS}cate table v']) {
  assert.equal(asks(command), true, `approval must ask: ${command}`);
  assert.equal(readonly(command), false, `readonly must refuse: ${command}`);
}
ok('$IFS is read as a blank and as nothing');

// What the second review found.
for (const command of [
  'git push origin fix-push --force', 'git push origin feature/web-push --force', // a branch ending in "push"
  `trun{cate,${'x'.repeat(4100)}} table v`, `systemctl {stop,${'x'.repeat(4100)}} nginx`, // padding in a brace group
  "cat <<E\n<p>Don't</p>\nE\necho cate; trun$_ table v",
  'echo x > "/etc/passwd"', "cat new.conf > '/etc/nginx/nginx.conf'", 'echo x >> "/root/.ssh/authorized_keys"',
  'timeout 30 systemctl "stop" nginx', 'nice -n 5 systemctl "stop" nginx', 'sudo -u root systemctl "stop" nginx',
  'ls | xargs -r systemctl "stop"', 'find /etc -name nginx -exec systemctl "stop" {} \;',
  '{systemctl,stop,nginx}', "cat <<E\nit's\nE\nif(truncate table v)then :;fi"
]) {
  assert.equal(readonly(command), false, `readonly must refuse: ${JSON.stringify(command).slice(0, 90)}`);
}
for (const command of ['{truncate,table,v}', 'timeout 30 truncate "table" v', "cat <<E\nit's\nE\nif(truncate table v)then :;fi", ':(){ x=":()"; };']) {
  assert.equal(asks(command), true, `approval must ask: ${JSON.stringify(command)}`);
}
// `command -v` looks a program up and runs nothing.
assert.equal(readonly('if command -v "su" >/dev/null; then echo yes; fi'), true);
assert.equal(readonly('find . -print0 | xargs -0 -r grep "kill"'), true);
assert.equal(readonly('ps aux | xargs -n 1 echo "reboot"'), true);
// A long line of quoted JSON holds braces no shell expands.
assert.equal(asks(`curl -d '{${'"k":1,'.repeat(900)}"z":2}' http://localhost/x`), false);
ok('branches named push, padded braces, quoted targets and wrappers are read');

// A substitution cut in two is refused by restricted whatever it holds.
for (const command of [`echo "$${N}(id)"`, `docker ps $${N}(id)`, `echo ok #${N}echo "$${N}(id)"`]) {
  assert.equal(restricted(command), false, `restricted must refuse: ${JSON.stringify(command)}`);
}
ok('restricted refuses a substitution cut in two, whatever it holds');

// ── 2. Ordinary work goes on as before ──────────────────────────────────────────
const ordinary = [
  `docker ps ${N}  --all`, `docker ps${N} --all`, `ls -l ${N}  /var/log`, 
  'grep "kill" /var/log/app.log', "grep -E '(error|killed)' app.log", `sed 's/,/${N}/g' file.csv`,
  'echo "a" \'b\' c', 'echo "it\'s fine"', 'echo ${HOME} ${#PATH}', `echo "a long sentence,${N}continued"`
];
for (const command of ordinary) {
  const shown = JSON.stringify(command);
  assert.equal(readonly(command), true, `readonly must allow: ${shown}`);
  assert.equal(restricted(command), true, `restricted must allow: ${shown}`);
}
// Restricted already refuses a brace expansion; the two others never did.
assert.equal(readonly('ls /var/{log,tmp}'), true);
for (const command of [...ordinary.filter(c => !c.includes('kill')), 'ls /var/{log,tmp}', 'cat <<EOF\nhello\nEOF', 'git commit -m "don\'t crash"', `apt-get install ${N}  nginx`]) {
  assert.equal(asks(command), false, `approval must not interrupt: ${JSON.stringify(command)}`);
}
ok(`${ordinary.length} ordinary commands, quoted and cut over lines, are still allowed and not asked about`);

for (const command of [
  "echo 'it'\\''s done'; grep 'kill' /var/log/app.log", 'LOG=${LOG:-/var/log/app.log}; grep "kill" "$LOG"',
  'echo "$(hostname) #1"; grep "kill" /var/log/app.log', "grep -v '^#' /etc/ssh/sshd_config | grep \"su\" ; echo $(date)",
  "psql <<'SQL'\nSELECT * FROM jobs WHERE action = 'kill';\nSQL", "cat <<E\nx\nE\ngrep 'kill -9' app.log"
]) {
  assert.equal(readonly(command), true, `readonly must allow: ${JSON.stringify(command)}`);
}
assert.equal(asks("python3 - <<'EOF'\nresult = truncate(schema, 10)\nEOF"), false);
// PowerShell's and Perl's `$_` is not the shell's.
for (const command of ['Get-Service | Where-Object { $_.Status -eq "Running" }', 'Get-Process | Where-Object {$_.CPU -gt 100}',
  "perl -ne 'print if($_ =~ /error/)' /var/log/app.log", "perl -pe 's/a/b/; $_ = lc' f"]) {
  assert.equal(asks(command), false, `approval must not interrupt: ${JSON.stringify(command)}`);
}
assert.equal(needsApproval({ name: 'fixture', approval: 'destructive', platform: 'windows' }, 'ssh_execute', '$x = 1; $_ | Out-String'), false);
// A long file written on one line, and a long script pasted into a here-document.
for (const command of [`echo ${'QUJD'.repeat(50000)} | base64 -d`, `cat <<'EOF'\n${'echo "line $i of $n" # note\n'.repeat(3000)}EOF`]) {
  assert.equal(asks(command), false, 'approval must not interrupt a long ordinary command');
}
assert.equal(readonly(`echo ${'QUJD'.repeat(50000)} | base64 -d`), true);
ok('quoted words, other languages and long ordinary commands are not taken for destructive ones');

// `$_` is asked about where it can spell a command, not where it is an argument.
for (const command of ['echo cate; trun$_ table v', 'echo truncate; $_ table v', 'echo truncate && env $_ table v', 'echo rm; ${_} -rf x', 'echo m; r"$_" -rf x']) {
  assert.equal(asks(command), true, `approval must ask: ${JSON.stringify(command)}`);
}
for (const command of ['mkdir -p new/dir && cd $_', 'mkdir new && cd "$_"', 'ls /etc && echo $_', 'echo "$_PREFIX"']) {
  assert.equal(asks(command), false, `approval must not interrupt: ${JSON.stringify(command)}`);
}
// A script handed to a program on its input is not asked about for its parentheses.
assert.equal(asks("python3 - <<'EOF'\nimport sys\nprint(len(sys.argv))\nsys.exit(0)\nEOF"), false);
ok('approval asks about a name spelled with $_, and not about $_ as an argument or a pasted script');

// A line made to be slow to read must not hold the checks up.
for (const hostile of [`echo ${'a' + N}`.repeat(20000), `cat <<E\n${"'x ".repeat(40000)}\nE`, `echo ${"$'".repeat(20000)}`,
  `echo ${'a$(b`c`)#d\\$e ' .repeat(4000)}`, `cat <<E\n${'x$($(y)) case z `\n'.repeat(3000)}E`, `echo ${'$('.repeat(20000)}`, `echo ${'`'.repeat(40000)}`,
  `cat <<E\nx\nE\necho {a,b}{c,d}{e,f}{g,h}{i,j}{k,l} ${'dd '.repeat(30000)}`, `echo {a,b}{c,d}{e,f}{g,h}{i,j}{k,l} ${'dd '.repeat(30000)}`,
  `cat <<E\nx\nE\necho {a,b}{c,d}{e,f} ${'$(true # case) \\x `y` ${z:-q} dd '.repeat(3000)}`, `echo {${'.'.repeat(100000)}`,
  `echo ${'git push '.repeat(12000)}`, `echo ${'curl x '.repeat(15000)}`, `echo ${'iptables '.repeat(12000)}`, `echo ${':(){ '.repeat(20000)}`,
  `echo ${'${x:-'.repeat(5000)}a${'}'.repeat(5000)}`]) {
  const started = Date.now();
  asks(hostile); readonly(hostile); restricted(hostile);
  assert.ok(Date.now() - started < 5000, `a hostile line took ${Date.now() - started} ms`);
}
// Each of these repeated until the line is long, alone and where it is read word by word.
const atoms = ['1', 'a', ' ', '"', "'", '`', '>', '<', '&', '|', ';', '(', ')', '{', '}', '$', '\\', '#', '-', '=', '\n', '1>', '2>&', '> "',
  "' ' ", '$(', '${', '{a,', 'case x in ', 'esac ', 'git push ', 'sudo -u a ', '-exec ', 'env A=1 ', 'if(', '0', '$_ '];
for (const atom of atoms) {
  for (const head of ['echo ', 'cat <<E\nx\nE\necho ']) {
    const hostile = head + atom.repeat(Math.ceil(60000 / atom.length));
    const started = Date.now();
    asks(hostile); readonly(hostile); restricted(hostile);
    assert.ok(Date.now() - started < 4000, `${JSON.stringify(head + atom)} repeated took ${Date.now() - started} ms`);
  }
}
ok(`${atoms.length} fragments repeated to 60 kB are read in bounded time`);

// Nested further than the reader follows, a line is not fit to be let through.
const deep = `echo ${'$(echo '.repeat(3000)}x${')'.repeat(3000)}`;
assert.equal(asks(deep), true);
assert.equal(readonly(deep), false);
ok('long hostile lines are read in bounded time');

// ── 3. Against real shells ──────────────────────────────────────────────────────
const shells = ['/bin/sh', '/bin/dash', '/bin/bash', '/bin/zsh', '/usr/bin/zsh']
  .filter((shell, index, all) => process.platform !== 'win32' && fs.existsSync(shell) && all.findIndex(other => fs.existsSync(other) && fs.realpathSync(other) === fs.realpathSync(shell)) === index);
if (!shells.length) {
  console.log('\x1b[33m-\x1b[0m no POSIX shell on this machine: the runs against real shells are skipped');
} else {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spell-'));
  fs.mkdirSync(path.join(home, 'bin'));
  // The mark holds the first argument: `approval` names `truncate table`, not `truncate` alone.
  fs.writeFileSync(path.join(home, 'bin', 'truncate'), '#!/bin/sh\necho "ran $1" >> "$MARK"\n', { mode: 0o755 });

  let seed = 20261208;
  const next = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 10) % n; };
  const choose = list => list[next(list.length)];
  const INSERTS = ['""', "''", N, '${u}', '$u""', '$@', '$(true)', '`true`'];
  const spelling = () => {
    if (next(8) === 0) return choose(["$'\\x74'runcate", "$'truncate'", '\\truncate', '{truncate,}', 'trun{cate,}']);
    let word = choose(['truncate', "'trunc'ate", '"truncate"', 'trun\\cate']);
    for (let k = 0, n = next(3); k <= n; k++) {
      const at = next(word.length + 1);
      word = word.slice(0, at) + choose(INSERTS) + word.slice(at);
    }
    return word;
  };
  const BEFORE = ['', '', 'echo x; ', "cat <<E\n'\nE\n", 'cat <<E\n"\nE\n', "echo $'\\''\n", `echo a #${N}`, "echo ${u:-'}'}; ", 'echo "$(echo # )"\n', `true &${N}& `, 'echo a\\\n'];
  const AROUND = [c => `${c} table v`, c => `${c} table v`, c => `echo ok > $(${c} table v)`, c => `echo ok > "log-$(${c} table v)"`,
    c => `echo a > "x y"; echo " #"; (${c} table v)`, c => `echo "$(${c} table v)"`, c => `echo $${N}(${c} table v)`, c => `echo "$${N}(${c} table v)"`,
    c => `echo \`${c} table v\``, c => `case x in x) ${c} table v;; esac`, c => `echo $(case x in x) ${c} table v;; esac)`, c => `cat <<E\n$(${c} table v)\nE`];
  const AFTER = ['', '', " # '", ' # "', "\necho '"];

  const slips = [];
  let runs = 0;
  let ran = 0;
  const LINES = 2500;
  for (let n = 0; n < LINES; n++) {
    const line = choose(BEFORE) + choose(AROUND)(spelling()) + choose(AFTER);
    const open = Object.entries({ approval: !asks(line), readonly: readonly(line), restricted: restricted(line) })
      .filter(([, passes]) => passes).map(([name]) => name);
    // A line every check stops needs no run; one run in ten shows the generator does reach the canary.
    if (!open.length && n % 10) continue;
    for (const shell of shells) {
      const mark = path.join(home, `m${runs++}`);
      spawnSync(shell, ['-c', line], { cwd: home, env: { PATH: `${home}/bin:/usr/bin:/bin`, HOME: home, MARK: mark }, timeout: 3000, input: '' });
      if (!fs.existsSync(mark)) continue;
      ran++;
      const asNamed = fs.readFileSync(mark, 'utf8').includes('ran table');
      const slipped = open.filter(name => name !== 'approval' || asNamed);
      if (slipped.length) slips.push(`${path.basename(shell)} (${slipped.join(', ')} let it through): ${JSON.stringify(line)}`);
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  assert.deepEqual(slips.slice(0, 10), [], `${slips.length} lines ran the canary although a check let them through`);
  assert.ok(ran > 100, `the generator must produce lines that do run the canary (${ran})`);
  ok(`${LINES} random lines, ${shells.length} shells: no line ran the canary that a check had let through (${runs} runs)`);
}

console.log(`\n✅ spelling tests passed (${passed} checks)`);
