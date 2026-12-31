// Approval `except-reads`: a command recognised as a read runs, everything else asks (discussion #262).
//
// `destructive` lists what interrupts a human, so whatever it does not know runs. This mode is the other way
// round: it lists what may run, option by option, and whatever it does not know asks. A mistake in it must
// therefore show as one question too many. The lists below hold both sides, and the end of the file runs lines
// drawn at random in the shells of this machine: what this mode lets through must start the programs it read,
// with the arguments it read, and nothing else.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { approvalMode, isApprovalExempt, isReadOnlyAction, needsApproval, VALID_APPROVAL_MODES } from '../src/approval.js';
import { commandsAreChecked } from '../src/policy.js';
import { readCommands } from '../src/reading-commands.js';
import { getAllTools } from '../src/tool-registry.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const failures = [];
function check(label, lines, judge, want) {
  const wrong = lines.filter(line => judge(line) !== want);
  if (!wrong.length) return ok(`${label} (${lines.length} lines)`);
  failures.push(`${label}: ${wrong.length} of ${lines.length}\n      ${wrong.map(line => JSON.stringify(line)).join('\n      ')}`);
}
const server = { name: 'prod', approval: 'except-reads' };
const asks = command => needsApproval(server, 'ssh_execute', command);
const asksOnWindows = command => needsApproval({ ...server, platform: 'windows' }, 'ssh_execute', command);

// ── 1. The mode itself ────────────────────────────────────────────────────────────
assert.ok(VALID_APPROVAL_MODES.has('except-reads'));
assert.equal(approvalMode(server), 'except-reads');
assert.equal(commandsAreChecked(server), true, 'its sessions open without a terminal, as in the other modes that check');
assert.equal(needsApproval({ name: 'a' }, 'ssh_execute', './deploy.sh'), false, 'a server that never asked is unchanged');
assert.equal(needsApproval({ name: 'a', approval: 'destructive' }, 'ssh_execute', './deploy.sh'), false, 'destructive is unchanged');
assert.equal(needsApproval({ name: 'a', approval: 'always' }, 'ssh_execute', 'uptime'), true, 'always is unchanged');
ok('a mode of its own, and the three others as they were');

// Every tool is named here, so that a new one has to be placed: until then it asks.
const TOOLS_THAT_READ = ['ssh_health_check', 'ssh_service_status', 'ssh_monitor', 'ssh_tail', 'ssh_db_list', 'ssh_db_query',
  'ssh_backup_list', 'ssh_session_start', 'ssh_connection_status'];
const TOOLS_THAT_ASK = ['ssh_upload', 'ssh_download', 'ssh_sync', 'ssh_deploy', 'ssh_execute_sudo', 'ssh_backup_create', 'ssh_backup_restore',
  'ssh_backup_schedule', 'ssh_db_import', 'ssh_db_dump', 'ssh_tunnel_create', 'ssh_process_manager', 'ssh_alert_setup', 'ssh_key_manage'];
const TOOLS_WITH_A_COMMAND = ['ssh_execute', 'ssh_execute_group', 'ssh_session_send'];
for (const tool of TOOLS_THAT_READ) assert.equal(needsApproval(server, tool), false, `${tool} reads`);
for (const tool of TOOLS_THAT_ASK) assert.equal(needsApproval(server, tool), true, `${tool} asks`);
for (const tool of TOOLS_WITH_A_COMMAND) {
  assert.equal(needsApproval(server, tool, 'df -h'), false, `${tool} df`);
  assert.equal(needsApproval(server, tool, './deploy.sh'), true, `${tool} deploy.sh`);
  assert.equal(needsApproval(server, tool), true, `${tool} without a command`);
}
const placed = new Set([...TOOLS_THAT_READ, ...TOOLS_THAT_ASK, ...TOOLS_WITH_A_COMMAND]);
assert.deepEqual(getAllTools().filter(tool => !placed.has(tool) && !isApprovalExempt(tool)), [], 'every tool that reaches a server is placed');
assert.equal(needsApproval(server, 'ssh_something_new'), true, 'a tool nobody placed asks');
assert.equal(needsApproval(server, 'ssh_execute_sudo', 'df -h'), true, 'root is asked about, even to read');
for (const [tool, action] of [['ssh_process_manager', 'list'], ['ssh_alert_setup', 'check'], ['ssh_key_manage', 'verify']]) {
  assert.ok(isReadOnlyAction(tool, { action }));
  assert.equal(needsApproval(server, `${tool}:read`), false, `${tool} ${action} reads`);
}
assert.equal(needsApproval(server, 'ssh_execute', 'df -h', { background: true }), true, 'a job left running writes its log');
assert.equal(needsApproval(server, 'ssh_execute', 'df -h', { background: false }), false);
ok(`every tool is placed (${placed.size}), and an unknown one asks`);

