// `readonly` refuses the common commands that write, and applies the deny patterns set on the server.
//
// Up to 4.7.0 it refused a list of destructive commands (`rm`, `mv`, `chmod`…) and let `touch`, `cp`,
// `mkdir`, `sed -i` or `crontab -r` through (GHSA-rrpr-849w-7qr5). It also ignored the denied patterns
// that the form of a server offers in this mode.
//
// A name counts where a command starts, not anywhere on the line: `grep install dpkg.log` reads. Many
// programs read or write depending on their options, so both sides are listed here, and the ones that
// exist on every machine are run for real: what is let through must leave the folder as it was.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { evaluatePolicy } from '../src/policy.js';
import { needsApproval } from '../src/approval.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const failures = [];
function check(label, lines, judge, want) {
  const wrong = lines.filter(line => judge(line) !== want);
  if (!wrong.length) return ok(`${label} (${lines.length} lines)`);
  failures.push(`${label}: ${wrong.length} of ${lines.length}\n      ${wrong.map(line => JSON.stringify(line)).join('\n      ')}`);
}
const verdict = (command, more = {}) => evaluatePolicy({ name: 'fixture', mode: 'readonly', ...more }, 'ssh_execute', command);
const readonly = command => verdict(command).allowed;
const onWindows = command => verdict(command, { platform: 'windows' }).allowed;

// ── 1. Commands whose only purpose is to change something ─────────────────────────
check('files and folders', ['touch /srv/x', 'touch -c /dev/null/x', 'cp a b', 'mkdir -p /srv/x', 'ln -s a b', 'link a b', 'install -m 755 a /usr/local/bin/b',
  'unlink x', 'shred -u x', 'mkfifo p', 'mknod p p', 'chgrp www f', 'chattr +i f', 'setfacl -m u:b:rw f', 'patch -p1', 'scp a host:b', 'split big part',
  'vi f', 'nano f', 'echo x | sponge f'], readonly, false);
check('accounts and scheduled work', ['useradd bob', 'userdel -r bob', 'usermod -s /bin/sh bob', 'groupadd g', 'passwd bob', 'chpasswd', 'crontab -r', 'crontab jobs.txt',
  'echo "* * * * * x" | crontab -', 'crontab -u bob -e', 'at now', 'atrm 3', 'visudo'], readonly, false);
check('the machine', ['mount /dev/sdb1 /mnt', 'mount -o remount,rw /', 'mount -a', 'umount /mnt', 'swapoff -a', 'sysctl -w net.ipv4.ip_forward=1',
  'sysctl net.ipv4.ip_forward=1', 'sysctl -p', 'modprobe x', 'iptables -A INPUT -j DROP', 'iptables -F', 'iptables -t nat -F', 'iptables-restore', 'nft flush ruleset',
  'ufw disable', 'ufw allow 22', 'firewall-cmd --add-port=80/tcp', 'ip link set eth0 down', 'ip addr add 10.0.0.1/24 dev eth0', 'hostnamectl set-hostname x',
  'timedatectl set-timezone UTC', 'hostname newname', 'date -s 2020-01-01', 'date --set=2020-01-01', 'lvremove vg/x', 'setenforce 0'], readonly, false);

check('what several programs share', ['sort -o f f', 'openssl genrsa -out key.pem 2048', 'yq -i .a=1 f.yml', 'journalctl --vacuum-time=1d', 'journalctl --rotate', 'dmesg -c', 'nginx -s reload', 'apachectl graceful',
  'brew services restart x', 'redis-cli FLUSHALL', 'redis-cli -h h -n 2 del k', 'redis-cli config set a b', 'kubectl debug x', 'rename s/a/b/ *'], readonly, false);
check('what a program runs for you', ['busybox touch x', 'chroot /mnt touch x', 'strace -f -o /tmp/t touch x', 'nsenter -t 1 -m touch x', 'taskset -c 0 cp a b', 'ip netns exec n touch x', 'ssh host touch x',
  "ssh -p 22 -o A=b user@host 'cd /srv && touch x'", 'sshpass -p x ssh host mkdir y', 'sshpass -p x ssh host docker exec c touch y'], readonly, false);

