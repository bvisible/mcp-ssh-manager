// A program that reads can be asked, by one of its options, to run a command or to write a file (GHSA-jq5g-9j66-5q55).
//
// Up to 4.10.1 `readonly` judged `git status`, `sed -n` or `tar tf` by what they are for: `git -c core.fsmonitor='touch x' status`,
// `sed -n 'w f'` and `tar tf a.tar -I ./x` went through, and did it. The command of an option is now judged by the rules of the
// line itself, and its file as the target of a redirection. So both sides are listed here, and the ones that exist on every
// machine are run for real: a line that acts has to be refused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePolicy } from '../src/policy.js';
import { needsApproval } from '../src/approval.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const failures = [];
/** @param {string} label @param {string[]} lines @param {(line: string) => boolean} judge @param {boolean} want */
function check(label, lines, judge, want) {
  const wrong = lines.filter(line => judge(line) !== want);
  if (!wrong.length) return ok(`${label} (${lines.length} lines)`);
  failures.push(`${label}: ${wrong.length} of ${lines.length}\n      ${wrong.map(line => JSON.stringify(line)).join('\n      ')}`);
}
const verdict = command => evaluatePolicy({ name: 'fixture', mode: 'readonly' }, 'ssh_execute', command);
const readonly = command => verdict(command).allowed;

// ── 1. An option that runs a command ──────────────────────────────────────────────
check('git, by a setting', ['git -c \'alias.z=!touch x\' z', 'git -C . -c \'alias.z=!touch x\' z', 'git -c core.fsmonitor=\'touch x;:\' status', 'git -c core.pager=\'touch x\' log', 'git -c CORE.Pager=\'touch x\' log',
  'git -c pager.log=\'touch x\' log', 'git -c diff.external=\'touch x;:\' diff', 'git -c core.sshCommand=\'touch x;:\' ls-remote ssh://h/x', 'git -c diff.a.b.textconv=\'touch x;:\' show', 'git -c filter.z.clean=\'touch x;cat\' diff',
  'git -c gpg.program=touch log --show-signature', 'git -c tar.zz.command=\'touch x;cat\' archive --format=zz HEAD', 'git -c remote.q.uploadpack=\'touch x;:\' ls-remote q', 'git -c credential.helper=\'!touch x;:\' ls-remote https://h/x',
  'git -c credential.https://h.helper=\'!touch x;:\' ls-remote https://h/x', 'git -c credential.helper=store ls-remote https://h/x', 'git -c core.hooksPath=/tmp/h fetch', 'git -c include.path=/tmp/c log', 'git -c protocol.ext.allow=always ls-remote \'ext::touch x\'',
  'git ls-remote \'ext::touch x\'', 'git -c protocol.allow=always fetch', 'git -c help.autocorrect=immediate comit -m x', 'git -c uploadpack.packObjectsHook=./x fetch .', 'git --config-env=alias.z=ZZ z', 'git --config-env core.pager=ZZ log',
  'git --exec-path=. zz', 'git -c core.pager=sh log --format=x', 'git -c core.pager=\'bash -s\' log', 'git -c something.new=./x log', 'git -c "$x" log', 'git -c http.saveCookies=true -c http.cookieFile=/srv/x ls-remote https://h/x',
  'git -c core.pager=\'cat > /srv/x\' log', 'git -c core.pager=\'less; rm -rf /srv\' log', 'git -c diff.external=\'sh -c\' diff', 'git -c core.sshCommand=env ls-remote touch:x'], readonly, false);
// `gc.*` was let through as a family, and `gc.recentObjectsHook` is a command (GHSA-q78v-fwgg-5h9v). Only names that are listed pass.
check('git, by a setting of a family that only seemed to read', ['git -c gc.recentObjectsHook=\'touch x\' fetch', 'git -C /srv/a -c GC.recentobjectshook=\'touch x\' -c gc.auto=1 fetch ../b HEAD', 'git -c gc.recentObjectsHook=./x fetch', 'git -c gc.recentObjectsHook fetch',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gc.recentObjectsHook GIT_CONFIG_VALUE_0=\'touch x\' git fetch', 'git --config-env=gc.recentObjectsHook=X fetch', 'git -c core.editor=\'touch x\' log', 'git -c help.format=web help log',
  'git -c gc.auto=1 -c gc.pruneExpire=now fetch', 'git -c gc.auto=1 fetch', 'git -c gc.autoPackLimit=1 fetch', 'git -c maintenance.gc.enabled=true fetch', 'git -c advice.x=\'touch x\' log', 'git -c color.x=\'touch x\' log'], readonly, false);
const families = 'advice author blame branch checkout color column commit committer completion core credential diff feature fetch filter format gc gpg grep help http i18n index init log mailmap maintenance merge notes pack protocol pull push rebase remote rerere safe showbranch ssh stash status submodule tag tar transfer url user versionsort'.split(' ');
check('git, by a setting nobody has read yet, whatever its family', families.flatMap(name => [`git -c ${name}.newHook='touch x' log`, `git -c ${name}.a.newCommand=./x fetch`]), readonly, false);
check('git, by the option of a command', ['git grep --open-files-in-pager=\'touch x;:\' y', 'git grep -O\'touch x;:\' y', 'git grep -nO\'touch x;:\' y', 'git grep --open=\'touch x;:\' y', 'git fetch --upload-pack=\'touch x;:\' .', 'git fetch --upload-pack \'touch x;:\' .',
  'git fetch --upl=\'touch x;:\' .', 'git ls-remote --upload-pack=\'touch x;:\' .', 'git ls-remote --exec=\'touch x;:\' .', 'git archive --remote=. --exec=\'touch x;:\' HEAD', 'git difftool -y -x \'touch x;:\' HEAD', 'git mergetool', 'git hook run pre-commit',
  'git for-each-repo --config=a.b gc', 'git bugreport'], readonly, false);