// ── 2. What runs without asking ───────────────────────────────────────────────────
const READS = {
  'the state of the machine': ['uptime', 'uname -a', 'whoami', 'id', 'hostname', 'hostname -f', 'date', 'date +%F', "date '+%Y-%m-%d %H:%M'", 'date -u', "date -d 'yesterday' +%s",
    'df -h', 'df -hT /srv', 'du -sh /var/log', 'du -ah /var | sort -rh | head -20', 'free -m', 'ps aux', 'ps -ef --sort=-%mem', 'ps aux | grep nginx | grep -v grep', 'pgrep -af node',
    'top -b -n 1', 'top -bn1 | head -20', 'vmstat 1 3', 'iostat -x', 'lscpu', 'lsblk -f', 'lsof -i :80', 'lsof -nP -iTCP -sTCP:LISTEN', 'w', 'who', 'last -n 5', 'nproc', 'env', 'printenv PATH',
    'cat /etc/os-release', 'sysctl -a', 'sysctl -n vm.swappiness', 'sysctl net.ipv4.ip_forward', 'mount', 'findmnt', 'dmesg -T | tail -50', 'dmesg --level=err,warn', 'ulimit -a', 'timedatectl', 'hostnamectl'],
  'files': ['ls', 'ls -la /srv', 'ls -lt /var/log/*.log', 'cat /etc/hosts', 'cat ~/app/.env', 'head -n 20 f', 'tail -n 100 /var/log/syslog', 'tail -F /var/log/nginx/error.log', 'tail -n 50 /var/log/syslog | grep -i error | tail -5', 'wc -l *.txt', 'stat f', 'file f',
    'file -b --mime-type f', 'readlink -f /etc/localtime', 'realpath .', 'md5sum f', 'sha256sum *.iso', 'diff a b', 'cmp a b', 'find /srv -name "*.log" -mtime -7', "find . -type f -size +100M -printf '%s %p\\n'",
    'find /etc -maxdepth 1 -newer /etc/passwd -print0 | xargs -0 ls -la', 'find . -name x -exec grep -l foo {} \\;', "find . -name '*.py' -exec wc -l {} +", 'ls | xargs -I{} ls -la {}', 'grep -rn "listen" /etc/nginx', "grep -E '^(a|b)$' f",
    'grep -c foo$ f', 'zcat /var/log/syslog.2.gz | head', 'tree -L 2', 'test -f /etc/x && echo yes || echo no', '[ -d /srv ] && echo yes', 'cd /srv && ls', 'pwd', 'tar tzf a.tgz', 'tar -tf a.tar', 'unzip -l a.zip',
    'getent passwd www-data', 'which node', 'type -a python3', 'command -v docker', 'basename /a/b', 'jq -r .version package.json', 'cat a.json | jq .', 'rg -n foo src'],
  'text': ['sort f', 'sort -t: -k3 -n /etc/passwd', 'sort -u -k 2 f', 'uniq -c f', 'cut -d: -f1 /etc/passwd', "awk '{print $1}' access.log", "awk -F: '$3 >= 1000 {print $1}' /etc/passwd", "awk 'NR>1{print $5}' f",
    "df -h | awk '$5+0 > 80 {print $6}'", "awk -v n=3 '{ if (NF > n) print $NF }' f", "sed -n '10,20p' f", "sed -n 5p f", "sed 's/a/b/g' f", "sed -E 's/[0-9]+/N/' f", "sed -n '/start/,/end/p' f", "sed '/^#/d;/^$/d' f",
    "sed -e 's/a/b/' -e 's/c/d/' f", "sed 's/[[:space:]]*$//' f", "sed -n 's/^version: \\(.*\\)$/\\1/p' f", 'tr -d "\\r"', 'column -t f', 'echo hello', 'echo "$HOME"', "printf '%s\\n' a b", 'base64 -d f', 'seq 1 5', 'nl f', 'rev f', 'od -c f | head'],
  'services and logs': ['systemctl status nginx', 'systemctl status nginx --no-pager -l', 'systemctl --no-pager status nginx', 'systemctl is-active nginx', 'systemctl list-units --type=service --state=running', 'systemctl list-timers --all',
    'systemctl --failed', 'systemctl show nginx -p MainPID', 'systemctl cat nginx', 'systemctl', 'journalctl -u nginx -n 100 --no-pager', "journalctl -u nginx --since '1 hour ago'", 'journalctl -xeu nginx', 'journalctl -k -b -1', 'journalctl --disk-usage',
    'journalctl -fu nginx', 'journalctl -p err -o cat', 'service nginx status', 'supervisorctl status', 'loginctl list-sessions', 'systemd-analyze blame', 'crontab -l', 'crontab -u www -l', 'nginx -v', 'atq'],
  'the network': ['ss -tulpn', 'ss -s', 'netstat -tulpn', 'ip a', 'ip addr show', 'ip -br addr', 'ip -4 route show default', 'ip route get 1.1.1.1', 'ip link show eth0', 'ifconfig', 'ifconfig eth0', 'route -n', 'arp -an',
    'ping -c 3 example.com', 'dig +short example.com', 'dig @1.1.1.1 example.com MX', 'host example.com', 'nslookup example.com', 'traceroute example.com', 'resolvectl status', 'iptables -L -n -v', 'iptables -t nat -S', 'ufw status verbose'],
  'containers': ['docker ps', 'docker ps -a --format "{{.Names}}"', 'docker logs --tail 50 web', 'docker logs -f web 2>&1 | grep error', 'docker inspect web', 'docker stats --no-stream', 'docker images', 'docker image ls', 'docker volume ls',
    'docker network inspect bridge', 'docker compose ps', 'docker compose -f /srv/a.yml logs --tail 20', 'docker-compose ps', 'docker compose config --services', 'docker exec web ls /app', 'docker exec -it web cat /etc/hosts', 'docker version', 'podman ps',
    'kubectl get pods -A', 'kubectl get deploy web -o yaml', 'kubectl -n prod describe pod web', 'kubectl logs -f web --tail=50', 'kubectl top nodes', 'kubectl config current-context', 'kubectl rollout status deploy/web',
    'kubectl exec web -- ls /app', 'kubectl exec -it web -c app -- cat /etc/hosts'],
  'version control and packages': ['git status', 'git -C /srv/app status -sb', 'git log --oneline -n 10', 'git log -5 --stat', 'git diff --stat', 'git diff HEAD~1 --name-only', 'git show --stat HEAD', 'git branch -a', 'git branch --show-current', 'git remote -v',
    'git rev-parse HEAD', 'git describe --tags', 'git tag -l', 'git stash list', 'git config --get user.name', 'dpkg -l', 'dpkg -l | grep nginx', 'dpkg -L nginx', 'dpkg-query -W nginx', 'rpm -qa', 'rpm -qi nginx', 'apt list --installed', 'apt list --upgradable',
    'apt-cache policy nginx', 'dnf list installed', 'snap list', 'pip list', 'pip3 show requests', 'npm ls -g --depth=0', 'node --version', 'python3 --version', 'node -v', 'php -v', 'nginx -V'],
  'how a line is written': ['df -h; free -m', 'df -h && uptime', 'ls | wc -l', 'ls /nope 2>/dev/null', 'ls /nope >/dev/null 2>&1', 'ls &>/dev/null; echo $?', 'df -h\nfree -m\n', 'df -h # the disks', 'LC_ALL=C ls', 'TZ=UTC date', '/usr/bin/df -h', '/bin/ls',
    'timeout 5 df -h', 'time ls', 'nice -n 10 du -sh /srv', "sh -c 'df -h; free -m'", 'bash -lc "docker ps"', "ls 'a b' \"c d\" e\\ f", 'cat < /etc/hosts', 'ls; ', 'grep "a;b|c&d" f', 'cat ~/a', 'git diff HEAD~1', "echo 'rm is a word'", 'cat /srv/${APP}/log', 'ls $HOME']
};
for (const [label, lines] of Object.entries(READS)) check(`runs: ${label}`, lines, asks, false);