// ── 2. Programs that read or write, by what they are asked ─────────────────────────
check('programs asked to write', ['sed -i s/a/b/ f', "sed -i.bak 's/a/b/' f", "sed -E -i 's/a/b/' f", "sed -ni '/x/p' f", "sed --in-place 's/a/b/' f", "sed --in-place=.bak -e 's/a/b/' f",
  "sed -e 's/a/b/' -i f", "sed 's/a/b/' f -i", 'perl -i -pe s/a/b/ f', 'perl -pi.bak -e s/a/b/ f', "ruby -i -pe '$_.upcase!' f", 'find . -delete', "find . -name '*.log' -delete",
  "find . -exec grep -q x {} \\; -delete", 'find . -fprint list', 'tar xf a.tar', 'tar -xzf a.tgz -C /srv', 'tar --extract -f a.tar', 'tar czf a.tgz dir', 'tar -czf a.tgz dir',
  'tar rf a.tar b', 'tar --delete -f a.tar b', 'unzip a.zip', 'unzip -o a.zip -d /srv', 'zip a.zip b', 'gzip f', 'gzip -9 f', 'gunzip f.gz', 'xz f', 'bzip2 f', 'zstd f',
  'curl -o f http://x', 'curl -O http://x/f', 'curl -sSLo f http://x', 'curl -fsSLO http://x/f', 'curl --output f http://x', 'curl --output=f http://x', 'curl -s http://x -o /srv/f',
  'wget http://x/f', 'wget -q http://x/f', 'wget -O f http://x', 'wget -qO /srv/f http://x', 'rsync -a a/ b/', 'rsync -a --delete a/ host:b/'], readonly, false);
check('version control', ['git pull', 'git -C /srv/app pull', 'git -c a.b=c pull --rebase', 'git checkout main', 'git checkout -- .', 'git switch x', 'git restore f', 'git add .',
  'git commit -m "x"', 'git merge x', 'git rebase x', 'git push', 'git stash', 'git stash pop', 'git reset HEAD~1', 'git branch -D x', 'git branch new', 'git tag v1', 'git tag -d v1',
  'git clone http://x', 'git init', 'git rm f', 'git apply p', 'git config user.name x', 'git config --unset user.name', 'git remote add o http://x', 'git worktree add d'], readonly, false);
check('containers', ['docker run x', 'docker run --rm -v /:/h alpine cat /h/x', 'docker pull x', 'docker start x', 'docker cp a c:/b', 'docker rmi x', 'docker build .', 'docker image pull x',
  'docker volume create x', 'docker network connect n c', 'docker compose up -d', 'docker compose -f a.yml pull', 'docker-compose up -d', 'docker exec c touch /x',
  'docker exec -it -u root c touch /x', 'docker exec -e A=1 c env B=2 cp a b', "docker exec c sh -c 'touch /x'", 'docker compose exec web mkdir x', 'podman run x',
  'kubectl delete pod x', 'kubectl -n prod apply -f a.yml', 'kubectl scale deploy/x --replicas=0', 'kubectl rollout restart deploy/x', 'kubectl exec pod -- touch /x',
  'kubectl exec -it pod -c web -- touch /x', 'helm upgrade a b'], readonly, false);
check('packages and services', ['apt-get autoremove', 'apt full-upgrade', 'apt-get clean', 'yum erase x', 'dnf reinstall x', 'apk add x', 'pacman -S x', 'pacman -Syu', 'pacman -R x', 'snap install x',
  'brew install x', 'dpkg -i x.deb', 'dpkg --purge x', 'rpm -ivh x.rpm', 'rpm -e x', 'zypper in x', 'npm ci', 'npm i x', 'npm update', 'yarn', 'yarn add x', 'pnpm install', 'gem install x',
  'composer install', 'systemctl kill x', 'systemctl unmask x', 'systemctl daemon-reload', 'systemctl reload-or-restart x', 'systemctl --user edit x', 'supervisorctl restart all',
  'pm2 restart all', 'service nginx force-reload', 'launchctl unload x'], readonly, false);
check('SQL that writes', ['mysql -e "DROP DATABASE x"', 'mysql -u root db -e "delete from t"', 'mysql --execute="UPDATE t SET a=1"', 'mysql -e "SELECT 1; TRUNCATE t"', 'psql -c "DELETE FROM t"',
  'psql -d db --command "ALTER TABLE t ADD a int"', 'psql -c "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d"', 'psql -c "/* x */ INSERT INTO t VALUES (1)"',
  'sqlite3 a.db "DELETE FROM t"', 'mysqladmin shutdown', 'dropdb x'], readonly, false);