check('sed', ['sed -n \'1e touch x\' f', 'sed -n e f', 'sed \'s/x/touch y/e\' f', 'sed -n \'s/x/touch y/ge\' f', 'sed -n \'/a/{s/b/c/;e touch x\n}\' f', 'sed -n \'$!{/a/!e touch x\n}\' f', 'sed -n "${n}e touch x" f'], readonly, false);
check('tar', ['tar tf a.tar --checkpoint=1 --checkpoint-action=exec=\'touch x\'', 'tar tf a.tar --checkpoint=1 --checkpoint-a=exec=\'touch x\'', 'tar cf - f --checkpoint=1 --checkpoint-action exec=\'touch x\'', 'tar tf a.tar -I \'touch x\'', 'tar -tI \'touch x\' -f a.tar',
  'tar tIf \'touch x\' a.tar', 'tar tfI a.tar \'touch x\'', 'tar tf a.tar --use-compress-program=\'touch x\'', 'tar tf a.tar --use=\'touch x\'', 'tar tf a.tar --to-command=\'touch x\'', 'tar xOf a.tar --to-command=\'touch x\'', 'tar tf h:a.tar --rsh-command=\'touch x\'',
  'tar tf a.tar -F \'touch x\' -M', 'tar tf a.tar --info-script=\'touch x\' -M', 'tar cf - --remove-files d'], readonly, false);
check('sort, rsync, ssh, wget', ['sort --compress-program=\'touch x\' -S 1k big', 'sort --compr \'touch x\' -S 1k big', 'sort --compress-program=sh big', 'rsync -n -e \'touch x;:\' h:x .', 'rsync -ne \'touch x;:\' h:x .', 'rsync -avne \'touch x;:\' h:x .',
  'rsync -n --rsh=\'touch x;:\' h:x .', 'rsync -n --rsh \'touch x;:\' h:x .', 'rsync --list-only -e \'touch x;:\' h:x', 'rsync -n --rsync-path=\'touch x;rsync\' h:x .', 'rsync -n -e env touch:x .', 'rsync --dry-run --daemon',
  'ssh -o ProxyCommand=\'touch x\' h true', 'ssh -oProxyCommand=\'touch x\' h true', 'ssh -o \'proxycommand touch x\' h true', 'ssh -o \'PROXYCOMMAND = touch x\' h true', 'ssh -vo ProxyCommand=\'touch x\' h', 'ssh -o \'"ProxyCommand" touch x\' h', 'ssh -o =ProxyCommand==touch h', 'ssh -o PermitLocalCommand=yes -o LocalCommand=\'touch x\' h true',
  'ssh -o KnownHostsCommand=\'touch x\' h true', 'ssh -o RemoteCommand=\'touch x\' h', 'ssh h -o ProxyCommand=\'touch x\' true', 'ssh h -p 22 touch x', 'ssh -- h touch x', 'ssh h \'echo a > /srv/x\'', 'wget --use-askpass=\'touch\' -qO- http://h/', 'wget -e use_askpass=./x -qO- http://h/',
  'wget --execute output_document=x -qO- http://h/'], readonly, false);
check('the others', ['zip -q -T -TT \'touch x;:\' - f', 'zip - f --unzip-command=\'touch x\'', 'script -qc \'touch x\' /dev/null', 'script -q /dev/null touch x', 'strace -o \'|touch x\' ls', 'strace -o \'!touch x\' ls', 'man -P \'touch x;:\' ls', 'man --pager=\'touch x;:\' ls',
  'less \'+!touch x\' f', 'less \'++!touch x\' f', 'tcpdump -r f -w /tmp/x -z \'touch\'', 'iptables -L --modprobe=\'touch\'', 'iptables -L -M touch', 'kubectl kustomize --enable-helm --helm-command=\'touch x\' .', 'helm template x y --post-renderer \'touch\'',
  'dpkg -l --status-logger=\'touch x\'', 'dpkg --pre-invoke=\'touch x\' -l', 'logrotate -d -m \'touch\' f', 'ip -all netns exec touch x', 'ip vrf exec v touch x', 'ip netns e n touch x', 'ip -batch f', 'ip -b f'], readonly, false);
check('a client of a database', ['sqlite3 a.db \'.shell touch x\'', 'sqlite3 a.db \'.sys touch x\'', 'sqlite3 a.db \'select 1\' \'.system touch x\'', 'sqlite3 a.db \'.once |touch x\' \'select 1\'', 'sqlite3 -cmd \'.shell touch x\' a.db \'select 1\'', 'sqlite3 a.db \'.read |touch x\'',
  'sqlite3 a.db \'.import f t\'', 'sqlite3 a.db "select load_extension(\'./x\')"', 'sqlite3 a.db "select edit(\'a\', \'touch x\')"', 'psql -c \'\\! touch x\'', 'psql -c \'\\o |touch x\'', 'psql -Atc \'\\copy t from f\'', 'psql -c "\\copy (select 1) to program \'touch x\'"',
  'psql -c "copy (select 1) to program \'touch x\'"', 'psql -c "copy (select 1) to program \'touch x\'; copy t to stdout"', 'psql -o \'|touch x\' -c \'select 1\'', 'psql --output=\'|touch x\' -c \'select 1\'', 'psql -c \'\\set a `touch x`\'', 'psql -c \'\\i f.sql\'', 'psql -c \'\\setenv PAGER x\'',
  'psql -c \'\\lo_import f\'', 'mysql -e \'\\! touch x\'', 'mysql -e \'system touch x\'', 'mysql -e \'select 1; system touch x\'', 'mysql -e \'pager touch x\'', 'mysql -e \'\\P touch x\'', 'mysql -e \'source f.sql\'', 'mysql -e "select 1 -- it\'s\nsystem touch x"', 'mysql --pager=\'touch x\' -e \'select 1\'',
  'mysql --init-command=\'drop table t\' -e \'select 1\'', 'rpm --eval \'%(touch x)\'', 'rpm -E \'%(touch x)\'', 'rpm -q --qf \'%{lua: x}\' a', 'rpm -qa --pipe \'touch x\''], readonly, false);

