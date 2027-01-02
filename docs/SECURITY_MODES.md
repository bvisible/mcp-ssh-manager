# Security Modes (v3.5.0+)

`mcp-ssh-manager` lets you declare a **per-server security mode** to constrain
what an AI agent can do once it's been granted access to the MCP server.
This is **opt-in** — servers without a `MODE` field behave exactly like they
did in v3.4.x.

## Why

Before v3.5.0 the only authorization layer was Claude Code's `autoApprove`
mechanism, which is tool-level and all-or-nothing. Once `ssh_execute` is
auto-approved, anything goes — including `rm -rf /`. Security modes add a
**second filter inside the MCP server itself**, so a server you've marked
`readonly` will refuse destructive commands even if the client allowed
the tool.

This is **not** a kernel sandbox (no seccomp, no container, no namespaces).
It's a defense-in-depth filter against accidents and prompt-injection
attacks, layered between the MCP client and the SSH session.

## The three modes

| Mode | What it does |
|---|---|
| `unrestricted` (default) | No filter. Identical to pre-v3.5.0 behavior. Zero overhead — `evaluatePolicy()` early-returns. |
| `readonly` | Blocks mutating tools at the tool level (`ssh_upload`, `ssh_deploy`, `ssh_sync`, `ssh_execute_sudo`, `ssh_backup_create/restore/schedule`, `ssh_db_import/dump`, `ssh_key_manage` write actions, `ssh_alert_setup` set, `ssh_process_manager kill`). For `ssh_execute` / `ssh_execute_sudo` / `ssh_execute_group` / `ssh_session_send`, refuses the common commands that write (see [below](#what-readonly-refuses-in-a-command)), pipe-to-sh, redirections outside `/tmp`, and any command that matches a `DENY_PATTERNS` regex. |
| `restricted` | All readonly blocks plus: **every command on the line** must match at least one `ALLOW_PATTERNS` regex, and neither the line nor any command in it may match a `DENY_PATTERNS` regex. **DENY wins over ALLOW**. Command substitution and redirections that write a file are refused. With no `ALLOW_PATTERNS`, every command is refused (fail-closed). |

`readonly` and `restricted` take a switch on top, **[strict reads](#strict-reads-only-what-is-known-to-read-runs)**: only what is known
to read runs. `readonly` alone is a guard rail. With the switch, it refuses what it does not know.

### How a command line is checked in `restricted` mode

The line is split into the commands it would run — at `;`, `&&`, `||`, `|`, `&`
and line breaks, outside quotes — and **each one** must match an allow pattern.
`^docker ps` therefore allows `docker ps -a`, but not `docker ps; id`, and
`docker ps | grep web` only if `grep` is allowed too. Up to 3.8.5 the patterns
were tested against the whole line, so an allowed start carried anything
appended to it ([GHSA-rfxw-26h6-7w42](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-rfxw-26h6-7w42)).

Also refused, because they run or change things the patterns never see:

- command substitution: `$(…)`, backticks, `<(…)`, `>(…)`, even inside double quotes;
- redirections that write a file: `>`, `>>`, `>|`, `&>`, `<>` — except to
  `/dev/null`, `/dev/stdout`, `/dev/stderr` and descriptor copies such as `2>&1`;
- a line that cannot be read with confidence (an unterminated quote, for example):
  the constructs that shells read in their own way, so that a command could be
  hidden from the allowlist in one of them. These are here-documents (`<<`;
  `<<<` is fine), ANSI-C quotes (`$'…'`), a `${…}` that is more than a plain name
  (`${HOME}` and `${#HOME}` are fine, `${x:-word}` and `${ command; }` are not),
  and parentheses that are not quoted or escaped (a subshell to `sh`, a command
  to zsh and fish; `\(` and `'('` are fine).

Where some shells start a second command and others do not, that command has to match an allow pattern too.
`ls &>/dev/null touch x` is one command to bash and zsh. `dash`, which is `sh` on Debian and Ubuntu, and `ksh` read
`ls &`, then `touch x`. With nothing behind it, `ls &>/dev/null` is `ls` to all of them and passes. Up to 4.9.0 only the
first reading was checked ([GHSA-mcgc-94j8-mw95](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mcgc-94j8-mw95)).

Quotes hold only while a line is read. A shell reads some text a second time, as a calculation, a subscript or the name of a
variable, and runs the `$(…)` and backticks in it: `ls $[ '$(touch x)' ]` in bash and zsh, `ls $HOME['$(touch x)']` in zsh,
`printf -v 'a[$(touch x)]' y` in bash. Such a line is refused. Text given to a program stays text, and passes:
`grep '$(x)' f`, `awk '{print $(NF-1)}' f`, `printf '%s\n' '$(x)'`. Up to 4.9.1 the text between quotes was not looked at
([GHSA-p5gf-4c5c-7r7w](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-p5gf-4c5c-7r7w)). `readonly` and approval
judge the command found there: `[[ 'a[$(date)]' -eq 0 ]]` passes, and the same line with `touch x` does not.

`printf -v y x` sets a variable, as `y=x` does, and so do `printf %n y` and `echo $[y=1]`. `restricted` refuses them, even where `printf`
is allowed: what a variable holds can decide what runs next, in the same line or in the next one of a session. Up to 4.10.0 it let them
pass, and `printf -v y 'a[\x24(touch x)]'; printf -v 'z[y]' 1` ran `touch x` in bash
([GHSA-6pw4-c688-mrx2](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-6pw4-c688-mrx2)).

bash and ksh fill some names by themselves: `_` with the last argument of a command, `BASH_REMATCH` with what `[[ … =~ … ]]` matched,
`DIRSTACK`, `BASH_ALIASES` and `BASH_CMDS` with what `pushd`, `alias` and `hash` were given. A calculation that names one of them runs the
`$(…)` in its subscript. Up to 4.10.1 both modes let `echo 'a[$(touch x)]'; echo $[_]` run `touch x`
([GHSA-2h6j-j579-3gfm](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-2h6j-j579-3gfm)).
When a line calculates, every subscript in it is now read, wherever it stands. `readonly` and approval judge the command in a subscript
even when nothing on the line calculates, since a function or the next line of a session can: `echo 'a[$(touch x)]'` is refused in
`readonly`, and `echo '$(touch x)'` passes. A line that runs an earlier one again (`fc -s`), or has bash replace `!$` by its text without
the quotes (`set -H`), is refused. `fc -l` and `history` only list, and pass.

A comment is a `#` that starts a word, up to the end of its line. It is not part of
the command it follows, so `ls -l # list; all` is one command, `ls -l`, and an
apostrophe or a backslash in a comment changes nothing. Up to 4.3.2 comments were
not recognised, and a quote or a trailing backslash in one made the reader see
fewer commands than the shell ran
([GHSA-86xm-rv3h-r4f2](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-86xm-rv3h-r4f2)).
`readonly` mode also checks the commands inside `$(…)` and backticks against its
built-in list.

Since 4.4.14 `readonly` also reads **where a redirection writes**, from the line and
not as typed ([GHSA-j939-75j9-hm29](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-j939-75j9-hm29)).
A redirection may write only to `/dev/null`, `/dev/stdout`, `/dev/stderr` or a plain
path below `/tmp/`: letters, digits and `. _ + @ % = , : -`, with no `..` segment. A
relative name (`> out.txt`), `~/…`, `/tmp/../…`, a path that only starts like
`/tmp` (`/tmpevil/x`) and a target written with an expansion, a glob or a brace
(`/tmp/$USER.log`, `/tmp/*`) are refused; `$$`, the process number, is allowed.
`2>&1`, `>&2`, `<` and `<<<` write nothing and run as before. Up to 4.4.13 only an
absolute path outside `/tmp` was refused, as typed. A symbolic link already below
`/tmp` is not resolved.

### What `readonly` refuses in a command

Up to 4.7.0 `readonly` refused a list of destructive commands (`rm`, `mv`, `dd`, `chmod`, `sudo`, `systemctl restart`,
`docker rm`…) and let the others that write through: `touch`, `cp`, `mkdir`, `sed -i`, `crontab -r`, `git pull`.
Since 4.8.0 it refuses them too, by name and by what they are asked to do:

| Refused | Still allowed |
|---|---|
| `touch`, `cp`, `ln`, `mkdir`, `install`, `patch`, `setfacl`, an editor, `useradd`, `passwd`… | the same names as text: `grep install dpkg.log`, `ls -l /bin/cp` |
| `sed -i`, `perl -pi`, `find -delete`, `sort -o f` | `sed -n`, `perl -ne`, `find -exec grep` |
| `tar x`, `tar cf f`, `unzip`, `gzip f`, `rsync`, `scp` | `tar t`, `tar cf -`, `unzip -l`, `gzip -dc`, `rsync -n` |
| `curl -o f`, `wget http://…` | `curl http://…`, `curl -o /dev/null`, `curl -o /tmp/f`, `wget -qO-` |
| `crontab f`, `crontab -r`, `mount /dev/x /mnt`, `sysctl -w`, `iptables -A`, `ufw allow` | `crontab -l`, `mount`, `sysctl -a`, `iptables -L`, `ufw status` |
| `git pull`, `git checkout`, `git commit`, `git push`, `git stash` | `git status`, `git log`, `git diff`, `git branch`, `git fetch` |
| `docker run`, `docker pull`, `docker compose up`, `kubectl apply`, `helm upgrade` | `docker ps`, `docker logs`, `docker compose ps`, `kubectl get`, `helm list` |
| package managers that install, update or remove; `systemctl`, `supervisorctl`, `pm2`, `nginx -s` that act | the same ones that list or show |
| `mysql -e`, `psql -c`, `sqlite3` with a statement that writes; `redis-cli set` | the same with a `SELECT` or a `SHOW`; `redis-cli get` |
| an option that runs a command which is refused: `git -c core.pager='touch x'`, `tar -I 'touch x'`, `rsync -n -e ./x` | `git -c core.pager=cat`, `tar -I zstd`, `rsync -n -e 'ssh -p 2222'` |
| an option that writes a file: `git diff --output=f`, `sed -n 'w f'`, `curl --trace f`, `wget -o f` | the same to `/dev/null`, `/dev/stdout` or a plain path under `/tmp` |

The command that `docker exec`, `kubectl exec`, `ssh`, `chroot`, `strace` or `busybox` runs is judged as well, and so are those
behind `env`, `xargs`, `find -exec`, `sh -c`, `eval` and `trap`. A name in capitals counts (`RM`), since macOS runs it. On a
`windows` server the PowerShell commands whose verb changes something (`Remove-Item`, `Set-Content`, `Restart-Service`…)
and those of `cmd.exe` (`del`, `copy`, `taskkill`…) are refused. Apart from redirections, `sort -o`, `curl -o`, `wget -O` and
`openssl -out`, a command that writes under `/tmp` is refused like any other.

Since 4.10.2 the options of these programs are read as the programs read them: cut short (`--outp=f`), grouped (`-no f`), with the value
after `=` or in the next word
([GHSA-jq5g-9j66-5q55](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-jq5g-9j66-5q55)).
The command in an option is judged as a line of its own, and a program of the current folder or of `/tmp` is refused there, since nothing
on the line says it is started. A setting that `git -c` is given is refused unless its whole name is in the list of those that only read. The variables that hold a
command (`GIT_SSH_COMMAND`, `GIT_EXTERNAL_DIFF`, `PAGER`, `RSYNC_RSH`, `LESSOPEN`…) or name a file (`GIT_TRACE`, `HISTFILE`…) are judged
the same way.

**It is still a guard rail.** It cannot know what a script (`./deploy.sh`, `make`, `npm run build`), an interpreter
(`python3 -c`, `awk`, `node`), a statement sent on standard input (`mysql < f.sql`) or a program it has no entry for will do.
Nor does it read a file that a program takes its orders from: `sed -f`, `ssh -F`, the settings in a repository or in a home folder (`HOME`),
or what `PATH`, `LD_PRELOAD`, `BASH_ENV` and the option variables of interpreters point to.
The barrier is an account that cannot write; `restricted`, which runs only what you listed, comes next.

`DENY_PATTERNS` are applied in `readonly` too since 4.8.0, on top of this list. Before, only `restricted` read them, although
the form of a server offered them in both modes. `unrestricted` still reads none.

### Strict reads: only what is known to read runs

Since 4.11.0. `readonly` names what writes, and lets the rest through: `python3 x.py`, `./deploy.sh`, a program or an option nobody
listed. `STRICT_READS=true` on a server turns that round. A command runs only when every program in it, and every option given
to it, is known to read. Everything else is refused, and the refusal names the command:

```
Policy denied: Command refused on server "prod" (strict reads): "python3" is not known to only read, as it is used here.
This server only runs what is known to read.
```

| Runs | Refused |
|---|---|
| `df -h`, `ps aux`, `ls -la /srv`, `cat f`, `tail -n 100 f \| grep error` | `python3 x.py`, `node -e …`, `./deploy.sh`, `bash x.sh`, `make` |
| `find . -name '*.log' -mtime -7`, `awk '{print $1}' f`, `sed -n '1,20p' f` | `find . -delete`, `awk 'BEGIN{system("…")}'`, `sed -i …` |
| `systemctl status x`, `journalctl -u x`, `docker ps`, `docker logs x`, `kubectl get pods` | `systemctl restart x`, `docker exec x sh`, `kubectl apply` |
| `git status`, `git log --oneline -5`, `git diff --stat` | `git fetch`, any `git -c …`, `git log --ext-diff` |
| several reads joined by `\|`, `&&`, `\|\|` or `;` | `$(…)`, backticks, a loop, a subshell, a variable that is set, `> f`, even to `/tmp` |
| | `curl`, `wget`, `mysql`, `psql`, `redis-cli`, `ssh`: what they reach can be written to |

- **It is added to the mode.** In `readonly`, a command has to pass both. In `restricted`, it has to match an allow pattern *and* be a
  known read, so a pattern that is too wide (`^git `, `^find `) opens less. Deny patterns still apply. On a server without a mode, the
  switch makes it `readonly`.
- **Tools too.** `ssh_health_check`, `ssh_service_status`, `ssh_monitor`, `ssh_tail`, `ssh_db_list`, `ssh_backup_list`, sessions,
  `ssh_download` (into the [transfer root](#where-the-file-tools-may-write-on-this-machine-the-transfer-root)) and the reading actions of
  `ssh_process_manager`, `ssh_alert_setup` and `ssh_key_manage` run. Beyond what `readonly` disables, it refuses `ssh_tunnel_create`
  (a tunnel reaches services that can be written to), `ssh_db_query` ([a query can call a function no list knows](#what-a-query-can-reach))
  and a job in the background, which writes its output to a file.
- **Expect refusals.** It is the list of [approval for everything but reads](#approval-for-everything-but-reads), and it is meant to refuse
  too much rather than too little. Of 40,000 commands taken from real sessions, `readonly` let 6 in 10 through, and this list 3 in 10. The others
  were mostly programs or options it does not know, and lines with `$(…)` or a here-document. If a read you need
  is refused, open an issue. To be asked instead of refused, leave the switch off and choose that approval.
- **A value that is not understood turns it on**, with a warning in the log: `STRICT_READS=ture` must not leave a server open. `false`,
  `0`, `no`, `off` and an empty value turn it off. When a server is declared in two places, the switch holds unless the one that wins says `false`.
- **An engine older than 4.11.0 ignores it**, and applies the mode alone. Set the mode as well, and update every engine that shares the vault.

What it does not do:

- It does not hide anything. `cat ~/.ssh/id_ed25519` and `printenv` are reads.
- It trusts the server: `ls` runs the `ls` of that machine, `service x status` the script of that service, and `git status` what
  the settings of that repository say. Someone who can already write there can make a read do something else.
- A few reads leave a trace of their own: `git status` refreshes an index, `iptables -L` can load a kernel module.

The account stays the last barrier: one that cannot write does not depend on any list.

### What the shell does to a command before it runs it

A shell does not run the text it was given: it removes quotes and backslashes, joins
a line at a backslash and a newline, replaces a variable that is not set with
nothing, and expands braces. `r""m`, `r\m`, `r${x}m` and a backslash and a
newline between the `r` and the `m` are all `rm`. Up to 4.3.4 a `DENY_PATTERNS`
entry such as `\brm\b`, and the built-in list of `readonly`, were tested on the text
as typed, so an allowed command that starts another one (`find -exec`, `xargs`)
could start the command they deny
([GHSA-4fp4-fggm-cf5c](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-4fp4-fggm-cf5c)).
Since 4.3.5 each command is tested on the text as typed **and** on what the shell
makes of it: with quotes, backslashes and line continuations removed, with every
variable read as unset and as holding blanks, with `${x:-word}` read as its word,
with brace expansions carried out, and, for the name of the command, without its
directory (`/usr/bin/rm`). `ALLOW_PATTERNS` are still matched on the text as typed.

Since 4.4.13 the reading also follows what the line itself sets
([GHSA-fvqx-3723-q9wg](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-fvqx-3723-q9wg)). A
parameter given a plain word by `NAME=word`, `export`, `declare`, `for NAME in words` or `set -- words` is read as that
word wherever the line uses it: `v=clean; git $v -fd` is `git clean -fd`. A parameter filled by `read`, `getopts`,
`mapfile`, a substitution (`v=$(…)`), a glob, or the arguments of a function defined on the line holds a word nobody can
know: `readonly` and `restricted` refuse it where it stands as the command, as what a launcher starts (`env $v`), as the
script of `sh -c` or `eval`, or as the first word after `git`, `docker`, `systemctl`, `service`, `apt`, `yum`, `dnf`,
`pip` or `npm` (`git $v`). Elsewhere it is fine: `for f in *.log; do tail -n 1 "$f"; done` and
`while read l; do echo "$l"; done` run. The script of `sh -c`, `bash -c` and `eval` is read as a line of its own, to a depth
of four, and the options between a program and its verb (`git -C dir reset --hard`, `apt-get -y install`,
`docker -H host stop`) are read.

`restricted` mode refuses what a line can use to spell a name on purpose, because
no reading can follow it: `$_` (the last argument of the command before it:
`echo m; r$_`), `${x:-word}`, and brace expansions (`{r,}m`, `{1..3}`; `sh` does
not expand them and bash, ksh and zsh do). It also refuses a command whose own
name is written with a quote, a backslash, a variable or a glob (`ls""x`, `\ls`,
`/bin/r?`): the allow pattern was matched against another name than the one the
shell runs. Arguments may use all of them: `ls "/var/log"`, `echo $HOME`,
`find . -name "*.log"` are fine. `readonly` mode refuses `$_` and reads the rest.
A name read after `/bin/` or `/sbin/` is the command in `readonly` (`/usr/bin/rm`),
so `ls -l /usr/bin/su` is refused there. A word that is only a quoted string is
read as typed unless it can be the command (the first word, or the one after
`-exec`, `xargs`, `env` and the like), so `grep "kill -9" /var/log/syslog` still runs.

A command can also stand inside a group, and `readonly` reads it there since 4.4.5.
Up to 4.4.4 the built-in list only knew a command after a blank, `;`, `&` or `|`, so
`(rm -rf /srv/data)` ran on a `readonly` server
([GHSA-c577-5jq9-pqq3](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-c577-5jq9-pqq3)).
Each command is now also read with every unquoted `(`, `)`, `{` and `}` read as a
blank (`(rm x)`, `{ rm x; }`, zsh's `{rm x}` and `cat =(rm x)`, fish's `echo (rm x)`),
and a quoted word is read as the command when it can be one: after `(`, `{`, `!`,
`if`, `then`, `while`, `until`, `do`, a case pattern, zsh's `noglob`, and a word that
can expand to nothing (`$u "rm" x`). zsh's `=rm x` is read as `rm x`, and a
parenthesis right after a word (`ls *(e:rm:)`, a zsh glob qualifier that runs a
command) is refused. Quoted text is not touched: `grep -E "(error|kill)" /var/log/syslog`
and `(cd /var/log && ls)` still run.

Approval `destructive` reads a command the same way. Up to 4.4.9 it tested its list
on the text as typed, so quotes, a backslash or a backslash at the end of a line
spelled a listed command with no question asked, and `readonly` and `restricted`
missed some spellings too
([GHSA-m78v-cj8x-vppq](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m78v-cj8x-vppq)).
Since then:

- all three also read a command with its redirections taken out
  (`systemctl 2>/dev/null stop nginx`), a substitution in what a redirection writes
  to (`echo ok > $(…)`), and `$IFS` both as a blank and as nothing;
- a quoted argument is also read without its quotes, and a pattern counts on that
  reading only where it starts at the name of the command, behind `sudo`, `env`,
  `timeout`, `xargs`, `find -exec` and the like: `systemctl "stop" nginx` is
  `systemctl stop nginx`, and `grep "kill" log` is still no `kill`. What a
  redirection names is read without its quotes too (`> "/etc/passwd"`);
- `restricted` refuses a backslash and a newline inside a word or an operator. After
  a space, the usual way to cut a long command, nothing changes;
- some constructs can make the reading lose its place: a here-document, `$'…'`,
  `\'`, `${…}` with an operator, a substitution beside a `#` or a `case`, a word cut
  over two lines. Such a line is also read word by word, with no quoting carried
  from one word to the next, so a listed word inside one of its strings can be matched;
- approval asks about a name spelled with `$_` (`echo m; r$_`), except on a
  `windows` server, where `$_` is PowerShell's;
- a line with more to read than is followed (some 4 MB of readings, or 32
  substitutions inside one another) is asked about by approval and refused by the
  two modes.

### Windows servers

The modes read a command as a Linux shell would, and a `windows` server runs it in PowerShell or `cmd.exe`. Since
4.4.16, on a `windows` server in `readonly`, `restricted` or with approval, these are refused: a command with a
typographic quote or a backslash before a quote; `ssh_db_query`; and, for the other tools that build a command line,
a value holding anything but letters, digits, spaces and `_ . , : ; + = @ # ~ - / \ * ? [ ] ( ) { }`, or a word
starting with `-` ([GHSA-5cpg-vc9p-rf7p](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-5cpg-vc9p-rf7p)). 

Since 4.6.3, `restricted` also refuses on a `windows` server any line that PowerShell could split in its own way
([GHSA-x8qh-hwx9-qjfg](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-x8qh-hwx9-qjfg)). What it accepts is what both shells read alike:

- words, Windows paths (`C:\logs\*.log`), `$name`, `${name}` at the start of a word, strings that end on their own line;
- `;`, `|`, `&`, line breaks, `2>&1`, and a `#` comment after a blank;
- a table of one plain value, as in `Get-WinEvent -FilterHashtable @{LogName='System'}`.

Everything else is refused, and the message quotes where the reading stops: a backslash before `;`, `|`, `&`, a bracket or the
end of a line, a backtick, a script block, `$(…)`, `@(…)`, `--%`, a here-string. Write `Where-Object Status -eq Running` instead of
`Where-Object { $_.Status -eq 'Running' }`. In `readonly` and with approval of destructive commands, such a line is not refused for that:
the listed names are also looked for without its quotes, backticks, brackets and `=`.

Anchor `restricted` patterns at both ends all the same, and give the SSH account only the rights it needs. A server that
hands the line to `cmd.exe` is not covered by this comparison.

### Sessions: the line that was checked is the line that runs

An interactive shell behind a terminal rewrites what it is given: the shell expands history references (`!!`, `^old^new`),
and the terminal acts on control characters (Ctrl-U erases the line, DEL a character). So on a server with `readonly`,
`restricted` or approval, `ssh_session_start` opens a shell **without a terminal**:

- each command is handed to the shell as one quoted string, the way `ssh_execute` hands one over;
- history expansion is switched off and the history is given no room, so that no line can be rebuilt or run again with a
  change (`!!`, `fc`);
- a command holding a control character other than tab and newline is refused (CRLF line ends are turned into newlines
  before the command is checked);
- nothing a command starts can read what is sent next: `cat`, `read` or a shell opened on its own get an empty input;
- a shell that cannot be set this way is not opened.

The working directory, variables and functions are still kept from one command to the next. What a terminal session had and
this one does not: full-screen programs, password prompts, `docker exec -it`, and what `.bashrc` or `.zshrc` set (the login
profile is read, and where bash also reads it by itself, as Debian's does, it runs twice). A command still running when the
session is closed is sent SIGHUP; a server that does not accept signals lets it finish.

**A session keeps its state, and the check reads one command at a time.** A variable, a function or, in zsh, an alias or a
line stored on purpose (`fc -p`, `print -s`) by an earlier command changes what a later one does, and the later one is judged by its own text. Where that matters, use
`restricted` with patterns that cannot define any of them, or turn sessions off (`ssh-manager tools disable sessions`).

An audit log alone does not change the session: it records the line that was sent, which a terminal session can still rewrite.

## Configuration

### Environment variables / `.env`

```bash
SSH_SERVER_PROD_HOST=prod.example.com
SSH_SERVER_PROD_USER=deploy
SSH_SERVER_PROD_KEYPATH=~/.ssh/id_ed25519

# Security mode (optional — omit to keep pre-v3.5.0 behavior)
SSH_SERVER_PROD_MODE=readonly
SSH_SERVER_PROD_STRICT_READS=true   # optional: refuse what is not known to read
SSH_SERVER_PROD_AUDIT_LOG=/var/log/mcp-ssh-prod.jsonl

# DENY_PATTERNS are read in readonly and restricted mode, ALLOW_PATTERNS in restricted only
SSH_SERVER_PROD_ALLOW_PATTERNS="^docker (ps|logs|inspect);^kubectl get ;^systemctl status "
SSH_SERVER_PROD_DENY_PATTERNS=" -f $; --force"
```

Patterns are `;`-separated POSIX-ish JavaScript regex (compiled with `new RegExp`).
Invalid regex are logged as warnings and skipped — they do not abort startup.

### TOML

```toml
[ssh_servers.prod]
host = "prod.example.com"
user = "deploy"
key_path = "~/.ssh/id_ed25519"

mode = "restricted"
strict_reads = true        # optional: refuse what is not known to read
allow_patterns = ["^docker (ps|logs|inspect)", "^kubectl get ", "^systemctl status "]
deny_patterns = [" -f $", "--force"]
audit_log = "/var/log/mcp-ssh-prod.jsonl"
```

TOML arrays are preferred. A `;`-separated string is also accepted for
parity with the `.env` form.

### Where the file tools may write on this machine: the transfer root

`ssh_download` writes a file on the machine that runs the engine, and `ssh_upload`,
`ssh_sync` and `ssh_deploy` read from it. `readonly` and `restricted` are about what runs on the
*server*, and an agent that cannot run a command there could still put a file of its
choosing on the server (a redirect to `/tmp` is allowed in `readonly`) and have it
downloaded over `~/.zshrc` or into `~/.ssh/authorized_keys` here. Up to 4.3.3 nothing
looked at the local path. A **transfer root** is the one folder the local side of a
transfer may use:

```bash
SSH_SERVER_PROD_TRANSFER_ROOT=~/transfers/prod        # TOML: transfer_root = "~/transfers/prod"
```

- A server with a `TRANSFER_ROOT` is held to it in every mode, by every tool that takes
  a local path: `ssh_upload`, `ssh_download`, `ssh_sync` and `ssh_deploy`. A deploy
  checks all its files first and sends none when one is outside. Before 4.4.7
  `ssh_deploy` ignored the root.
- A server in `readonly` or `restricted` mode with none is held to
  `~/.ssh-manager/transfers` for `ssh_download` (`ssh_upload`, `ssh_sync` and `ssh_deploy`
  are refused there already). The folder is made, private to you, the first time a download needs it.
- A server in `unrestricted` mode with none is not filtered, as before.

A relative local path is read from the root, so `ssh_download` with the local path
`logs/app.log` writes `~/.ssh-manager/transfers/logs/app.log`. A path is accepted when
its real location, after following every link, is inside the root; `..`, a sibling
folder that starts like the root, and a folder link that leads out are refused, and so
is a link as the file itself. A download is received beside its place and moved there,
so a transfer that fails leaves no half file, and a link put there meanwhile is replaced,
not followed. The check runs just before the transfer: it does not stop someone who can
already change files inside the root while it runs, and for `ssh_sync` it covers the
folder named, not what rsync does inside it.

If you download to a folder of your own from a `readonly` or `restricted` server, set
`TRANSFER_ROOT` to that folder.

For `ssh_sync`, the remote path is part of a command line that rsync builds on the server.
GNU rsync escapes it since 3.2.4. The rsync of macOS and older ones do not: with those, a path
that would start a command or add an option is refused.

### What no transfer writes: SSH Manager's own files

Whatever the mode and whatever the transfer root, `ssh_download` and an `ssh_sync` pull
never write a file the engine obeys or runs:

- everything in `~/.ssh-manager` (or `SSH_MANAGER_HOME`), except its `transfers/` folder;
- the vault, its key and the settings beside it, the `.env`, TOML and groups files the
  engine reads, a relocated `known_hosts` and the approval sockets, wherever they are;
- the code that runs: the engine, the `ssh-manager` command, the approval interface, the
  desktop application that carries them, Node itself and every folder it searches for
  modules.

A link, a relative path, `..` or another spelling that leads to one of them is refused
too. A `TRANSFER_ROOT` set to a folder inside the manager folder opens that folder; one
that contains the manager folder opens nothing in it.

What a pull writes is chosen by the server, which need not honour an exclusion. So
nothing is filtered out:

- a pull is refused into a folder that holds one of these files, your home directory for
  instance: name a subfolder;
- it is refused into a folder from which a symbolic link, direct or through linked
  folders, leads to one of them or to a folder above them, and into one holding a folder
  that can be written but not listed;
- a pull copies no symbolic link, from `ssh_sync` or from `ssh-manager sync pull` in the terminal: rsync would write
  through a link it had just been sent.

This is not a sandbox for the rest of your machine. A server in `unrestricted` mode with
no `TRANSFER_ROOT` can still write your shell start-up files, `~/.ssh`, other programs of
yours or your MCP client's settings, and read any file you can read. Give it a
`TRANSFER_ROOT` if the agent must not.

## Audit log

When `AUDIT_LOG` (`.env`) or `audit_log` (TOML) is set to a file path, every
tool that targets the server appends a JSONL record of what happened: the
outcome of each one that ran, and the reason for each one that was refused.

```json
{"ts":"2026-05-18T15:30:00.123Z","server":"prod","tool":"ssh_execute","args":{"command":"ls /tmp"},"allowed":true,"exitCode":0,"success":true}
{"ts":"2026-05-18T15:30:14.789Z","server":"prod","tool":"ssh_execute","args":{"command":"rm /tmp/x"},"allowed":false,"reason":"Command refused on server \"prod\" (mode: readonly): matches built-in destructive pattern /(^|[\\s;&|])rm(\\s|$)/."}
{"ts":"2026-05-18T15:31:02.004Z","server":"prod","tool":"ssh_tail","args":{"file":"/var/log/app.log","lines":5,"follow":false},"allowed":true,"success":true}
```

- A tool that knows its exit code (`ssh_execute`, `ssh_execute_sudo`, `ssh_upload`,
  `ssh_download`, group and session commands) records `exitCode` and `success`;
  every other tool records `success`, with `error` when it failed.
- Tools that only read or edit local state (`ssh_list_servers`, aliases, tunnel
  lists, `ssh_history`…) leave no line: nothing reached a server.
- Renaming a server in the interface leaves one, `server_rename`, with both names.
  Earlier lines keep the name they were written with.
- A value whose key looks like a secret (`password`, `dbPassword`, `passphrase`,
  `sudoPassword`, `token`, `secret`, `apiKey`, `credential`, `privateKey`…) is
  replaced by `***` before it is written, and in the approval request too.
- Before 4.2.0 only `ssh_execute` and `ssh_upload` (and, from 4.1.0, sudo,
  downloads, group and session commands) recorded their outcome; a refusal was
  recorded for every tool.

Log rotation is not handled by `mcp-ssh-manager` — use `logrotate`, `vector`,
or your log shipper of choice.

## Recipes

### Third-party agent with read-only access

Goal: hand the MCP to an external agent (CI bot, sandbox, third-party LLM
service) that should only be able to **observe** your prod box.

```bash
SSH_SERVER_PROD_HOST=prod.example.com
SSH_SERVER_PROD_USER=observer
SSH_SERVER_PROD_KEYPATH=~/.ssh/observer_ed25519
SSH_SERVER_PROD_MODE=readonly
SSH_SERVER_PROD_STRICT_READS=true
SSH_SERVER_PROD_AUDIT_LOG=~/.ssh-manager/audit/prod.jsonl
```

The agent can run `ls`, `cat`, `df`, `ps`, `journalctl`, `docker ps`,
`kubectl get`, etc. Everything else returns a `Policy denied` error to the MCP
client: `rm`, `sudo`, `systemctl restart`, and also a script, `python3 -c …` or
`curl`. Without `STRICT_READS`, `readonly` refuses the commands it knows to
write and lets these last three through.

### CI bot with a tight allowlist

Goal: an automated bot can only deploy-status commands, nothing else.

```bash
SSH_SERVER_CI_HOST=ci.example.com
SSH_SERVER_CI_USER=ci-bot
SSH_SERVER_CI_KEYPATH=~/.ssh/ci_bot_ed25519
SSH_SERVER_CI_MODE=restricted
SSH_SERVER_CI_ALLOW_PATTERNS="^docker compose ps;^docker compose logs ;^/opt/myapp/bin/healthcheck"
SSH_SERVER_CI_DENY_PATTERNS="--force; rm "
SSH_SERVER_CI_AUDIT_LOG=/var/log/ci-bot.jsonl
```

### Mixed fleet: one strict server, others unrestricted

You can mix modes freely — the policy is evaluated per server, per call.

```bash
# Your dev box — full control, no surprises
SSH_SERVER_DEV_HOST=dev.local
SSH_SERVER_DEV_USER=you
SSH_SERVER_DEV_KEYPATH=~/.ssh/id_ed25519
# (no MODE → unrestricted, behaves like v3.4.x)

# Client's prod box you don't want to break
SSH_SERVER_CLIENT_PROD_HOST=client-prod.example.com
SSH_SERVER_CLIENT_PROD_USER=consultant
SSH_SERVER_CLIENT_PROD_KEYPATH=~/.ssh/consultant_ed25519
SSH_SERVER_CLIENT_PROD_MODE=readonly
SSH_SERVER_CLIENT_PROD_AUDIT_LOG=~/.ssh-manager/audit/client-prod.jsonl
```

## What gets gated, what doesn't

**Fully gated** (policy check at tool entry):
`ssh_execute`, `ssh_execute_sudo`, `ssh_execute_group`, `ssh_session_send`,
`ssh_upload`, `ssh_sync`, `ssh_deploy`, `ssh_backup_create`,
`ssh_backup_restore`, `ssh_backup_schedule`, `ssh_db_import`, `ssh_db_dump`.

**Action-gated** (only the mutating action is checked):
`ssh_key_manage` (only `accept` / `remove`), `ssh_alert_setup` (only `set`),
`ssh_process_manager` (only `kill`).

**Gated by what they open:** `ssh_tunnel_create`. In `readonly` and `restricted`
mode only a tunnel that stays on this machine is created: a local forward or a SOCKS
proxy whose `localHost` is `127.0.0.1` (or another `127.x.x.x`), `::1` or `localhost`.
A listener on any other address (`0.0.0.0`, a LAN address, a name) and every remote
forward, which opens a port on the server, are refused. Up to 4.4.7 these modes did
not look at tunnels at all. Approval `destructive` asks before a tunnel opens.

**Not gated** (pure reads or local-only state — no remote effect to block; the
local side of `ssh_download` is held to the transfer root, and never reaches SSH Manager's
own files, see above):
`ssh_list_servers`, `ssh_download`, `ssh_tail`, `ssh_monitor`, `ssh_history`,
`ssh_health_check`, `ssh_service_status`, `ssh_db_list`, `ssh_db_query`
(one SELECT run in a read-only transaction; for MongoDB a filter document,
never code: the operators that run JavaScript on the server, `$where`, `$function` and
`$accumulator`, are refused however the key is spelled, and since 4.4.15 a quoted key
carries no escape sequence except a backslash before a quote or a backslash,
[GHSA-mpp8-4j3q-mc28](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mpp8-4j3q-mc28);
see also [what the database account may do](#what-a-query-can-reach)), `ssh_backup_list`, `ssh_session_start`,
`ssh_session_list`, `ssh_session_close`, `ssh_connection_status`,
`ssh_tunnel_list`, `ssh_tunnel_close`, `ssh_group_manage`, `ssh_command_alias`, `ssh_alias`,
`ssh_hooks`, `ssh_profile`.

### What a query can reach

`ssh_db_query` accepts one `SELECT`, refuses the functions known to read or write outside the database or to act on
the server, and runs the query in a read-only transaction. That stops an accident and the known ways around it. It is
a list, and a list cannot know the functions an extension or an administrator adds: a `SELECT` may call any function
the database account may execute.

The boundary to rely on is that account. Give the tool a role made for reading:

```sql
-- PostgreSQL
CREATE ROLE agent_read LOGIN PASSWORD '…';
GRANT CONNECT ON DATABASE app TO agent_read;
GRANT USAGE ON SCHEMA public TO agent_read;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO agent_read;
```

Not a superuser, no `REPLICATION` attribute, not a member of `pg_read_server_files`, `pg_write_server_files`,
`pg_execute_server_program` or `pg_signal_backend`. In MySQL and MariaDB, grant `SELECT` on the databases it reads and
never `FILE` or `SUPER`.

On PostgreSQL, a function that runs a query given as text (`crosstab`, `connectby`, `query_to_xml`, `ts_stat`,
`ts_rewrite`, `xpath_table`) is accepted only when each argument is a plain literal, so that the text it runs is
checked too. Before 4.5.1 it was not ([GHSA-f7v3-cqp6-jrxw](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-f7v3-cqp6-jrxw)).

## Approval for everything but reads

**Servers → the server → Approval → Everything but reads** (`except-reads` in the vault, since 4.10.0) is the other way round from
*Destructive requests*. That choice lists what asks, so a command it does not know runs. This one lists what runs, so a command it
does not know asks: `./deploy.sh`, `python3 fix.py`, a program that is not in the list, an option that is not in it.

Runs without asking:

- the tools that only read: `ssh_health_check`, `ssh_service_status`, `ssh_monitor`, `ssh_tail`, `ssh_db_list`, `ssh_db_query`,
  `ssh_backup_list`, and the reading actions of `ssh_process_manager`, `ssh_alert_setup` and `ssh_key_manage`;
- a command line whose **every** command is a known read, with known options: files and text (`ls`, `cat`, `grep`, `find`, `sort`,
  `awk`, `sed` without `-i`), the state of the machine (`df`, `free`, `ps`, `ss`, `ip addr`), services and logs (`systemctl status`,
  `journalctl`), containers (`docker ps`, `docker logs`, `kubectl get`), `git status` and `git log`, lists of packages. Behind
  `docker exec`, `kubectl exec`, `sh -c`, `timeout` or `xargs`, the command inside is read the same way. On a `windows` server, the list
  names PowerShell commands one by one (`Get-Service`, `Get-Process`, `Get-Content`…), piped or not into `Select-Object`,
  `Where-Object Status -eq Running`, `Sort-Object` or `Format-Table`; a line with a `{…}` block, a `(…)` or a variable asks.

Asks, among others: `systemctl restart`, `sed -i`, `sort -o`, `find -delete`, `journalctl --vacuum-time`, `ssh_download` (it writes a
file on your computer), anything as root (`sudo`, `ssh_execute_sudo`), a job in the background, `curl` and `wget`, a command built by
another one (`$(…)`, backticks), an output sent to a file, a name of a program given by a variable.

Good to know:

- **It asks too often rather than too little.** A read it does not know costs one question. If one comes back every day, open an issue.
- **Reading is not harmless.** `cat ~/.ssh/id_ed25519` and `printenv` are reads. Give the account only what it may see.
- **A read trusts the server.** `ls` runs the `ls` of that machine, `service x status` the script of that service, `git status` the
  settings of that repository.
- **A read can leave a trace of its own.** `git status` refreshes the index of the repository, `apt-cache` and `blkid` their cache,
  `iptables -L` can load a kernel module. These run without asking.
- The mode of the server is checked first: `readonly` and `restricted` refuse what they refuse, whatever the approval.
- An engine older than 4.10.0 does not know this choice, and asks for everything.

## Limitations

- **Not a sandbox.** Once a command is allowed, it runs with the full
  permissions of the SSH user. Use a dedicated low-privilege account for
  servers in `readonly` / `restricted` mode.
- **Regex-based filtering can be bypassed** with creative command crafting
  (encoded payloads, indirection via shell variables, quoting tricks nested in one
  another, etc.). This holds for approval `destructive` too. Treat `readonly`
  as protection against accidents and prompt injection of the common form,
  not as an unbreakable shell escape: [strict reads](#strict-reads-only-what-is-known-to-read-runs) is the one that
  refuses what it does not know. `restricted` is the stronger of the two modes:
  every command must be one you allowed, so keep its patterns narrow — an
  allowed interpreter (`^python`, `^bash`, `^sh`) allows everything.
- **A deny pattern cannot follow what only the remote machine knows.** A glob
  (`find -exec /bin/r? {} +` runs `rm`), the value of a variable the line does not
  set (`git $RESET --hard` with `RESET` set on the server), and the text an interpreter
  runs (`python -c`, `awk 'BEGIN{system(…)}'`; the script of `sh -c` and `eval` is read
  since 4.4.13) are out of its reach. So is anything an allowed command can start: `find -exec`,
  `xargs`, `env`, `nice`, `timeout`, `sed`, `awk`, `tar`, `git`, `make`, an editor.
  **If an allow pattern admits one of them, a deny pattern is a guard rail, not a
  boundary:** allow it only with the arguments you mean (`^find [^ ]+ -name [^ ]+$`),
  or not at all. The reading of options that `readonly` does is not applied to an allow pattern: `^git ` in
  `restricted` allows `git -c core.pager='…'` and `git diff --output=f` too. Write `^git (status|log|diff)( [\w./][\w./-]*)*$`, which takes no option.
- **Aliases are expanded before policy evaluation** — you can't bypass a DENY
  by hiding `rm` behind an alias defined via `ssh_command_alias`.
- **No transport-level / per-client policies.** All clients see the same
  policy for a given server. If you need different policies per agent, run
  separate MCP server instances with different config files.

## Backward compatibility

A v3.4.x `.env` or TOML loads identically under v3.5.0:

- No `MODE` field → `mode = 'unrestricted'` → `evaluatePolicy()` early-returns
  `{ allowed: true }`. Not a single regex is compiled, not a single byte is
  written to disk.
- `AUDIT_LOG` is opt-in — no log file is created until you set it.
- The interactive wizard (`ssh-manager server add`) defaults all three new
  prompts to "skip" (press Enter and the resulting `.env` block is identical
  to v3.4.x).
- Tool auto-approval (`autoApprove` in `claude_code_config.json`) keeps
  working — the policy intercepts AFTER auto-approval, BEFORE execution,
  so the client never sees a new prompt.

See `CHANGELOG.md` v3.5.0 for the full diff.

**One deliberate exception, in 3.8.6 and 4.0:** a `restricted` server now checks
every command on a line, so an existing allowlist refuses lines it used to let
through — a pipe into a command you never allowed, a `;` followed by another
command, a `$(…)`, a `>` into a file. That was the hole. Add a pattern for each
command you do want (`^grep `, `^head `), and the refusal names the command that
did not match. Servers without `MODE`, and `readonly` ones, are unaffected.