// ── 3. The same, however the name is reached ──────────────────────────────────────
check('behind another command, a path, a variable or a spelling', ['ls; touch x', 'true && cp a b', 'ls | xargs touch', "ls | xargs -I{} cp {} /srv", 'env A=1 touch x', 'A=1 touch x', 'nohup touch x &',
  'timeout 5 touch x', 'nice -n 5 touch x', 'time touch x', '/usr/bin/touch x', '/bin/cp a b', 'find . -exec touch {} +', 'find . -exec sed -i s/a/b/ {} +', 'if true; then touch x; fi',
  'for f in a b; do touch $f; done', '(touch x)', '{ touch x; }', 'echo $(touch x)', 'echo `touch x`', 't""ouch x', '\\touch x', '"touch" x', 'to${u}uch x', 'c=touch; $c x', "sh -c 'touch x'",
  "bash -lc 'cd /srv && touch x'", 'eval touch x', '{touch,x}', 'touch\tx', '! touch x', '2>/dev/null touch x', 'touch 2>/dev/null x', 'flock l touch x', 'command touch x', "watch -n1 'touch x'", "find . -exec sh -c 'touch \"$1\"' _ {} \\;", "ls | xargs -I{} sh -c 'touch {}'", 'parallel touch ::: a b', 'cd /srv &&\n touch x', 'ls # it\'s here\ntouch x', 'x=$(touch f)', 'bash <<E\ntouch x\nE'], readonly, false);
// Up to 4.7.0 the older list missed these too, with `rm`: a script kept by `trap`, a name given behind a redirection, and
// both after a line whose quotes the reader can take for others.
const HIDDEN = ["trap 'NAME v' EXIT", "trap -- 'NAME v' 0", '2>/dev/null c=NAME; $c v', "cat <<E\n'\nE\nc=NAME; $c v", "echo $'\\''\nc=NAME; $c v", "cat <<E\n'\nE\nsh -c 'NAME v'", "echo $'\\''\nsh -c 'NAME v'",
  "c=NAME; eval '$c v'", "export c=NAME; sh -c '$c v'", 'c=NAME; sh -c "$c v"', 'case x in x) NAME v;; esac', 'case x in y) :;; x)NAME v;; esac', "cat <<E\n'\nE\neval 'NAME v'", "sh <<E\n'$u'NAME v\nE"];
check('a script or a name kept for later', HIDDEN.flatMap(line => ['touch', 'rm'].map(name => line.replace('NAME', name))), readonly, false);
check('approval asks about the same lines', HIDDEN.map(line => line.replace('NAME v', 'rm -rf v').replace('NAME', 'rm').replace('$c v', '$c -rf v')), line => needsApproval({ name: 'a', approval: 'destructive' }, 'ssh_execute', line), true);
// `$""` and `$''` are empty to bash. dash keeps the `$` of both and zsh that of the first, and a script reads it again:
// `eval to$""@uch v` runs `to$@uch v` there, which is `touch v`.
const KEPT = ['""', "''"].flatMap(quotes => [`eval A$${quotes}@B v`, `c=A$${quotes}@B; eval $c v`, `x=B; eval A$${quotes}x v`, `sh -c "eval A\\$${quotes.replaceAll('"', '\\"')}@B v"`, `trap A$${quotes}@B EXIT`]);
const kept = (name, rest) => KEPT.map(line => line.replace('A', name[0]).replace('B', name.slice(1)).replace(' v', ` ${rest}`));
check('a dollar that some shells keep in front of quotes', [...kept('touch', 'v'), ...kept('rm', 'v')], readonly, false);
check('here-documents whose lines join once they are expanded', ['sh <<E\nto\\\\$@\nuch v\nE', "ls # it's\nsh <<E\nto\\\\$@\nuch v\nE", 'sh <<E\nto\\\\${u}\nuch v\nE'], readonly, false);
check('approval asks about it too', kept('rm', '-rf v').filter(line => line.includes('-rf')), line => needsApproval({ name: 'a', approval: 'destructive' }, 'ssh_execute', line), true);
// `-Iseconds` is a way to write the date, not `-s` behind other letters. Refused from 4.8.0 to 4.9.0.
check('the date, written with its hours or seconds', ['date -Iseconds', 'date -Iminutes', 'date -Ihours', 'date -Ins', 'date -u -Iseconds'], readonly, true);
check('and the clock is still not set', ['date -Iseconds -s 2020-01-01', 'date -us 2020-01-01', 'date -Is 010112002027'], readonly, false);
check('such quotes where nothing is written', ["sh -c $'echo it\\'s fine'", 'eval echo $"a"', "bash -c $'grep -E \"touch\" f\\nls'", "eval printf $'%s\\n' x", 'echo to$""@uch', "echo $'touch\\tx'"], readonly, true);
check('scripts and names that only read', ["trap 'echo bye' EXIT; ls", 'trap - INT', "x=$(date); trap 'echo $x' EXIT", "cat <<E\nit's\nE\nsh -c 'grep touch f'", "cat <<E\nit's\nE\nc=ls; $c -l", '2>/dev/null c=ls; $c v', "c=ls; eval '$c -l'",
  'case $1 in install) echo a;; *) ls;; esac', "case x in 'cp') echo b;; esac", 'man trap', 'grep eval f'], readonly, true);