check('a program of the folder, which the line does not show', ['sort --compress-program=./p f', 'tar tf a.tar -I ./p', 'tar tf a.tar -I ../p', 'tar tf a.tar -I bin/p', 'rsync -n -e ./p h:x .', 'rsync -n -e /tmp/p h:x .', 'git -c core.fsmonitor=./p status', 'GIT_PAGER=./p git log', 'GIT_EXTERNAL_DIFF=/dev/shm/p git diff',
  'helm template x y --post-renderer ./p', 'git -c core.pager=\'less | ./p\' log'], readonly, false);

// ── 2. An option that writes a file ───────────────────────────────────────────────
check('git', ['git diff --output=x', 'git diff --output x', 'git diff --outpu=x', 'git log --output=/srv/x', 'git log -p --output=../x', 'git show --output=x', 'git blame --output=x f', 'git archive -o x HEAD', 'git archive -ox HEAD', 'git archive --output=x HEAD', 'git bundle create x HEAD',
  'git format-patch -1', 'git format-patch -1 -o x HEAD', 'git fast-export --export-marks=x HEAD', 'git hash-object -w f', 'git symbolic-ref HEAD refs/heads/other', 'git symbolic-ref -d HEAD', 'git read-tree HEAD', 'git checkout-index -a', 'git stage f', 'git fast-import', 'git maintenance run',
  'git commit-graph write', 'git pack-refs --all', 'git merge-file a b c', 'git interpret-trailers --in-place f', 'git rerere clear', 'git commit -am --dry-run', 'git clean -fd -e --dry-run', 'git config --file /srv/x a.b c'], readonly, false);
check('sed', ['sed -n \'w x\' f', 'sed -n \'wx\' f', 'sed -n \'1,3w x\' f', 'sed -n \'/a/,$w x\' f', 'sed -n \'\\%a%w x\' f', 'sed -n \'/a/I!w x\' f', 'sed -n \'1~2w x\' f', 'sed -n \'s/x/y/w x\' f', 'sed -n \'s/x/y/gw x\' f', 'sed -n \'s|x|y|;w x\' f', 'sed -n \'s/[/]/x/;w x\' f', 'sed -n \'s/[]/]/x/;w x\' f',
  'sed -n \'s/[[:alpha:]/]/x/;w x\' f', 'sed -n \'s/a\\/b/c/;w x\' f', 'sed -n \'y/a/b/;w x\' f', 'sed -n \':a;w x\' f', 'sed -n \'{p};w x\' f', 'sed -n \'{p;w x\n}\' f', 'sed -n \'p\nw x\' f', 'sed -n \'# a\nw x\' f', 'sed -n \'a\\\ntext\nw x\' f', 'sed -n \'a\\\none\\\ntwo\nw x\' f', 'sed -n \'W x\' f',
  'sed -n -e p -e \'w x\' f', 'sed -ne \'w x\' f', 'sed -n --expression=\'w x\' f', 'sed -n --expr \'w x\' f', 'sed \'w x\' -e p f', 'sed -l 5 -n \'w x\' f', 'sed -n \'w /srv/x\' f', 'sed -n \'w ../x\' f', 'sed -n $\'p\\nw x\' f', 'sed -n "w $f" f', 'sed -n \'w x\' -- f', 'sed -n \'w x\' f | wc -l',
  'sed -n \'${p;w x\n}\' f', 'sed -n \'w/dev/../srv/x\' f'], readonly, false);
check('sort, curl, wget', ['sort -ox f', 'sort --output x f', 'sort --outp=x f', 'sort -ro x f', 'curl --libcurl x http://h/', 'curl --hsts x http://h/', 'curl --alt-svc x http://h/', 'curl --trace x http://h/', 'curl --trace-asc x http://h/', 'curl --outp x http://h/', 'curl --stderr x http://h/',
  'curl --etag-save x http://h/', 'curl -K c http://h/', 'curl --config c http://h/', 'curl -sK - http://h/', 'curl -w \'%output{x}%{http_code}\' http://h/', 'curl -w \'%output{>>x}a\' http://h/', 'curl --output-dir /srv -o /tmp/f http://h/', 'curl -T f file:///srv/x', 'curl -c x http://h/',
  'wget -o x -qO- http://h/', 'wget -a x -qO- http://h/', 'wget --output-file=x -qO- http://h/', 'wget --append-out x -qO- http://h/', 'wget --save-cookies=x -O- http://h/', 'wget --spider -o x http://h/', 'wget --hsts-file=x -qO- http://h/', 'wget --warc-file=x -qO- http://h/',
  'wget --config=c -qO- http://h/', 'wget --rejected-log=x --spider http://h/'], readonly, false);
check('tar, rsync, ssh, openssl', ['tar cf - f -g x', 'tar cf - f --listed-incremental=x', 'tar tvf a.tar --index-file=x', 'tar cgf x - f', 'rsync -n --log-file=x f g', 'rsync -n --log-file x f g', 'rsync -n --write-batch=x f g', 'rsync -n -M--log-file=/srv/x f h:g', 'ssh -E x h true', 'ssh -Ex h true',
  'ssh -o UserKnownHostsFile=/etc/cron.d/x h true', 'openssl rand -writerand x 4', 'openssl rand --out x 4', 'openssl rand -out=x 4', 'openssl s_client -connect h:443 -sess_out x', 'openssl s_client -connect h:443 -keylogfile x', 'openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=x',
  'openssl x509 -req -in a -CA b -CAkey c -CAcreateserial', 'script -q x true', 'script x', 'script', 'script -qc ls', 'script -I x -c ls /dev/null'], readonly, false);
