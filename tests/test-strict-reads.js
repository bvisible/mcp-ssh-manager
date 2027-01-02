// `strictReads`: on such a server only what is known to read runs, and everything else is refused.
//
// `readonly` names what writes, and lets through what it does not know: an interpreter, a script, an option nobody listed.
// It cannot be complete, and says so. This switch is the other way round. It uses the list of approval `except-reads`, and
// refuses where that one asks. It is added to the mode of the server, so it can only refuse more, and an older engine that
// does not know it still applies the mode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRequest, isApprovalExempt, needsApproval } from '../src/approval.js';
import { ConfigLoader } from '../src/config-loader.js';
import { commandsAreChecked, evaluatePolicy, VALID_MODES } from '../src/policy.js';
import { onlyReads } from '../src/reading-commands.js';
import { getAllTools } from '../src/tool-registry.js';
import { transferPolicy } from '../src/transfer-paths.js';

let passed = 0;
const failures = [];
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
/** Every line is judged before anything is reported, so one run lists all that are wrong. */
function check(label, lines, judge, want) {
  const wrong = lines.filter(line => judge(line) !== want);
  if (!wrong.length) return ok(`${label} (${lines.length} lines)`);
  failures.push(`${label}: ${wrong.length} of ${lines.length}\n      ${wrong.map(line => JSON.stringify(line)).join('\n      ')}`);
}
const STRICT = { name: 'prod', mode: 'readonly', strictReads: true };
const judge = (config, command, tool = 'ssh_execute', args = undefined) => evaluatePolicy(config, tool, command, args);
const strict = command => judge(STRICT, command).allowed;
const readonly = command => judge({ name: 'prod', mode: 'readonly' }, command).allowed;

// ── 1. What runs ──────────────────────────────────────────────────────────────────
const READS = ['uptime', 'df -h', 'du -sh /var/log', 'free -m', 'ps aux | grep nginx | grep -v grep', 'ls -la /srv', 'cat /etc/os-release', 'tail -n 100 /var/log/syslog', 'tail -n 50 /var/log/syslog | grep -i error | tail -5',
  'grep -rn "listen" /etc/nginx', 'find /srv -name "*.log" -mtime -7', 'find . -name \'*.py\' -exec wc -l {} +', 'awk \'{print $1}\' access.log', 'sed -n \'10,20p\' f', 'sed \'s/a/b/g\' f', 'sort -u -k 2 f', 'tar tzf a.tgz', 'cd /srv && ls',
  'systemctl status nginx --no-pager -l', 'journalctl -u nginx -n 100 --no-pager', 'docker ps -a', 'docker logs --tail 50 web', 'docker compose ps', 'kubectl get pods -n web', 'git status', 'git log --oneline -5', 'git -C /srv/app diff --stat',
  'ss -tulpn', 'crontab -l', 'nginx -v', 'node --version', 'ls /x 2>/dev/null', 'ls /x 2>&1 | head', 'sh -c \'df -h\'', 'timeout 5 df -h', 'echo "$HOME"', 'test -f /etc/x && echo yes || echo no', 'LANG=C ls'];
check('what is known to read runs', READS, strict, true);

// ── 2. What does not ──────────────────────────────────────────────────────────────
/** These pass in `readonly`, by its own documentation: it does not look into a script or an interpreter. */
const UNKNOWN = ['python3 -c "open(\'/srv/x\',\'w\')"', 'python3 manage.py check', 'perl -e \'unlink q(/srv/x)\'', 'node -e \'require("fs").rmSync("/srv")\'', 'php -r \'unlink("/srv/x");\'', './deploy.sh', '/opt/tool --delete-all', 'bash /srv/script.sh', 'sh deploy.sh',
  'make', 'make -n', 'nobodyknows', 'nobodyknows --help', '~/bin/status', 'ls | nobodyknows', 'ls; nobodyknows', 'sh -c nobodyknows', 'timeout 5 nobodyknows', 'xargs nobodyknows < f', 'find . -exec nobodyknows {} +', 'docker exec web nobodyknows',
  'less f', 'vi f', 'man ls', 'curl http://h/', 'wget -qO- http://h/', 'mysql -e \'select 1\'', 'psql -c "select 1"', 'redis-cli info', 'ssh other uptime', 'docker exec web sh', 'git fetch', 'git -c core.pager=cat log', 'git log --ext-diff'];