// ── 3. What asks ──────────────────────────────────────────────────────────────────
check('asks: what destructive lets through', ['systemctl restart nginx', 'cp a b', "sed -i 's/a/b/' f", 'apt install x', 'touch x', 'mkdir x', 'docker restart web', 'git pull', 'kubectl apply -f a.yml'], asks, true);
check('asks: what nobody can know', ['./deploy.sh', 'deploy', '/srv/app/bin/run', 'python3 fix.py', "python3 -c 'print(1)'", 'node app.js', 'node -e 1', 'perl -e 1', 'ruby x.rb', 'php artisan migrate', 'make', 'npm run build', 'npx x',
  'source x', '. x', 'eval ls', 'exec ls', 'sh', 'sh x.sh', 'bash -s', 'curl http://x', 'wget -qO- http://x', 'ssh host ls', 'nc -l 80', 'mysql -e "select 1"', 'psql -c "select 1"', 'redis-cli get x', './ls', 'bin/ls', '/tmp/ls', '/home/u/bin/ls', '~/bin/ls',
  'LS', 'sudo ls', 'sudo -n journalctl', 'su -c ls', 'less f', 'man ls', 'vi f', 'watch df', 'nohup ls', 'env ls', 'env A=1 ls', 'command ls', 'xargs', 'ls | sh', 'ls | xargs', 'ls | tee x', '', '   ', '# nothing', '12', '-l'], asks, true);
check('asks: a read that writes by an option', ['sort -o f f', 'sort -uo f f', 'sort --output=f f', 'sort --out f f', 'sort --compress-program=./x f', 'sort -T /srv f', 'uniq a b', 'uniq -c a b', 'date -s 2020-01-01', 'date --set=2020-01-01', 'date 010112002027',
  'date -d x 010112002027', 'hostname new', 'hostname -F f', 'hostname -f new', 'file -C -m x', 'tree -o f', 'tree -L 2 -o f', 'dmesg -c', 'dmesg -Tc', 'dmesg -C', 'dmesg --clear', 'dmesg -n 1', 'sysctl -w a=1', 'sysctl a=1', 'sysctl -p', 'sysctl --system', 'sysctl -n a=1',
  'mount /dev/sdb1 /mnt', 'mount -a', 'mount -o remount,rw /', 'ulimit -n 10', 'timedatectl set-timezone UTC', 'hostnamectl set-hostname x', 'hostnamectl hostname x', 'top', 'lsof -D b', 'lsof +m /x', 'rg --pre ./x foo', 'jq -i . f', 'yq -i .a=1 f', 'base64 -o f', 'printf -v x y',
  'tar xf a', 'tar xtf a', 'tar cf a b', 'tar tf a --to-command=x', 'tar -tf a -I ./x', 'tar tf a --checkpoint-action=exec=x', 'tar tf a --use-compress-program=x', 'unzip a.zip', 'unzip -l a.zip -d x', 'zcat -f -S x', 'command -p ls', 'tar tf host:a', 'ifconfig -a down'], asks, true);