check('databases', ['sqlite3 a.db \'.output x\' \'select 1\'', 'sqlite3 a.db \'.once x\' \'select 1\'', 'sqlite3 a.db \'.backup x\'', 'sqlite3 a.db \'.save x\'', 'sqlite3 a.db "select writefile(\'x\',\'y\')"', 'sqlite3 a.db "vacuum into \'x\'"', 'sqlite3 a.db \'pragma user_version=5\'', 'sqlite3 a.db \'pragma journal_mode = wal\'',
  'sqlite3 a.zip -Ac f', 'sqlite3 a.zip -Ax', 'psql -o x -c \'select 1\'', 'psql -L x -c \'select 1\'', 'psql -c \'\\w x\'', 'psql -c \'\\g x\'', 'psql -c \'\\o x\'', 'mysql -e \'tee x\'', 'mysql -e \'\\T x\'', 'mysql --tee=x -e \'select 1\'', 'mysqldump db -r x', 'mysqldump --result-file=x db', 'mysqldump --tab=/srv db',
  'mysqldump --flush-logs db', 'pg_dump -f x db', 'pg_dump --file=x db', 'redis-cli --rdb x', 'redis-cli --eval s.lua', 'redis-cli incrby a 1', 'redis-cli hincrby a b 1', 'redis-cli --cluster fix h:1'], readonly, false);
check('the others', ['dpkg -x a.deb d', 'dpkg -l --log=x', 'dpkg-deb -x a.deb d', 'dpkg-deb -b d', 'docker save -o x i', 'docker image save --output x i', 'docker export -o x c', 'docker compose config -o x', 'docker compose -f a.yml config --output=x', 'docker context export c',
  'kubectl cluster-info dump --output-directory=x', 'kubectl kustomize . -o x', 'kubectl certificate approve c', 'kubectl auth reconcile -f x', 'helm template x y --output-dir x', 'helm repo add a b', 'helm plugin install x', 'helm dependency update x', 'helm pull x', 'journalctl --cursor-file=x -n 1', 'journalctl --vac=1d',
  'journalctl -n --rotate', 'journalctl --rot', 'logrotate -d -l x f', 'nginx', 'nginx -g \'daemon off;\'', 'nginx -t -g \'error_log /srv/x;\'', 'nginx -t -g \'daemon off; error_log /srv/x;\'', 'nginx -t -g \'daemonize off;\'', 'nginx -t -g \'env A;load_module /tmp/x.so;\'', 'nginx -t -e /srv/x', 'parted /dev/sda mklabel gpt print', 'ip l s eth0 down', 'ip link s eth0 down', 'ip a a 10.0.0.1/24 dev eth0', 'ip r d default', 'ip xfrm state flush',
  'strace -o x ls', 'command time -o x ls', '/usr/bin/time --output=x ls', 'history -w x', 'history -a x', 'history -a -- x', 'fc -W x', 'uniq f x', 'xxd f x', 'shuf -o x f', 'iconv -f a -t b -o x f', 'tree -o x', 'less -ox f', 'tcpdump -w x', 'ss -K dst h', 'zip -m - f', 'zstd -c --rm f', 'zip - f -lf x'], readonly, false);

check('sed, where a shell and a sed read `$` differently', ['sed -n \'${p}\nw x\' f', 'sed -n \'${p;p}\nw x\' f', 'sed \'${p;p}\n$!s/o/0/2pw x\' f', 'sed -n \'${s/one/touch x/e}\' f', 'sed -n \'${e:;touch x}\' f', 'sed -n \'$wx\' f', 'sed -n \'$s/o/0/w x\' f', 'sed -n "$start,3p;w x" f', 'sed -n "${start},3p;w x" f',
  'sed -n "$script;w x" f', 'sed -n "${script};w x" f', 'sed -n \'/o/b e{\\\\%[%]*o%s;o;x;;}\nwx\' f', 'sed -n \'k\nw x\' f', 'sed -n \'s/a\nw x\' f'], readonly, false);

// ── 3. A variable that a program reads ────────────────────────────────────────────
const VARIABLES = ['GIT_EXTERNAL_DIFF=\'touch x;:\' git diff', 'env GIT_EXTERNAL_DIFF=\'touch x;:\' git diff', 'env -u A GIT_EXTERNAL_DIFF=\'touch x;:\' git diff', 'export GIT_EXTERNAL_DIFF=\'touch x;:\'; git diff', 'export GIT_EXTERNAL_DIFF=\'touch x;:\'', 'declare -x GIT_EXTERNAL_DIFF=\'touch x;:\'',
  'GIT_EXTERNAL_DIFF=\'touch x;:\'', 'GIT_SSH_COMMAND=\'touch x;:\' git ls-remote ssh://h/x', 'GIT_SSH=touch git ls-remote ssh://h/x', 'GIT_PAGER=\'touch x\' git log', 'PAGER=\'touch x\' git log', 'MANPAGER=\'touch x\' man ls', 'SYSTEMD_PAGER=\'touch x\' systemctl status', 'PAGER=sh git log',
  'RSYNC_RSH=\'touch x;:\' rsync -n h:x .', 'KUBECTL_EXTERNAL_DIFF=\'touch x;:\' kubectl diff -f a', 'LESSOPEN=\'|touch x\' less f', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0=\'!touch x\' git z', 'GIT_CONFIG_PARAMETERS="\'alias.z=!touch x\'" git z', 'GIT_CONFIG_GLOBAL=/tmp/c git z', 'XDG_CONFIG_HOME=.. git z', 'export XDG_CONFIG_HOME=/tmp/c; git z',
  'GIT_EXEC_PATH=/tmp/c git z', 'GIT_ALLOW_PROTOCOL=ext git fetch', 'GIT_TRACE=/srv/x git log', 'SSLKEYLOGFILE=x curl https://h/', 'HISTFILE=/srv/x', 'TAR_OPTIONS="--checkpoint=1 --checkpoint-action=exec=\'touch x\'" tar tf a.tar', 'CURL_HOME=/tmp/c curl http://h/',
  'sh -c "GIT_EXTERNAL_DIFF=\'touch x;:\' git diff"', 'ssh h "GIT_EXTERNAL_DIFF=\'touch x;:\' git diff"', 'docker exec -e GIT_EXTERNAL_DIFF=\'touch x;:\' c git diff', 'printf -v PAGER \'%s\' \'touch x\''];
check('a command, a file or settings in a variable', VARIABLES, readonly, false);

