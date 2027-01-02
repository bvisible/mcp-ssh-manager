# Changelog

All notable changes to MCP SSH Manager will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.11.0] - 2027-01-02

### Security

- **`readonly` let `git -c` name a command that git runs by itself**
  ([GHSA-q78v-fwgg-5h9v](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-q78v-fwgg-5h9v), reported by @hgrgr).
  The value of `gc.recentObjectsHook` is a command, and git 2.42 or later can run it when a fetch cleans up: where an earlier fetch had left
  a pack of objects that nothing refers to,
  `git -c gc.recentObjectsHook='touch x' -c gc.autoPackLimit=1 -c gc.pruneExpire=1.second.ago fetch` ran `touch x`. The settings that only change
  how git reads or prints were listed by family, and `gc.` was one of them. Each one is now listed by its whole name. Any other is refused, those
  of a later git included. `gc.auto`, `gc.autoPackLimit` and `maintenance.auto` pass when they switch the cleaning off: `git -c gc.auto=0 fetch`.
  `restricted` is not concerned, unless one of its patterns allows git with any option.

### Added

- **Strict reads, a switch per server: only commands known to read run, and everything else is refused.** `readonly` names what writes and
  lets through what it does not know: `python3 x.py`, `./deploy.sh`, an option nobody listed. With `STRICT_READS=true` (`strict_reads = true`
  in TOML, a box under the mode in the server's form), a command runs only when every program in it, with the options it is given, is on the
  closed list that approval for everything but reads already uses. Tunnels, database queries and background jobs are refused too. It is added
  to the mode, `readonly` or `restricted`, and can only refuse more. **Off by default: a server that does not set it behaves as before.** An
  older engine that shares the vault ignores it and applies the mode alone. See
  [Strict reads](docs/SECURITY_MODES.md#strict-reads-only-what-is-known-to-read-runs).

### Changed

- **`SECURITY.md` says which settings are barriers.** Strict reads and `restricted` are: please report a way around them in private. `readonly`
  on its own is a guard rail, as its documentation always said, so a command it lets through is now an ordinary bug, for a public issue.

## [4.10.2] - 2027-01-02

### Security

- **`restricted` and `readonly` let a calculation run a command held between quotes, through the names that the shell fills by itself**
  ([GHSA-2h6j-j579-3gfm](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-2h6j-j579-3gfm), reported by @hgrgr).
  bash keeps the last argument of a command in `_`, and a calculation runs the `$(…)` that stands in a subscript: `echo 'a[$(touch x)]'; echo $[_]`
  ran `touch x`. An allow pattern for `echo` was enough. `BASH_REMATCH` after `[[ … =~ … ]]`, `DIRSTACK` after `pushd`, `BASH_ALIASES`, `BASH_CMDS`
  and `.sh.match` in ksh did the same, and all but `_` from one line of a session to the next. When a line calculates, every subscript in it is
  now read, wherever it stands and whatever fills it.
- `readonly` and approval of destructive commands judge the command held in a subscript even when the line does not calculate: a function, a trap
  or the next line of a session can. `echo 'a[$(touch x)]'` is refused in `readonly`, and `echo '$(touch x)'` still passes.
- `${_}` with an operator (`${_:0}`, `${!_}`, `${_@P}`) is refused as `$_` is. So is what runs an earlier line again, or has bash replace `!$` by its
  text without the quotes: `fc -s`, `fc` with an editor, `set -H`, `bash -o histexpand`. `fc -l` and `history` pass. Approval asks about them.
- **`readonly` let a program that reads run any command, or write a file, through one of its options**
  ([GHSA-jq5g-9j66-5q55](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-jq5g-9j66-5q55), reported by @htilly).
  `git -c core.fsmonitor='touch x' status`, `git fetch --upload-pack=…`, `sed -n '1e touch x'`, `tar tf a.tar --checkpoint-action=exec=…`,
  `sort --compress-program=…`, `rsync -n -e …` and `ssh -o ProxyCommand=…` ran a command. `git diff --output=f`, `sed -n 'w f'`, `wget -o f`
  and `curl -K c` wrote a file. `readonly` now reads these options as the programs do: cut short (`--outp=f`), grouped, or with the value in
  the next word. It judges the command of an option by the rules of the line itself, and its file as the target of a redirection, so
  `rsync -n -e 'ssh -p 2222'`, `tar -I zstd -tf a` and `git -c core.pager=cat log` still pass. The same holds for nearly fifty programs
  (`sqlite3`, `psql`, `mysql`, `openssl`, `zip`, `docker`, `kubectl`, `helm`…) and for the variables that hold a command or name a file
  (`GIT_SSH_COMMAND`, `PAGER`, `RSYNC_RSH`, `GIT_TRACE`…).
- **The `ssh-manager` command still read the `.env` of the folder it was started in, and a server entry could run a command on your machine**
  ([GHSA-w7jp-2h5p-589r](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-w7jp-2h5p-589r), reported by @htilly).
  4.3.6 had closed this in the engine only. With no `~/.ssh-manager/.env`, `ssh-manager exec`, `ssh`, `sync`, `tunnel` and `server test` took
  their servers from the `.env` of a cloned repository, and a `KEYPATH` such as `/dev/null -oProxyCommand=./x` became an option of `ssh`. The
  file of a project is no longer read, and a value of an entry is only ever one word. **If your servers are in the `.env` of a project**, the
  command says which file it left unread: move it to `~/.ssh-manager/.env`, name it with `SSH_MANAGER_ENV`, or set
  `SSH_MANAGER_TRUST_PROJECT_ENV=1`.

### Changed

- `readonly` refuses a few lines it let through: `git format-patch` without `--stdout`, `git -c` with a setting it does not know, `nginx` without
  an option, `script` without `/dev/null`, and the command that `ssh` runs at the other end when it could not be checked on the line itself.

### Fixed

- `ssh-manager server add`, run in the folder of a project, no longer writes the server into the `.env` of that project.

## [4.10.1] - 2027-01-01

### Security

- **`restricted` let `printf -v` set a variable, and through it run any command**
  ([GHSA-6pw4-c688-mrx2](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-6pw4-c688-mrx2), reported by @0NE-C0DEMAN).
  `printf -v y 'a[\x24(touch x)]'` stores a `$(…)` that the line does not show, and `printf -v 'z[y]' 1` makes bash calculate with it, and
  run it. An allow pattern for `printf` was enough, in one line or in two lines of a session. A `printf -v` is refused now, however its option
  is written, as `y=x` always was. So are `printf %n y` and `echo $[y=1]`, which set a variable too. `printf` without `-v` works as before.
- **`readonly` and approval of destructive commands missed a command behind options written another way.** They looked for `-c` or `-u` typed on
  its own. They now read options as the commands do: grouped (`env -iu X touch x`), quoted (`bash '-c' 'touch x'`), long with the value in the
  next word (`env --unset X touch x`), or with other options around them (`bash -euo pipefail -c 'touch x'`). More programs that start another
  one are known (`setpriv`, `gosu`, `sg`…).
- Both modes also read what `printf` and `echo` write with escapes when the line calculates with it or gives it to a shell
  (`eval "$(printf '\x74ouch x')"`), and the values of `PROMPT_COMMAND` and `alias`.

### Changed

- In `restricted`, a brace list with a quoted item (`echo {a,'b c'}`) is refused like the others (`echo {a,b}`): it makes several words.

## [4.10.0] - 2026-12-31

### Security

- **`restricted` let a command hidden in quoted text run**
  ([GHSA-p5gf-4c5c-7r7w](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-p5gf-4c5c-7r7w)). A shell reads some text a
  second time, and runs the `$(…)` in it although it stands between single quotes: `ls $[ '$(touch x)' ]` in bash and zsh,
  `ls $HOME['$(touch x)']` in zsh, `printf -v 'a[$(touch x)]' y` in bash. That text is checked like the command it can run. Text given
  to a program stays text: `grep '$(x)' f` and `awk '{print $(NF-1)}' f` work as before.
- `readonly` and approval of destructive commands missed the same commands, and more ways to write them (`[[ … -eq … ]]`, `let`,
  `declare`, `PS4`). They also read now what `mapfile -C`, `complete -C` or `hash -p` start, and the script of `bash <<< '…'`.

### Added

- **Approval has a fourth choice, *Everything but reads*** (discussion #262, asked for by @rortonuk). Commands recognized as reads run
  at once (`df -h`, `journalctl -u nginx`, `docker ps | grep web`). Everything else waits for you: a write, a script, a program or an
  option it does not know. It is off until you choose it on a server, and the three other choices are unchanged.
  [What counts as a read](docs/SECURITY_MODES.md#approval-for-everything-but-reads).

### Fixed

- `readonly` refused `date -Iseconds`, taking its `s` for the option that sets the clock.

## [4.9.1] - 2026-12-31

### Security

- **`restricted` let a second command run behind `&>`**
  ([GHSA-mcgc-94j8-mw95](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mcgc-94j8-mw95)). `dash` and `ksh` read
  `ls &>/dev/null touch x` as `ls &`, then `touch x`; the check knew the reading of bash only, where `touch x` are arguments of `ls`.
  `sh` is `dash` on Debian and Ubuntu, and a command with a time limit goes through it. Both readings are checked now. So are those
  of a `}` that closes nothing before a backslash and a newline, where `zsh` ends the command.
- `readonly` missed the same second command when it was one of those it refuses since 4.8.0, such as `touch` or `cp`.

### Changed

- **The npm package is a third lighter** (#268, by @JaviCKP): 1.02 MB to download instead of 1.64. The guides, the video, the examples,
  the brand files, the Homebrew formula and the sources of the desktop application stay in the repository. The program reads none of them.

## [4.9.0] - 2026-12-29

### Changed

- **Every server shows *Edit* and *Delete***, on its card and in the list (#261). They were behind a pencil without a word in the
  header of *Servers*, and took the place of *Files* and *Shell* while it was on. The pencil is gone.
- **Deleting a server asks first**, and names it. One click used to delete it, credentials included. The question also says when a
  `.env`, a TOML file or the environment still declares the server: the agents then keep reaching it, with the settings of that place
  and without approval, until it is removed there too. `ssh-manager vault remove` says the same after it has removed the server, and
  still asks nothing.

### Fixed

- A deletion that failed said nothing. The question now stays open with the reason.
- In a narrow window, a row of the list pushed its buttons out of sight and broke the approval label over two lines.

## [4.8.0] - 2026-12-28

### Added

- **A server can be renamed** (#257), in its *Edit* form. Its credentials, security mode, approval, audit log and trusted host key
  stay as they are. Groups, jump servers, saved commands, aliases and the engine you follow on another machine take the new name.
- **The old name keeps leading to the server**, for the agents that use it. A server is also found by a part of its name, so an old
  name could otherwise reach another machine: with `web` renamed and `web_backup` next to it, `web` would have been `web_backup`.
  A `.env` or a TOML file that still declares the server under its old name speaks about the renamed one: it does not come back
  without the approval you set. `ssh_alias` lists the former names.
- The rename is written in the audit log of the server, as `server_rename`. Earlier lines keep the name they were written with.

**Update the engine your agents run before you rename a server.** One from before this version does not know the old name: `web` can
then reach `web_backup`, or the server as an old `.env` declares it, without its approval.

### Changed

- **`readonly` refuses the common commands that write**, not only the destructive ones. `touch`, `cp`, `mkdir`, `ln`, `sed -i`,
  `crontab -r`, `git pull`, `docker run`, `curl -o`, `kubectl apply`, `mysql -e "DELETE …"` and their like ran on a server in this
  mode. They are judged by their name, where a command starts, and by their options: `grep install dpkg.log`, `tar tf`, `crontab -l`
  and `git log` run as before. On a `windows` server, `Remove-Item`, `Set-Content`, `del` and their like are refused too. **If an
  agent relies on one of these commands on a `readonly` server, it is refused after this update**: use `restricted` with the
  commands it needs.
- The *Edit* form, the README and [SECURITY_MODES.md](docs/SECURITY_MODES.md#what-readonly-refuses-in-a-command) now say what this
  mode is: a guard rail, not a guarantee. A script or an interpreter can still write.

### Fixed

- **The denied patterns of a server are applied in `readonly`.** The form offered them in this mode and only `restricted` read them.
- `ssh_execute_group` reports a server that refused the command as failed, with the whole reason. It was counted as a success, and
  `stopOnError` did not stop on it.

### Security

- **`readonly` and approval of destructive commands follow a command further** ([GHSA-xr4q-f9wf-hg64](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-xr4q-f9wf-hg64)).
  `2>/dev/null c=rm; $c -rf x`, and a name given
  that way after a here-document or a `$'…'` that holds a quote, ran without being refused or asked about. In `readonly`, so did
  the script of `trap 'rm x' EXIT`, and that of `sh -c 'rm x'` after such a here-document.
- The two checks also read a script the way `dash` (the `sh` of Debian and Ubuntu) and `zsh` do. Both keep a `$` that bash drops in
  front of quotes, so `eval r$""@m x` runs `rm x` there, and it ran without being refused or asked about. So did
  `c=r\$@m; eval $c x` under approval, in every shell.
- A line made of a hundred `eval` kept the engine busy for more than 40 seconds on a server that checks its commands. It is read at once.

## [4.7.0] - 2026-12-27

### Added

- **The requests of an engine you follow on another machine now wait in the main Waiting screen too** (#229), next to those of your
  own machine, with a badge that names the server the engine is on. You approve or refuse them there; the answer goes over the same
  SSH connection. The count on *Waiting* and the line above the servers include them. A request too long to be shown whole is
  approved in that engine's own window only, as before. This works with an engine of version 4.5.0 or later.
- **The Waiting screen shows how long is left to answer** (#229). The engine says when it gives up: with an older engine the screen
  shows the wait alone.

### Fixed

- **The waiting time on a request stayed where it was** (#229), often at 0 s, until something else happened on the queue. It now
  counts second by second.
- **A decision that came too late, or that may not have arrived, looked like any other.** The Waiting screen now says so.
- An approval line that is not a request could stop the control plane. Only programs of your own user can write to that socket.

## [4.6.3] - 2026-12-27

**A security fix for `windows` servers in `restricted`, in `readonly` or with approval of destructive commands.** What you may
notice, on those servers only: `restricted` now refuses script blocks (`{ … }`), backticks and a few rare spellings. Linux servers
and unrestricted Windows servers behave as before.

### Security

- **A second command got past `restricted` on a Windows server**
  ([GHSA-x8qh-hwx9-qjfg](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-x8qh-hwx9-qjfg), reported by @GPLaider). The line was split into commands as a Linux
  shell does, then run by PowerShell. The report: a backslash before `;`, `|` or a line break hides them from the first and
  means nothing to the second, so `echo hi \; whoami` ran `whoami` where only `echo` was allowed. Found while fixing it: the
  same held for `\&`, `\(…\)`, `"\$(…)"`, here-strings, `--%`, a value in `@{…}`, script blocks and a `#` after a blank that is not ASCII.
  `restricted` now accepts on these servers only what both shells read alike, and says where the reading stops. A pattern
  that spells out the arguments up to the end (`^echo [a-z]+$`) held. Affects 3.5.0 to 4.6.2.
- On the same servers, `readonly` and approval of destructive commands now also find a listed command written with a
  backtick (``r`m``), in a script block, after `=` or in `\(…\)`.

### Changed

- `restricted` on a `windows` server: `Where-Object { $_.Status -eq 'Running' }` was already refused for its `$_`; now any unquoted `{ … }` is. Write
  `Where-Object Status -eq Running`. [SECURITY_MODES.md](docs/SECURITY_MODES.md#windows-servers) lists what is accepted.

## [4.6.2] - 2026-12-27

### Fixed

- **Approving a request late no longer runs it when the AI client has given up** (#229, reported by @rortonuk). A client, or
  a gateway such as MCPHub, that reaches its own time limit cancels its request. The engine ignored that: the request stayed
  on the screen, and approving it ran a command nobody was waiting for. It is now withdrawn at once and the audit log says
  `cancelled`, for a command, a session and a group. A command already running is not stopped.

### Documentation

- `SSH_MANAGER_APPROVAL_TIMEOUT_MS`, which sets how long an approval waits (120000 by default), is now documented. A value
  below the limit of a gateway that does not announce its cancellations keeps it safe too.

## [4.6.1] - 2026-12-26

### Security

Four reports by @reyyanxahmed.

- **`ssh_db_query` no longer runs code hidden in a MongoDB filter**
  ([GHSA-h8m2-qh43-84r8](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-h8m2-qh43-84r8)). The filter was checked, then sent as it was typed. A regular expression that holds `[/`
  or starts with `/*` ends at one place for the check and at another for the mongo shell, which then ran as code what had
  been read as a string, on `readonly` and `restricted` servers too. The filter is now written again from the values that
  were read, so the shell only gets those. Ordinary filters mean what they meant, and `/[/]etc/`, refused until now, is
  accepted.
- **A value or a command can no longer run another one when the account's login shell is fish**
  ([GHSA-3rg9-2f73-2843](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-3rg9-2f73-2843)). Values are quoted for `sh`, where a backslash inside single quotes is a character like
  another. fish reads it as an escape, so a crafted file name, database name or command could close its quotes early, on
  `readonly` and `restricted` servers too. The quoting now means the same in `sh`, bash, zsh, ksh and fish, and in
  csh and tcsh for a value without a line break. On a server where commands are checked or approved, a command with a timeout of 300000 ms or more goes through `sh` or
  your own POSIX shell, never through fish or csh. Accounts that use bash, zsh or `sh` were not exposed.
- **`ssh_sync` no longer lets a remote path run a command on the target**
  ([GHSA-5473-m7mp-jw9g](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-5473-m7mp-jw9g)). rsync puts that path in a command line on the server. GNU rsync has escaped it since
  3.2.4; the rsync of macOS and older ones do not. With those, a path that would start a command or add an option is
  refused, and the message says so. `~`, `*`, `$HOME` and a space escaped by hand still work. With GNU rsync 3.2.4 or
  later, nothing changes.
- **Three names are no longer read as something else** ([GHSA-r6x9-5q4c-qqmf](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-r6x9-5q4c-qqmf)). A MongoDB database called `notes.js`
  was run as a script by the mongo shell: a name with a dot, which MongoDB does not allow, is refused. A `backupDir` of
  `!` made the clean-up of old backups search the login folder and delete files there. A dump whose file name starts with
  `-` was read by `tar` as an option.

### Fixed

- The engine's log no longer grows without end. At 10 MB, `ssh-manager.log` starts again and the part before it is kept
  beside it as `ssh-manager.log.1`, so the two together stay around 20 MB. A log that is already larger is cut to its
  newest 10 MB, once, the first time this version writes to it: copy it first if you want to keep all of it. The desktop
  application's own log follows the same rule.

### Added

- `SSH_LOG_MAX_MB` sets that limit; `0` means none, as before. A file you name with `SSH_LOG_FILE` has no limit unless you
  set one, since it may have a rotation of its own.
- A [guide to running the engine in Docker](docs/DOCKER.md), with a Compose file for the control plane. It needs neither a
  published port nor a relay ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229)).

## [4.6.0] - 2026-12-25

### Added

- The desktop application can be **paired with an engine on another machine**, and then finds it again by itself after a
  restart on either side, without a new link ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229)). Tick *Pair
  this application with the engine* under *Options → Remote engine* when you connect; nothing changes if you do not. No
  link is written anywhere: the engine keeps a public key, the application keeps the private one, encrypted with its
  vault's key, and signs a challenge to get a token for that run of the engine. The engine proves itself first, so that
  another program on its port is not taken for it. It must start on the same port each time
  (`ssh-manager control --port 8722`).
- `ssh-manager control --paired` lists the applications paired with this engine, and `ssh-manager control --unpair <id|all>`
  removes one, or all. *Options → Remote engine* shows the same list on the engine's own page.

### Fixed

- `ssh_deploy` keeps every backup when the same file is deployed twice within one second. The second copy took the
  name of the first and replaced it, so the file as it was before both deploys was lost; and since 4.5.1, a second
  copy that failed removed the first. A name already taken now gets `_2`, `_3` and so on.

### Changed

- Dependencies: hono 4.13.28 in the engine, and semver 7.8.6 in the desktop application, whose updater asked for a
  version open to a denial of service through a crafted version range
  ([GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)). The updater never reads a range, only
  plain versions, so the application was not exposed.

## [4.5.1] - 2026-12-24

### Security

- **`ssh_db_query` no longer lets through functions it means to refuse, nor some that act despite a read-only
  transaction** ([GHSA-f7v3-cqp6-jrxw](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-f7v3-cqp6-jrxw), reported by wei303bc1). The list of refused functions was compared with the text of the query,
  and a database reads names its own way: PostgreSQL decodes `U&"pg_read\005ffile"`, `query_to_xml` or `crosstab` run
  a text put together in the query, and MariaDB takes `load_fıle` for `LOAD_FILE`. Functions such as `dblink_connect`,
  `pg_drop_replication_slot` or `heap_force_kill` were not on the list. Depending on the rights of the database
  account, a query could end a session, write, or read a file of the server.
  **What you may notice**, on PostgreSQL only: an identifier written `U&"…"` is refused, and so are the functions that
  act on replication slots, the write-ahead log, backups or statistics. `query_to_xml`, `ts_stat`, `ts_rewrite`,
  `crosstab`, `connectby` and `xpath_table` run when each argument is a plain literal (`'…'` without a backslash,
  `$$…$$`, a number). The refusal says which function and why.
- The documentation says where the boundary is: a list cannot know every function of a database, the rights of the
  database account can.

### Fixed

- **`ssh_deploy` no longer says `✅ backup` when there is none.** Its first step copies the file that is about to be
  replaced. When that copy failed, the reply said it had been made, and the file was replaced. It failed for every
  file the SSH user cannot write next to, so for all of `/etc` with an account that uses `sudo`, and on every
  Windows server. The copy is now retried with `sudo` when the deploy itself uses it, and made with PowerShell on
  Windows. The reply names the copy, or says that none was kept and why; the deploy goes on, as before.
  **What you may notice:** `.bak.<date>` files next to files deployed with `sudo`, as documented. Pass `backup: false`
  in a folder where every file is read, such as `/etc/nginx/sites-enabled/`.
- `ssh_deploy` to a Windows server is no longer reported as failed once the file is in place, and removes its
  temporary file. A Windows server reached by an alias is treated as one
  ([#231](https://github.com/bvisible/mcp-ssh-manager/issues/231), reported by @austempest, fixed by @abhiishek-sharma
  in [#232](https://github.com/bvisible/mcp-ssh-manager/pull/232)).
- `ssh_process_manager` with a `filter` searches every process, not only the 20 busiest, and no longer loses the first
  match: an idle nginx was answered with an empty list. A command that holds quotes is listed, and `info` gives the
  right start time for a process older than a day (by @abhiishek-sharma in
  [#234](https://github.com/bvisible/mcp-ssh-manager/pull/234)).
- A files backup made with `compress: false` can be restored, those made before included. A damaged compressed one is
  refused before any file is written (by @abhiishek-sharma in
  [#235](https://github.com/bvisible/mcp-ssh-manager/pull/235)).

## [4.5.0] - 2026-12-24

### Added

- **The desktop application follows an engine on another machine** ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229)).
  *Options → Remote engine*: choose the SSH server, paste the link `ssh-manager control` printed there. Its approval
  requests arrive as notifications here, with the server's name, and its interface opens in its own window. The
  connection is an SSH forward to the control plane, which still listens on `127.0.0.1` only. It comes back by itself
  after a drop. The link is kept in memory and never saved. Nothing changes until you connect.

### Fixed

- The Waiting page shows a request raised while its connection to the control plane was down, once it is back. It
  showed only those announced after that.

## [4.4.16] - 2026-12-22

**A security fix for `windows` servers that check what runs (`readonly`, `restricted` or approval).** What you may
notice, on those servers only: some values and commands that were sent before are now refused. Linux servers and
unrestricted Windows servers behave as before. Details in [GHSA-5cpg-vc9p-rf7p](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-5cpg-vc9p-rf7p).

### Security

- **A second command got past `readonly`, `restricted` and approval on a Windows server**
  ([GHSA-5cpg-vc9p-rf7p](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-5cpg-vc9p-rf7p), reported privately). Command lines were quoted and read as for a Linux shell, while a `windows`
  server hands them to PowerShell or `cmd.exe`. The report: the `file` of `ssh_tail` and the `database` of
  `ssh_db_list` left their quoting. Found while fixing it: the same held for other arguments of read-only tools;
  `cwd` left its PowerShell string through a typographic quote; and in `restricted`, a command given to
  `ssh_execute` could hold a second one behind `\"` or a typographic quote. Affects 3.5.0 to 4.4.15.

### Changed

On a `windows` server in `readonly`, `restricted` or with approval:

- a value given to a tool other than the command tools may hold letters, digits, spaces and `_ . , : ; + = @ # ~ - /
  \ * ? [ ] ( ) { }`, and no word starting with `-`. A quote, `&`, `|`, `<`, `>`, `^`, `%`, `!`, `$`, a backtick or
  a line break is refused, in a folder or file name too. SFTP transfers are not affected;
- `ssh_db_query` is refused: a query cannot be quoted for a Windows shell;
- a command holding a typographic quote, or a backslash directly before a quote (`"C:\dir\"`), is refused.

Everywhere on Windows, `cwd` and the default folder are quoted for PowerShell with all five single-quote characters.

`restricted` still reads a command with the rules of a Linux shell. These refusals close the spellings found; on a
Windows server, anchor your patterns at both ends and keep the SSH account's rights narrow.

## [4.4.15] - 2026-12-20

**A security fix: the MongoDB filter of `ssh_db_query` is read as the mongo shell reads it.** One change you may
notice: a quoted key in a filter may no longer carry an escape sequence, except a backslash before a quote or before a
backslash. `{"a.b": 1}`, `{"$gt": 5}`, `{"a\"b": 1}` and every filter with an escape in a *value*
(`{"s": "line\nbreak"}`) run as before. Details in [GHSA-mpp8-4j3q-mc28](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mpp8-4j3q-mc28).

### Security

- **A `$where` written with an escape ran JavaScript on the database server through a read-only tool**
  ([GHSA-mpp8-4j3q-mc28](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mpp8-4j3q-mc28), reported privately). `checkMongoFilter` refuses the operators that run JavaScript on the server
  (`$where`, `$function`, `$accumulator`) by the name of a key, and hands the filter on unchanged; the mongo shell then
  reads it as JavaScript. The checker kept the character after a backslash and decoded nothing, so `"\u0024where"` was
  the name `u0024where` to it and `$where` to the shell: the plain spelling was refused and the escaped one passed. So
  did `"\x24where"`, `"$wh\u0065re"`, `"\u{24}where"`, the octal `"\44where"`, a backslash before a line break inside
  the key, and the same spellings of `$function` and `$accumulator`, at any depth and in either quote. The server then
  evaluates the JavaScript of the value once per document: an expensive predicate is a load on the database, and the
  predicate may read any field of the documents it examines. Affects every release from 3.8.6, which added the check,
  to 4.4.14.
  A quoted key now carries no escape sequence except `\\`, `\"` and `\'`, which stand for themselves, so there is no
  decoding left to keep in step with the shell. A key with any other escape (`\n`, `\u00e9`, `\x41`) is refused, with
  the escape named. A key with an escape cannot be unquoted either: the reader never accepted it.
- `tests/test-mongo-filter-escapes.js` reads each filter twice, as the checker and as a JavaScript engine, and requires
  that nothing the checker lets through reads as one of the three operators: 552 spellings built from every escape
  form and a line continuation in either quote, 4 000 random ones, and the ordinary filters that must still pass.

## [4.4.14] - 2026-12-19

**A security fix: `readonly` reads where a redirection writes, instead of matching how it is spelled.** One change you
may notice: on a server in `readonly`, a redirection is now allowed only to `/dev/null`, `/dev/stdout`, `/dev/stderr`
or a plain path below `/tmp/`. `> /tmp/out.txt`, `2>/dev/null`, `2>&1`, `>&2` and `< file` run as before; a redirection
to a relative name (`> out.txt`), to `~/…`, to a path with `..`, or to `/tmp/$USER.log` is refused. Details in
[GHSA-j939-75j9-hm29](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-j939-75j9-hm29).

### Security

- **`readonly` let a file be written outside `/tmp`**
  ([GHSA-j939-75j9-hm29](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-j939-75j9-hm29), reported privately). The docs say a
  redirect outside `/tmp` is refused, but the built-in list only matched a redirection to an *absolute* path outside
  `/tmp`, as typed. The shell wrote the same files through other spellings, and every one of them passed:
  - a target under the home folder (`echo k >> ~/.ssh/authorized_keys`, `>~/x`, `1>~/x`, `2>>~/x`, `&>~/x`, `>|~/x`,
    `<> ~/x`, `~root/x`);
  - a path that leaves `/tmp` (`/tmp/../etc/cron.d/x`) or only starts like it (`/tmpevil/x`, `/dev/nullx`,
    `/dev/null/../../etc/x`);
  - a name relative to the folder the shell is in (`echo x > note`, `ls 2> err.txt`, `cd /etc && echo x > cron.d/x`);
  - the same redirections after `exec` (`exec > ~/log`, `exec 3> ~/x`), inside a group, a loop, a substitution, and in
    the script of `sh -c` and `eval`.

  `readonly` now reads the targets of the redirections from the line, as `restricted` already did, and allows only
  `/dev/null`, `/dev/stdout`, `/dev/stderr` and a plain path below `/tmp/` (letters, digits and `. _ + @ % = , : -`,
  no `..` segment). A relative name, `~`, an expansion (`$$`, the process number, is the one allowed), a glob, a brace
  and a quote the reader cannot resolve are refused. Affects every release from 3.5.0 to 4.4.13.
- **`restricted` did not read a redirection inside the script of `sh -c` or `eval`.** Where the allowlist admits `sh`,
  `sh -c 'echo x > ~/x'` was allowed although the same redirection written outside the script is refused. The scripts
  are read as a line of their own since 4.4.13; their redirections are now refused as well.

### Changed

- **A target cut by a backslash and a newline is read whole**: `ls 2>\⏎/dev/null` writes `/dev/null`, and is
  allowed in `readonly` and in `restricted` (it was refused in `restricted` as a write to a file named `\`).
- **A `>` inside `[[ … ]]` or `$(( … ))` is still read as a redirection**, as `restricted` has always read it, so
  `[[ "$a" > "$b" ]]` and `echo $((3>2))` are now refused in `readonly` too.
- **`SECURITY.md` lists `security@neoservice.ai`** as the address for reports by e-mail. A reporter's mail to the address
  it listed before came back as undeliverable.
- **A launcher is followed for at most 512 words.** `env`, `xargs`, `find -exec` and the like were searched, word by word,
  for the command they start, once for each launcher on the line: a line of 60 kB made of `-exec` took 3 s a check
  (20 000 words), and the time grew with the square of the length. It is now linear (20 000 words in 0.2 s). A line with
  more than 512 words between a launcher and its command is refused in `readonly` and `restricted`, and asked about in
  `destructive` approval, as any line that cannot be read to the end already was.
- **What stays out of reach, as before:** a symbolic link already present below `/tmp`, and a file written without a
  redirection (`cp`, `touch`, `sed -i`, `install`, `ln`), which the list of `readonly` has never named.
- `tests/test-policy-redirects.js` runs each line in a real shell, in a folder of its own, and checks that
  `readonly` and `restricted` judge it, and that the ordinary lines still run.

## [4.4.13] - 2026-12-18

**A security fix: `readonly`, `restricted` and approval `destructive` read nine more spellings of a command the way the
shell runs it.** One change you may notice: a loop whose words come from input, a substitution or a glob is refused in
`readonly` and `restricted` where one of them stands as the command or as what `git`, `docker`, `systemctl` and the like
are asked to do (`for v in $(cat list); do git $v …`); the usual loops (`for f in *.log; do tail -n 1 "$f"; done`,
`while read l; do echo "$l"; done`) run as before. Details in
[GHSA-fvqx-3723-q9wg](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-fvqx-3723-q9wg).

### Security

- **Nine spellings ran what the plain command is refused for**
  ([GHSA-fvqx-3723-q9wg](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-fvqx-3723-q9wg), reported by
  @juckchang). 4.4.10 made the three checks read a command the way the shell runs it, and these were still missed. Each
  one ran on a server where the same command, written plainly, is refused or asked about:
  - a redirection to a file written `>|` or `>&` (`echo x >|/srv/data/out`), in `readonly`;
  - a redirection cut by a backslash and a newline (`git 2>\⏎ /dev/null clean -fd`);
  - a command behind an assignment whose value holds a blank (`x="a b" git clean "-fd"`);
  - a launcher called by its path, or followed by `--`, an option or its value (`/usr/bin/env -- "rm" -rf x`,
    `env -u X "rm"`, `timeout -s KILL 5 "rm"`, `env -S "rm -rf x"`);
  - `docker container stop x`, and the other management commands (`docker volume rm`, `docker image prune`,
    `docker compose down`, `docker-compose stop`);
  - a parameter the line gives a value: `v=clean; git $v -fd`, `for v in clean; do git $v -fd; done`,
    `set -- clean; git $1 -fd`, `export`, `declare`. These are read as the word they hold, wherever the line uses them.
    One filled from input (`read v`, `getopts`, `mapfile`), from a substitution (`v=$(…)`) or from a glob cannot be known:
    `readonly` and `restricted` refuse it where it stands as the command, as what a launcher starts, as the script of
    `sh -c` or `eval`, or as the first word after `git`, `docker`, `systemctl`, `service`, `apt`, `yum`, `dnf`, `pip`,
    `npm`. The arguments of a function defined on the line are treated the same way;
  - approval's `rm` with long options (`rm --recursive --force x`, and the shorter forms GNU `rm` accepts);
  - the script of `sh -c`, `bash -c`, `eval` and the like, which was read as typed: `sh -c 'r""m -rf x'` ran `rm -rf x`.
    It is now read as a line of its own, to a depth of four.

  Affects every release from 3.5.0 to 4.4.12 (4.0.0 to 4.4.12 for approval, which does not exist before).
- **Options in front of a verb are read.** `git -C dir reset --hard`, `apt-get -y install x`, `docker -H host stop x` and
  `systemctl --user stop x` were not seen by the `readonly` list, which looked for the verb right after the program. Up to
  six options, each with its value, are read. `git clean -df`, `-fdx`, `-d -f` and `--force`, and `git push -f`, are read
  as the force options they are.
- **A command after `do`, `then` or `{` is tested from where it starts** against `DENY_PATTERNS`: `^git\s+clean` did not
  match `for … ; do git clean -fd; done`.

### Changed

- **`readonly` refuses `docker compose` and `docker-compose` when they stop, remove or restart** (`down`, `rm`, `stop`,
  `kill`, `restart`, `pause`, `unpause`), the same as `docker stop`. The `docker` management groups (`container`,
  `image`, `volume`, `network`, `service` and the others) are read for their `rm`, `stop`, `kill`, `restart`, `prune` and
  `pause`. `docker ps`, `docker logs`, `docker container ls`, `docker compose ps` and `docker compose logs` are unchanged.
- **A long line is read in time.** The new patterns stop where the same word comes again, and the parameters a line
  sets are read to 64 combinations. A line with more than that is asked about by approval and refused by `readonly` and
  `restricted`, as a line that cannot be read to the end already was.
- **What stays out of reach, as before:** the value of a parameter the line does not set (`git $RESET --hard`, with
  `RESET` set on the server), a glob, and the text an interpreter runs other than the script of `sh -c` and `eval`
  (`python -c`, `awk`). Treat `readonly` as protection against accidents and prompt injection of the common form, and
  give an account of its own to a server in `readonly` or `restricted` mode.
- `tests/test-policy-forms.js` runs each line in a real shell, with `git`, `docker` and `rm` replaced by programs that
  only write down how they were called, and checks that the three modes refuse it and that the ordinary lines still run.

## [4.4.12] - 2026-12-17

**A security fix: `ssh-manager sync pull`, the terminal command, no longer copies symbolic links, and the vault refuses an
authentication tag that is not 16 bytes.** One change you may notice: a pull from the terminal leaves a server's symbolic
links behind, as an `ssh_sync` pull has since 4.4.9. Details in
[GHSA-p468-8v3w-f9mx](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-p468-8v3w-f9mx) and
[GHSA-qc64-rg59-hf8m](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-qc64-rg59-hf8m).

### Security

- **The terminal's `ssh-manager sync pull` no longer writes through a link a server sends**
  ([GHSA-p468-8v3w-f9mx](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-p468-8v3w-f9mx), reported by
  @0xluk3). 4.4.9 fixed this for the `ssh_sync` tool; the command of the same name in the terminal still ran
  `rsync -avz` for a pull, an option that has rsync create a symbolic link it is sent and write the files that follow
  through it, so a compromised server could reach files of yours outside the destination. The command reads servers from
  the `.env` only: one kept in the vault or in a TOML file was never reachable by it. Affects every release from 3.2.2,
  the first that installs the `ssh-manager` command from npm.
- **The vault and a recovery file refuse an authentication tag that is not 16 bytes**
  ([GHSA-qc64-rg59-hf8m](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-qc64-rg59-hf8m), reported by
  @hufng07). Values are encrypted with AES-256-GCM and a 16-byte tag. Node before 26 accepts a tag of 4 to 15 bytes on
  decryption unless it is told the length, so whoever could write the vault file or a recovery file needed about 2^32
  tries, not 2^128, to forge a secret. Seen on Node 18 and 24; Node 26 already refuses it. The risk is low: it takes write
  access to the file, and every try is a decryption that fails. Everything SSH Manager has written carries 16 bytes, so no
  existing vault or recovery file is affected.

### Changed

- **`ssh-manager sync pull` no longer copies symbolic links.** The other files arrive, and the command says that links are
  not copied. A push is unchanged. `tests/test-cli-sync.js` runs the real script with a stand-in `rsync` and checks both
  directions.

## [4.4.11] - 2026-12-11

**A security fix: `ssh-manager export` no longer writes passwords, key passphrases or sudo passwords.** If you ever ran it
to a `.env` or `.toml` file, that file holds them: delete it, and change the passwords if it was shared, committed or
synced. Details in [GHSA-pvxm-ghmq-49mq](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-pvxm-ghmq-49mq).

### Security

- **An export no longer carries a secret** ([GHSA-pvxm-ghmq-49mq](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-pvxm-ghmq-49mq),
  reported by @agerescue). `ssh-manager export servers.env` and `servers.toml` wrote each server's password, key passphrase and
  sudo password in clear, the ones held in the encrypted vault included (the loader decrypts them), into a file created readable by
  every user of the machine (mode 0644 under the usual umask), while the command, its help and this README said that no password
  is included. The `.csv` and `.xlsx` exports never held a secret. `.env` and `.toml` now leave the three out, and a test runs the
  command for all four formats on a server from the vault and one from the environment. Affects every release from 4.0.0, which
  added the command.

### Changed

- **A `.env` or `.toml` export no longer round-trips a password.** A server whose password you want to keep belongs in the vault:
  `ssh-manager vault import` moves the passwords of a `.env`, and `ssh-manager vault add <name>` sets one. The engine reads the
  vault whichever client starts it, Codex included. The loader's own writers keep writing secrets by default, which the
  conversion of a `.env` to TOML needs.

### Fixed

- **The FileZilla import reads a site's remote directory as the path it stands for** (#211, by @agerescue). FileZilla writes
  `/var/www/html` as `1 0 3 var 3 www 4 html`; the importer stored `3 var 3 www 4 html`, so `ssh_execute` without `cwd` ran
  `cd -- '3 var 3 www 4 html'` and failed. The names are now read by their lengths, as FileZilla's own code does. A value that is not
  a Unix path, or whose lengths do not fit, is reported in the import notes and the server is imported without a default directory.
  A bookmark's directory is no longer taken for its site's. Servers already imported keep the directory they have: edit it.

## [4.4.10] - 2026-12-08

**Two security fixes: `readonly`, `restricted` and approval `destructive` now judge a command as the shell will run
it, in a persistent session too.** One change you may notice: on a server with `readonly`, `restricted` or approval, a
session has no terminal. Details in [GHSA-m8j2-5c59-g666](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m8j2-5c59-g666)
and [GHSA-m78v-cj8x-vppq](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m78v-cj8x-vppq).

### Security

- **A command sent into a session now runs as it was checked** ([GHSA-m8j2-5c59-g666](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m8j2-5c59-g666),
  reported by @hgrgr). `ssh_session_send` typed into an interactive shell behind a terminal, and both could change a line after
  `readonly`, `restricted` or the approval card had read it: the shell's history expansion (`!…`) rebuilt a command from pieces
  of the same line or an earlier one, and the terminal acted on control characters, so that Ctrl-U erased the allowed start of a
  line. On a server with `readonly`, `restricted` or approval, a session now opens a shell without a terminal and hands it each
  command as one quoted string. History expansion and the history list are switched off, a control character other than tab and
  newline is refused, and nothing a command starts can read the commands sent after it. Affects every release from 3.5.0 to 4.4.9.
- **A command is judged by what the shell makes of it** ([GHSA-m78v-cj8x-vppq](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m78v-cj8x-vppq)).
  Approval `destructive` looked for its commands in the text as typed, so a quote, a backslash or a line cut by a backslash
  inside a name ran a listed command with nobody asked. `readonly` and `restricted` missed some spellings too: a redirection
  in the middle of a command (`systemctl 2>/dev/null stop nginx`), a quoted argument (`systemctl "stop" nginx`), a `$(…)` cut
  over two lines, and, in `readonly`, a command after a here-document or `$'…'` holding a quote. All three now read the same
  forms. This remains a guard rail: variables, interpreters, globs and quoting tricks nested in one another are out of its
  reach. Affects every release up to 4.4.9.
- **`readonly` reads what a redirection writes to.** The target of `>` was skipped as one word, so
  `echo ok > $(command)` ran the command unchecked, a quoted target holding a blank hid the rest of the line, and
  `echo x > "/etc/passwd"` passed where the unquoted form was refused. `(r{m,} x)`, a brace expansion inside a group,
  and `{systemctl,stop,nginx}` passed too.
- **A long line no longer holds the server up.** Some built-in patterns took quadratic time on a line repeating their first
  word, and one brace check did on a long run of dots. A line with more to read, or nested deeper, than is followed is now
  asked about by approval and refused by `readonly` and `restricted`.
- **`readonly` and `restricted` refuse a lone carriage return** in every command: PowerShell, on Windows targets, reads it as the
  start of another command.

### Changed

- **Approval `destructive` may ask more often.** A line the reader could misread (a here-document, `$'…'`, `${…}` with an
  operator, a substitution beside a `#` or a `case`) is also read word by word, so a listed word inside a string of such a
  line can be matched. `readonly` and `restricted` deny patterns read it the same way, and `restricted` refuses a backslash
  and a newline inside a word or an operator (after a space, the usual way to cut a long command, nothing changes).
- **Sessions on a `readonly`, `restricted` or approval server have no terminal.** Full-screen programs, password prompts,
  `docker exec -it` and a shell opened on its own do not work there, a command that reads its input gets none, and `.bashrc`
  and `.zshrc` are not read (the login profile is). `ssh_session_start` says when it opened such a session. Other servers,
  those with only an audit log included, are unchanged.

## [4.4.9] - 2026-12-07

**A security fix: a transfer can no longer rewrite SSH Manager's own settings, and a server can no longer write
outside the folder you pull into.** One change you may notice: an `ssh_sync` pull no longer copies symbolic links.
Details in [GHSA-m2v5-gmvh-fr4g](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m2v5-gmvh-fr4g) and
[GHSA-6hxv-f7w2-f858](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-6hxv-f7w2-f858).

### Security

- **A transfer no longer writes SSH Manager's own files.** On an `unrestricted` server with no `TRANSFER_ROOT`,
  `ssh_download` wrote any local path, and approval `destructive` does not ask before a download. An agent could put a
  file of its choosing on the server and download it over `vault.json`, which removed the approval, or over `hooks.json`
  or `.env`, which ran a command on your machine. A `readonly` or `restricted` server whose `TRANSFER_ROOT` contained the
  manager folder allowed the same. `ssh_download` and an `ssh_sync` pull now refuse these files in every mode. Affects
  every release from 3.0.0 (the vault exists from 4.0.0).
- **A server can no longer plant a link and write through it.** rsync creates a symbolic link it is sent, then writes
  the files that follow through it. A compromised server could therefore reach any file of yours from an `ssh_sync` pull,
  whatever destination you approved and whatever the `TRANSFER_ROOT`. Seen with the `rsync` macOS ships (openrsync);
  GNU rsync 3.2.8 refused the same list, and other GNU versions were not tested. Affects every release from 3.0.0.

### Changed

- **An `ssh_sync` pull no longer copies symbolic links.** The other files arrive, and the reply says that links were
  left. A push is unchanged.
- **An `ssh_sync` pull is refused into a folder that holds files of SSH Manager**, your home directory for one, or a
  link that leads to them or above them. Name a subfolder.

## [4.4.8] - 2026-12-07

**A security fix: the command you approve is the command that runs, and `readonly` or `restricted` no longer lets
a tunnel open a port other machines can reach.** Both are in [GHSA-hv62-w4vq-89rp](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-hv62-w4vq-89rp),
reported by @ucsurf.

### Security

- **An alias rewritten while an approval is open can no longer change what runs.** `ssh_execute` expanded the alias twice: once
  for the policy and the approval, and again, from the alias file as it was by then, to run it. `ssh_command_alias` needs no
  approval, so an agent could start `ssh_execute status`, have you approve `printf benign`, and rewrite `status` in a second call
  before you answered: the server ran the new command, and under `restricted` mode it never met your allow patterns. The alias is
  now expanded once, and policy, approval and execution all see that one command. Affects every release from 4.0.0; the window
  is the time between the check and the run, which stays open as long as an approval waits for you.
- **`readonly` and `restricted` keep `ssh_tunnel_create` on this machine.** A tunnel was never gated: on a `readonly` server an agent
  could open a SOCKS proxy or a forward that listens on `0.0.0.0`, or a remote forward that opens a port on the server, with no
  question asked. These two modes now refuse a tunnel whose `localHost` is not loopback (`127.0.0.1`, any `127.x.x.x`, `::1`,
  `localhost`) and every remote forward. A local forward or a SOCKS proxy on loopback, which is how a database or an internal page
  is reached, works as before. Affects every release with `readonly` mode, from 3.5.0 (remote forwards exist from 4.2.0).

### Changed

- **Approval `destructive` now asks before a tunnel is opened.** `ssh_tunnel_create` joins the actions that interrupt you under
  `destructive`; listing and closing tunnels never do. Servers with approval `never` (the default) are unchanged.
- **The audit log records the command after alias expansion.** A line for `ssh_execute status` now holds what `status` stands for,
  as the approval request already did.

## [4.4.7] - 2026-12-03

**A security fix: `ssh_deploy` now stays inside the transfer root.** Only servers with a `TRANSFER_ROOT` were
affected, and for them a file outside the root is now refused. The desktop application also quits when the system
asks it to, and Options gains an About tab.

### Security

- **`ssh_deploy` now stays inside the transfer root.** On a server with a `TRANSFER_ROOT`, `ssh_upload`, `ssh_download` and `ssh_sync` kept their local side in that folder, but `ssh_deploy` read any local file and sent it to the server. It now checks every file before sending the first one, and a relative path is read from the root, as for an upload. If you deploy from another folder on such a server, move the files into the root or point the root at that folder. Servers without a `TRANSFER_ROOT` are unchanged, and `readonly` and `restricted` servers already refused `ssh_deploy`. Affects 4.3.4 to 4.4.6 ([GHSA-w6p4-h278-pj6q](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-w6p4-h278-pj6q), high, reported by @nicholaswilliamsons09).

### Added

- **Options → About.** The version you run, in a browser tab as in the desktop application, and the way to the documentation, the release notes, the discussions, a bug report (with the version filled in), a private security report and the source.

### Changed

- **Options reads in a calmer order.** Updates now comes after every setting, just before About; it was fourth. Each tab has an icon, each screen of settings says in one sentence what it is for, they share the same width, and their checkboxes take the interface's colour.

### Fixed

- **Desktop application: a quit asked by the system now ends it.** It released the control plane, closed its window and stayed running: no menu-bar icon, neither Unix socket, so approval requests could not reach it and nothing was received, until it was quit a second time. Seen on macOS after a keyboard quit, reproduced every time with `SIGTERM`. Present since 4.0.0.

## [4.4.6] - 2026-12-03

**Copying from a shell works on Windows and Linux, and the `.xlsx` import is bounded.** One change of habit on
Windows: with text selected in a shell, Ctrl+C now copies it instead of interrupting, as Windows Terminal does.
With nothing selected it interrupts, as before.

### Fixed

- **Import refuses an `.xlsx` that expands past 50 MB.** The reader unzipped whatever the file declared before looking at it: a 299 KB file became 300 MB in memory ([#192](https://github.com/bvisible/mcp-ssh-manager/pull/192), thanks @ofri-peretz).
- **Import reads at most 100,000 rows, 1,024 columns and 2,000,000 cells, and says so.** One cell referenced far to the right (`ZZZZZ1`), in a file of a few hundred bytes, made every row 12 million columns wide until the process ran out of memory. Empty cells, and formatted rows below a table, do not count.
- **An empty cell that only carries a style no longer swallows the next cell.** Excel writes it `<c r="A2" s="1"/>`; it was read as an opening tag, so the next column came out empty (an imported server could lose its host) and a number or a shared string landed one column to the left, the latter as its index.
- **Tags that never close are read in one pass.** The time grew with the square of their number: 60,000 unclosed `<t>` took 2 s to read, and take 1 ms.
- **Copying from a shell works on Windows and Linux** ([#195](https://github.com/bvisible/mcp-ssh-manager/issues/195), reported by @addy87). Ctrl+Shift+C copies the selection. On Windows, Ctrl+C copies it too when something is selected, then drops the selection; with nothing selected it interrupts, as before. On Linux Ctrl+C still interrupts, except in the read-only output panels, where it copies. macOS keys are unchanged.
- **A right click in the desktop application opens a menu** to copy and paste (and cut and select all in a text field), in a shell as elsewhere. It did nothing.

## [4.4.5] - 2026-12-02

**A security release: upgrade if you use `readonly` mode.** The built-in list of `readonly` mode only knew a command
after a blank, `;`, `&` or `|`, so a command inside a subshell with no blank before it ran: `(rm -rf /srv/data)`
deleted the folder on a `readonly` server ([GHSA-c577-5jq9-pqq3](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-c577-5jq9-pqq3), medium, reported by @InertFluid). The same
was true of a brace group in zsh (`{rm x}`), of a quoted name after `(`, `if`, `while`, `!` or a case pattern
(`if "rm" x; then :; fi`, in every shell), of a quoted name after a word that expands to nothing (`$u "rm" x`), and
of zsh's `=rm x` and glob qualifiers (`ls *(e:rm:)`). `restricted` mode refused all of these lines already. Every
release with `readonly` mode, from 3.5.0, is affected.

### Fixed

- **`readonly` reads a command inside a group as a command.** Each command is also read with every unquoted `(`, `)`, `{` and `}` read as a blank, and a quoted word is read as the command when it can be one: after `(`, `{`, `!`, `if`, `then`, `while`, `until`, `do`, a case pattern, zsh's `noglob`, and a word that can expand to nothing. zsh's `=rm` is read as `rm` wherever a command can stand, and a parenthesis right after a word (a zsh glob qualifier, which can run a command) is refused. Quoted text is untouched: `grep -E "(error|kill)" /var/log/syslog`, `(cd /var/log && ls)`, `f() { ls; }` and `diff <(ls a) <(ls b)` still run. A seeded test puts a stand-in for a denied command in 1,500 such lines and runs them in sh, dash, bash and zsh: none that `readonly` allows runs it.

### Changed

- **Desktop build tools: minimatch 11.0.10** ([GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4), [GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75)) and tar 7.5.24. The node-tar advisories of 2026-11-28 are fixed from tar 8.0.2, which no release of electron-builder accepts yet; tar and minimatch build the desktop app and are not shipped in it or in the npm package.

## [4.4.4] - 2026-12-01

**A security release: upgrade if an agent can call `ssh_sync`.** `ssh_sync` handed its local path to rsync as a
bare operand, and rsync reads an operand that starts with `-` as one of its own options: a pull to
`local:--rsh=<command>` ran that command on the machine that runs the server, as its user, with no approval in the
default configuration ([GHSA-m727-8qhq-9f7f](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m727-8qhq-9f7f), high, reported by @manus-use). A push did the same when a local
file of that name existed. `ssh_sync` is refused on `readonly` and `restricted` servers. Every published release
from 3.0.0 is affected.

### Fixed

- **`ssh_sync` refuses a local or a remote path that starts with `-`, and always puts the two paths behind `--`.** The check comes first, before the local side is looked at; `--` ends rsync's options, so that a path can never be one even if something got past the check. A relative path can still be written `./-name`. Control characters are refused in the two paths too, as in the other tools since 4.4.3.

### Changed

- **cross-spawn 7.1.2** in both dependency trees ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), critical: a command could be injected when it spawns a batch file on Windows). It comes with the MCP SDK, whose stdio client the server does not use, and with the desktop build tools; `npm audit` reports 0 vulnerabilities again.
- Dependency updates: dotenv 18.0.10 (#188); ESLint 10 (#189), with its configuration moved to `eslint.config.js` and the same rules; the development tools knip, prettier, fast-check and @types/node (#187); the CI actions trufflehog 3.100.1 (#185) and codeql-action upload-sarif 4.39.5 (#186).

## [4.4.3] - 2026-11-28

**A security release: upgrade if an agent can call the database, backup or deploy tools on a server you care about.**
A database name that starts with `-` was one correctly quoted word and still an option to the database client
([GHSA-mwc5-p6j7-hh4q](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mwc5-p6j7-hh4q),
high, reported by @usdnr-dotcom). `--execute=…` makes `mysql` ignore its standard input, which is where the
read-only transaction of `ssh_db_query` is sent, so the statement ran with write access; `--init-command=…` runs
before anything on standard input, with the same result; `--host=…` sends the connection, and its password,
elsewhere. `ssh_db_list`, which is allowed on `readonly` and `restricted` servers, takes the same name. Releases
from 3.0.0, which added the database tools, are affected.

### Fixed

- **A tool argument that starts with `-` is refused wherever a command would read it as an option.** Quoting keeps the shell from interpreting a value; it cannot keep the program from doing so. The database tools (`ssh_db_query`, `ssh_db_list`, `ssh_db_dump`, `ssh_db_import`, and the backup, restore and scheduled-backup tools) refuse such a database name, table, import or restore file and backup directory; the file backup refuses such a path (tar's `--checkpoint-action` runs a command); `ssh_deploy` refuses such a target; `ssh_service_status` such a service name; and `ssh_tail` such a file. A relative path can still be written `./-name`.
- **A PostgreSQL or MongoDB database name that is a connection string is refused too.** `psql`, `pg_dump` and `pg_restore` read a name containing `=` or starting with `postgresql://` as a whole connection string, and the mongo shell reads `host/name`: either could send the connection, and the password, to another host.
- **Control characters (a line break, NUL, an escape) are refused in the same values.**

### Changed

- A `chmod` mode or `chown` owner given to `ssh_deploy` is now read as a value, never as an option (`chmod -- -w file` works). A `grep` filter given to `ssh_tail` or `ssh_process_manager` that starts with `-` is now a pattern, not an option (`grep -e`).
- What does not change: a database, table, file or directory name that does not start with `-` builds exactly the command it built before.

## [4.4.2] - 2026-11-28

**A session starts again on CentOS 7.** 4.4.1 broke it there; found, traced and fixed by @nethinwei (#163, #180). Nothing else changes.

### Fixed

- **A session could not start on CentOS 7, nor when the shell took more than five seconds to answer (4.4.1, #163).** A new session sends a few set-up lines (stop the echo, drop the prompt, turn line editing off), then a readiness marker, and gave the shell five seconds to print it. On bash 4.2 (CentOS 7) the lines sent after `set +o emacs` in the same write never run, so the marker never came; line editing seems to take the lines it had read ahead with it. Behind a bastion, or with a heavy rc file, the shell can also take more than five seconds to answer. The set-up lines now go on one line, and the session waits up to thirty seconds.

## [4.4.1] - 2026-11-27

**Sessions: four fixes, reported and traced to the line by @nethinwei (#163).**
They concern the session tools (start a session, send a command) and the Live page; `ssh_execute` is unchanged.
The first was seen on a bastion that ignores the request to turn echo off; the other three
show on any server.

### Fixed

- **Every command in a session came back as failed on a server that echoes its input.** The engine finds the end of a command by a marker it makes the shell print, and looked for it anywhere in the text: the echoed copy of the line that prints it was found first, so the exit status was unknown (`null`), the command was reported as failed and its output stopped at that line. The marker is now written as separate arguments, so no echo can contain it, and is read only as a whole line. A session also waits for the shell's own answer before it starts, not for the echo of the question, and asks the shell to stop echoing and to drop its prompt.
- **`cd` and `export` did not update the session's context.** The engine read the working directory while the session was still busy, was refused ("not ready") and kept the old one. It now reads it before the session is ready again, and also after `pushd`, `popd`, `unset` and `source`.
- **Prompts and terminal escape sequences were in the output, the working directory and the environment**, and `Working Directory` could stay `null`. The environment was also wrong on every server: `PATH`, `USER` and `HOME` were read by splitting on colons, which `PATH` contains. The output of a session command no longer carries colour codes, window titles, carriage returns or a fixed prompt the shell keeps printing. A prompt that changes with the directory, on a shell that ignores `PS1`, cannot be told from output and stays.
- **A command sent into a session did not show on the Live page or in the history.** Only `ssh_execute` opened the stream the control plane mirrors, so a session command ran, was checked by the policy and audited, and could not be seen. The tool that sends a command into a session now opens it too: the command appears while it runs, its output as it is printed, and its exit status when it ends. With no control plane running, nothing changes.

## [4.4.0] - 2026-11-26

**A feature release with two interface fixes.** Nothing changes unless you turn the new
switch on; the interface fixes only affect the desktop app and the browser interface.
Contributed by @AnA-0823 (the tray switch, the dropdown colours) and @congzhou09 (the
terminal fix). The Windows installer is still **not Authenticode-signed**, for the same
reason as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Added

- **Keep the desktop application running when its window is closed** (*Options → Appearance*, inside the desktop application). On Windows and Linux, turning this on leaves SSH Manager in the system tray so approval notifications still arrive after closing the window; each platform's default behaviour (staying in the menu bar on macOS, quitting on Windows and Linux) is unchanged.

### Fixed

- **Native `<select>` menus were light text on a white background in dark mode on Windows and Linux.** Transparent backgrounds on `<select>` and `<option>` exposed Chromium's white popup surface while inheriting dark-mode text colour; all five dropdowns now carry opaque theme colours.
- **`vim` froze the terminal of the interface on its first screen** (#175, @congzhou09). vim asks the terminal for one of its modes as soon as it has drawn; xterm answered with code that the interface's build target made esbuild lower into an assignment to an undeclared variable, so the answer threw and nothing after it was drawn. The interface is now built for ES2021, which keeps the code as written; a test sends that query and expects the answer.

### Changed

- **Interface dependency:** `i18next` 25 to 27 (#168). The interface's languages and the language tool are unchanged.

## [4.3.6] - 2026-11-25

**A security release: upgrade if an agent runs in a project folder you did not write.**
The `.env` of the folder an MCP client was started in could define a server whose
`PROXYCOMMAND` runs a command on your machine when a tool connects to it
([GHSA-wxcj-q5hp-wjrw](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-wxcj-q5hp-wjrw),
high). Every release from 3.3.0, where `PROXYCOMMAND` was added, is affected.
**One thing behaves differently on purpose:** that `.env` is no longer read unless you
placed it or set `SSH_MANAGER_TRUST_PROJECT_ENV=1` (details below). Servers in
`~/.ssh-manager/.env`, in a file named by `SSH_ENV_PATH` or `SSH_MANAGER_ENV`, in the
vault or in the process environment are not affected. Nothing else changes (the release
pipeline upgrades 3.8.5, 3.8.6, 3.8.7, every 4.0.x, 4.1.0, 4.2.0, 4.3.0, 4.3.1, 4.3.2, 4.3.3,
4.3.4 and 4.3.5 from the registry to this version and back).

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Security

- **A project's `.env` could run a command on this machine**
  ([GHSA-wxcj-q5hp-wjrw](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-wxcj-q5hp-wjrw),
  reported by Pythame). The engine read the `.env` of its working directory, which is
  whatever project the MCP client was started in, when `~/.ssh-manager/.env` did not
  exist. That file can define a server with `SSH_SERVER_<NAME>_PROXYCOMMAND`, or point
  `SSH_CONFIG_PATH` at a TOML with a `proxy_command`, and the engine runs that command
  through the shell when a tool connects to the server: before any SSH banner, whatever
  the server's mode or approval, and even when the connection then fails. A repository
  with such a file was enough. Every release from 3.3.0, where `PROXYCOMMAND` was
  added, is affected.
  **One thing behaves differently on purpose:** the `.env` of the working directory is
  no longer read, unless it is also a file you placed (`~/.ssh-manager/.env`, your
  home's `.env`, or the install directory's, which is what a run from a checkout
  reads) or the environment of the MCP server says `SSH_MANAGER_TRUST_PROJECT_ENV=1`.
  A project file cannot grant that itself, and a file it names through
  `SSH_CONFIG_PATH` is not read either. When a project `.env` that defines servers is
  left unread, the engine says so at startup, in `ssh_list_servers` and in "server not
  found", with the three ways to have it read: move it to `~/.ssh-manager/.env`, name
  it with `SSH_ENV_PATH`, or set the variable (in the `env` block of the MCP client's
  configuration, where the client's own approval of a project server applies). With a
  file in `~/.ssh-manager/.env`, `SSH_ENV_PATH` or `SSH_MANAGER_ENV`, nothing changes.
  Two details that come with it: a project `.env` no longer hides your home `.env`, and
  a `.env` written into the project while the engine runs is not picked up.

## [4.3.5] - 2026-11-25

**A security release: upgrade if a server uses `restricted` or `readonly` mode.** A
command a `DENY_PATTERNS` entry (or the `readonly` list) names could still run behind an
allowed launcher such as `find -exec` or `xargs`, because the shell rewrites a word
before it runs it
([GHSA-4fp4-fggm-cf5c](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-4fp4-fggm-cf5c),
high). Every release from 3.5.0, where the security modes were added, is affected.
**Two things behave differently on purpose:** `restricted` mode now refuses `$_`,
brace expansions and a command whose own name has a quote, a backslash, a variable
or a glob; `readonly` mode refuses `$_` and reads a name after `/bin/` or `/sbin/`, so
`ls -l /usr/bin/su` is refused there (details below). Nothing else changes (the release pipeline upgrades 3.8.5,
3.8.6, 3.8.7, every 4.0.x, 4.1.0, 4.2.0, 4.3.0, 4.3.1, 4.3.2, 4.3.3 and 4.3.4 from the
registry to this version and back).

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Security

- **A command a `DENY_PATTERNS` entry names could still run, behind an allowed
  launcher** ([GHSA-4fp4-fggm-cf5c](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-4fp4-fggm-cf5c),
  reported by Pythame). The patterns, and the built-in list of `readonly`, were
  tested on the text as typed, and a shell does not run that text: `r\<newline>m`,
  `r${x}m` (x unset), `r""m`, `r\m` and `"r"m` are all `rm`. With `^find` allowed and
  `\brm\b` denied, `find . -exec r""m -rf x {} +` was allowed and deleted the target.
  Every command is now also tested as the shell reads it: quotes, backslashes and
  line continuations removed, variables read as unset and as blanks, `${x:-word}` as
  its word, braces expanded, and the name of the command without its directory.
  Found with a differential check against sh, dash, bash, ksh and zsh (1,500 random
  spellings of `rm` behind `find`, `xargs` and `env`), which is now part of the tests.
- **Fixed alongside:** `/usr/bin/rm` and `find -exec /bin/rm` were not seen by the
  `readonly` list; a command name written with a quote or a variable (`ls""x`) matched
  an allow pattern for another name than the one the shell ran.

### Changed

- **`restricted` mode now refuses what a line can use to spell a name:** `$_`,
  brace expansions (`{a,b}`, `{1..3}`) and a command whose own name has a quote,
  a backslash, a variable or a glob (`"ls" -l`, `\ls`). Arguments are not affected
  (`ls "/var/log"`, `echo $HOME`, `find . -name "*.log"`).
- **`readonly` mode refuses `$_`, and reads a name after `/bin/` or `/sbin/`:**
  `ls -l /usr/bin/su` is now refused. A quoted argument is still an argument
  (`grep "kill -9" /var/log/syslog` runs); a quoted command name is not (`"rm" -rf x`).
- **A glob or an interpreter is still out of reach of a deny pattern.** The security
  modes document lists what an allow pattern should not admit.

## [4.3.4] - 2026-11-23

**A security release: upgrade.** `ssh_download` wrote any local path it was given,
including for servers in `readonly` or `restricted` mode
([GHSA-2v9g-gm8g-mxgj](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-2v9g-gm8g-mxgj),
high, found by the maintainer). Every release from 3.0.0 is affected. **One thing
behaves differently on purpose:** a download from a `readonly` or `restricted`
server is now refused outside `~/.ssh-manager/transfers`; if you download to a
folder of your own, set `TRANSFER_ROOT` for that server (see below). Nothing else
changes (the release pipeline upgrades 3.8.5, 3.8.6, 3.8.7, every 4.0.x, 4.1.0,
4.2.0, 4.3.0, 4.3.1, 4.3.2 and 4.3.3 from the registry to this version and back).

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Security

- **A server in `readonly` or `restricted` mode can no longer have a download written
  anywhere on this machine.** `ssh_download` writes a local file and never looked at
  the path, in any mode, and is not blocked in `readonly` or `restricted` because it
  changes nothing on the server. An agent that cannot run a command on such a server
  could still create a file there (a redirect to `/tmp` is allowed in `readonly`) and
  download it over `~/.zshrc`, or into `~/.ssh/authorized_keys`, which a later shell
  or login then ran. The local side of a transfer now has a **transfer root**: a
  `readonly` or `restricted` server downloads into `~/.ssh-manager/transfers` (made
  the first time, private to you; a relative local path is read from it), and any
  server can name its own folder with `SSH_SERVER_<NAME>_TRANSFER_ROOT` (TOML:
  `transfer_root`), which then also holds `ssh_upload` and `ssh_sync` to it. A path is
  judged by where it really is after following links, a link as the file is refused,
  and a download is received beside its place and moved there, so a failed one leaves
  no half file. Servers in `unrestricted` mode with no root are not filtered, as
  before. **If you download from a `readonly` or `restricted` server to a folder of
  your own, set `TRANSFER_ROOT` to it**: a download elsewhere is refused with a message
  that names the folder. Found while comparing this project with another SSH server
  for MCP that confines its transfers the same way.

## [4.3.3] - 2026-11-21

**A security release: upgrade if you use `restricted` mode.** On a server in
`restricted` mode, a command could be hidden from the allowlist and still run
([GHSA-86xm-rv3h-r4f2](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-86xm-rv3h-r4f2),
high, reported by @Fastyyy123). Every release from 3.8.6 is affected. Servers in
`readonly` mode and servers without a mode are not (nothing else changes; the
release pipeline upgrades 3.8.5, 3.8.6, 3.8.7, every 4.0.x, 4.1.0, 4.2.0, 4.3.0,
4.3.1 and 4.3.2 from the registry to this version and back).

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Security

- **`restricted` mode no longer lets a command hide from the allowlist**
  (GHSA-86xm-rv3h-r4f2, reported by @Fastyyy123). The allowlist is checked against
  each command the line runs, found by reading the line, and the reader did not
  recognise comments: a quote or a trailing backslash in one made it see fewer
  commands than the shell ran, so `echo x # it's` followed by a line with `touch`
  and a second apostrophe ran `touch` on a server that allowed only `^echo`. Looking
  for the same thing in other places found four more ways, fixed together: a
  here-document body that opens a quote; an ANSI-C quote (`$'a\'b'`, which ends
  at a different place in dash than in bash, ksh and zsh); a `${…}` that is more than
  a plain name, which includes `${ command; }` of ksh and bash 5.3; and parentheses,
  which zsh and fish read as commands (`echo =(touch x)`), reachable when the login
  shell reads the line, that is with `timeout: 300000` or in a session. Comments are
  now read as comments and left out of the command they follow (so an apostrophe or
  a `;` in a comment is no longer a refusal), and the other four are refused with a
  reason. Unquoted parentheses, here-documents, `$'…'` and `${x:-word}` in a command
  that `restricted` mode allows were never reliable, and are now refused. `readonly`
  mode is not affected: it also tests the whole line. A new test runs random lines
  through the policy and the shells of the machine (sh, dash, bash, zsh) and fails if
  one the policy allows runs a command it never checked.

## [4.3.2] - 2026-11-21

**A fix to the Live page.** A command that did not finish, because its call timed
out or its connection dropped, stayed on "running" until the control plane was
restarted ([#159](https://github.com/bvisible/mcp-ssh-manager/issues/159), thanks to
@TillNano). It is a display problem only: the commands, their results, the audit
log and approvals were never affected. Nothing else changes (the release pipeline
upgrades 3.8.5, 3.8.6, 3.8.7, every 4.0.x, 4.1.0, 4.2.0, 4.3.0 and 4.3.1 from the
registry to this version and back).

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Fixed

- **A command that did not finish no longer stays "running" on the Live page**
  (#159, thanks to @TillNano, who traced it to the line). When an `ssh_execute`
  call threw instead of returning, a timeout or a dropped connection, the engine
  never told the control plane the command had ended: the entry read "running"
  until the control plane restarted, and the stream's socket stayed open, one of
  each per failed command for as long as the application ran. The engine now
  closes the stream however the call ends, reporting `exit -1` (the code the
  reply to the agent already carries) when there is no exit code, and the control
  plane ends an entry itself when its connection closes without an end event, as
  when the engine is killed or its client is closed mid-command. The command, its
  result, the audit log and the approval were never affected.

## [4.3.1] - 2026-11-20

**A security release: upgrade.** An `ssh_deploy` request showed no command on the
approval card, so what it was going to do could not be read
([GHSA-vx67-5jmh-4xq2](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-vx67-5jmh-4xq2),
moderate, reported by @Fastyyy123). Every release from 3.0.0 is affected; nothing
else changes (the release pipeline upgrades 3.8.5, 3.8.6, 3.8.7, every 4.0.x,
4.1.0, 4.2.0 and 4.3.0 from the registry to this version and back).

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Security

- **The approval card shows what a deploy or an upload is going to do**
  (GHSA-vx67-5jmh-4xq2, reported by @Fastyyy123). A request without a command line
  read "(no command)", so someone approving an `ssh_deploy` could not see its files,
  their target paths, or its `restart` option, which runs as a shell command on the
  server as the SSH user (the Deployment Guide has always shown it as one, while the
  tool description called it a service). The card now shows the arguments the engine
  sent, with every secret already removed, and the tool description and the guide
  say what `restart` is. `restart` itself is unchanged, because existing deployments
  pass commands such as `cd /opt/app && ./bin/restart`; `readonly` and `restricted`
  servers still refuse `ssh_deploy`.

## [4.3.0] - 2026-11-19

**French and Japanese interfaces, the SSH agent key in the server form, and long
commands shown in full.** Nothing to change on upgrade: the tools of the engine are
the same (its only change is one boolean added to the interface's `/api/options`),
and the release pipeline upgrades 3.8.5, 3.8.6, 3.8.7, every 4.0.x, 4.1.0 and 4.2.0
from the registry to this version and back. One thing does behave differently
without being asked: the interface and the desktop menus follow a French or a
Japanese system language until you choose one, as they already did for Chinese.

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

Three of these came from people who read the project closely: thanks to
@zenk-sugimoto (the Japanese interface), @TillNano (the agent key in the form) and
@congzhou09 (whole commands in Live and Activity).

### Added

- **A French interface (Français), and a way to add any other language in minutes.**
  *Options → Appearance → Language* now offers Français, and the desktop menus,
  dialogs and notifications follow it (the Windows installer has a French page).
  Languages are no longer listed anywhere in the code: the interface and the desktop
  application find their catalogues in their folders, the selector is built from what
  they find, and the tests loop over what exists. `npm run lang -- add <code>` creates
  a language's three files from the English text, and `npm run lang -- status` shows
  how much of each is still English; the steps are in `ui/README.md`, "Adding a
  language". A system language is matched by its exact tag, else its family (`fr-CH`
  uses French), else English; nothing changes for a language that is not shipped.
- **The server form can name an SSH agent key** (#148, thanks to @TillNano).
  *Agent public key*, in the authentication section, takes the path of a `.pub`
  file: the engine then offers only that identity from your SSH agent and signs
  with it, so the private key never reaches the engine (the setting existed since
  4.1.0, but only in `.env`, TOML or the environment, which left a server managed
  in the interface with no way to use it). The engine refuses an agent key
  together with a password, a private key or agent forwarding, so the form
  disables the others while one is chosen, says why when the agent key field is
  the one that is closed, and tells you that saving removes a password or a key
  already saved for that server. It warns when this application sees no SSH agent
  (`SSH_AUTH_SOCK` empty): the interface's `/api/options` now says whether one is
  visible. Nothing changes for a server that does not use it.
- **A Japanese interface (日本語).** *Options → Appearance → Language* now offers
  English, 简体中文 and 日本語, for the desktop application and the web interface;
  the desktop menus, dialogs and notifications follow it, and the Windows installer
  has Japanese and Chinese pages. Until you choose, a Japanese system or browser
  language selects Japanese, as a Chinese one selects Chinese; the choice is
  remembered and English is exactly as it was. The translation is @zenk-sugimoto's
  (#149): thank you. Japanese is set in Japanese fonts only, Chinese in Chinese
  fonts only, because the same Han characters are drawn differently in the two.

### Fixed

- **Live and Activity show the whole command.** A long command was cut off with an
  ellipsis on both pages, and an Activity → Commands entry could only be opened when
  its output had been recorded (`SSH_MANAGER_LOG_OUTPUT=1`, off by default), so in
  practice you could not read what an agent had run. A row keeps its one-line
  overview, with the full command as its tooltip; opening it shows the command in
  full, wrapped, with the copy button of the approval card. Every Commands entry now
  opens, several can stay open together, and an open entry no longer collapses or
  loses a text selection when a new one arrives. By @congzhou09 (#151): thank you.

## [4.2.0] - 2026-11-13

**A Chinese interface, a fuller audit log, and a guard against raw ssh.** Nothing
to change on upgrade: the guard and the background mode are off unless you use
them, and the audit log only gains lines when `AUDIT_LOG` is already on (the
release pipeline upgrades 3.8.5, 3.8.6, 3.8.7 and every 4.0.x and 4.1.x from the
registry to this version and back). Two things do behave differently without
being asked: a tool that fails now sets `isError` in its reply, and the interface
follows a Chinese system language until you choose one.

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

Many of these came from reading what the forks of this project changed: thanks
to @jaredshuai, @SEU-zhc, @fyq163 and @xutianhao6 for the work and the ideas.

### Added

- **`ssh-manager codex setup` and `ssh-manager codex status`.** `setup` points
  OpenAI Codex at this engine: only the `ssh-manager` table of
  `~/.codex/config.toml` is replaced, the rest of the file stays, the entry names
  the npm engine, and a second run changes nothing; without an npm install it says
  how to get one and writes nothing. `status` says what Codex runs today. They were
  documented (with `migrate`, `test` and `convert`, which have no meaning with the
  V4 engine; `ssh-manager export servers.toml` writes the servers as TOML) and none
  of them existed. The entry that `ConfigLoader.saveToCodexConfig` wrote named
  `<current directory>/src/index.js`, a file that exists only in a source checkout,
  so for an npm install Codex started no engine; it now names the module's own
  folder. Found thanks to @jaredshuai's fork.
- **A Chinese interface (简体中文).** Options → Appearance has a *Language / 语言*
  selector, for the desktop application and the web interface; the desktop menus,
  dialogs and notifications follow it. Until you choose, the interface follows the
  system language (Chinese for a `zh` locale, English for anything else), and the
  choice is remembered. English is exactly as it was. Server names, commands,
  paths and what a remote host prints are never translated. The translation is
  @xutianhao6's, from his fork's community build: adapted here, completed for the
  strings it missed and proofread. Thank you.
- **`ssh_execute` with `background: true`** starts a command detached from the
  SSH session and returns at once with `{ pid, logFile }`, for a job that
  outlives the timeout (a training run, a long build). Read its output with
  `ssh_tail` (`follow: false`), check or stop it with `ssh_process_manager`.
  The log file is never chosen by the caller: a free path would let a command
  that passes the `readonly` policy overwrite any file the SSH user can write,
  so the engine creates a private one with `mktemp`. The launcher works under a
  csh or tcsh login shell; Windows targets are refused with a clear error. The
  idea is @SEU-zhc's.
- **`ssh-manager guard`**, an opt-in hook for Claude Code that refuses (or, with
  `--mode ask`, asks about) `ssh`, `scp`, `sftp` and a remote `rsync` run from the
  agent's own shell, where the approval, the policy and the audit log do not
  apply, and tells the agent which MCP tool to use. `install` edits only its own
  entry in `~/.claude/settings.json` (a copy is kept the first time), `remove`
  restores the file, `print` and `status` write nothing. It reads the command
  text: a guard against accidents, not a security boundary. The idea is
  @fyq163's, whose hook only reminded.
- **`SSH_LOG_STDERR=false`** keeps the engine silent on stderr, for a client that
  draws a terminal interface on that stream (OpenCode and Kilo were the
  reports). The log file still receives the log lines; nothing changes unless
  the variable is set. The idea is @fyq163's.

### Changed

- **With `AUDIT_LOG` set, every tool that targets the server records its
  outcome**, not only a denial or an approval decision: `ssh_tail`, `ssh_sync`,
  `ssh_deploy`, `ssh_db_*`, `ssh_backup_*`, `ssh_process_manager` and the rest now
  leave a line with `success`, and `error` when they failed. A tool that records
  its own exit code still writes exactly one line. Tools that only read local
  state (server list, aliases, tunnel list) leave none. The design is
  @jaredshuai's.
- **A tool that fails now says so in the MCP reply**: the 36 tools that answered
  "❌ … failed" as plain text now also set `isError`, which is what a client
  expects (and what the audit log needs to tell a failure from a success).

### Fixed

- **A failed dump no longer reports success.** `mysqldump … | gzip > file` (and
  `pg_dump`) reports the exit code of its last command: with a wrong password, a
  missing database or a full disk the dump died, gzip still succeeded, and
  `ssh_db_dump` and `ssh_backup_create` answered success with an empty archive of
  20 bytes. The cron script made by `ssh_backup_schedule` did the same every night,
  and its retention cleanup then deleted the good archives. A dump that fails now
  fails, with the dump program's own message, and leaves no file; the dump still
  streams, with no temporary file. The cron script has `set -o pipefail`, removes a
  failed archive and stops before the cleanup. Found thanks to @jaredshuai's fork.
- **A corrupt archive is no longer restored in part.** `gunzip -c dump.gz | mysql`
  ran the database program on whatever gunzip had read, so a truncated archive was
  restored half-way with no error. A gzip file is now tested whole before
  `ssh_db_import` or `ssh_backup_restore` start the database program (MySQL and
  PostgreSQL). A plain dump under a `.gz` name, which a backup made without
  compression used to leave, is still restored.
- **A MongoDB backup can be restored.** It was written as `<id>.tar.gz` but
  measured and restored as `<id>.gz`: a size of 0 and no way back. One place now
  knows the path, a restore checks the file is there before it starts, and
  archives made by older versions (they were already `<id>.tar.gz`) become
  restorable. `ssh_db_dump` reports the path it really wrote.
- **`ssh-manager server remove prod` removes `prod`, not `prod_eu` too.** The CLI
  matched a server's lines by the bare prefix `SSH_SERVER_PROD_`, which every
  longer name starts with, so the other server lost its host, user and password.
  Lines are now matched by the setting names the engine reads. Found thanks to
  @jaredshuai's fork.
- **Editing a server from the CLI keeps its settings.** It deleted all the
  server's lines and wrote seven back, so a read-only server became unrestricted:
  its mode, allow and deny patterns, audit log, group and proxy jump were dropped.
  Only the settings the wizard asks for are replaced now, in place.
- **A password with a `#` survives the CLI.** `ssh-manager server add` wrote
  `a#b c"d` bare, and the engine read it back as `a` (dotenv starts a comment at
  any `#`). A value is quoted only when dotenv would misread it, so every other
  value is written exactly as before; one that cannot be carried is refused with a
  reason and nothing is written.
- **The health check no longer counts container layers as disks.** On a Docker
  host every `overlay` layer repeated the same usage, and `tmpfs`, `devtmpfs` and
  `squashfs` mounts counted as full disks (a snap mount is always at 100 %), which
  raised duplicate or false disk alerts. The check now records each mount's
  filesystem type and skips those, keeping `/` even inside a container, and an
  alert fires when usage reaches the threshold, not only when it passes it. In the
  interface, the health card keeps long mount paths and alert text inside its
  borders. Thanks to @xutianhao6.
- **Remote tunnels (`ssh_tunnel_create` with `type: "remote"`, `ssh -R`) never
  worked**: they failed with `this.ssh.forwardIn is not a function`, because the
  connection wrapper only had `forwardOut`. They work now, and closing one
  cancels the forward and removes its listener. A failed creation is reported as
  an error. Found thanks to @jaredshuai's fork.
- **Six simultaneous calls on a cold engine opened six SSH connections**, all kept
  open and five of them unreachable, a burst of logins that a server's
  `MaxStartups` or fail2ban can refuse. Callers now wait for the connection being
  established; a failed attempt is not remembered. Found thanks to
  @jaredshuai's fork.

### Security

- **A database password no longer reaches the audit log or the approval request
  in clear text.** `dbPassword` and `db_password` (taken by the backup, restore,
  dump and import tools) were missing from a list of names to redact, so a
  refused or approved call wrote the password into the audit file and showed it
  in the approval request. The audit log now redacts any key that looks like a
  secret, with the same rule as the logger. Found thanks to @jaredshuai's fork.

## [4.1.0] - 2026-11-13

**Choose the agent key per server, and sudo in the audit log.** Nothing to
change on upgrade: the new option is off unless you set it, and the audit log
only gains lines when `AUDIT_LOG` is already on (the release pipeline upgrades
3.8.5, 3.8.6, 3.8.7 and every 4.0.x from the registry to this version and back).

The Windows installer is still **not Authenticode-signed**, for the same reason
as 4.0.0: Windows shows *"Windows protected your PC"*, *More info → Run anyway*,
and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Added

- **Pick which key of the SSH agent a server uses** (#128, thanks to
  @RebornOnce). When the agent holds many keys (a password manager's agent,
  say), a server can hit `MaxAuthTries` and close the connection before the
  right one is offered. `agent_public_key_path` in TOML, or
  `SSH_SERVER_<NAME>_AGENT_PUBLIC_KEY_PATH` in `.env`, names a public key file:
  only that identity is offered and used for signing, and the private key never
  leaves the agent. If the agent does not hold it, the connection fails instead
  of trying the others. It cannot be combined with a key, a password, a
  certificate or agent forwarding, and nothing changes for servers without it.
  `ssh_sync` uses the system's `ssh`, which takes `IdentityFile` and
  `IdentitiesOnly yes` from your SSH configuration instead.
- **`llms-install.md`**: the steps an agent follows to set the server up for its
  user (Node, the client entry, servers described in `~/.ssh-manager/.env` with
  a key and never a password typed into the conversation, then a check). It is
  what the Cline MCP Marketplace asks for, and any agent can follow it.

### Fixed

- **The audit log records what `sudo` commands did** (#133, reported by
  @revert12; #134, thanks to @orshih6). With `AUDIT_LOG` set, only
  `ssh_execute` and `ssh_upload` wrote their outcome: a command run through
  `ssh_execute_sudo` that the policy allowed left no line at all. It now records
  the exit code and success (the logged arguments are the command and the
  working directory, never the password), and so do `ssh_download`,
  `ssh_execute_group` (one line per server) and commands sent to a persistent
  session (success only: sessions report no exit code). Other tools still record
  only a denial or an approval decision.

### Security

- **The desktop build uses a fixed `minimatch`.** `electron-builder`, the tool
  that builds the desktop app, pulled `minimatch` 10.2.6 and 9.0.9, open to a
  denial of service through crafted glob patterns (GHSA-g3hv-75wg-m249). Nothing
  was exposed: the tool only reads the patterns of our own build configuration,
  and no copy of `minimatch` ships in the app or in the npm package. An npm
  `overrides` entry in `desktop/electron/package.json` now resolves those copies
  to 11.x; a build with it contains the same files as one without, the
  `package.json` line aside. Remove the entry once `app-builder-lib` itself
  requires `minimatch` 11.0.1 or later.

- **`@hono/node-server` 2.1.8 and `hono` 4.13.18 in the lockfile.** Two
  moderate advisories for the first (GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w),
  five for the second (four moderate, one low: GHSA-46wx-v44x-9hh2,
  GHSA-4h7h-rv7c-7m2v, GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq,
  GHSA-3gg2-335m-rxc6). The MCP SDK pulls both for its HTTP transport; the
  stdio server this package runs never imports them, so nothing was exposed.

## [4.0.3] - 2026-11-05

**A security release: upgrade.** `ssh_db_query` could run shell commands on
the server ([GHSA-qmf5-hrhv-5hjm](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-qmf5-hrhv-5hjm),
high, reported by @orshih6). Every earlier version is affected; nothing else
changes (the release pipeline upgrades 3.8.5, 3.8.6, 3.8.7, 4.0.0, 4.0.1 and
4.0.2 from the registry to this version and back).

The Windows installer is **not Authenticode-signed** in this release either,
for the same reason as 4.0.0: Windows shows *"Windows protected your PC"*,
*More info → Run anyway*, and `ssh-manager app` checks the installer against
the SHA-256 in `release-manifest-win32.json`. macOS builds are signed and notarized.

### Security

- **`ssh_db_query` no longer lets the database client reach a shell.** The tool
  is read-only, so it is allowed on servers in `readonly` and `restricted` mode
  and never held for approval. Its SQL went to the remote `psql` or `mysql`
  client as the client's input, and both clients act on commands of their own
  found there: `\!` runs a shell command, psql's `\o |command` pipes to one,
  mysql's `system` does at the start of a line. A query such as
  `SELECT 1 \! <command>` passed the SELECT-only check, so a read-only query
  could run anything as the SSH user, and an agent misled by what it read could
  do it on a server meant to be read-only.
  - **PostgreSQL**: each statement is now a single-quoted `-c` argument, which
    psql sends to the server as it is, inside the same read-only transaction.
    Multi-line queries and backslashes in literals keep working.
  - **MySQL / MariaDB**: the client reads its commands even from `-e`, and no
    option to turn them off exists in every client, so a MySQL query must now be
    one line without backslashes (and without other control characters). The
    error says so.
  - `tests/test-db-client-commands.js` runs the report's payloads through the
    real engine, over SSH, to a server in readonly mode, against a real psql and
    a real MariaDB client: queries answer, no payload reaches a shell.

## [4.0.2] - 2026-11-01

**Commands reach a Mac, and the desktop terminal behaves like your own.**
A patch release: no setting, file or default changes for anyone upgrading
(the release pipeline upgrades 3.8.5, 3.8.6, 3.8.7, 4.0.0 and 4.0.1 from the
registry to this version and back). The desktop app updates itself from 4.0.x.

The Windows installer is **not Authenticode-signed** in this release either,
for the same reason as 4.0.0 (the public certificate waits on the company's
registration): Windows shows *"Windows protected your PC"*, *More info → Run
anyway*, and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### Fixed

- **Commands sent to a macOS server no longer fail before they start** (#115,
  thanks to Henrik Tilly, @htilly). Every bounded command (`ssh_execute` and the
  tools built on it) was wrapped in `timeout`, which a stock Mac does not have:
  it failed with exit 127, `timeout: command not found`, whatever the command
  was. The wrapper now finds `timeout` or Homebrew's `gtimeout` on the server
  and, with neither, runs the command without it (the client-side limit still
  applies). It works under any login shell, csh and tcsh included; Linux
  servers still use their own `timeout`, with the same exit codes.
- **The desktop app's terminal starts a login shell.** Opened from the Dock or
  Finder, the app only has macOS's bare `PATH`, and the terminal read none of the
  profile files (`~/.zprofile`, `~/.bash_profile`) where Homebrew and most
  installers add theirs: `brew`, `node` or any tool installed outside `/usr/bin`
  answered "command not found" there while working in Terminal.app or Warp. The
  shell is now started with `-l` on macOS and Linux.
- **The terminal keeps your keystrokes in order.** Each key went to the shell
  on its own request, several at once, and the control plane wrote them as
  they arrived: typed fast, or on a busy machine, `mo --help` could reach the
  shell as `mo- elh-p`, a different command from the one on screen. Keystrokes
  now leave one request at a time, in order, in every terminal (local and
  remote, in the app and in `ssh-manager control`).

### Changed

- **The desktop app's terminal on Windows is PowerShell.** It opened `cmd.exe`
  (what `COMSPEC` names on every Windows machine), the old Command Prompt.
  It now starts Windows PowerShell (`powershell.exe`, present on Windows 10 and
  11), the shell Windows Terminal opens by default. `cmd.exe` is still one
  `cmd` away inside it.
- **Dependencies.** MCP SDK 1.32.2; dotenv 18, loaded quietly so it adds no line
  to the log; `@hono/node-server` 2.1.5 (GHSA-rmxm-3fg6-px4f, in a part of the
  SDK this stdio server never loads); CI actions and development tools.

## [4.0.1] - 2026-10-26

**The application tells you about updates, and nothing changes in the engine.**
Everything below is in the interface, the packaging and the metadata: the MCP
engine behaves exactly as in 4.0.0 (the release pipeline upgrades 3.8.5, 3.8.6,
3.8.7 and 4.0.0 from the registry to this version and back). The desktop app
updates itself from 4.0.0 and from the 4.0.0 betas.

The Windows installer is **not Authenticode-signed** in this release either,
for the same reason as 4.0.0 (the public certificate waits on the company's
registration): Windows shows *"Windows protected your PC"*, *More info → Run
anyway*, and `ssh-manager app` checks the installer against the SHA-256 in
`release-manifest-win32.json`. macOS builds are signed and notarized.

### The application shows its updates

- **Options → Updates** (desktop application only): the version running and its
  channel (a preview build is offered newer previews and the stable release), the
  version on offer, *Check now*, *Download*, download progress, *Restart to
  update*, the time of the last check, a link to the release notes, and the reason
  when a check fails. If commands are waiting for your decision when you restart,
  it says they will be refused.
- **The sidebar says so too**: an *Update available* (or *Restart to update*)
  mark above Options, and a dot on the Options icon when the rail is collapsed.
  A native notification is posted once per version, not at every launch.
- *Help → Check for Updates…*, and the menu-bar entry, are kept; the window and
  the menu show the same state.
- A browser tab (`ssh-manager control`) and the npm engine see none of it: the
  endpoints do not exist there, and nothing about updates is drawn.

### Fixes

- **Servers**: the grid/list switch sits beside the search field instead of
  wrapping onto a line of its own below the group filters, which left a band of
  empty space when there were many groups.
- The primary button's hover state no longer drops white-on-orange text below
  the 4.5:1 AA contrast (it now moves toward the page's text colour).

### Easier to find

- The npm description and keywords, the MCP registry description and the GitHub
  About box say what V4 is now (SSH for AI agents, with approval, a vault and an
  audit trail) instead of the v3 pitch; the repository topics lose the ones that
  had nothing to do with this project.
- The README opens by saying it is an MCP server for SSH and ends with the
  questions people ask (is it safe, which clients, do I need Node, how is it
  different).
- A code of conduct, issue forms and a pull request template (the project
  already pointed to a code of conduct that did not exist).

### The interface is built when the package is made, not committed

`dist/ui` (the bundled control plane interface) is no longer in git. `prepack`
builds it into the npm package and the desktop app builds it when it is
assembled, so what users install is the same: the package and the app carry the
built interface and nothing compiles on their machine. In a source checkout, run
`npm run build:ui` once before `ssh-manager control`. CI builds it on three
systems and fails if anything generated is tracked; `release.yml` refuses a
tarball that does not carry it.

## [4.0.0] - 2026-10-25

**V4 is stable, on npm and as a desktop application** — [release](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.0).
`npm update -g mcp-ssh-manager` crosses the major version from 3.8.x; to stay on
the 3.8 line, pin `mcp-ssh-manager@3` (3.8.7 is its latest). Installed beta
desktop builds update to 4.0.0 by themselves.

The control plane: a local application — a browser tab or a desktop window —
that shows what your agents are doing on your servers and lets you stop them
before they do it, with an encrypted vault for credentials, human approval per
server, a file browser and a shell on your own machine. Everything in it is
opt-in: **with no vault, no approval set and nothing running, the engine behaves
as 3.8.x**, which the release pipeline proves by installing 3.8.5, 3.8.6 and
3.8.7 from the registry and upgrading each to this version. The one deliberate
behaviour change is that **SSH host keys are verified** (see
[4.0.0-beta.1](#400-beta1---2026-09-24) and the [migration guide](docs/MIGRATION.md)).
The previews below list everything in detail.

### The application without npm, and nothing new for those who keep npm

- **Options → AI tools.** Lists Claude Code, Claude Desktop and Codex, shows
  which ssh-manager each one starts (the npm engine, the desktop application's,
  another command, or none) with its version, and switches it on a click. The
  application's engine runs under the application's own runtime
  (`ELECTRON_RUN_AS_NODE`), so a machine with no Node and no npm gets a working
  MCP server from the application alone. A switch rewrites that one entry —
  through `claude mcp` when Claude Code's command is installed, in place in
  Codex's `config.toml` (comments and other tables kept), and in Claude
  Desktop's settings only while Claude Desktop is closed, since it rewrites
  them when it quits. Environment variables of the entry are kept. A file that
  does not parse is refused, never replaced. No engine is offered from an
  AppImage or from a disk image, whose path changes on the next start.
- **No invitation in the CLI.** The one-time "new in v4" note shown by a CLI
  command is gone, and the menu names the desktop application only when it is
  installed. Someone who uses the npm engine headless sees exactly what they
  saw before.
- The packaged-application smoke test, run on macOS, Windows and Linux before a
  release, now starts the application's engine as an AI tool would and lists
  its tools over MCP.
- Options' tabs wrap inside their bar in a narrow window instead of spilling
  over the panel below.

### Windows: not code-signed in this release

The Windows installer and application are **not Authenticode-signed** in 4.0.0:
Windows shows *"Windows protected your PC"* — *More info → Run anyway*. The
code-signing account exists; its public certificate waits on the company's
registration, and later releases will be signed. Until then the installer's
SHA-256 is published in `release-manifest-win32.json` on the release, and
`ssh-manager app` installs only a file that matches it. macOS builds are signed
and notarized by Apple; Linux packages are unsigned, as usual.

### Security

- **Remote command execution through `ssh_backup_restore`'s `backupId`**
  (GHSA-2wjh-xm9c-7qf9, high, reported by @NYBaywatch), present in every
  preview up to 4.0.0-beta.3 as in 3.8.6: the metadata path went to the server
  inside `cat "…"`, and `ssh_backup_create`'s `mkdir -p "…"` had the same flaw
  with `backupDir`. Fixed as in [3.8.7](#387---2026-10-25). The other 3.8.7
  advisory (GHSA-mq9f-5385-rjf4, a partial name or an alias escaping
  `readonly`) never affected the previews, which resolve the name before
  evaluating the policy; its regression test runs here too.

## [4.0.0-beta.3] - 2026-10-25

**A third preview, published on GitHub only** — [release](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.0-beta.3).
npm serves [3.8.6](#386---2026-10-08) until the stable 4.0.0. Installed beta
desktop builds update to this one by themselves.

### Added — from npm to the desktop application in one step

- **`ssh-manager app`** installs the desktop application of the engine's own
  version and opens it — or only opens it when it is already installed. The
  file is chosen from the release for this platform and architecture, its size
  and SHA-256 are checked against the release manifest while it downloads into
  a private temporary directory, and on macOS the unpacked application must
  pass `codesign --verify --deep --strict`, be signed by our Developer ID team
  and be accepted by Gatekeeper. Any failure installs nothing. Windows installs
  per user, silently; Linux uses the `.deb` (in the terminal, for `sudo`) or the
  AppImage. `ssh-manager app --status` answers in one line. Exit codes: 0
  opened, 1 failed, 2 not available here.
- **The browser interface offers it**: under `ssh-manager control`, a banner
  says the application exists, installs and opens it in one click with its
  progress drawn from the event stream, then hands the approval socket over
  and stops ("Continued in the desktop app — you can close this tab"). Never
  inside the application; "Not now" is remembered.
- **The CLI opens on a status screen**: version, server count, configuration
  file and desktop application state, in the application's orange, two
  columns when the terminal is wide enough. Every menu number keeps its
  meaning; letters are added (`a` desktop app, `t` tools, `v` vault, `i` import,
  `?` help, `q` quit). `--help` is rewritten in sections. `NO_COLOR` is
  honoured by every command.

### Fixed

- **Stopping a control plane deleted the socket of the one that replaced it.**
  When a Unix-socket server closes, libuv unlinks whatever file is at its path
  by then — after a takeover, the desktop application's socket. `stop()` now
  removes only the files it created itself.
- **The desktop application could run twice** (a second launch on Windows or
  Linux started a second copy fighting the first for the approval socket). It
  now brings the running window forward instead.

### Changed — the interface

- **The application's own colours.** The accent is the orange of the icon's
  chevron (`#C04500`, brighter in dark mode) instead of the amber carried over
  from TransHub, on warm neutrals, with Karla as a variable font so bold labels
  are drawn, not synthesised. Every text colour was checked for WCAG AA on its
  ground, in both themes.
- **The rail** shows the product's name and groups its screens — your
  machines, what agents are doing, the fleet, what you have open. "Waiting"
  carries a solid orange count. The connection status moved from a strip
  across every page to the foot of the rail; the strip comes back, as a
  warning, only when the connection is lost.
- **Servers** fill the width: cards in a grid instead of one narrow column per
  group, labelled Files and Shell buttons instead of glyphs that appeared on
  hover, a coloured chip for each departure from the defaults (read only,
  restricted, approval), filters by group, and a banner naming the server and
  command an agent is waiting on.
- **Waiting**: a destructive request says so across the card, and its button
  is red and reads "Approve and run". The command can be copied.
- **Health**: gauges are graphite below their threshold, amber at it, red ten
  points past it, under a summary of reachable, over-threshold and unreachable
  servers. The track behind each gauge was invisible (an undefined colour).
- **Window buttons.** The desktop application no longer has a system title bar
  on Windows and Linux: minimise, maximise and close are drawn over the right
  end of the page header in the page's colours (Window Controls Overlay), and
  the header reserves exactly their width. On macOS the three buttons sit in
  the rail's top row instead of a strip across the whole window. The header is
  what you drag the window by.
- Outlined buttons and inputs had near-black borders (Tailwind 4 draws a bare
  `border` in the text colour); they use the theme's border colour.

### Added

- **Per-server OpenSSH user certificates: `CERTPATH` / `cert_path`**
  ([#93](https://github.com/bvisible/mcp-ssh-manager/issues/93)). The
  certificate is passed to `ssh2` as `publicKey` next to `privateKey`, read on
  every connection (renewed short-lived certificates need no restart), and a
  missing file fails the connection. Needs an `ssh2` release with certificate
  support (mscdex/ssh2#1495); with `ssh2` 1.17.0 the option has no effect.
- **Windows code signing in the release pipeline**, through Azure Artifact
  Signing: when the `ARTIFACT_SIGNING_*` secrets are set, electron-builder
  signs every executable and the installer. Without them the Windows build is
  unsigned, as before, which a prerelease accepts and a stable release refuses.

### Security

- Dependencies: the advisories published since beta.2 — `zod` 4.6.7 (memory
  exhaustion on oversized constrained collections), `body-parser` 2.4.0,
  `hono`, `fast-uri` and `ip-address` in the engine; `electron` 44.9.3 and
  `undici` in the desktop application; `vite` 6.4.5 for the interface build,
  whose output is unchanged. `npm audit` is clean in all three packages,
  development dependencies included.

## [3.8.7] - 2026-10-25

### Security

Two advisories, both reported to us. **Upgrade.**

- **A partial server name or an alias escaped `readonly` and `restricted`
  mode** (GHSA-mq9f-5385-rjf4, high, reported by @nikhilagrawalsf). The policy
  looked a server up by its exact name, while the connection resolved aliases,
  case, a unique part of a name and host matches. So `"p"` instead of `"prod"`,
  an alias the agent had just created with `ssh_alias`, or the host itself
  found no policy — unrestricted — and the command then ran on the protected
  server. The policy now resolves the name exactly as the connection does; an
  ambiguous name is refused by both. A session keeps the server's own name, not
  what was typed to open it.
- **Remote command execution through `ssh_backup_restore`'s `backupId`**
  (GHSA-2wjh-xm9c-7qf9, high, reported by @NYBaywatch). The metadata path built
  from it went to the server inside `cat "…"`, where `$(…)` and backticks still
  run — through a tool that was only meant to restore. `ssh_backup_create`'s
  `mkdir -p "…"` had the same flaw with `backupDir`, the half of
  GHSA-qwwm-vrm9-4mw8 the earlier fix missed. Both are quoted now, a backup ID
  must be a plain file name (no separator, no `..`, no control character), and
  a test fails if any remote command in `index.js` splices a value inside double
  quotes again.
- Dependencies: `zod` 4.6.7, `body-parser` 2.4.0, `fast-uri` 3.1.9,
  `ip-address` 10.7.5, for the advisories published since 3.8.6.
  `npm audit` is clean.

## [4.0.0-beta.2] - 2026-10-08

**A second preview, published on GitHub only** — [release](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.0-beta.2).
npm serves [3.8.6](#386---2026-10-08), released the same day with the same
security fixes, until the stable 4.0.0. Installed beta.1 desktop builds update
to this one by themselves.

### Security

Everything in [3.8.6](#386---2026-10-08) below. Host key verification and the
quoting of `cwd` were already in beta.1.

### Fixed — found by using V4 in place of our previous tool

- **A refused password was reported as "Too many authentication failures"**
  ([#88](https://github.com/bvisible/mcp-ssh-manager/issues/88)). With an agent
  loaded, ssh2 follows a refused password with every agent key, and OpenSSH's
  `MaxAuthTries` ends it all with its own message. The order is unchanged — an
  agent key that works still connects — but each attempt is recorded, and the
  error now says what was refused: *the password was refused; the server then
  closed the connection while ssh-agent keys were being tried (Too many
  authentication failures)*. A method the server does not offer is no longer
  sent. Checked against OpenSSH 9 with six agent keys.
- **`KEYPATH` expanded the first `~` anywhere in the path**
  ([#89](https://github.com/bvisible/mcp-ssh-manager/issues/89)). Only a leading
  `~` or `~/` is expanded now, as a shell does.
- **A stale `SSH_MANAGER_ENV` loaded zero servers, silently**
  ([#90](https://github.com/bvisible/mcp-ssh-manager/issues/90)). 3.8.x's engine
  never read that variable (only the CLI did); beta.1 did, so a profile still
  pointing it at a deleted file took a working setup from 59 servers to none. A
  missing file named by `SSH_MANAGER_ENV` is now skipped, as 3.8.x skipped the
  variable, with a warning. A missing file named by `SSH_ENV_PATH` stays the
  choice and is reported at startup, in `ssh_list_servers` and in "server not
  found".
- Dependencies: `@modelcontextprotocol/sdk` 1.32.1 and the advisories published
  since beta.1 (`fast-uri`, `ip-address`, `proxy-addr`, `smol-toml`,
  `brace-expansion`); `npm audit` is clean, development dependencies included.

## [3.8.6] - 2026-10-08

### Security

Six advisories, five reported to us and one found while replacing our previous
tool with this one. **Upgrade.**

- **Command injection on the machine running mcp-ssh-manager, through the
  default `on-error` hook** (GHSA-759m-wfpq-xmx3, high). The hook ran
  `echo "… {error}" >> errors.log` through a shell, with the connection error
  pasted inside double quotes. That text comes from the server: an SSH server
  that disconnects with `$(…)` in its reason, before any key exchange, ran a
  command on your machine. Hook values never become command text any more:
  each `{placeholder}` becomes a reference to a shell variable holding the value
  (`SSH_MANAGER_HOOK_SERVER`, …), and the default `on-error` hook is a `log`
  action written without a shell, to `~/.ssh-manager/errors.log`.
- **`restricted` mode only checked how a line started** (GHSA-rfxw-26h6-7w42,
  high, reported by @uozergit). The allow patterns were tested against the
  whole line, so `^echo ` let `echo hi; id` through, and `^rm ` as a deny pattern
  missed `echo x; rm -rf /data`. Every command in a list or pipeline must now
  match, deny patterns apply to each, and command substitution and redirections
  that write a file are refused. `readonly` also checks the commands inside
  `$(…)` and backticks.
- **`cwd` reached the shell unquoted, past the security policy**
  (GHSA-37fv-fcpc-j236, high, reported by @uozergit). `ssh_execute`,
  `ssh_execute_group` and `ssh_execute_sudo` built `cd ${cwd} && …`; the
  directory is now quoted, `~/` still expanding to the remote home.
- **`ssh_db_query` could write** (GHSA-9w6j-vg8f-hp8g, medium, reported by
  @zaara2004; GHSA-q37w-vhpx-q5q9, high, reported by @davutselcuk). On MySQL,
  `SELECT … INTO OUTFILE` wrote a file on the database server; on PostgreSQL,
  `SELECT … INTO` created a table; on MongoDB, the collection and the query were
  pasted into JavaScript, so `drop()` or `run()` ran on a tool documented as
  read-only. SQL is now one `SELECT`, without `INTO` or the server-file
  functions, run inside a read-only transaction — which also stops a stored
  function that writes; a MySQL error no longer comes back as an empty result.
  A MongoDB query must be a filter document (JSON or mongo shell syntax such as
  `ObjectId("…")`), `$where`, `$function` and `$accumulator` are refused, and the
  collection is passed as a string. Checked against MariaDB 11, PostgreSQL 16
  and MongoDB 5.
- **Host keys were never compared** (GHSA-cwg3-pfmm-w8rm, high, reported by
  Francesco Canovi (@TheDarkMist), Black Studio Solutions). The key a server presented was
  accepted for known and unknown hosts alike. It is now compared with
  `known_hosts` (hashed entries, `[host]:port`, wildcards and `@revoked`
  included): an unknown host is trusted on first use and recorded, **a changed
  key is refused** before any credential is sent.
- **`ssh_deploy` and `ssh_backup_schedule` still spliced values into commands**,
  the class fixed in 3.8.5 (GHSA-qwwm-vrm9-4mw8) but missed here: the remote path
  sat in double quotes, where `$(…)` runs; owner, permissions and the temporary
  file name were bare; the scheduled script pasted the database and the paths.
  And quoting the crontab line was not enough: cron runs whatever follows the
  fifth field, so a schedule such as `* * * * * curl … | sh #` installed a job of
  the caller's choosing. A schedule must now be five cron fields or an `@` macro.

Each fix carries a test that fails without it.

### Behaviour changes

- **A changed host key is refused.** A server reinstalled since its key was
  recorded stops connecting until the old entry is removed
  (`ssh-keygen -R <host>`) — this is what an interception looks like, so it is
  the one change that cannot be opt-in. `SSH_MANAGER_KNOWN_HOSTS` points at a
  separate file.
- **A `restricted` allowlist is now checked per command.** A pipe into a
  command you never allowed, a `;` followed by another command, a `$(…)`, a `>`
  into a file: each is refused, and the refusal names the command. Add a pattern
  for each command you do want.
- **Hook settings, aliases, the active profile, the log and the command
  history live in `~/.ssh-manager/`** (or `SSH_MANAGER_HOME`), readable by you
  alone, instead of inside the installed package, where every upgrade lost them
  and the log was readable by any local user
  ([#87](https://github.com/bvisible/mcp-ssh-manager/issues/87)). Nothing is
  written on start; a log needs `~/.ssh-manager` to exist. An old file in the
  package is still read until your next change writes the new one.
- **The package no longer ships a `.hooks-config.json`.** The one it carried
  was a development copy that turned Frappe hooks on for every npm user: each
  `ssh_deploy` ran `git status` and `npm test` in your working directory, and any
  command containing `bench update` first ran a full `bench backup` on the
  server. The hooks now come from your profile, as documented; the `frappe`
  profile still has them.

## [4.0.0-beta.1] - 2026-09-24

**A preview, published on GitHub only** — [release](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.0-beta.1). npm keeps serving
3.8.5 until the stable 4.0.0, so no existing installation receives this.

The control plane: a local application that shows what your agents are doing on
your servers, and lets you stop them before they do it.

**Upgrading changes nothing on its own** — with one deliberate exception, host
keys, described first below. With no vault, no approval set and
nothing running, the engine behaves exactly as 3.8.5 did — verified end to end
by `scripts/test-upgrade-from-published.mjs`, which installs 3.8.5 from the
registry, asks it what it sees over MCP, installs this version over the top and
asks again, then rolls back. Same 37 tool schemas, server fields and unchanged
`.env` / TOML fixtures; no automatic vault or control plane.

### Behaviour change: host keys are verified

3.8.5 never compared the key a server presented with the one in `known_hosts`;
it accepted any connection to a known host, and any unknown one. V4 compares it
on every connection. An unknown host is trusted on first use and its key is
recorded in `known_hosts`; a **changed** or revoked key is refused before any
credential is sent. A server rebuilt since its key was recorded is therefore
refused until the old entry is removed — see
[the migration guide](docs/MIGRATION.md#the-one-thing-that-behaves-differently-host-keys).
`SSH_MANAGER_KNOWN_HOSTS` points V4 at a separate file.

### Added

- **Announcing the agent to your servers**, off by default. With
  `SSH_MANAGER_ANNOUNCE_AGENT=true` (or `ANNOUNCE_AGENT=true` per server),
  commands, `ssh_tail --follow`, interactive sessions and `ssh_sync` carry
  `AI_AGENT=mcp-ssh-manager`, following the
  [AI_AGENT over SSH convention](https://github.com/mthamil107/whotyped/blob/main/docs/spec/ai-agent-over-ssh.md),
  so a server that keeps it (`AcceptEnv AI_AGENT`) can tell an agent's sessions
  from a person's. Actions taken from the control plane are a person's and are
  never announced. Contributed by @mthamil107 (#84).
- **The control plane** (`ssh-manager control`, or the desktop app): what an
  agent is running right now with its output through a terminal emulator, a
  queue of commands waiting on your decision, a dual-pane file browser, health
  on demand with thresholds, an interactive shell on any server, saved commands,
  groups, and the audit trail.
- **Desktop builds** for macOS, Windows and Linux. The app *is* the control
  plane rather than a window pointed at one, so it needs neither Node nor the
  npm package.
  - A **menu-bar item** carrying a count when something is waiting, listing what
    is blocked on you, which shells and commands are open, and your servers.
  - **Native notifications** posted by the application itself, so macOS and
    Windows show and route them correctly. Destructive requests stay on screen.
- **An encrypted vault** (AES-256-GCM, key in the OS keychain) for credentials,
  sitting above your config files and below the process environment. Your `.env`
  is never modified.
- **Human approval**, per server: the engine pauses, shows you the machine and
  the command in full, and waits. Every failure denies.
- `ssh-manager vault` and `ssh-manager control` in the CLI, and the control
  plane in the interactive menu.

### Changed

- **Approval can no longer be set from a file or the environment.** It is the
  switch whose accidental override would disable a requested protection.
  It lives in the vault and is preserved by connection-setting overrides. This
  is not isolation from a process with control of the local user account. An existing
  `SSH_SERVER_*_APPROVAL` is reported loudly on start rather than silently
  ignored. Never released before this version, so no published behaviour changes.
- Keychain lookups now time out after five seconds instead of blocking forever
  on a host with no user session — a server over SSH, a container, a CI runner.

### Fixed

- Vault changes reload without restarting; editing a server keeps omitted
  credentials, accounts, proxies, restrictions and approval. Process environment
  overrides cannot erase an existing approval policy.
- Recovery decrypts every credential before writing, previews replacements, and
  refuses stale previews. Backup and restore are also available in Options → Vault.
- SSH host keys are verified during the handshake. Remote MCP tools share one
  approval/policy boundary; aliases resolve consistently, approvals are requested
  once, and config changes invalidate old pooled connections. Working directories
  with spaces or shell metacharacters are quoted.
- Desktop groups persist in user state rather than inside the signed application.
  Release metadata is regenerated after notarization/stapling; publishing waits
  for platform checks. Release candidates use npm `next` without changing stable
  Homebrew or MCP Registry entries.
- First-run welcome now has local SVG illustrations, reduced-motion support and
  keyboard-accessible dialogs. Add/import actions open their forms directly.
  Server protection and lost control-plane connections are visible. Sidebar,
  theme, server layout and collapsed groups survive a new local port.
- `mkdirSync` under an unwritable path could hang indefinitely on Linux, which
  cost this project's CI a six-hour job before anyone looked.
- **Quitting the desktop application could hang indefinitely** while an MCP
  engine was connected to it — which is the normal situation while an agent is
  using it. Shutdown waited on connections that never end by themselves; it now
  ends them, and an engine waiting on a decision is still answered `deny` first.
  Found by the release smoke test, which hung on quit in two launches out of
  four and now reports the time each stage takes.
- **Editing a server from the CLI menu always failed** with `Server '' not
  found`: the menu stored its choice in `selected_server` and the edit wizard
  read `SELECTED_SERVER`. Also in 3.8.5. Fixed by @TheRealKamisama (#83).

### Security

- hono 4.13.9 (through the MCP SDK), clearing GHSA-gqvv-2mrq-wpjv,
  GHSA-g6gw-c38x-mqfc and GHSA-crvj-82cr-hjcx. The stdio server never loads it;
  the desktop build ships it. `npm audit --omit=dev` is clean for the engine,
  the desktop application and the interface.

### Distribution

- **macOS** (Apple silicon, Intel): signed with a Developer ID and notarized.
- **Windows** (x64, arm64): **not code-signed in this preview**; Windows warns
  before running it. Signing is required before the stable release.
- **Linux** (x64): `.deb` and `.AppImage`, unsigned as Linux packages usually are.
- An installed preview updates itself: to the next preview, and to 4.0.0 when it
  ships. Previews are named `beta` for that reason — electron-updater only moves
  `alpha` and `beta` builds on to a stable release, and an `rc` would have left
  its testers on it indefinitely.

## [3.8.5] - 2026-08-28

### Security

Three reported advisories, all the same class of bug, all confirmed present in 3.8.4 and fixed here. The v3.6.7 fix (CVE-2026-77383) introduced `shellQuote()` but applied it to `src/database-manager.js` only; the parallel builders for backups and monitoring were never covered.

- **RCE through every `ssh_backup_*` builder** (GHSA-qwwm-vrm9-4mw8, high). `src/backup-manager.js` concatenated `database`, `dbUser`, `dbPassword`, `dbHost`, `backupDir`, `paths` and `exclude` into shell strings with no escaping — 0 uses of `shellQuote` across 9 builders. Arbitrary command execution as the SSH user on every managed server.
- **RCE through `ssh_db_dump` and the MongoDB backup path** (GHSA-796j-h5q5-jx6p, critical). The follow-up `stat` command interpolated `outputFile` raw, after the dump itself had been fixed — the earlier patch stopped one line short.
- **RCE bypassing readonly/restricted mode** (GHSA-m793-whw6-f537, critical). `ssh_service_status` and `ssh_tail` are read-only, so they stay enabled on servers the operator locked down — and neither quoted its arguments nor consulted the policy layer. `buildServiceStatusCommand` interpolated the service name unquoted six times; `ssh_tail` built `tail -n ${lines} "${file}" | grep "${grep}"` with double quotes only, so a `"` breakout ran. **This defeated the exact control those modes exist to provide**, and the README had just started advertising them.

Fixes: `shellQuote()` extracted to `src/shell-quote.js` and applied across `backup-manager.js` (54 call sites), `health-monitor.js` and the remaining inline commands in `index.js`; a `safeInteger()` helper for numeric arguments that still land in command strings; `buildProcessInfoCommand` now validates its PID like `buildKillProcessCommand` always did; and `ssh_tail` and `ssh_service_status` now call the policy layer.

Guarded by `npm run test:backupinjection`: **340 builder × argument × payload combinations** driven through a real `/bin/sh` with a canary file, asserting no payload ever executes. Verified by mutation — removing any single quote-call is caught.

**Upgrade if you use `ssh_backup_*`, `ssh_db_dump`, `ssh_service_status` or `ssh_tail`, and especially if you rely on `readonly` or `restricted` mode.**

## [3.8.4] - 2026-08-28

### Security

- **The logger no longer writes secrets in clear text** (CodeQL `js/clear-text-logging`, `src/logger.js`). Structured log data is now redacted inside the logger rather than at each call site: any key matching password / passphrase / secret / token / credential / private key / api key / auth becomes `[redacted]`, at any depth, in arrays, whatever the casing. This matters because the logger writes to **two** places outside our control — `~/.ssh-manager.log` and stderr, which the MCP host captures — so one forgotten call site handing over a whole server config would have persisted a production password. Cyclic objects are marked rather than followed, so a self-referencing config cannot hang a log call. Guarded by `npm run test:redaction`.

### Fixed

- **`examples/backup-workflow.js` did not parse at all**, and is now `examples/backup-workflow.md`. A cron expression (`*/6`) inside a `/* */` block closed the comment early. Repairing it exposed the deeper problem CodeQL then found (`js/call-to-non-callable`): the file called `createBackup(...)`, a function that does not exist anywhere — it was never a JavaScript API, but documentation of conversations with the agent, where the real operations are MCP tools (`ssh_backup_create`, …). Shipping it as executable `.js` in the npm tarball invited people to run something that could only throw. It is now Markdown, which is what it always was, with the illustrative nature stated at the top.
- **`scripts/validate.sh` now syntax-checks every tracked `.js` file** (49 instead of 2), which is how the above escaped for so long. The guard is itself verified by deliberately breaking a file.
- Two time-of-check/time-of-use races (CodeQL `js/file-system-race`): `ssh-key-manager.js` guarded `mkdirSync({recursive:true})` with an `existsSync` that was both redundant and racy, and `config-loader.js` checked for the Codex config before reading it instead of reading it and handling `ENOENT`.

### Changed

- **Every GitHub action is pinned to a commit SHA**, including `trufflesecurity/trufflehog`, which tracked the moving `main` branch inside a workflow that reads the whole repository. This closes 17 of the 22 findings OpenSSF Scorecard reported.
- **CodeQL analysis added** (`security-and-quality`), answering Scorecard's SAST finding. It paid for itself immediately: every fix in this entry came out of its first run.
- **Dependabot alerts and automated security fixes enabled** on the repository — they were switched off.
- The `Release` workflow is re-runnable: it skips publishing when the version is already on the registry instead of failing on a duplicate, and creates the GitHub release if the SBOM step finds none.

## [3.8.3] - 2026-08-28

### Changed

- **First release published from CI with build provenance and an attested SBOM.** 3.8.2 shipped the workflow but was still published by hand, so it carried no attestation — `npm audit signatures` found none for it, while the comparable competitor had both an npm publish attestation and SLSA provenance. This release closes that gap for real: anyone can now verify which commit and which workflow built the tarball.
- **`zod` 3 → 4** ([#65](https://github.com/bvisible/mcp-ssh-manager/pull/65)). Verified before merging rather than after: with zod 4 installed, all 37 tools still register over a real MCP stdio handshake, and the full suite, typecheck and lint stay green. `@modelcontextprotocol/sdk` accepts `^3.25 || ^4.0`, and knip already wanted `^4.1.11`.
- `actions/checkout` and `actions/setup-node` bumped to v7 ([#61](https://github.com/bvisible/mcp-ssh-manager/pull/61), [#62](https://github.com/bvisible/mcp-ssh-manager/pull/62)).

### Note

TypeScript 7 ([#64](https://github.com/bvisible/mcp-ssh-manager/issues/64)) and ESLint 10 ([#63](https://github.com/bvisible/mcp-ssh-manager/issues/63)) were declined, not deferred by accident: knip 5 pins `peer typescript ">=5.0.4 <7"`, and ESLint 9+ requires migrating off `.eslintrc` to flat config — tracked in [#66](https://github.com/bvisible/mcp-ssh-manager/issues/66).

## [3.8.2] - 2026-08-28

### Security

- **The sudo password no longer reaches the remote command line** ([#34](https://github.com/bvisible/mcp-ssh-manager/issues/34)). `ssh_execute_sudo` and the three privileged steps of `ssh_deploy` built `echo "<password>" | sudo -S <cmd>`, which published the password to the remote process list, `/proc/<pid>/cmdline` and any `auditd` trail for the lifetime of the `echo` — readable by every account on the host. The existing output masking never helped: it only redacted the copy sent back to the agent. The password now travels on the SSH exec channel's stdin (`sudo -S -k -p ''`), where no other process can observe it. `-k` is required: without it an already-authorised sudo skips the prompt, leaving the password in the pipe for the command itself to read as input. Guarded by `npm run test:sudostdin`, which also fails if the old pipeline reappears anywhere in `src/`.

### Added

- **`server.json`** — the manifest for the official [MCP Registry](https://registry.modelcontextprotocol.io), published as `io.github.bvisible/mcp-ssh-manager`, plus the `mcpName` field in `package.json` that proves package ownership. The registry is what feeds MCP clients today; the project was absent from it.
- **OpenSSF Scorecard workflow and badge** — a public grade of the repository's supply-chain posture. For a server that hands an agent a shell on production machines, that grade is part of the product.
- **`Release` workflow** publishing to npm with build provenance and attaching a CycloneDX SBOM to each GitHub release. Removes the hand-publish step that failed twice on 2026-08-28 (expired token, then a 2FA prompt), and lets anyone verify the tarball's origin with `npm audit signatures`.
- **README section "Giving an agent SSH access, safely"** documenting the per-server `unrestricted` / `readonly` / `restricted` modes, which existed since v3.5.0 but were never surfaced where readers land.

### Fixed

- `SSHManager.execCommand` accepts an `stdin` option, written to the exec channel and then closed. Commands that pass no stdin are untouched, so interactive remote processes keep working.

## [3.8.1] - 2026-08-28

### Added

- **`package-lock.json` is now committed** (contributed by @cudatuda in #60) — installs are reproducible, `npm ci` works, and the transitive tree is auditable. npm excludes lockfiles from published tarballs, so consumers of the package are unaffected.
- **`npm run test:lockfile`** (`tests/test-lockfile.js`, wired into `npm test`) — guards the lockfile against the ways it rots: version drift between `package.json` and the lockfile's two version fields, dependency ranges out of sync, a locked version outside its declared range, packages resolved from anywhere but registry.npmjs.org, missing integrity hashes, `file:`/`git+`/`link:` entries, unreviewed install scripts, and runtime dependencies requiring a newer Node than `engines.node` advertises.
- **Node 22.x added to the CI test matrix** — `engines` claims `>=18` and 22 is the active LTS.
- **`.github/dependabot.yml`** — a pinned tree stops receiving upstream fixes on its own, so monthly grouped dependency updates (capped at 3 open PRs) act as the counterweight. GitHub Actions versions are tracked too.
- **Advisory `npm audit --omit=dev --audit-level=high` step** in the `Code Quality` workflow. Not a required check: a CVE published against a transitive dependency should be visible without blocking unrelated merges.

### Changed

- **CI installs with `npm ci` instead of `npm install`** in both workflows. `npm ci` reproduces the locked tree exactly and aborts if `package.json` and the lockfile have drifted.
- **ESLint and the JSDoc typecheck are now blocking**, and moved into the `lint` job — one of the three required status checks on `main`. They previously lived in the advisory `Code Quality` workflow, where ESLint additionally ran with `continue-on-error: true`, so neither gate could ever fail a pull request.
- **Node module caching now works.** `Code Quality` keyed its cache on `hashFiles('**/package-lock.json')` while the lockfile was gitignored, so every run shared one degenerate key. Replaced by `actions/setup-node@v4`'s built-in `cache: 'npm'`.
- GitHub Actions bumped from `actions/checkout@v3` / `actions/setup-node@v3` / `actions/cache@v3` to v4.

### Removed

- **`npm install --save-dev eslint prettier` from the `Code Quality` workflow** — it re-resolved both packages to their latest majors on every run (ESLint 9 over the pinned `^8.56.0`) and rewrote `package.json` in the CI workspace, defeating the pinning it ran next to.
- Redundant CI steps re-running `test-profiles.js`, `test-command-aliases.js` and `test-hooks.js` individually after `npm test` had already run them.

### Fixed

- `mcp-ssh-manager-setup.md`: the two `.gitignore` templates no longer tell readers to ignore `package-lock.json`.

## [3.8.0] - 2026-08-14

### Security

- **`@modelcontextprotocol/sdk` floor raised to `^1.30.0`** — the declared range (`^1.17.2`) still allowed versions carrying three published advisories, one of them high: cross-client data leak through shared server/transport instance reuse, DNS rebinding protection off by default, and a ReDoS. It also dragged in vulnerable transitive express packages (`body-parser`, `path-to-regexp`, `qs`, `ajv`). `npm audit --omit=dev` now reports **0 vulnerabilities**. Behaviour verified against the real MCP stdio protocol: identical to 1.17.5 (37 tools registered, same negotiation, clean shutdown).

### Added

- **Optional `group` field on server config** ([#56](https://github.com/bvisible/mcp-ssh-manager/pull/56) — contributed by [@ice616](https://github.com/ice616), requested in [#55](https://github.com/bvisible/mcp-ssh-manager/issues/55))
  - A free-form label (`SSH_SERVER_<NAME>_GROUP` in `.env`, `group = "..."` in TOML) carried on the server entry itself, so a server's group membership can be read straight off its config when exporting to — or importing from — another tool, with no second file to ship. It round-trips through `exportToToml`/`exportToEnv` and is returned by `ssh_list_servers`.
  - **The label is not just descriptive: it makes the group usable.** `ssh_execute_group` and `ssh_group_manage list` now resolve members from the `group` field as well, so tagging servers is enough to run a command across them — `.server-groups.json` is no longer required to have a working group.
  - Membership is the **union** of both sources: the explicit list stored by `ssh_group_manage` (which keeps carrying strategy, delay and stop-on-error) plus every server tagged with that name. Group names are case-insensitive. Config-derived members are resolved at read time and never written to `.server-groups.json`, so they cannot go stale.
  - A group that exists only through the config is read-only for `ssh_group_manage`; attempting to edit it now returns an error pointing at the server config instead of a bare "not found".
  - The `ssh-manager` add-server wizard asks for an optional group.
- Tests: new `tests/test-server-groups.js` (14 checks) covers config-derived groups, the union with stored groups, case-insensitivity, read-only enforcement, persistence isolation, the dynamic-group reload regression and group execution; `tests/test-config-field-names.js` gains `group` coverage across the `.env` loader, the TOML loader, the forbidden-field guard and the export round-trip.
- **Static type-checking over the existing JavaScript** (`npm run typecheck`) — a `tsconfig.json` in `checkJs`/`noEmit` mode runs TypeScript as a linter over JSDoc annotations. **Nothing is compiled and nothing changes for users**: the package still ships plain JS straight from `src/`, with no build step and no `dist/`. Added as a hard gate in the Code Quality workflow.
  - A `ServerConfig` typedef in `src/config-loader.js` documents the resolved server shape and makes its camelCase contract enforceable: reading `serverConfig.default_dir` — the exact issue #49 regression — is now a type error (*"Property 'default_dir' does not exist on type 'ServerConfig'. Did you mean 'defaultDir'?"*) instead of a silent `undefined`. `tests/test-config-field-names.js` keeps guarding the same contract at runtime.

### Fixed

- **A tunnel on an already-used local port crashed the entire MCP server** — `net.Server#listen` never passes an error to its callback (a failed bind is emitted as an `'error'` event), yet `ssh_tunnel_create` used `listen(port, host, (err) => ...)` and registered no `'error'` listener. On `EADDRINUSE` — the everyday tunnel failure — Node rethrew the unhandled event and killed the process, taking every pooled SSH connection and session with it, while the awaited promise never settled. Binding now rejects properly and the tool returns an error. Guarded by `tests/test-tunnel-listen.js`.
- **`ssh_sync` always passed an explicit `-p 22` to rsync** — the guard read `serverConfig.port !== '22'`, comparing a number against a string, so it never matched. Harmless in effect, but the intent (omit the flag on the default port) never applied. Found by the new typecheck, along with a matching `parseInt(serverConfig.port || '22')` in `ssh_known_hosts` that only worked because `parseInt` stringifies its argument first.
- **`ssh_sync` treated native Windows local paths as remote rsync specifications** — a path such as `C:\project` was passed unchanged to MSYS2 rsync, which parsed `C:` as a remote host and attempted an SSH connection to `c`. Windows drive-letter, rooted, UNC, and extended-length paths are now resolved and converted only for the spawned rsync argument while Node keeps the native path for local filesystem checks and logging; relative paths keep their existing semantics with normalized separators. Trailing separators retain rsync's directory-content semantics. A path already written in MSYS2 form (`/c/project`, `//server/share`) — the shape Windows users adopted to work around this very bug — is passed through untouched instead of being mounted twice into `/c/c/project`. Guarded by `tests/test-rsync-path.js` (24 checks: conversion table, pass-through, invariants over every input, platform isolation, failure modes, and a static guard on the `ssh_sync` wiring) plus a real MSYS2 rsync dry run.
- **The MCP server announced itself as version `1.2.0`** — the `serverInfo` version sent to Claude Code / Codex was a hardcoded literal the release process never bumped, so it had drifted far behind the real package version (3.7.0). It is now derived from `package.json`, the same treatment the CLI banner got in 3.7.0. This matters more under the MCP `2026-07-28` spec, where servers identify themselves in the `_meta` of every result.
- **`exportToEnv` no longer truncates a `group` containing `#`** — the value is now quoted like `DESCRIPTION`, so a label such as `prod #eu west` survives an export/re-import instead of coming back as `prod`.
- **The dynamic `all` group now sees TOML-defined servers** — it enumerated `process.env` only, so `ssh_execute_group all` silently skipped every server declared in a TOML config. The group layer now reads the configuration actually loaded by `ConfigLoader`.
- **The `all` group no longer disappears after the first group edit** — dynamic groups are deliberately never persisted, so every `.server-groups.json` written by `ssh_group_manage` lacked `all`, and the next start loaded that file as the complete set: `ssh_execute_group all` then failed with `Group 'all' not found`. Dynamic groups are now re-injected when the file is read.

### Changed

- **Dropped the `uuid` dependency** in favour of Node's built-in `crypto.randomUUID()` — available since Node 14.17, and this package already requires Node >= 18. Removes one runtime dependency and the last remaining advisory. Session and tunnel ID formats are unchanged.

## [3.7.0] - 2026-07-13

### Added

- **Per-server SSH agent forwarding (`ForwardAgent`)** ([#53](https://github.com/bvisible/mcp-ssh-manager/pull/53) — requested by [@raphaelbahat](https://github.com/raphaelbahat) in [#52](https://github.com/bvisible/mcp-ssh-manager/issues/52))
  - New opt-in option, `SSH_SERVER_<NAME>_FORWARD_AGENT=true` (`.env`) or `forward_agent = true` (TOML), enabling the equivalent of OpenSSH's `ForwardAgent yes` on a per-server basis. Processes on the remote host can then authenticate to other SSH hosts using the keys held in the operator's local `ssh-agent` (e.g. `git` over SSH), without copying any private key to the server.
  - Requires a running local agent (`SSH_AUTH_SOCK`); the flag is ignored when no agent is present. `ForwardAgent` is set only alongside a valid agent, since `ssh2` throws otherwise. Because `ssh2`'s connection-level `agentForward` forwards on every exec/shell channel, no per-command change is needed.
  - A `parseBool()` helper coerces the `.env` string value so `FORWARD_AGENT=false` is not treated as truthy; only `true`/`1`/`yes`/`on` enable it.
  - **Defaults to `false`.** Documented in the README (*SSH Agent Forwarding*) and CLAUDE.md with the standard security warning (a root user on the remote host can use the forwarded agent for the life of the connection).
- Tests: `tests/test-agent-forward.js` verifies the `connect()` wiring across the on/off/absent/no-agent states; `tests/test-config-field-names.js` gains `forwardAgent` coverage including `.env` boolean coercion and a TOML export round-trip.

## [3.6.7] - 2026-07-11

### Security

- **Command injection in the database command builders** ([#51](https://github.com/bvisible/mcp-ssh-manager/pull/51) — responsibly disclosed by **Ugur Ozer, Aeon AI Risk Management** (http://airiskmanagement.ca), see [#48](https://github.com/bvisible/mcp-ssh-manager/issues/48))
  - Every `ssh_db_*` tool argument — `database`, `table`, `collection`, output/input file paths, and the `user` / `host` / `port` / `password` connection fields — arrives from tool-call parameters and was interpolated straight into a **shell-evaluated** command string in `src/database-manager.js`. A crafted value (`$(…)`, backticks, `; cmd`, `| cmd`, `&& cmd`, bare `> file`) executed arbitrary commands on the configured SSH target, under the account the MCP server uses.
  - The strongest path is **`ssh_db_list`**: it is classified read-only, so it stayed **allowed in the `readonly` and `restricted`** per-server security modes while still reaching an injectable builder — bypassing the boundary those modes promise.
  - The v3.6.5 heredoc fix (#44) only hardened `ssh_db_query`'s query **text**; the `list` / `dump` / `import` / `restore` builders and the query builders' **connection flags** were untouched.
  - **Fix:** a centralized `shellQuote()` (single-quote wrap + `'\''` escaping) now wraps **every** interpolated caller value across all 15 builders. The MySQL list-tables `database` became a shell-quoted positional argument instead of an interpolated `USE <db>` SQL clause, closing the SQL path too. Shell-quoting is transparent for legitimate values.

### Added

- Security regression test `tests/test-database-injection.js` (`npm run test:dbinjection`, part of `npm test`): drives every builder × every caller-controlled parameter × an injection-payload battery (648 combinations) through a real `/bin/sh` with fake DB client binaries and asserts no payload ever executes; unit-tests `shellQuote()`; verifies benign values stay correctly quoted.
- `SECURITY.md` documenting the private vulnerability disclosure process (GitHub private vulnerability reporting + security email; resolves [#48](https://github.com/bvisible/mcp-ssh-manager/issues/48)).

## [3.6.6] - 2026-07-11

### Fixed

- **Handlers read stale snake_case config fields that `ConfigLoader` no longer produces** ([#49](https://github.com/bvisible/mcp-ssh-manager/issues/49) — thanks [@egoan82](https://github.com/egoan82) for the excellent root-cause report; fixed in [#50](https://github.com/bvisible/mcp-ssh-manager/pull/50))
  - Since the v3.0.0 ConfigLoader refactor, resolved server configs expose **camelCase** fields (`sudoPassword`, `defaultDir`, `keyPath`), but several handlers still read the pre-3.0 snake_case/lowercase names — always `undefined`, so their fallback branches silently never ran:
    - `ssh_execute_sudo` ignored the configured `SUDO_PASSWORD` → `sudo: a terminal is required to authenticate` on hosts without a TTY on the exec channel
    - `ssh_execute` / `ssh_group_execute` / `ssh_execute_sudo` ignored `DEFAULT_DIR` — commands silently ran in `$HOME`
    - `ssh_list_servers` always reported an empty `defaultDir`
    - `ssh_sync` never passed the configured SSH key to rsync (`-i` / `BatchMode=yes`), falling back to whatever default key the agent offered
  - No configuration change required: `.env`/TOML source keys (`SUDO_PASSWORD`, `default_dir`, `key_path`, …) are unchanged — existing configs simply start working again.

### Added

- Regression test `tests/test-config-field-names.js` (`npm run test:fieldnames`, part of `npm test`): locks the ConfigLoader's output field names from both `.env` and TOML sources, and statically forbids stale `.sudo_password` / `.default_dir` / `.keypath` access in `src/`.

## [3.6.5] - 2026-06-30

### Security

- **`ssh_db_query` could execute arbitrary shell commands on the remote host** ([#44](https://github.com/bvisible/mcp-ssh-manager/pull/44) — thanks [@technophile77](https://github.com/technophile77))
  - The query builders interpolated the raw query into a **double-quoted** shell string (`mysql -e "${query}"`, `psql -c "${query}"`, `mongo --eval "${query}"`), so the remote shell evaluated backticks `` `…` `` and `$(…)`/`$VAR` **before** the database engine ever saw the query. The "SELECT-only" tool could therefore run shell commands on the target server (e.g. `` SELECT `id` `` / `SELECT '$(id)'`).
  - The query is now delivered to `mysql`/`psql`/`mongo` on **stdin via a single-quoted heredoc** (`<<'__MCP_SQL_EOF__'`), so the remote shell never parses it — only the database engine interprets the SQL/JS. A shared `buildHeredoc()` helper keeps the existing `awk` JSON-wrapper pipe on the heredoc opening line (MySQL JSON output is byte-for-byte unchanged) and defensively rejects a delimiter collision. `isSafeQuery()` is intentionally left as-is, since the heredoc — not keyword filtering — closes the injection path.

### Fixed

- **`ssh_db_query` (MySQL) silently corrupted backtick-quoted identifiers** ([#44](https://github.com/bvisible/mcp-ssh-manager/pull/44) — thanks [@technophile77](https://github.com/technophile77))
  - The same shell-evaluation bug meant any query using backtick identifiers — hyphenated database names, cross-database joins, reserved-word columns — was rewritten by the shell and returned empty/incorrect results **with no error**. The stdin heredoc fix above restores these queries verbatim.
- **`ssh_db_query` reported `row_count` off by one** ([#45](https://github.com/bvisible/mcp-ssh-manager/pull/45) — thanks [@technophile77](https://github.com/technophile77))
  - The handler reported `output.split('\n').length`, which counted cosmetic lines (the leading `[` of the MySQL JSON wrapper, psql header/separator lines) rather than result rows: 1 row → `2`, 13 rows → `14`, 0 rows → `2`. A new `countQueryRows()` derives the count from each engine's actual output structure — MySQL JSON `{"row":N,…}` entries, MySQL `--batch` lines, psql's authoritative `(N rows)` footer (with a header/separator fallback), and MongoDB `printjson` documents — so empty output is `0` and the count tracks real rows.

### Tests

- **New `tests/test-database-query-quoting.js`** (`test:dbquoting`) — verifies the SQL/JS query text is carried verbatim on stdin for all three builders (never via `-e "`/`-c "`/`--eval "`), that the `awk` pipe stays on the heredoc opening line with the terminator alone, that `buildHeredoc` rejects a delimiter collision, and a stochastic round-trip of 500 random shell-metacharacter queries.
- **New `tests/test-database-row-count.js`** (`test:dbrowcount`) — covers the exact issue cases (MySQL 0/1/13 rows), a look-alike `{"row":` value inside a cell, MySQL text format, psql `(N rows)`/`(1 row)`/`(0 rows)` footers and the no-footer fallback, MongoDB single/multi-document counting, and empty/whitespace → `0`.

## [3.6.4] - 2026-06-18

### Changed

- **Internal dead-code cleanup — no behavioral change.** Removed 27 unused exports and 2 duplicate exports across the codebase (−343 lines): fully-unused helper functions deleted, internally-used symbols un-exported, and redundant `export default`s removed. The public surface (the MCP server + CLI) is unchanged — command builders and parsers are byte-identical before/after (verified by a differential test of `main` vs the change), and all 37 tools were exercised end-to-end against a live SSH server (Ubuntu + MariaDB) with no regression.

### Tooling

- **Dead-code quality gate.** Added a calibrated `knip.json` and a **blocking** `knip` step to the `quality` CI workflow, so unused exports/files/dependencies now fail the build and can't creep back in. `eslint src/` is clean (0 errors, 0 warnings).

## [3.6.3] - 2026-06-18

### Fixed

- **`ssh_sync` falsely reported "No files needed to be transferred" even when files were synced** ([#42](https://github.com/bvisible/mcp-ssh-manager/pull/42) — thanks [@MakksSh](https://github.com/MakksSh))
  - Two bugs in the rsync `--stats` scraper kept `filesTransferred` at `0`: `--stats` was only passed when `verbose` was enabled (so rsync produced no statistics lines at all), and the count regex only matched rsync 2.x wording (`Number of files transferred`) while rsync 3.x — standard on modern distros — emits `Number of regular files transferred`. Agents would mistrust the result, run redundant checks, or retry the sync.
  - `--stats` is now always passed, and the count regex matches both rsync 2.x and 3.x.
- **`totalSize` stayed `0` on macOS, and locale-formatted numbers were mis-parsed** (follow-up hardening)
  - openrsync (the default `/usr/bin/rsync` on recent macOS) suffixes byte counts with `B`, not `bytes`, so the size regex never matched. Both suffixes are now accepted — openrsync keeps raw byte counts even for large files (verified at 5 MB), so no `K/M/G` handling is needed.
  - Numbers grouped with locale-specific separators (`,` or `.` for thousands, the opposite char for the decimal) are now parsed correctly for the file count, transferred size, and speed, instead of only stripping commas.
  - The `--stats` parsing was extracted into `src/rsync-stats.js` so it is unit-testable without booting the MCP server.

### Tests

- **New `tests/test-sync-stats.js`** (wired into `npm test` as `test:sync`) — 46 assertions covering openrsync output captured from a live macOS run, GNU rsync 3.x/2.x, US/EU locale number formats, the zero-files case, and a missing `--stats` block.

## [3.6.2] - 2026-06-09

### Changed

- **All 37 tool descriptions rewritten for clarity and agent reliability.** Every MCP tool now documents its real behavior — side effects, destructive vs read-only nature, idempotency, sudo/auth requirements, security-mode gating, and parameter semantics (mutually-exclusive params, defaults, edge cases) — instead of a 4-to-10-word summary. Average description length went from ~6 words to ~70, with no weak outliers (shortest is now 55 words).
  - Improves real tool-calling: agents now know the consequences before invoking a tool — e.g. that `ssh_db_import` and `ssh_backup_restore` are destructive (DROP/overwrite), that `ssh_db_query` is strictly SELECT-only, that `ssh_upload`/`ssh_sync`/`ssh_deploy` are blocked on `readonly` servers, and which parameters are mutually exclusive.
  - Also raises the Glama "Tool Definition Quality" score (previously C — average 3.1/5, lowest 2.1/5).
  - **No behavioral change**: only `description` strings were edited; all logic, parameters, and tool names are unchanged. All test suites pass unmodified.

## [3.6.1] - 2026-06-09

### Fixed

- **Module-level monitor/cleanup intervals pinned the Node event loop** (follow-up to [#41](https://github.com/bvisible/mcp-ssh-manager/pull/41))
  - `tunnel-manager.js` (`monitorTunnels`, every 30 s) and `session-manager.js` (inactive-session cleanup, every 5 min) registered module-level `setInterval` timers that were never `unref()`'d, so importing either module kept the event loop alive on its own.
  - Both are now `unref()`'d, matching the keepalive and cleanup timers fixed in #41. The forced-exit added in #41 already made these harmless for the orphan-process bug; this restores proper teardown hygiene so process lifetime tracks the stdio transport, not a background timer.
  - Verified: before, importing either module never exits on its own; after, both exit naturally. Full `npm test` (including `test:lifecycle`) stays green.

## [3.6.0] - 2026-06-09

### Added

- **Live configuration hot reload** ([#40](https://github.com/bvisible/mcp-ssh-manager/pull/40) — thanks [@EnjoySR](https://github.com/EnjoySR))
  - The MCP server now reloads its server configuration when the `.env` or TOML file changes on disk, so tools like `ssh_list_servers` see newly added or edited servers **without restarting the MCP process**.
  - A new `ServerConfigManager` tracks a lightweight signature (path + `mtime` + size) of both config files and reloads **lazily** — only when that signature changes, on the next config access. No file watcher, no polling thread, no background timer.
  - **Fail-safe:** if a reload throws (e.g. a malformed file caught mid-edit), the last known-good configuration is kept in memory and the error is logged — the server never ends up with an empty or broken config.
  - `.env` parsing no longer permanently mutates `process.env` (`dotenv` is now read with `processEnv: {}`), and real process environment variables keep the **highest priority** over file values, matching the documented loading order.

### Fixed

- **stdio server orphaned on session teardown — one leaked node process per session** ([#41](https://github.com/bvisible/mcp-ssh-manager/pull/41) — thanks [@LegendaryGatz](https://github.com/LegendaryGatz))
  - A stdio MCP server is torn down by its host closing **stdin (EOF)** and/or sending **SIGTERM** — not `SIGINT`, which only arrives on an interactive Ctrl-C. The only shutdown handler was `SIGINT`, so on normal teardown the process was never signalled, got reparented to init, and leaked (~83 MB plus live keepalive timers each, accumulating one process per session).
  - Shutdown is now an **idempotent** `shutdown(reason)` registered on `SIGINT`, `SIGTERM`, `SIGHUP` and stdin `'end'`/`'close'`. The per-connection keepalive interval and the 10-minute cleanup interval are `unref()`'d so process lifetime tracks the transport, not a timer. `ssh.dispose()` is wrapped in try/catch so one bad connection can't block the rest, and a short `unref`'d timer forces exit so teardown can never hang if the host has already stopped reading.
  - Measured: exits cleanly **~10 ms** after stdin EOF, versus staying alive indefinitely before.

### Tests

- **New `tests/test-lifecycle.js`** (wired into `npm test` as `test:lifecycle`) — black-box teardown coverage asserting a clean exit on stdin EOF, SIGTERM, SIGINT and overlapping signals. Regression guard for the orphan-process bug.
- **`tests/test-server-config-manager.js` extended to 9 checks** — laziness (no reload while files are unchanged, exactly one reload after a change), reload-failure-keeps-last-valid-config plus recovery, and deleted-file robustness, in addition to the original TOML/`.env` hot-reload paths.

### Backward compatibility

- **Zero impact on existing setups.** Hot reload is transparent — if your config files don't change, behavior is identical to v3.5.x. No new config field, no new prompt, no new file is ever created.
- The lifecycle fix is pure teardown hygiene: no change to any tool's behavior or output.
- All pre-existing test suites pass unmodified.

## [3.5.1] - 2026-05-26

### Fixed

- **Healthy Windows/OpenSSH sessions wrongly reported as `Dead`** ([#39](https://github.com/bvisible/mcp-ssh-manager/pull/39) — thanks @username77)
  - `ssh_connection_status` ran `echo "ping"` and compared the output with a strict `=== 'ping'`. On `cmd.exe` the surrounding quotes are echoed literally (output `"ping"`), so the check failed and a live pooled connection was torn down and rebuilt for nothing.
  - The probe now runs `echo ping` (no quotes), which emits a bare `ping` consistently across bash, `cmd.exe` and PowerShell — fixing the root cause rather than only the symptom.
  - Output parsing moved to a new exported helper `isPingAlive(stdout)` that normalizes CRLF, stray quotes/backslashes and case before matching, and is null/undefined-safe. `includes('ping')` (rather than strict equality) is intentional: a liveness probe should err toward "alive" — a false positive just lets the next real command reconnect, whereas a false negative needlessly drops a healthy connection.
  - **New test suite** `tests/test-ssh-ping.js` (wired into `npm test` as `test:ping`) covering the quoted/escaped/CRLF/case variants and the null/undefined paths. Validated against a real Windows/OpenSSH host.

## [3.5.0] - 2026-05-18

### Added

- **Per-server security modes** — opt-in second authorization layer that filters tool invocations and commands *inside* the MCP server, complementing the existing client-side `autoApprove` mechanism. Useful when sharing the MCP with a third-party agent, a CI bot, or any context where you can't fully trust the client. See [docs/SECURITY_MODES.md](docs/SECURITY_MODES.md).
  - New per-server fields (env: `SSH_SERVER_<N>_MODE`, `SSH_SERVER_<N>_ALLOW_PATTERNS`, `SSH_SERVER_<N>_DENY_PATTERNS`, `SSH_SERVER_<N>_AUDIT_LOG` — TOML: `mode`, `allow_patterns`, `deny_patterns`, `audit_log`).
  - Three modes: `unrestricted` (default — identical to v3.4.x), `readonly` (blocks mutating tools + built-in destructive command denylist), `restricted` (require regex allowlist + optional denylist, DENY wins over ALLOW).
  - Gated tools: `ssh_execute`, `ssh_execute_sudo`, `ssh_execute_group`, `ssh_session_send` (command-aware), `ssh_upload`, `ssh_sync`, `ssh_deploy`, `ssh_backup_create`, `ssh_backup_restore`, `ssh_backup_schedule`, `ssh_db_import`, `ssh_db_dump` (tool-level), plus action-gated `ssh_key_manage` (accept/remove), `ssh_alert_setup` (set), `ssh_process_manager` (kill).
  - Command aliases (`ssh_command_alias`) are expanded **before** policy evaluation, so the denylist can't be bypassed via an alias.
- **Audit log** — opt-in JSONL trail per server (set `SSH_SERVER_<N>_AUDIT_LOG` to a file path). Records `ts`, `server`, `tool`, sanitized `args`, `allowed`, `reason` (on denial), `exitCode`/`success`/`error` (on execution). Credentials (`password`, `passphrase`, `sudoPassword`, `token`, `secret`, `apikey`) are redacted to `***` even if a tool passes them through args. No log rotation built-in — use `logrotate`.
- **Interactive wizard prompts** (`ssh-manager server add`) for the three new fields, each with default = skip. Pressing Enter on all three produces an `.env` block identical to v3.4.x output.
- **New test suite** `tests/test-policy.js` — 26 tests covering the three modes, DENY > ALLOW precedence, invalid regex handling, secret redaction, fail-closed for unknown modes, backward-compat fast path.

### Backward compatibility

- **Zero impact on existing configs.** A v3.4.x `.env` or TOML file loads identically — no `MODE` field means `unrestricted`, and `evaluatePolicy()` early-returns `{ allowed: true }` without compiling a single regex.
- No new field is mandatory.
- The audit log file is never created unless `AUDIT_LOG` is explicitly set.
- `autoApprove` on the Claude Code side keeps working unchanged — the policy intercepts after the client approves, before the SSH command runs, so the client never sees a new prompt.
- All pre-existing tests (`test-profiles`, `test-command-aliases`, `test-hooks`, `test-tool-registry` — 13 tests) pass without modification.

## [3.4.1] - 2026-05-16

### Fixed

- **SSH handshake failing against OpenSSH 9.x servers (Debian 12 / Ubuntu 24.04)** ([#32](https://github.com/bvisible/mcp-ssh-manager/pull/32) — thanks @YoungHong1992)
  - The hardcoded algorithm list in `src/ssh-manager.js` was missing modern algorithms required by OpenSSH 9.x. The `ssh2` lib would fail the key-exchange phase against stock Debian 12 / Ubuntu 24.04 servers because no common KEX algorithm could be negotiated.
  - **KEX** — added `curve25519-sha256`, `curve25519-sha256@libssh.org`, `diffie-hellman-group15-sha512`, `diffie-hellman-group16-sha512`. `curve25519-sha256` is now OpenSSH's preferred default since 6.5.
  - **Server host key** — added `rsa-sha2-512` and `rsa-sha2-256` (RFC 8332). OpenSSH 8.2+ deprecates the SHA-1-based `ssh-rsa` signature algorithm in the default offer; without SHA-2 variants, RSA host keys could no longer be verified.
  - **Cipher** — added `aes128-gcm@openssh.com` and `aes256-gcm@openssh.com` at the head of the list (preferred GCM variants on modern OpenSSH; the plain `aes*-gcm` names were already present but are not what OpenSSH advertises).
  - **HMAC** — added `hmac-sha2-256-etm@openssh.com`, `hmac-sha2-512-etm@openssh.com`, `hmac-sha1-etm@openssh.com`. Encrypt-then-MAC is both faster and cryptographically stronger than encrypt-and-MAC; OpenSSH prefers ETM variants when both peers support them.
  - **Fully backward-compatible** — every legacy algorithm previously in the list (`diffie-hellman-group14-sha1`, `ssh-rsa`, CBC ciphers, plain `hmac-sha*`) is preserved at lower preference. Connections to older servers (CentOS 7, Debian 10, AIX, network gear with legacy SSH stacks) continue to work unchanged.

## [3.4.0] - 2026-05-07

### Added

- **Full Windows OpenSSH command execution** ([#31](https://github.com/bvisible/mcp-ssh-manager/pull/31) — thanks @WenKingSu)
  - When a server is configured with `platform = "windows"`, commands are now wrapped as `powershell -NoProfile -OutputFormat Text -EncodedCommand <utf16le-base64>`. This is the same approach used by Ansible, Chef, and Puppet for Windows remote execution. It sidesteps every `cmd.exe` quoting and OEM code page issue (CP950, CP932, CP1252…) that was causing mojibake on non-ASCII output.
  - Prepends `$ProgressPreference='SilentlyContinue'` (suppresses CLIXML progress sentinels in stderr) and `[Console]::OutputEncoding=UTF8` (forces clean UTF-8 stdout).
  - Working-directory prefix uses `Set-Location '${escapedDir}'; ${cmd}` (PowerShell-native, with `'` → `''` escaping) instead of `cd ${dir} && ${cmd}` which is invalid in `cmd.exe`. Applied consistently across `ssh_execute`, `ssh_execute_group`, and `ssh_execute_sudo`.
  - Strictly gated behind `platform === 'windows'` — Linux/macOS targets are completely unaffected.

### Fixed

- **`ssh_session_start` timing out on real-world shells** ([#20](https://github.com/bvisible/mcp-ssh-manager/issues/20), [#30](https://github.com/bvisible/mcp-ssh-manager/pull/30) — thanks @MakksSh)
  - The previous shell-prompt detection used a fragile regex (`/[$#>]\s*$/`) that broke on custom prompts, ANSI color codes, multiline prompts, slow shells, `.bashrc`/profile script noise, and any non-standard prompt symbol. Sessions would frequently fail to initialize with `Timeout waiting for shell prompt`.
  - Replaced with a marker-based protocol: the PTY is requested with `ECHO: 0`, a unique UUID v4 readiness marker is sent on session start, and every executed command is wrapped with `set +e; <cmd>; __mcp_status=$?; printf '\n<marker>:%s\n' "$__mcp_status"`. The completion marker carries the **real exit code** captured from `$?` instead of the previous `!output.includes('command not found')` heuristic.
  - A shell prompt is presentation, not a protocol boundary. Marker-based sync is shell-agnostic, deterministic, and requires zero per-server configuration.
  - Bonus: sessions now report accurate `success`/`exitCode` for downstream consumers.

## [3.3.0] - 2026-05-02

### Added

- **ProxyCommand support** for SOCKS5 and custom proxy connections ([#24](https://github.com/bvisible/mcp-ssh-manager/pull/24))
  - New `SSH_SERVER_<NAME>_PROXYCOMMAND` env var (and `proxy_command` in TOML) to specify a custom command (e.g. `ncat --proxy 127.0.0.1:1080 --proxy-type socks5 %h %p`, `ssh -W %h:%p bastion`).
  - Useful for reaching servers behind SOCKS5 proxies, custom jump hosts, or any scenario the existing `ProxyJump` doesn't cover.

### Fixed

- **`ssh_execute` timeout silently capped at 30 s** when the requested timeout was below 300 000 ms ([#28](https://github.com/bvisible/mcp-ssh-manager/issues/28), [#29](https://github.com/bvisible/mcp-ssh-manager/pull/29) — thanks @LukasOrcik for the precise root-cause analysis and @MakksSh for the patch)
  - In `execCommandWithTimeout`, the wrapped `timeout NNN sh -c …` path forwarded `otherOptions` to `ssh.execCommand` without a `timeout` key, so the underlying `SSHManager.execCommand` fell back to its hardcoded 30 000 ms default. The local stream was aborted at 30 s while the remote `timeout` wrapper was still running.
  - Now passes `timeout: timeoutMs + 5000` so the inner timer always exceeds the requested timeout. The +5000 grace lets the remote `timeout` binary return exit code 124/143 first, surfacing the nicer `Command timeout after Nms` message instead of a stream abort.

- **Windows global install fails with `/bin/bash` shim error** ([#22](https://github.com/bvisible/mcp-ssh-manager/issues/22), [#23](https://github.com/bvisible/mcp-ssh-manager/pull/23) — confirmed by @Eleef on Win11 / PS7)
  - npm's PowerShell shim refused to launch the legacy bash entry point because Windows has no `/bin/bash.exe`.
  - New cross-platform `cli/ssh-manager.js` Node wrapper is now the `bin.ssh-manager` entry point. On Windows it probes Git Bash → WSL → `bash` on PATH (with proper `C:\…` → `/c/…` and `/mnt/c/…` path conversion); on Unix it just `spawnSync`s `bash`.

- **`server add` blocked at startup by missing `rsync`** ([#22](https://github.com/bvisible/mcp-ssh-manager/issues/22) follow-up, [#26](https://github.com/bvisible/mcp-ssh-manager/pull/26))
  - `rsync` was in the **required** dependency list, but it's only used by `ssh-manager sync`. Git for Windows doesn't ship `rsync`, so the CLI was unusable on a stock Windows install for users who never call `sync`.
  - `rsync` is now optional. `cmd_sync` checks lazily and emits an actionable error with install hints for macOS / Debian / Windows (MSYS2 + WSL).

- **`server add` accepted hyphens in server names, producing entries invisible to MCP clients** ([#25](https://github.com/bvisible/mcp-ssh-manager/issues/25), [#27](https://github.com/bvisible/mcp-ssh-manager/pull/27) — thanks @alexeibugrov)
  - The Bash CLI used a loose regex when reading `.env` and accepted `web-server`, but POSIX env-var names disallow hyphens. The MCP Node loader uses a strict `/^SSH_SERVER_([A-Z0-9_]+)_HOST$/` and silently dropped the entry, so Claude Code reported zero servers while the CLI listed them.
  - `validate_server_name` now rejects `-` (and any other non-`[A-Za-z0-9_]`) at the prompt, with a copy-paste suggestion (`web-server` → `Try 'web_server' instead`).
  - `server list` detects pre-existing invalid entries, marks each affected row with `⚠ invalid`, and prints a warning block telling the user how to migrate.
  - Prompt examples updated from `web-server` to `web_server` in both `server add` and the interactive wizard.

## [3.1.2] - 2026-02-09

### Fixed

- **Windows compatibility**: Replace `process.env.HOME` with `os.homedir()` for cross-platform support ([#8](https://github.com/bvisible/mcp-ssh-manager/issues/8))
  - `process.env.HOME` is undefined on Windows, causing crash at startup
  - Fixed in `src/ssh-key-manager.js`, `src/index.js`, `src/ssh-manager.js`

## [3.1.1] - 2025-11-15

### 🔧 Stability & Performance Release

This release fixes critical issues causing Claude Code to crash or freeze during MCP tool execution, particularly with large command outputs.

### Fixed

- **Claude Code crashes**: Automatic output truncation prevents context overflow
  - All stdout/stderr outputs now limited to 10,000 characters (configurable)
  - Clear truncation indicator showing how many characters were cut
  - Prevents "Interrupted: What should Claude do instead?" errors

- **Timeout issues**: Default timeout increased from 30s to 2 minutes
  - Maximum timeout raised to 5 minutes for long-running operations
  - Prevents premature command termination

- **Standardized error responses**: Consistent JSON error format
  - Better error handling and logging
  - Improved debugging information

### Added

- **Performance configuration** via environment variables:
  - `MCP_SSH_MAX_OUTPUT_LENGTH`: Control output truncation (default: 10000)
  - `MCP_SSH_DEFAULT_TIMEOUT`: Set default command timeout (default: 120000ms)
  - `MCP_SSH_MAX_TIMEOUT`: Set maximum timeout limit (default: 300000ms)
  - `MCP_SSH_COMPACT_JSON`: Enable compact JSON responses (default: false)
  - `MCP_SSH_DEBUG`: Enable debug information (default: false)
  - `MCP_SSH_CONNECTION_TIMEOUT`: Connection idle timeout (default: 1800000ms)
  - `MCP_SSH_KEEPALIVE_INTERVAL`: Keepalive packet interval (default: 60000ms)

- **New configuration module** (`src/config.js`):
  - Centralized configuration management
  - Helper functions: `truncateOutput()`, `formatJSONResponse()`
  - Environment variable parsing with defaults

- **Troubleshooting documentation**:
  - Complete guide in `docs/TROUBLESHOOTING.md`
  - Best practices for handling large outputs
  - Performance optimization tips
  - Debugging steps for common issues

### Changed

- Updated `.env.example` with new performance configuration options
- Enhanced README with troubleshooting section for Claude Code crashes
- Improved error logging with detailed context

### Documentation

- Added comprehensive troubleshooting guide
- Updated README with performance tuning section
- Added examples for handling large command outputs

## [3.0.0] - 2025-10-01

### 🎉 Major Release - Enterprise DevOps Features

This major release transforms MCP SSH Manager into a comprehensive DevOps automation platform with **12 new MCP tools** across three major feature areas.

### Added

#### Phase 1: Backup & Restore System (v2.1)
- **ssh_backup_create**: Create database or file backups with compression
  - Supports MySQL, PostgreSQL, MongoDB, and file system backups
  - Automatic gzip compression and metadata tracking
  - Configurable retention policies
  - Auto-creates backup directory if missing
- **ssh_backup_list**: List all available backups with detailed metadata
- **ssh_backup_restore**: Restore from previous backups with cross-database support
- **ssh_backup_schedule**: Schedule automatic backups using cron

#### Phase 2: Health Checks & Monitoring (v2.2)
- **ssh_health_check**: Comprehensive server health monitoring
  - CPU, Memory (RAM/Swap), Disk usage for all filesystems
  - Network statistics, system uptime, load average
  - Overall health status: healthy/warning/critical
- **ssh_service_status**: Monitor services (nginx, mysql, docker, etc.)
  - Supports systemd and sysv init systems
  - Returns running/stopped status with PID
- **ssh_process_manager**: Process management
  - List top processes sorted by CPU or memory
  - Kill processes with configurable signals
- **ssh_alert_setup**: Configure health monitoring alerts with custom thresholds

#### Phase 3: Database Management (v2.3)
- **ssh_db_dump**: Create database dumps (MySQL, PostgreSQL, MongoDB)
  - Gzip compression and selective table backups
- **ssh_db_import**: Import and restore databases
  - Auto-detection of compressed files
- **ssh_db_list**: List databases or tables/collections
  - Filters system databases automatically
- **ssh_db_query**: Execute read-only SQL queries
  - **Security**: Only SELECT queries allowed
  - Blocks DROP, DELETE, UPDATE, ALTER operations

### Fixed

- **ssh_service_status**: Fixed parsing bug where active services were incorrectly detected as "stopped"
  - Redirected systemctl output to /dev/null for clean status detection

### Improved

- **ssh_backup_create**: Auto-creates backup directory with error handling
  - Previously required manual creation of `/var/backups/ssh-manager`

### Documentation

- Added `docs/BACKUP_GUIDE.md` with comprehensive backup strategies
- Added `examples/backup-workflow.js` with 13 real-world examples
- Updated README.md and CLAUDE.md with all new tools

### Technical Details

- **New Modules**: backup-manager.js (469 lines), health-monitor.js (428 lines), database-manager.js (555 lines)
- **Total Lines Added**: ~4,100 lines of production code
- **Total Tools**: 37 MCP tools (25 existing + 12 new)
- **Supported Databases**: MySQL, PostgreSQL, MongoDB
- **Security**: SQL injection prevention, read-only query enforcement

### Breaking Changes

None. All existing tools remain fully compatible.

---

## [1.3.0] - 2025-09-04

### Added
- OpenAI Codex compatibility with TOML configuration support
- Enhanced documentation visibility for both Claude Code and Codex
- Dual configuration format support (.env and TOML)
- Badge system in README for platform compatibility

---

## [1.2.0] - 2025-08-12

### Added
- **ssh_deploy** tool for automated file deployment with permission handling
- **ssh_execute_sudo** tool for secure sudo command execution
- **ssh_alias** tool for managing server aliases
- Server alias support - use short names like "prod" instead of full server names
- Automatic permission detection for system directories
- Backup creation before file deployment
- Service restart capability after deployment
- Deployment helper functions for complex workflows
- Comprehensive deployment guide documentation
- Example deployment workflows

### Enhanced
- Connection resolution now supports aliases and partial matches
- Better error messages with available servers and aliases
- Secure sudo password handling (masked in logs)
- Support for batch file deployments

### Security
- Sudo passwords are never logged in plain text
- Automatic masking of sensitive information in command output
- Secure temporary file handling during deployments

## [1.1.0] - 2025-08-11

### Added
- Default directory configuration per server
- DEFAULT_DIR field in .env configuration
- Automatic working directory for commands

### Fixed
- Syntax error in index.js (extra parenthesis)

## [1.0.0] - 2025-08-10

### Initial Release
- Core SSH connection management
- ssh_execute tool for remote command execution
- ssh_upload tool for file uploads
- ssh_download tool for file downloads
- ssh_list_servers tool to list configured servers
- Password and SSH key authentication support
- Interactive server configuration tool
- Connection testing utility
- Pre-commit hooks for code quality
- GitHub Actions workflow for CI/CD