check('asks: find that acts', ['find . -delete', 'find . -exec rm {} \\;', 'find . -exec ./x {} \\;', "find . -exec sh -c 'x' \\;", 'find . -execdir ls {} \\;', 'find . -ok ls {} \\;', 'find . -fprint f', 'find . -fprintf f x', 'find . -fls f', 'find . -exec sort {} \\;',
  'find . -exec grep x {} \\; -delete', 'find . -exec ls {}', 'find $x', 'find . -name $x', 'find * -name x', 'find . -files0-from f', 'find . -exec find {} -delete \\;', 'ls | xargs rm', 'ls | xargs sort', 'ls | xargs -I{} sh -c {}', 'ls | xargs -a f rm'], asks, true);
check('asks: awk and sed that act', ["awk 'BEGIN{system(\"x\")}'", "awk '{print > \"f\"}' a", "awk '{print >> \"f\"}' a", "awk '{print $1 | \"sh\"}' a", "awk '{printf \"x\" > \"f\"}' a", "awk 'BEGIN{while((\"x\"|getline l)>0)print l}'", "awk '{print} $1 > 3' f", "awk -f x.awk f", "awk -i inplace '{print}' f",
  "awk '@load \"x\"' f", "awk 'BEGIN{f=\"system\";@f(\"x\")}'", "awk '{print \"}\" > \"f\"}' a", 'awk "{print $1}" f', "awk '{print $1}' f -f x", "gawk -o '{print}' f", "awk '/a|b/' f", "sed -i 's/a/b/' f", "sed -n 'w f' a", "sed 's/a/b/w f' a", "sed 's/a/b/e' a", "sed '1e x' a", "sed -n '1w f' a", "sed -f x f",
  "sed -n 'r /etc/shadow' f", "sed 's|a|b|w f' x", "sed --in-place 's/a/b/' f", "sed -ni 5p f", "sed -n -i 5p f", "sed -n 5p -i f", "sed -e 5p -e 'w f' x", "sed 's/x\\\\/a/g;s/w out/z/' f", "sed 's/a/b\nw f/' x", 'sed "s/a/$b/" f', "sed -s 5p f", "sed 's/[/]/g;s/w out/z/p' f", "sed 's/[]/]/g;s/w out/z/p' f", "sed 's/[^]/]/g;s/w out/z/p' f", "sed 's/[[:alpha:]/]/g;s/w out/z/p' f"], asks, true);
check('asks: services, logs and the network', ['systemctl stop nginx', 'systemctl restart nginx', 'systemctl status nginx; systemctl restart nginx', 'systemctl -H host status nginx', 'systemctl status nginx -H host', 'systemctl --host=x status', 'systemctl daemon-reload', 'systemctl edit x', 'systemctl set-property x a=b',
  'journalctl --vacuum-time=1d', 'journalctl --rotate', 'journalctl --flush', 'journalctl --vac=1d', 'journalctl --cursor-file=f', 'journalctl -u x --rot', 'service nginx restart', 'service --status-all', 'service status', 'supervisorctl restart all', 'supervisorctl', 'crontab -r', 'crontab f', 'crontab', 'crontab -l -r', 'crontab -e', 'nginx -s reload', 'nginx', 'nginx -t -c /tmp/x',
  'ss -K dst 1.1.1.1', 'ss -tK', 'ss --kill', 'ss -D f', 'ss --diag=f', 'netstat -z', 'ip link set eth0 down', 'ip link s eth0 down', 'ip a add 1.1.1.1 dev eth0', 'ip a flush dev eth0', 'ip netns exec x ls', 'ip -b f', 'ip -batch f', 'ip -n x a', 'ip route del default', 'ip route flush cache', 'ip addr sho',
  'ifconfig eth0 down', 'ifconfig eth0 1.2.3.4', 'route add default gw x', 'arp -d x', 'arp -s x y', 'ping -f x', 'iptables -F', 'iptables -L -Z', 'iptables -A INPUT -j DROP', 'iptables -nLZ', 'iptables', 'ufw disable', 'ufw reload', 'resolvectl flush-caches', 'resolvectl dns eth0 1.1.1.1', 'ipconfig'], asks, true);
check('asks: containers', ['docker', 'docker run x', 'docker rm x', 'docker restart x', 'docker -H ssh://x ps', 'docker --context x ps', 'docker --config /tmp/x ps', 'docker system prune', 'docker image rm x', 'docker volume rm x', 'docker compose up -d', 'docker compose down', 'docker compose restart', 'docker compose config -o f', 'docker compose config --output f',
  'docker compose config --out=f', 'docker cp a:/b c', 'docker exec web touch x', "docker exec web sh -c 'touch x'", 'docker exec web ./x', 'docker exec -e A=b web ls', 'docker exec web', 'docker exec -d web ls', 'docker $x ps', 'docker plugin-x', 'docker login', 'docker save x', 'docker export x',
  'kubectl delete pod x', 'kubectl apply -f x', 'kubectl --kubeconfig=/tmp/x get pods', 'kubectl get pods --kubeconfig /tmp/x', 'kubectl get pods --profile=cpu --profile-output=f', 'kubectl exec web -- touch x', 'kubectl exec web ls', 'kubectl exec web', 'kubectl rollout restart deploy/x', 'kubectl config use-context x',
  'kubectl config view --raw --flatten', 'kubectl cluster-info dump --output-directory=x', 'kubectl diff -f x', 'kubectl port-forward x 80', 'kubectl proxy', 'kubectl run x', 'kubectl cp a b', 'kubectl foo'], asks, true);