check('a name in capitals, which macOS runs all the same', ['TOUCH x', 'Rm -rf x', 'RM x', '/bin/RM x', 'ls | xargs RM', 'SED -i s/a/b/ f'], readonly, false);

// ── 4. What reads goes on as before ──────────────────────────────────────────────
check('reading', ['ls -la', 'cat /etc/hosts', 'grep install /var/log/dpkg.log', 'grep touch notes.txt', 'grep -rn "cp " src', 'grep -E "mount|patch" /var/log/syslog', 'man touch', 'which cp', 'command -v touch',
  'type install', 'ls install', 'cat patch', 'cd link && ls', 'journalctl -u nginx -n 50', "sed -n '1,20p' f", "sed 's/a/b/' f", "sed -e 's/-i/x/' f", "sed -n -e '/install/p' f", "perl -ne 'print if /x/' f",
  "perl -Mstrict -ne 'print' f", 'perl script.pl -i', "awk '{print $1}' f", "find . -name '*.log' -mtime +3", 'find . -type f -exec grep -l x {} +', 'find . -name touch', 'stat f', 'du -sh /srv', 'df -h',
  'tar tf a.tar', 'tar -tzf a.tgz', 'tar xOf a.tar f', 'tar czf - dir | wc -c', 'unzip -l a.zip', 'unzip -p a.zip f', 'gzip -l f.gz', 'gzip -dc f.gz', 'gunzip -c f.gz', 'cat f | gzip | wc -c', 'zcat f.gz', 'xz -l f.xz',
  'curl http://x', 'curl -s http://x', "curl -s -o /dev/null -w '%{http_code}' http://x", 'curl -sSo /dev/null http://x', 'curl -s -o - http://x', 'curl -s -o /tmp/f http://x', "curl -H 'X-Output: -o f' http://x", 'curl -I http://x',
  'curl -s http://x > /tmp/f', 'wget -qO- http://x', 'wget -q -O - http://x', 'wget -O /dev/null http://x', 'wget --spider http://x', 'rsync -an a/ b/', 'rsync --dry-run -a a/ b/', 'rsync --list-only host:a/',
  'crontab -l', 'crontab -l -u bob', 'crontab -u bob -l', 'passwd -S bob', 'mount', 'mount -l', 'mount -t ext4', 'mount | grep srv', 'mount 2>/dev/null', 'sysctl net.ipv4.ip_forward', 'sysctl -a', 'iptables -L -n', 'iptables -nvL',
  'iptables -t nat -S', 'nft list ruleset', 'ufw status verbose', 'firewall-cmd --list-all', 'ip a', 'ip addr show', 'ip -br link', 'ip route get 1.1.1.1', 'hostnamectl', 'hostnamectl status', 'timedatectl', 'hostname', 'hostname -f',
  'date', 'date +%F', "date -d '1 day ago' +%F", "date --date='1 day ago' +%F", 'date -u', 'visudo -c', 'id', 'whoami', 'uptime', 'ps aux', 'top -bn1', 'ss -tlnp', 'free -m', 'lsblk', 'env', 'printenv PATH', 'mktemp -u'], readonly, true);