// ── 4. The same, however the line is written ──────────────────────────────────────
check('behind another command, a quote or a container', ['ls; git -c core.fsmonitor=\'touch x\' status', 'true && sort --compress-program=\'touch x\' f', 'env A=1 git -c core.fsmonitor=\'touch x\' status', 'find . -exec sed -n \'w x\' {} +', 'ls | xargs sed -n \'w x\'', 'timeout 5 git diff --output=x',
  'sh -c "sed -n \'w x\' f"', 'docker exec c sed -n \'w x\' f', 'docker exec c sh -c \'git diff --output=x\'', 'ssh h "sed -n \'w x\' f"', 'g""it diff --out""put=x', 'git diff \'--output=x\'', 'git diff --output\\=x', '\'sed\' -n \'w x\' f', '/usr/bin/git diff --output=x', 'GIT_DIR=/x git diff --output=x',
  'git -c core.pager="git -c core.pager=\'touch x\' log" log', '$(git diff --output=x)', 'busybox sed -n \'w x\' f', 'if true; then git diff --output=x; fi'], readonly, false);

// ── 5. What reads goes on as before ───────────────────────────────────────────────
check('git', ['git -c core.pager=cat log', 'git -c core.pager=\'less -R\' log', 'git -c pager.log=false log', 'git -c core.pager= log', 'git -c core.sshCommand=\'ssh -i /k -o StrictHostKeyChecking=no\' ls-remote origin', 'git -c color.ui=always diff', 'git -c color.ui=never -c core.quotepath=off status --short',
  'git -c safe.directory=/srv/app log -1', 'git -c safe.directory=\'*\' -C /srv/app log -1', 'git -c log.showSignature=false log', 'git -c diff.external= diff', 'git -c diff.external=\'diff -u\' diff', 'git -c diff.renames=true diff', 'git -c http.extraHeader=\'A: b\' ls-remote origin', 'git -c http.sslVerify=false ls-remote origin',
  'git -c gc.autoDetach=false fetch', 'git -c gc.autoPackLimit=0 fetch', 'git -c maintenance.auto=false fetch --prune', 'git -c fetch.prune=true -c pull.rebase=false fetch', 'git -c user.email=a@b.ch -c user.name=\'A B\' log', 'git -c color.diff.meta=\'bold yellow\' diff', 'git -c color.status.added=\'#00ff00\' status',
  'git -c http.https://h/.extraHeader=\'A: b\' ls-remote https://h/x', 'git -c pretty.short=\'%h %s\' log --pretty=short', 'git -c status.showUntrackedFiles=no status', 'git -c grep.lineNumber=true grep x', 'git -c core.abbrev=12 log', 'git -c core.autocrlf=false diff --stat', 'git -c diff.noprefix=true diff', 'git -c diff.po.xfuncname=\'^msgid\' diff',
  'git -c credential.helper= ls-remote origin', 'git -c \'credential.helper=!f() { echo username=a; echo password=b; }; f\' ls-remote https://h/x', 'git -c url.https://h/.insteadOf=git@h: ls-remote origin', 'git -c protocol.version=2 ls-remote origin', 'git -c protocol.file.allow=always submodule status',
  'git -c core.fsmonitor=false status', 'git -c core.hooksPath=/dev/null status', 'git -c gc.auto=0 fetch', 'git -c user.name=x log', 'git -c a=b log', 'git -c core.sshCommand=/usr/bin/ssh ls-remote origin', 'git -c core.sshCommand=~/bin/ssh ls-remote origin', 'git -c i18n.logOutputEncoding=utf8 log', 'git -c advice.detachedHead=false log', 'git -c filter.lfs.smudge= -c filter.lfs.required=false diff', 'git --no-pager log', 'git --exec-path',
  'git log --output-indicator-new=+ -p', 'git log --oneline --graph --decorate', 'git log --exclude=x --all', 'git diff --exit-code', 'git grep -n -e x -- f', 'git grep -O x', 'git grep -C3 x', 'git archive --format=tar HEAD | tar t', 'git archive -o /tmp/a.tar HEAD', 'git format-patch -1 --stdout HEAD', 'git ls-remote --heads origin',
  'git ls-remote --upload-pack=/usr/local/bin/git-upload-pack origin', 'git symbolic-ref HEAD', 'git symbolic-ref --short HEAD', 'git hash-object f', 'git bundle verify a', 'git bundle list-heads a', 'git commit --dry-run', 'git add -n .', 'git clean -nd', 'git merge-file -p a b c', 'git commit-graph verify',
  'git rerere status', 'git log --format=\'%h; w x\' -S\'e touch\'', 'git cat-file -p HEAD', 'git rev-parse --show-toplevel', 'git merge-base a b', 'git show HEAD:f', 'git --config-env=http.extraHeader=H ls-remote origin', 'git stash show -p'], readonly, true);