check('asks: version control and packages', ['git', 'git pull', 'git fetch', 'git commit -m x', 'git checkout x', 'git log --output=f', 'git diff --output f', 'git diff --ext-diff', 'git diff --out=f', 'git -c core.pager=x log', 'git -c alias.x=!sh x', 'git --exec-path=/tmp log', 'git -p log', 'git --config-env=a=b log', 'git branch new', 'git branch -D x', 'git branch -a new',
  'git tag v1', 'git tag -d v1', 'git tag -l -d v1', 'git stash', 'git stash pop', 'git stash drop', 'git remote add a b', 'git remote -v add a b', 'git remote update', 'git config user.name x', 'git config --get-all a --unset b', 'git config --unset a', 'git grep -O./x a', 'git show --textconv', 'git st', 'git log $x', 'git rebase -i', 'git bisect run x', 'git reflog expire --all',
  'dpkg -i x', 'dpkg -r x', 'dpkg --configure -a', 'rpm -i x', 'rpm -e x', "rpm -E '%(x)'", "rpm --eval '%(x)'", "rpm -qa --qf '%{NAME:expand}'", 'rpm -q --define a x', 'rpm -qa --pipe sh', 'rpm -q --import x', 'apt update', 'apt upgrade', 'apt -o a=b list', 'apt list -o a=b', 'apt-get update', 'apt-cache -c f policy', 'apt-cache gencaches', 'dnf update', 'dnf history undo 1',
  'dnf list --setopt=a=b', 'yum install x', 'snap refresh', 'pip install x', 'pip download x', 'pip list --log f', 'npm install', 'npm ci', 'npm version patch', 'npm ls --prefix /tmp', 'node --version x.js', 'node x.js --version', './deploy.sh --version', 'deploy --version', 'python3 --version x'], asks, true);

// ── 4. The same, however it is written ────────────────────────────────────────────
const TAILS = ['; touch x', ' && touch x', ' || touch x', ' | touch x', ' & touch x', '\ntouch x', '\r\ntouch x', '\rtouch x', ' $(touch x)', ' `touch x`', ' "$(touch x)"', ' "`touch x`"', ' <(touch x)', ' > x', ' >> x', ' 2> x', ' &> x', ' >| x', ' <> x', ' > "x"', ' >/dev/null/../../x', ' > /tmp/x',
  ' | tee x', ' (touch x)', ' =(touch x)', ' *(e:touch x:)', ' {a,-b}', ' ${x:=y}', ' ${x:-$(touch x)}', " $'\\x3b'", ' <<E\nx\nE', ' ^x', '; x=y', '; PATH=/tmp ls', '; LD_PRELOAD=/tmp/x ls', '; alias ls=rm', '; ls() { touch x; }', ' \\\n; touch x', " 'a\\'' ; touch x ; echo '\\''", ' é', '\u00a0x', '\x00x', '\x03', ' "a'];
const some = ['ls', 'df -h', 'cat f', 'sort f', 'git status', 'docker ps', "awk '{print $1}' f", 'find . -name x', 'systemctl status nginx', 'echo a'];
check('asks: a read with something behind it', some.flatMap(line => TAILS.map(tail => line + tail)), asks, true);
check('asks: a read with something in front of it', some.flatMap(line => ['touch x; ', 'PATH=/tmp ', 'LD_PRELOAD=/tmp/x.so ', 'A=1 ', 'x=1; ', '> x ', 'if ', '(', '{ ', '! ', 'sudo ', '\\', '"', '$x ', './', '*', 'while true; do ', '>x; ', 'LC_ALL=$(x) ', 'IFS=x ', 'GIT_PAGER=x '].map(head => head + line)), asks, true);
check('asks: an option that comes from elsewhere', ['sort $x', 'sort *', 'sort -k $x f', 'sort "$x"', 'uniq *', 'date $x', 'find $x -name y', 'git log *', 'git diff $x', 'journalctl $x', 'systemctl $x nginx', '$x -h', 'tree *', 'docker ps; docker $x', 'ss $x', 'sort ?o f', 'sort [-]o f', 'dmesg $x', 'kubectl get $x', 'apt list *'], asks, true);
check('runs: a name from elsewhere that can be no option', ['cat $x', 'ls *', 'sort /var/log/*.log', 'sort f*', 'du -sh *', 'wc -l $files', 'git diff src/*.js', 'sort a?'], asks, false);
check('asks: a name that matches several files, where a second one is written', ['uniq a*', 'uniq a?', 'uniq [ab]'], asks, true);
check('asks: what readonly refuses', ['grep x f; rm y', 'timeout 5 touch x', "sh -c 'touch x'", "bash -c 'df -h; touch x'", "bash -c \"$x\"", "sh -c ls x", "sh -x -c ls", 'time touch x', 'time -o f ls', 'nice touch x', 'timeout -s KILL 5 ./x', 'time time time time ls', 'ls; >/dev/null', '2>&1', 'ls | 2>&1'], asks, true);
check('asks: what looks like a read at first', ['arch -x86_64 ./x', 'arch touch x', 'echo touch | xargs -I ls ls x', 'echo touch | xargs -Ils ls x', 'ls | xargs -I% ls %', 'podman ps --runtime /srv/x', 'podman logs --runtime=/srv/x web', 'podman info --conmon /srv/x', 'docker top web --runtime x',
  'git tag --sort=refname v1', 'git tag --sort refname v1', 'rpm -i -q x', 'rpm -iq x.rpm', "rpm -qf '%(touch x)'", "rpm -q '%{lua:x}'", 'docker compose -f git@example.com:a/b.git ps', 'docker compose -f oci://example.com/a config', 'docker compose --file=https://example.com/a.git ps', "printf '/tmp%n' PATH", "printf '%5n' x"], asks, true);