check('programs asked to read', ['git status', 'git -C /srv/app status', 'git log --oneline -5', 'git log --grep=checkout', 'git diff', 'git show HEAD', 'git branch', 'git branch -a', 'git branch --contains HEAD', 'git branch -vv',
  'git tag', "git tag -l 'v*'", 'git remote -v', 'git remote get-url origin', 'git stash list', 'git config --get user.name', 'git config -l', 'git config user.name', 'git worktree list', 'git fetch --dry-run', 'git blame f', 'git ls-files',
  'docker ps', "docker ps --format '{{.Names}}'", 'docker logs --tail 50 c', 'docker inspect c', 'docker images', 'docker image ls', 'docker compose ps', 'docker compose -f a.yml logs web', 'docker compose config', 'docker stats --no-stream',
  'docker exec c cat /etc/hosts', 'docker exec -it c ls -la', 'docker exec -u root c env', "docker exec c sh -c 'cat /x | grep install'", 'docker compose exec -T web ls', 'docker exec c psql -c "SELECT 1"',
  'kubectl get pods', 'kubectl -n prod get pods -o wide', 'kubectl describe pod x', 'kubectl logs x', 'kubectl exec x -- cat /etc/hosts', 'kubectl rollout status deploy/x', 'kubectl config view', 'helm list',
  'apt list --installed', 'apt-cache policy x', 'apt show x', 'yum list installed', 'dnf info x', 'dpkg -l', 'dpkg -L x', 'dpkg -S /bin/ls', 'rpm -qa', 'rpm -qi x', 'pacman -Q', 'pacman -Ss x', 'apk info', 'brew list', 'brew services list', 'snap list',
  'npm ls', 'npm view x', 'npm run', 'npm outdated', 'yarn --version', 'yarn list', 'pip list', 'gem list', 'composer show', 'systemctl status nginx', 'systemctl list-units --type=service', 'systemctl is-active nginx', 'systemctl cat nginx', 'systemctl show -p ActiveState nginx',
  'service nginx status', 'service --status-all', 'supervisorctl status', 'pm2 list', 'pm2 logs --nostream', 'launchctl list',
  'mysql -e "SHOW TABLES"', 'mysql -e "SELECT * FROM t WHERE action = \'delete\'"', 'mysql -N -e "SELECT update_time FROM t"', 'psql -c "SELECT 1"', 'psql -l', "psql -Atc 'select now()'", 'psql -c "SELECT \'x; drop\' AS created"',
  'psql -c "WITH a AS (SELECT 1) SELECT * FROM a"', 'sqlite3 a.db "SELECT * FROM t"', 'mysqladmin status', 'mysqldump db | head'], readonly, true);
check('the same programs, asked to read', ['sort f', 'sort -t: -k2 f', 'sort -o /tmp/f f', 'openssl x509 -in c.pem -noout -dates', 'openssl s_client -connect h:443', 'yq .a f.yml', 'journalctl --since today', 'dmesg -T', 'nginx -t', 'nginx -T',
  'apachectl configtest', 'brew services list', 'redis-cli info', 'redis-cli -h h get set', 'redis-cli config get maxmemory', 'redis-cli --scan', 'busybox ls', 'chroot /mnt ls touch', 'strace -c ls', 'ip netns exec n ss -tlnp', 'ip netns list',
  'ssh host uptime', "ssh -p 22 host 'grep touch /x | tail'", 'ssh host', 'ssh -V'], readonly, true);
// Quotes, comments and here-documents make the reader look at the line in several ways: the words stay text in all of them.
check('names inside longer lines', ['grep -E "^(touch|cp) " f', "grep -E '(cp|ln|install) ' f; echo $(date)", "awk '/install/ {print $1}' f", "awk 'BEGIN { install = 1 } { print install }' f", "sed -n '/^install/,/^}/p' f",
  'ps aux | grep "[c]p "', 'echo "(touch x)"', "ls # it's here\n# install foo\nls", "echo 'a; cp b c' | wc -c", "docker logs c 2>&1 | grep -iE 'patch|mount' | tail -5", 'echo "patch: $(uname -r)"', "printf 'touch %s\\n' x",
  "psql -c \"SELECT * FROM t WHERE a = 'install; touch'\"", "find . -name 'install*' -o -name 'touch*'", 'journalctl -u ssh | awk \'{ if ($5 ~ "link") print }\'', "git log --format='%h %s' -- install", 'echo a &&\n echo touch',
  'LC_ALL=C ls touch', 'echo "$(hostname) mount ok"', 'x=$(grep touch f); echo "$x"', 'if grep -q install f; then echo yes; else echo no; fi', 'while read l; do echo "$l"; done < f', 'ls -la /usr/bin/touch /bin/cp', 'file /bin/ln', 'type cp ln'], readonly, true);