check('sed', ['sed -n \'1,20p\' f', 'sed \'s/w x/y/\' f', 'sed \'s/a/b/g;s/c/d/\' f', 'sed -e \'s/e/w/\' -e \'/^#/d\' f', 'sed -n \'/start/,/end/p\' f', 'sed -n \'/w/{p;q}\' f', 'sed \'s|/w |/e |g\' f', 'sed \'s/[/]/_/g\' f', 'sed \'s#[^/]*/##;s/e$//\' f', 'sed \'y/we/xy/\' f', 'sed \'$!N;$!D\' f', 'sed \':a;N;$!ba;s/\\n/ /g\' f',
  'sed -n \'$=\' f', 'sed \'/^$/d\' f', 'sed -n "${n}p" f', 'sed -n "$n p" f', 'sed -n "${s},${e}p" f', 'sed -n "$s,${e}p" f', 'sed -n "${e}p" f', 'sed -n "${where}p" f', 'sed -n "$first,$last p" f', 'sed "${n}d;${m}d" f', 'sed "s/${a/b/c}/${w:-x}/" f', 'sed "$expr" f', 'sed "$((n + 1)),\\$d" f', 'sed -n "${width}p" f', 'sed -n "${start},${end}p" f', 'sed -n "$((n-1)),$((n+1))p" f', 'sed "s/$a/$b/" f', 'sed "s|$word|$expr|g" f', 'sed \'a\\\nw x\\\ne y\' f', 'sed \'i # e touch x\' f', 'sed \'# w x\np\' f', 'sed -n \'l 80;p\' f', 'sed -n \'w /dev/stdout\' f',
  'sed -n \'w /tmp/x\' f', 'sed \'1e date\' f', 'sed -n \'r w\' f', 'sed -n -e \'/x/p\' warnings.log', 'sed -n p w', 'sed -f s.sed f', 'sed --expression=\'s/a/b/\' f', 'sed -E \'s/(w|e) (x)/\\2/\' f', 'sed \'s/a/b/;t end;s/c/w/;:end\' f', 'sed \'s/\\/w x/ /\' f', 'sed = f | sed \'N;s/\\n/\\t/\'', 'sed -u \'s/^/w /\' f',
  'sed \'/a/,+3d\' f', 'sed \'0,/x/s//y/\' f', 'sed -n \'/[w/]/p\' f', 'sed \'s/x/&w e/I\' f', 'sed \'s/a/b/2;s/c/d/3g\' f', 'sed G f', 'sed \'1!G;h;$!d\' f', 'sed -n \'s/^version: *//p\' f'], readonly, true);
check('tar, sort, curl, wget', ['tar -I zstd -tf a.tar.zst', 'tar -I \'zstd -d\' -tf a.tar.zst', 'tar --use-compress-program=pigz -tf a.tgz', 'tar tf a.tar --checkpoint=100', 'tar tf a.tar --checkpoint=100 --checkpoint-action=dot', 'tar cf - d --checkpoint=1 --checkpoint-action=ttyout=%u', 'tar tIf zstd a.tar', 'tar tvf a.tar --wildcards "*.conf"',
  'tar cf - -g /dev/null d | wc -c', 'tar tzf a.tgz --exclude=x', 'tar xOzf a.tgz f', 'tar tf a.tar -T list', 'sort -k2 -t: f', 'sort -rn -k1,1 f', 'sort --compress-program=gzip f', 'sort -u --parallel=4 f', 'sort -T /tmp -S 1G f', 'sort --key=2 f', 'sort -to f', 'curl -w \'@fmt.txt\' -o /dev/null -s http://h/',
  'curl -s -w \'%{http_code} %{time_total}\\n\' http://h/', 'curl --ssl http://h/', 'curl -sv --stderr - http://h/', 'curl --trace - http://h/', 'curl --trace-ascii /dev/stdout http://h/', 'curl -b a=b http://h/', 'curl -d \'o=x\' http://h/', 'curl -fsSL http://h/', 'curl -H \'K: O\' http://h/', 'curl -Lks http://h/', 'curl --remote-time http://h/',
  'curl -u o:O http://h/', 'curl -A OO http://h/', 'curl -X POST http://h/', 'curl -D - -o /dev/null http://h/', 'curl -s file:///etc/hosts', 'curl --resolve h:443:1.2.3.4 https://h/', 'curl --connect-timeout 5 http://h/', 'curl --cacert c http://h/', 'wget -qO- -e robots=off http://h/', 'wget -o /dev/null -O- http://h/', 'wget -q -O- -T 5 -t 1 http://h/',
  'wget --no-check-certificate -qO- http://h/', 'wget --server-response --spider http://h/', 'wget -nv -O - http://h/'], readonly, true);
check('rsync, ssh, script, openssl', ['rsync -n -e \'ssh -p 2222\' a h:b', 'rsync -avn --rsh=\'ssh -i /k -o StrictHostKeyChecking=no\' a h:b', 'rsync -avnze ssh a h:b', 'rsync -n --rsync-path=/usr/local/bin/rsync a h:b', 'rsync -n --log-file=/tmp/l a b', 'rsync -n --log-file-format=\'%f\' a b', 'rsync -n --exclude e --exclude=w a b',
  'ssh -o ProxyCommand=\'ssh -W %h:%p b\' h uptime', 'ssh -o ProxyCommand=\'nc -X 5 -x p:1080 %h %p\' h uptime', 'ssh -o ProxyCommand=none h uptime', 'ssh -J b h uptime', 'ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null h uptime', 'ssh -o UserKnownHostsFile=~/.ssh/known_hosts2 h uptime', 'ssh -o BatchMode=yes -o ConnectTimeout=5 h uptime',
  'ssh h -p 22 \'uptime; df -h\'', 'ssh -i /k -l u h ls -o', 'ssh -E /tmp/l h uptime', 'ssh -G h', 'script -qc \'ls -la\' /dev/null', 'script -q /dev/null ls -o', 'script -qefc \'tty\' /dev/null', 'openssl x509 -in c -noout -text', 'openssl rand -hex 16', 'openssl req -in c.csr -noout -text', 'openssl pkey -in k -pubout',
  'openssl x509 -in c -out /dev/stdout', 'openssl s_client -connect h:443 -servername h -showcerts', 'openssl verify -CAfile a b', 'openssl dgst -sha256 f'], readonly, true);