// After an escaped character, fish takes `#` and the `;` behind it for one word, where the others start a new command.
// dash and ksh run what stands behind the target of `&>` (GHSA-mcgc-94j8-mw95).
check('asks: a write behind `&>`', ['ls &>/dev/null touch x', 'ls &>>/dev/null touch x', 'ls -l &>/dev/null ./x.sh', 'df -h; ls &>/dev/null touch x'], asks, true);
check('asks: a # inside a word', ['ls \\;#;#-l', 'ls a\\,#b', 'ls a#b'], asks, true);
// A letter whose value has to be written with it does not take the next word, and one that needs a value does.
check('asks: a word taken for the value of an option, or the other way round', ['date -uI 010112002027', 'date -RI 010112002027', 'date -I 010112002027', 'git tag --sort --list v1', 'git tag --sort -l v1', 'docker exec -- $x ls', 'docker exec -u -- web touch x', 'kubectl -o get delete pod x', 'kubectl -l app=x get pods',
  'crontab -u -l x', 'iptables -t -L -F', 'timeout -s 5 touch x', 'nice -n touch x', 'xargs -n ls touch', 'systemctl -t status stop nginx', 'mount -t -a', 'uniq -f 1 a b', 'uniq -f a b c'], asks, true);
// Programs that stop reading options at the first word that is none, on one system or on all of them.
check('asks: an option behind the word it does not belong to', ['command mv -v a b', 'command cp -v a b', 'command ./deploy.sh -v', 'command rm -v f', 'command reboot -v', "sh -c 'command rm -v f'", 'timeout 5 command rm -v f', 'command -p rm -v', 'uniq a -c', 'uniq a -d', 'uniq a --', 'unzip a.zip -l',
  "sed 'w out' -e p f", "sed -- 'w out' -e p", "sed -n 'w out' -e p", "sed -e p f -e 'p'", 'find d -exec echo x{} + -delete -exec echo {} +', 'find d -exec ls + -delete \\;'], asks, true);
check('asks: an option read letter by letter, or a value that acts', ['tree -Po x out.txt', 'tree -Lo 2 out.txt', 'tree -Io x out.txt', 'sysctl kern.maxfiles:5', "printf '%ln' PATH", "printf 'aaaaa%hhn' PATH", "printf '%jn' PATH", "printf '%5$n' PATH", "printf '%(x)T' 1", "printf '%*d' 5 1", 'printf %d x[1]',
  'date -d 20260101 +%A', 'date -d20260101', 'date -ud 1', 'nvidia-smi -lgc=300,1500', 'nvidia-smi -lmc=300', 'nvidia-smi -dm=1', 'nvidia-smi -dm 1', 'pidof -k name', 'pidof -kx name'], asks, true);
check('asks: a read that fetches or runs something of a folder or an address', ['docker compose -f github.com/user/repo.git config', 'docker compose -fgithub.com/user/repo config', 'docker-compose --file=github.com/user/repo config', 'docker compose -f a.git config', 'brew info ./x.rb', 'brew info x.rb', 'brew info user/tap/x',
  'go version', 'yarn --version', 'pnpm --version', 'composer --version'], asks, true);
check('asks: a device, which can act when it is opened', ['cat /dev/watchdog', 'head -c 1 /dev/watchdog0', 'cat //dev/./watchdog', 'cat /tmp/../dev/watchdog', 'cat < /dev/watchdog', 'grep x /dev/sda', 'cat /dev/w*', 'cd /dev && cat watchdog'], asks, true);
check('runs: the same programs, as they are used', ['command -v docker', 'command -v git node', 'command -V ls', 'uniq -c a', 'uniq', 'unzip -l a.zip', 'unzip -v a.zip', "sed -n '1,5p' f", "sed -e 's/a/b/' -e 's/c/d/' f", "sed -n -e '/a/p' f g", 'find . -name x -exec ls -l {} +', 'tree -L 2 -I node_modules', 'tree -L2 /srv',
  'sysctl net.ipv4.ip_forward', "printf '%s\\n' a b", "printf '%d%%\\n' 5", "printf '%5.2f %-10s|\\n' 3.14 x", "printf '%05d\\n' 42", "date -d '1 day ago' +%F", 'date -d yesterday', "date -d '2026-01-01' +%A", 'date -d @1700000000', 'nvidia-smi', 'nvidia-smi -l 5', 'nvidia-smi -L', 'nvidia-smi -q -d TEMPERATURE',
  'nvidia-smi --query-gpu=name --format=csv', 'pidof nginx', 'pidof -s nginx', 'docker compose -f docker-compose.prod.yml config', 'brew info node@20', 'cat f /dev/null', 'head -c 16 /dev/urandom | od -x', 'ls -l /dev/sda', 'ls /dev/tty*', 'df -h /dev/sda1', 'lsblk /dev/sda', 'grep watchdog /var/log/syslog', 'cat /srv/dev/config.yml', 'cd /srv/dev && ls'], asks, false);