check('a line that holds the names as text', ['echo "touch x"', "echo 'cp a b; touch c'", 'grep "sed -i" notes', 'echo done # touch x', "cat <<'E' | wc -l\nhello\nE", 'echo touch', 'echo install patch mount',
  'printf "%s\\n" touch', 'test -f touch && echo yes', '[ -e cp ] && echo yes', 'for f in touch cp; do echo $f; done', 'case cp in cp) echo a;; esac'], readonly, true);

// ── 5. The shell agrees ────────────────────────────────────────────────────────────
if (process.platform !== 'win32') {
  const box = fs.mkdtempSync('/tmp/ssm-writes-mcp-ssh-manager-');
  const work = path.join(box, 'work');
  const run = line => spawnSync('/bin/sh', ['-c', line], { cwd: work, env: { PATH: '/usr/bin:/bin', HOME: box }, input: 'x\n', timeout: 10000 });
  const reset = () => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(path.join(work, 'dir'), { recursive: true });
    for (const name of ['a', 'f', 'dir/g']) fs.writeFileSync(path.join(work, name), 'a\n');
    run('tar cf a.tar dir a; gzip -c a > z.gz');
    for (const name of ['a', 'f', 'dir/g', 'dir', 'a.tar', 'z.gz', '.']) fs.utimesSync(path.join(work, name), 1e9, 1e9);
  };
  const picture = () => {
    const seen = [];
    const walk = (folder, prefix) => {
      for (const name of fs.readdirSync(folder).sort()) {
        const at = path.join(folder, name);
        const stat = fs.lstatSync(at);
        seen.push(`${prefix}${name} ${stat.mode} ${stat.nlink} ${stat.mtimeMs} ${stat.isFile() ? fs.readFileSync(at).toString('base64') : ''}`);
        if (stat.isDirectory()) walk(at, `${prefix}${name}/`);
      }
    };
    walk(work, '');
    return seen.join('\n');
  };
  const changes = line => { reset(); const before = picture(); run(line); return picture() !== before; };

  const WRITE = ['touch x', 'cp a b', 'mkdir x', 'ln -s a b', 'ln a b', 'mkfifo p', "sed -i.bak 's/a/b/' f", 'perl -pi -e s/a/b/ f', 'find . -name g -delete', 'tar xf a.tar -C dir', 'tar cf n.tar a', 'gzip f', 'gunzip z.gz',
    'ls | xargs touch', 'env A=1 touch x', '/usr/bin/touch x', 'find . -name g -exec touch {} +', 'for n in p q; do touch $n; done', "sh -c 'touch x'", 't""ouch x', 'c=touch; $c x', 'touch 2>/dev/null x', '! touch x', '(touch x)'];
  const READ = ['ls -la', 'cat a', 'grep touch a', "sed 's/a/b/' f", "sed -n '1p' f", 'perl -ne print f', 'find . -name g', 'find . -type f -exec grep -l a {} +', 'tar tf a.tar', 'tar xOf a.tar a', 'tar cf - dir | wc -c', 'gzip -l z.gz', 'gzip -dc z.gz',
    'gunzip -c z.gz', 'cat a | gzip | wc -c', "date -d '1 day ago' +%F", 'date +%F', 'mount', 'hostname', 'echo touch x', "echo 'cp a b; touch c'", 'echo done # touch x', 'command -v touch', 'for n in touch cp; do echo $n; done'];
  const idle = WRITE.filter(line => !changes(line));
  assert.deepEqual(idle, [], 'every one of these must change the folder, or it proves nothing');
  check('what is refused changes the folder', WRITE, readonly, false);
  const busy = READ.filter(line => readonly(line) && changes(line));
  assert.deepEqual(busy, [], 'a line that is let through changed the folder');
  check('what is let through leaves the folder as it was', READ, readonly, true);
  fs.rmSync(box, { recursive: true, force: true });
}