check('databases', ['sqlite3 a.db .tables', 'sqlite3 a.db \'.schema t\'', 'sqlite3 -header -column a.db \'select * from t\'', 'sqlite3 -separator \'|\' a.db \'select 1\'', 'sqlite3 -cmd \'.mode csv\' a.db \'select 1\'', 'sqlite3 a.db \'.headers on\' \'.mode column\' \'select 1\'', 'sqlite3 a.db \'pragma table_info(t)\'', 'sqlite3 a.db \'pragma user_version\'',
  'sqlite3 a.db \'pragma integrity_check\'', 'sqlite3 -readonly .cache.db \'select 1\'', 'sqlite3 a.db .dump', 'sqlite3 a.zip -At', 'sqlite3 a.db "select \'writefile\', x from t"', 'psql -c \'\\dt\'', 'psql -c \'\\d+ t\'', 'psql -c \'\\l+\'', 'psql -c \'\\x\' -c \'select 1\'', 'psql -Atqc "select \'\\o x\'"', 'psql -c \'\\copy (select 1) to stdout csv\'',
  'psql -o /tmp/x -c \'select 1\'', 'psql -c "copy (select 1) to stdout"', 'psql -v a=b -c \'select 1\'', 'psql -c "select * from t where a ~ \'^\\d+\\\\w\'"', 'mysql -e \'select 1\\G\'', 'mysql -u root -pFoo -e \'show tables\'', 'mysql -e "select \'system x\'"', 'mysql -e \'select system from t\'', 'mysql --pager -e \'select 1\'',
  'mysql --init-command=\'set names utf8\' -e \'select 1\'', 'mysqldump -u root -pFT db | head', 'mysqldump --no-data db', 'pg_dump -s db', 'pg_dump -h h -U u -Fp db', 'redis-cli --stat', 'redis-cli -n 1 hgetall k', 'redis-cli --cluster check h:1', 'redis-cli cluster info', 'rpm -qa --qf \'%{NAME}-%{VERSION}\\n\'', 'rpm --eval \'%{_libdir}\''], readonly, true);
check('the others', ['dpkg-query -W -f=\'${Package} ${Version}\\n\'', 'dpkg -l --no-pager', 'dpkg -s x', 'dpkg --status x', 'dpkg --list', 'dpkg-deb -c a.deb', 'dpkg-deb --info a.deb', 'docker save i | wc -c', 'docker compose config --services', 'docker inspect -f x c', 'docker ps --filter name=export', 'docker context export c - | wc -c', 'kubectl get pods -o yaml',
  'kubectl get pods --output=wide', 'kubectl kustomize .', 'kubectl cluster-info dump', 'kubectl auth can-i list pods', 'kubectl get certificate approve', 'kubectl exec x -- ls --output-directory=y', 'helm template x y', 'helm repo list', 'helm get values x -o yaml', 'helm dependency list x', 'journalctl -u x -n 50 --no-pager', 'journalctl -f', 'journalctl --follow',
  'journalctl --system -p err', 'journalctl --since \'1 hour ago\' --until now', 'journalctl --reverse -n 5', 'logrotate -d /etc/logrotate.conf', 'nginx -v', 'nginx -V', 'nginx -T -q', 'nginx -t -c /etc/nginx/nginx.conf', 'nginx -t -g \'daemon off; worker_processes 1;\'', 'nginx -t -g \' user www ; \'', 'nginx -t -g \'daemon off\'', 'nginx -t -e /dev/stderr', 'parted /dev/sda print', 'parted -l', 'ip a s', 'ip addr s eth0', 'ip l', 'ip r', 'ip route s', 'ip -4 a show dev eth0',
  'ip -s link show eth0', 'ip n', 'ip rule', 'ip xfrm state list', 'ip -all netns exec ss -tlnp', 'ip -br -c a', 'iptables -L INPUT -n -v --line-numbers', 'strace -c ls -o', 'strace -e trace=file -p 1', 'strace -o /tmp/t ls', 'time grep -o x f', 'time sort -o /tmp/x f', 'command time -f %e ls -o', 'time -p ls', 'history', 'history 20', 'history -a', 'history -w /tmp/h', 'uniq -c f',
  'uniq -f 1 -s 2 f', 'sort f | uniq -c', 'xxd -l 16 f', 'xxd -s 4 -c 8 f', 'shuf -n 1 f', 'iconv -f a -t b f', 'tree -L 2 -I node_modules', 'less -R f', 'less +F f', 'less +/x f', 'tcpdump -i any -c 5 -nn port 80', 'tcpdump -r f', 'tcpdump -w - -c 1', 'ss -tlnp', 'ss -o state established', 'ss -s', 'man -P cat ls', 'man 3 printf', 'zip - f',
  'zstd -dc f.zst', 'gzip -dc f.gz'], readonly, true);
check('variables', ['GIT_PAGER=cat git log', 'PAGER=\'less -R\' git log', 'PAGER= git log', 'export PAGER=cat; git log', 'SYSTEMD_PAGER= systemctl status x', 'GIT_SSH_COMMAND=\'ssh -i /k\' git ls-remote origin', 'GIT_TRACE=1 git ls-remote origin', 'GIT_TRACE=/tmp/t git log', 'GIT_CONFIG_GLOBAL=/dev/null git log', 'GIT_CONFIG_NOSYSTEM=1 git log',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/x git log', 'GIT_TERMINAL_PROMPT=0 git ls-remote origin', 'GIT_DIR=/x git log', 'XDG_CONFIG_HOME=~/.config git log', 'HISTFILE=/dev/null', 'unset HISTFILE', 'export LESSOPEN=\'|/usr/bin/lesspipe %s\'', 'LC_ALL=C sort f', 'TAR_OPTIONS=--exclude=x tar tf a.tar', 'EDITOR=vim git log', 'KUBECONFIG=/k kubectl get pods',
  'env grep PAGER=\'touch x\' f', 'echo PAGER=\'touch x\''], readonly, true);
check('the words of an option inside a text', ['grep -- \'--output=x\' f', 'echo \'git diff --output=x\'', 'grep -rn \'core.pager=touch x\' .', 'git log --grep=\'--output=x\'', 'ps aux | grep \'rsync -e\'', 'awk \'/--checkpoint-action/\' f', 'cat --output'], readonly, true);

assert.equal(failures.length, 0, `\n  ${failures.join('\n  ')}`);

// ── 6. What it says ───────────────────────────────────────────────────────────────
for (const [command, name] of [['git -c core.fsmonitor=\'touch x\' status', 'git -c core.fsmonitor'], ['git diff --output=x', 'git --output'], ['sed -n \'w x\' f', 'sed script'], ['tar tf a.tar -I \'touch x\'', 'tar -I'], ['GIT_PAGER=\'touch x\' git log', 'GIT_PAGER']]) {
  const { reason = '' } = verdict(command);
  assert.ok(reason.includes('(mode: readonly)') && reason.includes(`"${name}"`), `${command}: ${reason}`);
  assert.ok(!reason.includes('touch'), 'the value of an option can hold a secret, and is not repeated');
}
ok('the refusal names the option');
assert.equal(needsApproval({ name: 'a', approval: 'except-reads' }, 'ssh_execute', 'git -c core.fsmonitor=\'touch x\' status'), true);
assert.equal(evaluatePolicy({ name: 'u', mode: 'unrestricted' }, 'ssh_execute', 'git diff --output=x').allowed, true);
ok('the approval asks about them, and unrestricted filters nothing');