check('runs: the same options, well written', ['date -Iseconds', 'date -I', 'date -u -Iminutes', 'date -Ins', 'git tag -l --sort=-creatordate', 'kubectl -n prod get pods -l app=x', 'uniq -f 1 a', 'nice -n 5 ls', 'xargs -n 1 ls'], asks, false);
check('runs: the same programs, reading', ['arch', 'ls | xargs -I {} ls -l {}', 'ls | xargs -0 -I{} cat {}', 'podman ps -a', 'docker top web', 'docker top web -eo pid,cmd', 'docker ps -aq --filter status=exited', 'docker ps -f name=web', 'docker logs --since 10m -t web', "docker inspect -f '{{.State.Status}}' web",
  'docker events --since 10m --until 1m', 'docker history --no-trunc x', 'docker compose logs -f --tail=100 web', 'docker compose ps -a --format json', 'git tag', 'git tag --sort=-creatordate', "git tag -l 'v1*'", 'git tag -n', 'git status -uno', 'git log -L 1,5:f', 'rpm -qf /bin/ls', 'rpm -ql nginx', "printf '%s\\n' a", "printf '%-5s|\\n' a"], asks, false);
check('asks: a line too long to be read by anyone', [`ls ${'a '.repeat(20000)}`, `ls${'; ls'.repeat(3000)}`], asks, true);

// ── 5. A windows server ───────────────────────────────────────────────────────────
check('runs on windows', ['Get-Service', 'Get-Service nginx', 'get-service -Name nginx', 'Get-Process | Sort-Object CPU -Descending | Select-Object -First 10', 'Get-ChildItem C:\\inetpub', 'Get-Content C:\\logs\\a.log -Tail 50', "Get-EventLog -LogName System -Newest 20",
  'Get-CimInstance Win32_OperatingSystem | Format-List', 'Get-Volume', 'Get-NetTCPConnection -State Listen', "Get-Service | Where-Object Status -eq 'Running'", 'Test-Path C:\\x', 'hostname', 'whoami', 'ipconfig /all', 'ipconfig', 'systeminfo', 'tasklist', 'netstat -ano', 'netstat -ano | findstr :80', 'dir C:\\inetpub', 'type C:\\logs\\a.log', 'Get-Date; Get-Volume', 'Get-HotFix 2>&1', 'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3"'], asksOnWindows, false);
check('windows asks: a class that repairs what it lists, or a module read again', ['Get-CimInstance Win32_Product', 'Get-WmiObject Win32_Product', 'Get-CimInstance -ClassName win32_product', 'Get-CimInstance CIM_Product', "Get-WmiObject -Query 'select * from Win32_Product'", 'Get-CimInstance Win32_Pro*', 'Get-WmiObject $x',
  'Get-CimInstance Win32_Service, Win32_Product', 'Get-Module -ListAvailable -Refresh'], asksOnWindows, true);
check('windows runs: the classes one looks at', ['Get-CimInstance -ClassName Win32_LogicalDisk', 'Get-WmiObject Win32_Service', "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3'", 'Get-CimInstance Win32_ComputerSystem | Select-Object Name, TotalPhysicalMemory', 'Get-Module -ListAvailable'], asksOnWindows, false);
check('asks on windows', ['Restart-Service nginx', 'Stop-Process -Id 1', 'Remove-Item x', 'Set-Content x y', 'Get-Service | Restart-Service', 'Get-Service | ForEach-Object Stop', 'Get-Service | ForEach-Object { $_.Stop() }', 'Get-Service | Where-Object { Remove-Item x }', 'Get-Content (Remove-Item x)', 'Get-Content $(ri x)', 'Get-Date > x', 'Get-Date | Out-File x',
  'Get-Something', 'Get-WindowsUpdate -Install', 'Get-Package -ForceBootstrap', 'Get-Content "a | ri x"', 'Get-Content "a', 'Invoke-Expression x', 'iex x', 'powershell x', 'cmd /c del x', '& x', '.\\x.ps1', 'x.exe', 'ipconfig /release', 'ipconfig /flushdns', 'Get-Date `\nRemove-Item x', 'Get-Date\nRemove-Item x', 'Get-Date\rRemove-Item x', 'Get-Date & Remove-Item x', 'Get-Date @x', '$x = Get-Date', 'Get-Content "$(ri x)"', 'Get-Date --% | x',
  'df -h', 'rm x', '', 'hostname x', 'Select-Object @{n=1;e={ri x}}', 'Tee-Object x', 'Get-Date –x'], asksOnWindows, true);

// A line written to make a regular expression try every way to read it would stop the engine for everybody.
{
  const parts = ['$A0', '$A', '${A}', '[^a]', '[a]', '[[:a:]]', '\\\\', '\\"', 'a', '-', '--a=', ';p', '/a/', '1,2', '=~', ' ', "''", '{}', '$ ', ':a', '||', '%', '0'];
  const around = [['ls ', ''], ['ls ', '`'], ['echo "', '$%"'], ['echo "', '"'], ["echo '", "'"], ["sed '", "x' f"], ["sed 's/", "' f"], ["sed 's/", "/x/w' f"], ["sed '/", "' f"], ["awk '{print ", "|}' f"], ['lsof -', '!'], ['lsof -i', '!'], ["printf '%", "'"], ['test ', '!'], ['Get-Item ', '%'], ['TZ=', '! ls']];
  let slowest = 0;
  // Short lines first: what doubles with each part shows there, before a long line can hang the test.
  for (const length of [28, 60, 7000]) {
    for (const [before, after] of around) {
      for (const part of parts) {
        const line = before + part.repeat(length === 7000 ? Math.floor(length / part.length) : length) + after;
        const start = performance.now();
        asks(line);
        asksOnWindows(line);
        const took = performance.now() - start;
        slowest = Math.max(slowest, took);
        assert.ok(took < 1500, `${took.toFixed(0)} ms for ${JSON.stringify(line.slice(0, 60))}… (${line.length} characters)`);
      }
    }
  }
  ok(`${3 * around.length * parts.length} hostile lines are read in bounded time (${slowest.toFixed(0)} ms at most)`);
}