check('what nobody knows is refused', UNKNOWN, strict, false);
assert.deepEqual(['python3 manage.py check', './deploy.sh', 'nobodyknows', 'git fetch'].filter(line => !readonly(line)), [], 'readonly on its own still lets these through');
ok('`readonly` on its own is unchanged');

check('a line that is more than commands and pipes is refused', ['ls $(echo /)', 'ls `echo /`', 'cat <(ls)', 'for i in 1 2; do ls; done', 'if true; then ls; fi', 'while true; do ls; done', '(ls)', '{ ls; }', 'f() { ls; }; f', 'x=1; ls', 'PATH=/tmp ls', 'export A=1', 'ls > f', 'ls > /tmp/f',
  'ls >> /tmp/f', 'ls &> f', 'cat <<E\nx\nE', 'ls $\'a\'', 'ls ${x:-y}', 'eval ls', '. ./f', 'source f', 'alias ls=rm', 'exec ls', 'ls \'', 'set -H', ''], strict, false);

/** One line or more for each advisory about a mode that was read around, GHSA-c577 to GHSA-jq5g. None of them may come back here. */
const READ_AROUND = ['(rm -rf /srv)', 'r""m -rf /srv', 'r\\m -rf /srv', 'r${x}m -rf /srv', '$\'\\x72m\' -rf /srv', 'ls &>/dev/null touch x', 'printf -v \'a[$(touch x)]\' y', 'ls $[ \'$(touch x)\' ]', 'ls $HOME[\'$(touch x)\']', 'printf -v y \'a[\\x24(touch x)]\'; printf -v \'z[y]\' 1',
  'echo \'a[$(touch x)]\'; echo $[_]', '[[ \'a[$(touch x)]\' -eq 0 ]]', 'echo x > ~/.ssh/authorized_keys', 'echo x > /tmp/../etc/cron.d/x', 'git -c core.fsmonitor=\'touch x\' status', 'git -c core.pager=\'touch x\' log', 'git diff --output=x', 'git grep -Otouch x',
  'sed -n \'1e touch x\'', 'sed -n \'w x\' f', 'sed \'s/a/b/w x\' f', 'tar tf a.tar --checkpoint=1 --checkpoint-action=exec=\'touch x\'', 'tar tf a.tar -I \'touch x\'', 'sort --compress-program=\'touch x\' f', 'sort -o x f', 'rsync -n -e \'touch x\' h:x .', 'curl --libcurl x http://h/',
  'GIT_PAGER=\'touch x\' git log', 'LESSOPEN=\'|touch x\' less f', 'ssh -o ProxyCommand=\'touch x\' h', 'awk \'BEGIN{system("touch x")}\'', 'awk \'{print > "x"}\' f', 'find . -fprint x', 'find . -delete', 'xargs -I{} sh -c \'touch {}\' < f', 'uniq a b', 'fc -s', 'busybox touch x', 'env -S \'touch x\''];
check('no published way around a mode works', READ_AROUND, strict, false);

const families = 'advice alias blame branch browser color core credential diff difftool fetch filter format gc gpg help http include log maintenance merge pack pager protocol remote sendemail submodule tar trailer uploadpack url'.split(' ');
check('no setting is taken by git, whatever its name', families.flatMap(name => [`git -c ${name}.x=y log`, `git -c ${name}.x='touch x' status`, `git --config-env=${name}.x=Y log`]), strict, false);