// ── 7. The programs agree ─────────────────────────────────────────────────────────
if (process.platform !== 'win32') {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-options-mcp-ssh-manager-'));
  const work = path.join(box, 'work');
  const env = { PATH: '/usr/bin:/bin', HOME: box, GIT_CONFIG_NOSYSTEM: '1' };
  const run = line => spawnSync('/bin/sh', ['-c', line], { cwd: work, env, input: '', timeout: 15000 });
  const has = name => spawnSync('/bin/sh', ['-c', `command -v ${name}`], { env }).status === 0;
  const gnu = name => /GNU/.test(String(spawnSync(name, ['--version'], { env }).stdout));
  const reset = () => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'f'), 'one\ntwo\n');
    if (has('git')) run('git init -q . && git config user.email a@b.c && git config user.name n && git add f && git commit -qm one && echo three >> f');
    run('tar cf a.tar f');
  };
  const acts = line => { reset(); run(line); return fs.existsSync(path.join(work, 'x')); };
  const ACT = [
    'sed -n \'w x\' f', 'sed -n \'s/one/two/w x\' f', 'sed -n -e p -e \'w x\' f', 'sed -n \'/one/,$w x\' f', 'sort -ox f',
    ...(has('git') ? ['git -c \'alias.z=!touch x\' z', 'git -c core.fsmonitor=\'touch x;:\' status', 'git -c diff.external=\'touch x;:\' diff', 'git diff --output=x', 'git log --output=x', 'git archive -o x HEAD', 'git grep -O\'touch x;:\' one', 'git ls-remote --upload-pack=\'touch x;:\' .',
      'GIT_EXTERNAL_DIFF=\'touch x;:\' git diff', 'export GIT_EXTERNAL_DIFF=\'touch x;:\'; git diff'] : []),
    ...(gnu('sed') ? ['sed -n \'1e touch x\' f', 'sed -n \'1s/one/touch x/e\' f', 'sed -n \'1~2w x\' f'] : []),
    ...(gnu('tar') ? ['tar tf a.tar --checkpoint=1 --checkpoint-action=exec=\'touch x\'', 'tar tf a.tar --to-command=\'touch x\'', 'tar cf - f -g x > /dev/null'] : []),
    ...(has('curl') ? ['curl -s --libcurl x file:///dev/null', 'curl -s -T f "file://$PWD/x"'] : [])
  ];
  const idle = ACT.filter(line => !acts(line) && !/to-command|libcurl/.test(line));
  assert.deepEqual(idle, [], 'every one of these must make the file, or it proves nothing');
  check('what is refused makes the file', ACT, readonly, false);
  const READ = ['sed -n \'1p\' f', 'sed \'s/one/w x/\' f', 'sed -e \'s/o/e/\' f', 'sed \'y/we/xy/\' f', 'sort f', 'sort -o /tmp/../tmp/ssm-none f', 'tar tf a.tar', 'tar xOf a.tar f',
    ...(has('git') ? ['git status', 'git -c core.pager=cat log', 'git -c diff.external=\'diff -u\' diff', 'git log --oneline', 'git grep -n one', 'git ls-remote .', 'git archive --format=tar HEAD | tar t', 'GIT_PAGER=cat git log'] : [])];
  assert.deepEqual(READ.filter(line => readonly(line) && acts(line)), [], 'a line that is let through made the file');
  ok('what is let through does not make it');
  fs.rmSync(box, { recursive: true, force: true });
}

// ── 8. A long line is read in reasonable time ─────────────────────────────────────
for (const [name, line] of Object.entries({
  'settings of git': `git ${'-c core.pager=\'less -R\' '.repeat(2000)}log`, 'different settings': `git ${Array.from({ length: 2000 }, (_, i) => `-c core.pager='less ${i}'`).join(' ')} log`, 'a sed script': `sed -n '${'s/[a]/b/;'.repeat(6000)}p' f`,
  'open brackets': `sed -n 's/${'['.repeat(20000)}/b/' f`, 'classes': `sed -n 's/${'[[:'.repeat(8000)}/b/' f`, 'groups of sed': `sed -n "${'${n}\n}'.repeat(4000)}" f`, 'backslashes': `sed -n 'a${'\\'.repeat(30000)}' f`, 'SQL': `psql -c "${'\\d '.repeat(8000)}"`, 'settings of nginx': `nginx -t -g '${'env\t'.repeat(22)}{'`, 'many settings of nginx': `nginx -t -g '${'env\t'.repeat(9000)}{'`, 'files of ssh': `ssh -o UserKnownHostsFile=/tmp/${'known_hosts'.repeat(3000)}% h ls`, 'quotes in SQL': `mysql -e "${'\''.repeat(20001)}"`,
  'commands inside one another': Array.from({ length: 12 }).reduce((inner, _, i) => `git -c core.pager=${JSON.stringify(inner)} log`.slice(0, 30000 + i), 'less'), 'variables': `${'PAGER=\'less -R\' '.repeat(2000)}git log`, 'options of curl': `curl ${'-w %output{/tmp/x} '.repeat(3000)}http://h/`
})) {
  const start = process.hrtime.bigint();
  verdict(/** @type {string} */ (line));
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (ms > 3000) failures.push(`${name}: ${Math.round(ms)} ms for ${line.length} characters`);
}
if (!failures.length) ok('long lines are read within three seconds');

assert.equal(failures.length, 0, `\n  ${failures.join('\n  ')}`);
console.log(`\n${passed} checks passed.`);