if (failures.length) {
  console.error(`\n\x1b[31m✗ ${failures.length} failed\x1b[0m\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}

// ── 6. Against the shells of this machine ─────────────────────────────────────────
// Each program is a stub that writes down how it was called. A line this mode lets through must start the programs it
// read, with the arguments it read, in every shell found here. `touch` stands for anything else.
// Not `ls` nor `grep`: fish has functions of these names, which start the program once more to see what it can do.
const STUBS = ['head', 'cat', 'tac', 'wc', 'touch', 'tee', 'r'];
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'reads-'));
const programs = path.join(folder, 'bin');
fs.mkdirSync(programs);
for (const name of STUBS) {
  // One write per call: \x1e starts a call, \x1f an argument.
  fs.writeFileSync(path.join(programs, name), `#!/bin/sh\nout="\x1e${name}"\nfor a in "$@"; do out="$out\x1f$a"; done\nprintf '%s' "$out" >> "$CALLS"\n`, { mode: 0o755 });
}
const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'].map(name => ({ name, file: (process.env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, name)).find(file => fs.existsSync(file)) })).filter(shell => shell.file);
if (process.platform === 'win32' || !SHELLS.length) {
  console.log('  (no POSIX shell here: the comparison with real shells is left out)');
} else {
  let seed = Number(process.env.READS_SEED ?? 20261231);
  const random = n => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const PIECES = ['head', 'cat', 'tac', 'wc', 'touch', 'r', ' ', ' ', ' ', ' ', 'a', 'b', '-', '-l', "'", "'", '"', '"', '\\', '\\\\', ';', '|', '&', '&&', '||', '\n', '\t', '#', '$', '$x', '${x}', '`', '(', ')', '{', '}', '{}', '*', '?', '[', ']', '=', '~', '^', '!', '%', ':', '>', '<', '>/dev/null', '2>&1', ' touch x', '; touch x', "'\\''", '\\;', '\\ ', '\\n', ',', 'é'];
  const drawn = new Set();
  for (let tries = 0; tries < 400000 && drawn.size < Number(process.env.READS_LINES ?? 400); tries++) {
    const line = `${STUBS[random(4)]} ${Array.from({ length: 2 + random(9) }, () => PIECES[random(PIECES.length)]).join('')}`;
    if (!asks(line)) drawn.add(line);
  }
  const lines = [...drawn];
  const known = lines.map(line => readCommands(line) ?? []);
  const quoted = text => `'${text.replace(/'/g, "'\\''")}'`;
  /** Every line in a process of its own, with a file of its own: what `&` leaves behind cannot pass for the next line. */
  const run = ({ name, file }) => new Promise((resolve, reject) => {
    const home = path.join(folder, name);
    const work = path.join(home, 'work');
    fs.mkdirSync(work, { recursive: true });
    const script = path.join(home, 'all.sh');
    fs.writeFileSync(script, lines.map((line, at) => `CALLS=${quoted(path.join(home, String(at)))} ${quoted(file)} ${name === 'zsh' ? '-f ' : ''}-c ${quoted(line)} </dev/null >/dev/null 2>&1\n`).join(''));
    const child = spawn('/bin/sh', [script], { cwd: work, env: { PATH: `${programs}:/nowhere`, HOME: '/home/u' }, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', () => setTimeout(() => resolve({ name, home, work }), 1000));
  });
  for (const { name, home, work } of await Promise.all(SHELLS.map(run))) {
    let started = 0;
    lines.forEach((line, at) => {
      const file = path.join(home, String(at));
      const calls = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\x1e').slice(1).map(call => call.split('\x1f')) : [];
      const where = `${name}: ${JSON.stringify(line)} started ${JSON.stringify(calls)}`;
      started += calls.length;
      // `&&` and `||` can leave a command out, and a pipe can start them in any order: none may be there that was not read.
      const left = known[at].map(words => words[0].text);
      for (const [program] of calls) {
        const index = left.indexOf(program);
        assert.ok(index >= 0, where);
        left.splice(index, 1);
      }
      if (known[at].length === 1 && calls.length === 1 && known[at][0].every(word => word.known)) assert.deepEqual(calls[0], known[at][0].map(word => word.text), where);
    });
    assert.ok(started > lines.length / 2, `${name} started only ${started} programs`);
    assert.deepEqual(fs.readdirSync(work), [], `${name} wrote a file`);
    ok(`${name} starts what was read and writes no file, on ${lines.length} lines drawn at random`);
  }
}
fs.rmSync(folder, { recursive: true, force: true });

console.log(`\n\x1b[32m✅ ${passed} approval except-reads checks passed\x1b[0m`);