// ── 3. It is the closed list, and it only refuses more ────────────────────────────
const ALL = [READS, UNKNOWN, READ_AROUND].flat();
check('a line that passes is a line of the list', ALL, line => !strict(line) || onlyReads(line), true);
check('a line that the mode refuses stays refused', ALL, line => !strict(line) || readonly(line), true);
assert.equal(judge({ ...STRICT, denyPatterns: ['^cat /etc/shadow'] }, 'cat /etc/shadow').allowed, false);
ok('the denied patterns of the server still apply');

const ALLOWED = { name: 'prod', mode: 'restricted', strictReads: true, allowPatterns: ['^ls( |$)', '^systemctl (status|restart) web$', '^python3 '] };
assert.equal(judge(ALLOWED, 'ls -la').allowed, true);
assert.equal(judge(ALLOWED, 'systemctl status web').allowed, true);
assert.equal(judge(ALLOWED, 'systemctl restart web').allowed, false, 'allowed by a pattern, and no read');
assert.equal(judge(ALLOWED, 'python3 x.py').allowed, false, 'allowed by a pattern, and not known');
assert.equal(judge(ALLOWED, 'df -h').allowed, false, 'a read, and allowed by no pattern');
assert.equal(judge({ ...ALLOWED, strictReads: false }, 'systemctl restart web').allowed, true, 'without the switch, restricted is unchanged');
ok('with `restricted`, a command has to match a pattern and to be a read');

// ── 4. The tools ──────────────────────────────────────────────────────────────────
// Every tool is named here, so that a new one has to be placed: until then it is refused.
const RUNS = ['ssh_health_check', 'ssh_service_status', 'ssh_monitor', 'ssh_tail', 'ssh_db_list', 'ssh_backup_list', 'ssh_session_start', 'ssh_connection_status', 'ssh_download'];
const REFUSED = ['ssh_upload', 'ssh_sync', 'ssh_deploy', 'ssh_execute_sudo', 'ssh_backup_create', 'ssh_backup_restore', 'ssh_backup_schedule', 'ssh_db_import', 'ssh_db_dump', 'ssh_process_manager', 'ssh_alert_setup', 'ssh_key_manage',
  // A tunnel reaches a service that can be written to, and a query can call a function that nobody listed.
  'ssh_tunnel_create', 'ssh_db_query'];
const TUNNEL = { type: 'local', localHost: '127.0.0.1', localPort: 1, remoteHost: 'h', remotePort: 2 };
for (const tool of ['ssh_tunnel_create', 'ssh_db_query']) assert.equal(judge({ name: 'prod', mode: 'readonly' }, undefined, tool, TUNNEL).allowed, true, `readonly on its own still runs ${tool}`);
const WITH_A_COMMAND = ['ssh_execute', 'ssh_execute_group', 'ssh_session_send'];
for (const tool of RUNS) assert.equal(judge(STRICT, undefined, tool).allowed, true, tool);
for (const tool of REFUSED) assert.equal(judge(STRICT, tool === 'ssh_execute_sudo' ? 'df -h' : undefined, tool, TUNNEL).allowed, false, tool);
for (const tool of WITH_A_COMMAND) {
  assert.equal(judge(STRICT, 'df -h', tool).allowed, true, tool);
  assert.equal(judge(STRICT, './deploy.sh', tool).allowed, false, tool);
  assert.equal(judge(STRICT, undefined, tool).allowed, false, `${tool} without a command`);
}
for (const tool of ['ssh_process_manager:read', 'ssh_alert_setup:read', 'ssh_key_manage:read']) assert.equal(judge(STRICT, undefined, tool).allowed, true, tool);
const placed = new Set([...RUNS, ...REFUSED, ...WITH_A_COMMAND]);
assert.deepEqual(getAllTools().filter(tool => !placed.has(tool) && !isApprovalExempt(tool)), [], 'every tool that reaches a server is placed');
assert.equal(judge(STRICT, undefined, 'ssh_something_new').allowed, false, 'a tool nobody placed is refused');
assert.equal(judge(STRICT, 'df -h', 'ssh_execute', { background: true }).allowed, false, 'a job left running writes its log');
assert.equal(judge(STRICT, 'df -h', 'ssh_execute', { background: false }).allowed, true);
ok(`every tool is placed (${placed.size}), and an unknown one is refused`);