// ── 6. Windows ─────────────────────────────────────────────────────────────────────
check('PowerShell and cmd.exe commands that write', ['Remove-Item C:\\x', 'remove-item -Recurse C:\\x', 'Set-Content a.txt x', 'New-Item x -ItemType File', 'Copy-Item a b', 'Get-Process x | Stop-Process', 'Restart-Service w3svc',
  'Get-ChildItem | ForEach-Object { Remove-Item x }', 'del a.txt', 'copy a b', 'md x', 'ren a b', 'Invoke-WebRequest http://x -OutFile f', 'taskkill /im x', 'reg add HKLM\\x', 'net stop w3svc', 'sc.exe stop x'], onWindows, false);
check('PowerShell commands that read', ['Get-ChildItem', 'Get-Service | Where-Object Status -eq Running', 'Get-Content a.txt', 'dir', 'type a.txt', 'Set-Location C:\\x', 'Get-Date | Out-String', 'New-TimeSpan -Days 1',
  'Get-Process | Sort-Object CPU | Select-Object -First 5', 'Get-Process | Format-Table', 'Start-Sleep 1', 'ipconfig /all', 'net user', 'reg query HKLM\\x', 'sc.exe query x', 'tasklist'], onWindows, true);

// ── 7. The deny patterns of the server ─────────────────────────────────────────────
const denying = (command, mode = 'readonly') => evaluatePolicy({ name: 'denying', mode, denyPatterns: ['^cat /etc/shadow', 'secret', '(['] }, 'ssh_execute', command);
check('a denied pattern is refused in readonly', ['cat /etc/shadow', 'ls; cat /etc/shadow', 'c""at /etc/shadow', 'grep x secret.txt', "sh -c 'cat /etc/shadow'"], command => denying(command).allowed, false);
check('what no pattern denies goes on', ['cat /etc/hosts', 'ls'], command => denying(command).allowed, true);
assert.match(denying('cat /etc/shadow').reason ?? '', /mode: readonly\).*DENY pattern/);
assert.equal(denying('cat /etc/shadow', 'unrestricted').allowed, true, 'unrestricted has no filter');
ok('the refusal names the pattern, and unrestricted still filters nothing');

// ── 8. What it says, and what stays as it was ───────────────────────────────────────
for (const [command, name] of [['touch x', 'touch'], ['ls; sed -i s/a/b/ f', 'sed'], ['docker exec c touch x', 'touch'], ['git pull', 'git']]) {
  const { reason = '' } = verdict(command);
  assert.ok(reason.includes('(mode: readonly)') && reason.includes(`"${name}"`), `${command}: ${reason}`);
}
ok('the refusal names the command');
for (const command of ['touch x', 'cp a b', 'mkdir x', 'git pull', 'docker exec c ls', 'crontab -l', 'sed -i s/a/b/ f']) {
  assert.equal(needsApproval({ name: 'a', approval: 'destructive' }, 'ssh_execute', command), false, command);
  assert.equal(evaluatePolicy({ name: 'a' }, 'ssh_execute', command).allowed, true, command);
  assert.equal(evaluatePolicy({ name: 'r', mode: 'restricted', allowPatterns: ['.*'] }, 'ssh_execute', command).allowed, true, command);
}
ok('approval, unrestricted and restricted judge these commands as before');

for (const hostile of ['eval ', 'eval a ', 'eval a; ', "sh -c 'x' ", 'sh -c ', 'trap a ', 'c=a; $c ', 'case x in ', 'a) ', 'ssh -p 1 a ', 'busybox ', 'env ', 'xargs sed ', 'docker exec c ', 'sed -n ', 'tar t ', 'git -C a ', 'find . -exec ', 'curl -s ', 'mysql -e "SELECT 1;" ', 'kubectl exec p -- ']) {
  for (const head of ['', 'cat <<E\nx\nE\n']) {
    const line = head + hostile.repeat(Math.ceil(60000 / hostile.length));
    const started = Date.now();
    readonly(line);
    assert.ok(Date.now() - started < 4000, `${JSON.stringify(head + hostile)} repeated took ${Date.now() - started} ms`);
  }
}
ok('long hostile lines are read in bounded time');

if (failures.length) {
  console.error(`\n${failures.map(each => `  ✗ ${each}`).join('\n')}`);
  process.exit(1);
}
console.log(`\n✅ readonly write tests passed (${passed} checks)`);