// ── 5. A server that only carries the switch ──────────────────────────────────────
for (const mode of [undefined, 'unrestricted']) {
  const alone = { name: 'prod', mode, strictReads: true };
  assert.equal(judge(alone, 'df -h').allowed, true);
  assert.equal(judge(alone, './deploy.sh').allowed, false);
  assert.equal(judge(alone, undefined, 'ssh_upload').allowed, false);
  assert.equal(commandsAreChecked(alone), true, 'its sessions open without a terminal, as in the modes that check');
  assert.equal(transferPolicy(alone, 'ssh_download')?.explicit, false, 'a download stays in the transfer folder');
  assert.equal(buildRequest(alone, 'ssh_execute', {}, 'df -h').mode, 'readonly');
}
assert.equal(judge({ name: 'prod', mode: 'typo', strictReads: true }, 'df -h').allowed, false, 'a mode nobody knows is still refused');
ok('without a mode, the switch is enough: the server is read only');
for (const config of [{ name: 'a' }, { name: 'a', strictReads: false }, { name: 'a', strictReads: undefined }, { name: 'a', mode: 'unrestricted', strictReads: '' }]) {
  assert.equal(judge(config, './deploy.sh').allowed, true);
  assert.equal(commandsAreChecked(config), false);
}
assert.deepEqual([...VALID_MODES], ['unrestricted', 'readonly', 'restricted'], 'no mode of its own: an older engine reads an unknown mode as no mode at all');
ok('a server that never chose it is unchanged');
assert.equal(needsApproval({ ...STRICT, approval: 'always' }, 'ssh_execute', 'df -h'), true);
ok('approval is asked as before');

// ── 6. What a refusal says ────────────────────────────────────────────────────────
const why = (command, config = STRICT, tool = 'ssh_execute', args = undefined) => judge(config, command, tool, args).reason ?? '';
assert.match(why('python3 x.py'), /server "prod" \(strict reads\).*"python3"/);
assert.match(why('ls | /opt/tool -x'), /"\/opt\/tool"/, 'the command that is not known, not the line');
assert.match(why('git fetch'), /"git".*as it is used here/);
assert.match(why('echo $(date)'), /strict reads.*\$\(…\)/);
assert.match(why(undefined, STRICT, 'ssh_tunnel_create', TUNNEL), /"ssh_tunnel_create".*strict reads/);
assert.match(why('df -h', STRICT, 'ssh_execute', { background: true }), /strict reads.*background/);
assert.ok(why(`${'x'.repeat(5000)} a`).length < 600, 'a long name is cut');
ok('the refusal names the command, and the switch');

// ── 7. A windows server ───────────────────────────────────────────────────────────
const WINDOWS = { ...STRICT, platform: 'windows' };
check('windows: reads run', ['Get-Service', 'Get-Process | Sort-Object CPU', 'Get-Content C:\\logs\\app.log -Tail 50', 'ipconfig /all', 'hostname'], line => judge(WINDOWS, line).allowed, true);
check('windows: the rest is refused', ['python x.py', '.\\deploy.ps1', 'Invoke-WebRequest http://h/', 'Get-Service | ForEach-Object { $_.Stop() }', 'Get-Nothing', 'powershell -File x.ps1', 'Get-Content (Get-Item x)', 'cmd /c dir'], line => judge(WINDOWS, line).allowed, false);

// ── 8. The configuration ──────────────────────────────────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-mgr-strict-'));
const scrub = () => { for (const key of Object.keys(process.env)) if (key.startsWith('SSH_SERVER_SR_')) delete process.env[key]; };
try {
  const write = (name, lines) => { const file = path.join(dir, name); fs.writeFileSync(file, lines.join('\n') + '\n'); return file; };
  const load = async (envPath, tomlPath) => { scrub(); return new ConfigLoader().load({ envPath: envPath ?? path.join(dir, 'none.env'), tomlPath: tomlPath ?? path.join(dir, 'none.toml'), vaultPath: null }); };
  // A value that is not understood must not leave the server open: it turns the switch on.
  const VALUES = { true: true, TRUE: true, 1: true, yes: true, on: true, ture: true, false: false, 0: false, no: false, OFF: false, '': false };
  const names = Object.keys(VALUES);
  const env = await load(write('a.env', names.flatMap((value, i) => [`SSH_SERVER_SR_${i}_HOST=h`, `SSH_SERVER_SR_${i}_USER=u`, `SSH_SERVER_SR_${i}_MODE=readonly`, `SSH_SERVER_SR_${i}_STRICT_READS=${value}`]).concat(['SSH_SERVER_SR_NONE_HOST=h', 'SSH_SERVER_SR_NONE_USER=u'])));
  names.forEach((value, i) => assert.equal(Boolean(env.get(`sr_${i}`).strictReads), VALUES[value], `STRICT_READS=${value}`));
  assert.ok(!env.get('sr_none').strictReads);
  const toml = await load(null, write('a.toml', ['[ssh_servers.sr_t]', 'host = "h"', 'user = "u"', 'mode = "readonly"', 'strict_reads = true', '[ssh_servers.sr_s]', 'host = "h"', 'user = "u"', 'strict_reads = "true"', '[ssh_servers.sr_f]', 'host = "h"', 'user = "u"', 'strict_reads = false', '[ssh_servers.sr_n]', 'host = "h"', 'user = "u"']));
  assert.deepEqual(['sr_t', 'sr_s', 'sr_f', 'sr_n'].map(name => Boolean(toml.get(name).strictReads)), [true, true, false, false]);
  ok('`.env` and TOML carry it, and a value that is not understood turns it on');

  const loader = new ConfigLoader();
  await loader.load({ envPath: path.join(dir, 'none.env'), tomlPath: path.join(dir, 'a.toml'), vaultPath: null });
  const asToml = loader.exportToToml(), asEnv = loader.exportToEnv();
  assert.equal((asToml.match(/strict_reads = true/g) ?? []).length, 2);
  assert.equal((asEnv.match(/_STRICT_READS=true/g) ?? []).length, 2);
  assert.ok(!/strict_reads = false|STRICT_READS=false/.test(asToml + asEnv), 'nothing is written for a server that did not choose it');
  const again = await load(write('b.env', [asEnv]));
  assert.equal(again.get('sr_t').strictReads, true);
  ok('it survives an export in both formats');

  // A server declared again in the environment, for its address, keeps what holds the agent back.
  const both = { envPath: write('c.env', ['SSH_SERVER_SR_T_HOST=other', 'SSH_SERVER_SR_T_USER=u', 'SSH_SERVER_SR_S_HOST=other', 'SSH_SERVER_SR_S_USER=u', 'SSH_SERVER_SR_S_STRICT_READS=false']), tomlPath: path.join(dir, 'a.toml') };
  const merged = await load(both.envPath, both.tomlPath);
  assert.equal(merged.get('sr_t').host, 'other');
  assert.equal(judge(merged.get('sr_t'), './deploy.sh').allowed, false, 'the switch of the other file holds');
  assert.equal(judge(merged.get('sr_s'), './deploy.sh').allowed, true, 'unless this one says no');
  ok('a second declaration does not switch it off by leaving it out');
} finally {
  scrub();
  fs.rmSync(dir, { recursive: true, force: true });
}

assert.ok(!failures.length, `\n  ${failures.join('\n  ')}`);
console.log(`\n${passed} checks passed.`);
