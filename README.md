<p align="center">
  <img src="docs/images/icon.png" alt="" width="96">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/wordmark-dark.png">
    <img src="docs/images/wordmark.png" alt="SSH Manager" width="380">
  </picture>
</p>

<h1 align="center">You give your agents a shell,<br>and you see what they do with it.</h1>

<p align="center">
  <b>An MCP server for SSH.</b> Let <b>Claude Code</b>, <b>Claude Desktop</b> and <b>OpenAI Codex</b> (or any MCP client)<br>
  work on your real servers — run commands, move files, query databases, take backups, check health —<br>
  and watch over their shoulder while they do it.
</p>

<div align="center">

[![npm version](https://img.shields.io/npm/v/mcp-ssh-manager.svg?style=flat-square&logo=npm&color=c04500)](https://www.npmjs.com/package/mcp-ssh-manager)
[![Downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbvisible%2Fmcp-ssh-manager%2Fstats%2Fdownloads.json&style=flat-square)](docs/DOWNLOAD-STATS.md)
[![npm downloads](https://img.shields.io/npm/dm/mcp-ssh-manager.svg?style=flat-square&logo=npm&color=c04500)](https://www.npmjs.com/package/mcp-ssh-manager)
[![Desktop app downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbvisible%2Fmcp-ssh-manager%2Fstats%2Fdesktop.json&style=flat-square)](https://github.com/bvisible/mcp-ssh-manager/releases/latest)
[![GitHub stars](https://img.shields.io/github/stars/bvisible/mcp-ssh-manager?style=flat-square&color=c04500)](https://github.com/bvisible/mcp-ssh-manager/stargazers)
[![MCP Toplist](https://mcptoplist.com/badge/io.github.bvisible%2Fmcp-ssh-manager.svg)](https://mcptoplist.com/server/io.github.bvisible%2Fmcp-ssh-manager)
[![Version](https://img.shields.io/badge/release-4.11.0-c04500?style=flat-square)](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.11.0)
[![Claude Code](https://img.shields.io/badge/Claude_Code-Compatible-5A67D8?style=flat-square&logo=anthropic)](https://claude.ai/code)
[![OpenAI Codex](https://img.shields.io/badge/OpenAI_Codex-Compatible-00A67E?style=flat-square&logo=openai)](https://openai.com/codex)
[![MCP](https://img.shields.io/badge/MCP-Server-orange?style=flat-square)](https://modelcontextprotocol.io)
[![OpenSSF Scorecard](https://img.shields.io/ossf-scorecard/github.com/bvisible/mcp-ssh-manager?style=flat-square&label=OpenSSF)](https://scorecard.dev/viewer/?uri=github.com/bvisible/mcp-ssh-manager)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/15950/badge)](https://www.bestpractices.dev/projects/15950)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/control-plane-dark.gif">
    <img src="docs/images/control-plane.gif" alt="An agent asks to run rm -rf on production; the request is refused; a live command streams its output; every server is probed for health" width="900">
  </picture>
</p>

<p align="center">
  <sub>Twenty seconds, unedited — <a href="docs/videos/control-plane.mp4">watch full size</a>. Real SSH, real SFTP, three throwaway hosts on the loopback.</sub>
</p>

---

## The problem, in one line

An MCP SSH server is the most dangerous tool you can hand an agent: a shell on machines that matter. Today, when your agent runs something on production, you find out afterwards — if you find out at all.

**This one lets you watch, and lets you say no.** It is also, on the boring days, simply a very good way to let an assistant do the server work you were going to do yourself.

---

## Choose your workspace

**Desktop application (`4.11.0`):** one installation with its own runtime,
terminal, file browser and server settings. No separate Node.js or npm
installation. [Download it](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.11.0):

| Platform | File | Signature |
|---|---|---|
| macOS, Apple silicon / Intel | `…-arm64.dmg` / `…-x64.dmg` | **Signed and notarized by Apple** — opens normally |
| Windows x64 / arm64 | `…-setup.exe` | **Not code-signed yet.** Windows shows *"Windows protected your PC"*: *More info → Run anyway*. Check the file against the SHA-256 in `release-manifest-win32.json` on the release (`ssh-manager app` does it for you). Signing comes in a later release. |
| Linux x64 | `.deb`, `.AppImage` | Unsigned, as Linux packages usually are |

**Already using npm / the CLI?** `npm update -g mcp-ssh-manager` brings 4.11.0,
and the V4 engine runs without an interface, from your existing `.env`, TOML or
process variables — no automatic import, no forced wizard, no approval prompt
unless you enable one per server. The one behaviour that tightens is **SSH
host-key verification**; read that section of the
[upgrade and rollback guide](docs/MIGRATION.md) before upgrading. To stay on 3.8
for now, pin it: `npm install -g mcp-ssh-manager@3`.

**From the engine to the application in one step.** With a V4 engine installed,
`ssh-manager app` downloads the desktop application of the engine's own version,
checks it against the release (size and SHA-256 from the release manifest, and
on macOS Apple's signature and notarization), installs it and opens it — or just
opens it when it is already there. The browser interface of `ssh-manager control`
offers the same as one button. Your agents keep using the npm engine; the
application is the window on top of it. Nothing is downloaded unless you ask.

**Without npm at all.** The application carries the engine too, and your AI
tools can start that one: *Options → AI tools* lists Claude Code, Claude Desktop
and Codex, says which ssh-manager each one starts (npm's, the application's, or
none yet) and switches it in one click — no Node, no terminal. The same tab, in
`ssh-manager control`, shows npm users which version each tool really runs.
A switch rewrites that tool's one `ssh-manager` entry, keeps its environment
variables, and takes effect when the tool next starts; switching back is the
same click.

**Updates.** The application checks for a new version at launch and every six
hours and says so where you will see it: a mark on the sidebar, *Options →
Updates* (the running version, the one on offer, a *Check now* button, release
notes) and, once per version, a notification. Downloading is a click, and
installing is a second one (*Restart to update*) or happens when you quit. The
npm engine updates with npm, on its own schedule. A change to the interface
reaches npm users with the next npm release and application users with the next
application release.

## Up and running with npm

```bash
npm install -g mcp-ssh-manager     # or: brew tap bvisible/mcp-ssh-manager https://github.com/bvisible/mcp-ssh-manager && brew install ssh-manager

ssh-manager server add             # guided: host, user, key or password
claude mcp add ssh-manager mcp-ssh-manager
```

That's it. Restart Claude Code and ask it something.

<details>
<summary>Using Codex, a source checkout, or a project-scoped install?</summary>

<br>

**OpenAI Codex** — same install, then two files. In `~/.codex/config.toml`:

```toml
[mcp_servers.ssh-manager]
command = "mcp-ssh-manager"
env = { SSH_CONFIG_PATH = "/Users/you/.codex/ssh-config.toml" }
startup_timeout_ms = 20000
```

And your servers in `~/.codex/ssh-config.toml`:

```toml
[ssh_servers.production]
host = "prod.example.com"
user = "admin"
key_path = "~/.ssh/id_rsa"
default_dir = "/var/www"
group = "production"
```

Everything below works identically from Codex — same 37 tools, same config fields.

**From source:**

```bash
git clone https://github.com/bvisible/mcp-ssh-manager.git
cd mcp-ssh-manager && npm install
cd cli && ./install.sh
claude mcp add ssh-manager node /absolute/path/to/mcp-ssh-manager/src/index.js
```

The MCP engine needs no build. To use the interface (`ssh-manager control`) from a
checkout, build it once: `npm run build:ui` (the published package and the desktop
app already carry it).

**Scopes** — `--scope project` writes an `.mcp.json` your team can commit; `--scope user` enables it everywhere for you.

**Prerequisites** — Node 18+, on Linux, macOS or Windows. `rsync` for `ssh_sync`, `sshpass` only if you sync with password auth (`brew install hudochenkov/sshpass/sshpass`, or `apt-get install sshpass`).

</details>

---

## Then just ask

No syntax to learn. Your assistant already knows how to use the 37 tools; you talk to it in your own words.

| You say | What happens |
|---|---|
| *"Why is production slow right now?"* | CPU, memory, disk, load average and the top processes, in one round trip |
| *"Back up the database before I deploy."* | A compressed, timestamped MySQL/PostgreSQL/MongoDB dump with a retention policy |
| *"Tail the nginx error log on staging."* | Live output, streamed as it happens |
| *"Push ./dist to production:/var/www and restart nginx."* | The files out, then the restart — with ownership, permissions and a rollback copy handled |
| *"Which of my servers is running out of disk?"* | Every server in the group, checked in parallel |
| *"Open a tunnel to the production database."* | Local port forward, so your GUI client just connects |
| *"Run `docker ps` on everything tagged production."* | One command, the whole group, sequential or parallel |

<p align="center">
  <img src="docs/images/ssh-manager-cli-menu.png" alt="The ssh-manager CLI home screen: version, server count, configuration file and desktop app state above the menu" width="760">
</p>

<p align="center">
  <sub>There is a CLI too, for when you'd rather do it yourself: <code>ssh-manager</code> with no arguments opens this.</sub>
</p>

---

## Watch over its shoulder — the control plane

> **New in 4.0.0.** The application is opt-in: with no vault and no approval enabled, the engine keeps working headlessly, exactly as 3.8.x. See the [migration guide](docs/MIGRATION.md) for host-key verification and recovery behaviour.

```bash
ssh-manager control          # prints a local URL — or `ssh-manager app` for the desktop app
```

One thing in two wrappers. `ssh-manager control` runs the whole interface in a browser tab with nothing extra to install; the desktop builds for macOS, Windows and Linux are that same page with the engine inside them, so they need neither Node nor the npm package.

The interface, desktop menus and notifications support English, Français, 简体中文 and 日本語.
Choose **Options → Appearance → Language** to switch languages.
Until you choose, your system or browser language selects the matching one; other
languages use English. Your saved choice takes precedence. A new language is three
files and one command (`npm run lang -- add <code>`): see [Adding a language](ui/README.md#adding-a-language).

The desktop build adds the two things a browser tab cannot do:

- **It lives in the menu bar.** The icon carries a count when something is waiting, and its menu lists what is blocked on you, which shells and commands are open right now, and your servers — so "is anything waiting on me?" costs a glance instead of a window switch. On macOS, closing the window leaves it there by default; on Windows and Linux you can turn that on under *Options → Appearance*.
- **It posts real system notifications**, with the application's own identity, so macOS and Windows show and route them properly. Destructive requests stay on screen instead of fading after four seconds. macOS asks your permission the first time it needs to.

<p align="center">
  <img src="docs/images/v4-servers-browser.png" alt="The interface in a browser tab, served by ssh-manager control" width="820">
</p>

### Stop it before it runs

<p align="center">
  <img src="docs/images/v4-waiting-app.png" alt="The Waiting screen: a destructive command from an agent, with Refuse and Approve" width="900">
</p>

The agent pauses and waits. You see the machine, the user, the tool, and the command **in full** — wrapped, never truncated, because half a command is how you approve the wrong thing. A desktop notification fires when something is waiting, because the request that goes unseen is the one that times out and is denied.

Approval is switched on **from the interface, per server** — not from a file:

```
Servers → the server → Approval → Off (default) | Destructive requests | Everything but reads | Every request
```

| Choice | What waits for you |
|---|---|
| **Off** | Nothing |
| **Destructive requests** | A short list: `rm`, `systemctl stop`, an upload, a deployment, a tunnel… Everything else runs |
| **Everything but reads** | Everything that is not recognized as a read: a write, a script, a program or an option it does not know. `df -h`, `journalctl -u nginx`, `docker ps \| grep web` run at once ([what counts as a read](docs/SECURITY_MODES.md#approval-for-everything-but-reads)) |
| **Every request** | Every request that reaches a server |

Approval is stored in the vault and cannot be overridden by `.env` or process
variables. Editing connection details preserves it. This prevents accidental
configuration overrides from disabling the gate; it is not a security boundary
against a process that already controls your local user account or vault files.
If you had `SSH_SERVER_*_APPROVAL` set in a file, the engine says
so on every start rather than quietly leaving you unprotected.

The `destructive` list is deliberately short. A prompt that cries wolf gets clicked through without being read, which is worse than no prompt at all: `systemctl restart` does not interrupt you, `systemctl stop` does. Opening a tunnel interrupts you too, because it opens a network path.

When a request requires approval, a timeout, unreachable socket or disconnected control plane denies it. If nothing is listening, start `ssh-manager control` or the desktop app before retrying. Servers with approval disabled keep working headlessly.

You have two minutes to answer, and each request shows how long is left. If the AI client gives up before that, the request leaves the screen, and approving it late runs nothing. This relies on the client saying that it gave up, as the official MCP SDKs do when a call times out. For a client or a gateway that does not, give the engine a shorter limit than theirs, in milliseconds: `SSH_MANAGER_APPROVAL_TIMEOUT_MS=50000` in the `env` of its MCP configuration. Once a command is running, the client giving up does not stop it.

### Follow an engine on another machine

> **New in 4.5.0**, in the desktop application only. Its requests wait in the main *Waiting* screen since 4.7.0.

When the engine runs on a server and you sit elsewhere, the desktop application can follow it over SSH. Its approval requests reach you as notifications on your own machine and wait in the same *Waiting* screen as your own, with a badge that names the server. Its whole interface opens in a window of its own, whose title bar names the server too.

1. On the server, run `ssh-manager control --port 8722`. It prints a link and keeps running.
2. On your machine, add that server under *Servers* if it is not there yet.
3. Open *Options → Remote engine*, choose the server and paste the link.

The control plane still listens on `127.0.0.1` only: nothing is opened on the server's network, and the SSH server has to allow port forwarding. Credentials, configuration and audit logs stay on the server. Your own machine's engine keeps working as before.

- **The link is a key to that engine.** It changes each time `ssh-manager control` starts, and the application keeps it in memory only: paste it again after you restart either side, unless you pair them.
- **To connect once and for all**, tick *Pair this application with the engine* before you connect. The application then finds the engine again by itself after a restart on either side. No link is kept: the engine stores a public key in its folder, `~/.ssh-manager`, and the application keeps the private one, encrypted like the passwords of its vault. The engine also proves that it is the one you paired, before anything is sent to it or shown from it. Its own key for that is in the same folder, unencrypted: whoever reads it could pass for the engine, but could not approve anything on it. The engine has to start on the same port each time, hence `--port` in step 1.
- **To end a pairing**, choose *Forget this engine* in the application, or remove the application on the server: in *Options → Remote engine* of its own interface, or with `ssh-manager control --paired`, which lists the paired applications, and `ssh-manager control --unpair <id>`. It is cut off within seconds, and needs a link to come back. If that machine is lost or stolen, restart the engine too: the link it was paired with works until then.
- **When the connection drops**, the application reconnects by itself and shows what was asked meanwhile. A request nobody answers in time is denied, as always.
- **With Docker**, run the control plane in a container of its own, on the host's network, sharing the engine's folder. The [Docker guide](docs/DOCKER.md) has a Compose file for it. A published port (`-p`) is not enough, because the control plane listens on `127.0.0.1` only.
- One remote engine at a time.

### See what it's doing, while it does it

<p align="center">
  <img src="docs/images/v4-live-app.png" alt="The Live screen: a command still running, expanded to show its coloured output" width="900">
</p>

Output goes through a terminal emulator, not a `<pre>` tag — what your agent ran looks exactly like what you'd have seen had you typed it yourself, colours and all. Each stream keeps a bounded scrollback, so opening the screen mid-command shows what came before instead of starting blank.

**Nothing here touches the disk.** A stream can carry secrets — a config being catted, a token echoed by a deploy script — so it lives in memory, capped, and disappears with the window.

### Both filesystems, side by side

<p align="center">
  <img src="docs/images/v4-files-app.png" alt="The file browser: this machine on the left, a server on the right" width="900">
</p>

Drag a file across and it moves directly between your machine and the server through the control plane. The browser never holds the bytes — which is faster, and the only way a multi-gigabyte file works at all.

### Health, when you ask for it

<p align="center">
  <img src="docs/images/v4-health-app.png" alt="The Health screen: CPU, memory and disk per server, with a threshold crossed" width="900">
</p>

**Nothing is probed in the background.** Each check is an SSH handshake, and a dashboard that connects to every production box on a timer is worse than no dashboard. The button is the whole scheduling policy. Thresholds are yours to set, and crossing one is said in words rather than encoded in a colour.

### A shell on any machine

<p align="center">
  <img src="docs/images/v4-terminal-app.png" alt="The Terminal screen: pick a machine to open a shell on, or manage the commands you keep retyping" width="900">
</p>

Pick a machine, get a shell — the same one an agent gets, with your keyboard on
it. Useful for the ordinary reasons, and for the one people ask about most:
running an agent *on* the server rather than pointing one at it.

**Including this machine.** The desktop application opens a shell on your own
computer too, with your login shell and everything you have configured in it, so
you are not switching to a different window to run the local half of the same
job. Open as many as you like, on any mix of machines: each is a tab across the
top and an entry in the rail, and switching away leaves it running.

Beside it, the commands you would rather not retype, saved per server or for all
of them, and picked from a list inside any shell.

### And the rest of it

<p align="center">
  <img src="docs/images/v4-servers-app.png" alt="The Servers screen: cards grouped by category" width="900">
</p>

Every server has its own *Edit* and *Delete*. Deleting asks first, and says when a `.env` or a TOML file still declares the server: agents keep reaching it through that file until you remove it there too.

On the same page: an interactive shell on any server (copy with Ctrl+Shift+C on Windows and Linux, or Ctrl+C on Windows when text is selected; Cmd+C on macOS), saved commands you pick from a list instead of retyping, groups you can run one command across, the audit trail of what agents ran and what you decided, and your known host keys.

Every screenshot above is the desktop build; each has a browser twin in [`docs/images/`](docs/images/). See [ROADMAP-V4.md](ROADMAP-V4.md) for what is built and what isn't.

---

## Safe by default

Other SSH MCP servers hand the agent a shell and wish you luck. This one assumes you'd like some say in the matter.

### Decide how far it can go — per server

| Mode | What the agent can do |
|---|---|
| `unrestricted` *(default)* | Everything. Same as any other SSH MCP server, zero overhead. |
| `readonly` | Mutating tools are refused outright — no deploy, no upload, no sudo, no database import. So are the common commands that write (`rm`, `touch`, `cp`, `sed -i`, `git pull`, `docker run`…) and the ones your deny patterns match. Reads still work. **A guard rail, not a guarantee**: a script or an interpreter can still write. |
| `restricted` | Every command must match an allow pattern **and** no deny pattern. Anything else is refused before it reaches the host. |

Need more than a guard rail? Turn on **strict reads** for that server: only commands *known* to read run (`df`, `tail`, `journalctl`, `docker ps`, `git log`…), and whatever it does not know is refused, script and interpreter included. An account that cannot write remains the surest barrier.

```env
SSH_SERVER_PROD_MODE=readonly
SSH_SERVER_PROD_STRICT_READS=true
SSH_SERVER_STAGING_MODE=restricted
SSH_SERVER_STAGING_ALLOW_PATTERNS=^systemctl (status|restart) myapp$;^tail -n \d+ /var/log/
SSH_SERVER_PROD_AUDIT_LOG=~/.ssh-manager/audit.jsonl
```

This is a second layer under Claude Code's `autoApprove`, which is all-or-nothing per tool: once `ssh_execute` is approved, anything goes. Useful when you're sharing the MCP with a third-party agent, a CI bot, or working on a client's machine. Full reference in **[docs/SECURITY_MODES.md](docs/SECURITY_MODES.md)**.

### Credentials out of the clear-text `.env`

```bash
ssh-manager vault import      # take what you already have, encrypted
ssh-manager vault list        # see it, without ever printing a secret
ssh-manager vault add prod    # add one interactively
ssh-manager vault backup FILE # a copy that survives a new machine
```

AES-256-GCM, master key in your OS keychain (a `0600` file where there is none — Windows, CI, containers). Only secret *values* are encrypted: hosts, users and modes stay readable, so the file can still be inspected and diffed. GCM is authenticated, so a tampered vault fails loudly instead of handing a wrong password to a production server.

**The key belongs to this machine.** A vault copied to a new laptop is ciphertext nobody can open — `vault backup` writes a copy encrypted under a passphrase you choose, which is what makes the move survivable. Your `.env` is never modified, not by `import`, not by the interface, and a setup half in each is a normal state rather than a broken one. Upgrading changes nothing on its own: see **[docs/MIGRATION.md](docs/MIGRATION.md)**.

### Keep the agent on the tools

Approval, modes and the audit log only see what goes through these tools. An agent that also has a terminal can run `ssh prod rm -rf …` there and none of it applies. For Claude Code, an opt-in hook closes that door:

```bash
ssh-manager guard install        # refuse ssh, scp, sftp and remote rsync in the agent's shell
ssh-manager guard install --mode ask   # …or ask you each time
ssh-manager guard print          # show what it would write, change nothing
ssh-manager guard remove
```

The agent is told why and which tool to use instead (`ssh_execute`, `ssh_upload`, `ssh_sync`, `ssh_tunnel_create`). It is a guard against accidents, not a security boundary: it reads the command text. Keep SSH keys and agent sockets away from the account the agent runs as. Nothing is installed unless you run `install`; it edits only its own entry in `~/.claude/settings.json`, and keeps a copy of the file as it was.

### The unglamorous parts, which are the ones that bite

- **Your sudo password never reaches the remote command line.** It travels on the SSH channel's stdin, so it isn't visible in `ps`, in `/proc/<pid>/cmdline`, or in an `auditd` trail — unlike the `echo "$pass" | sudo -S` pattern common in this category ([#34](https://github.com/bvisible/mcp-ssh-manager/issues/34)).
- **Every shell argument is quoted** through one central helper, with a test that drives **340 builder × argument × payload combinations** through a real shell to prove none of them execute.
- **Read-only SQL is enforced, not suggested.** `ssh_db_query` refuses anything that isn't a `SELECT`, runs it inside a read-only transaction, and never lets the `psql` or `mysql` client read it as a script, where their own commands (`\!`) would reach a shell. A MySQL query is therefore one line, without backslashes. Functions that read files or act on the server are refused by name; a list cannot know every function of a database, so give the tool [an account that can only read](docs/SECURITY_MODES.md#what-a-query-can-reach).
- **Vulnerabilities are published, not buried.** [SECURITY.md](SECURITY.md) has the reporting process and every advisory already fixed — including the six in v3.8.6, among them a command injection on the machine running the server, triggered by any SSH server it connects to.
- **Reproducible installs.** The lockfile is committed, CI installs with `npm ci`, and a test enforces that every dependency resolves to registry.npmjs.org with an integrity hash and no unreviewed install scripts.

---

## Questions people ask

**Can I let an AI agent SSH into my servers safely?**
Yes, if you decide how far it can go. Per server you can make it read-only, allow only commands that match a pattern, or hold every request (or only the destructive ones, or all but the reads) until you approve it in the control plane; credentials can live in an encrypted vault instead of a clear-text `.env`; and every command and decision is logged. See [Safe by default](#safe-by-default).

**How do I use Claude Code or Codex with SSH?**
`npm install -g mcp-ssh-manager`, add a server with `ssh-manager server add`, then `claude mcp add ssh-manager mcp-ssh-manager`. Codex is [set up here](#up-and-running-with-npm). Then ask in plain words: *"why is production slow?"*, *"tail the nginx error log on staging"*.

**Does it work with Cursor, Windsurf, Cline or another MCP client?**
It is a standard stdio MCP server, so any MCP client can run it. Claude Code, Claude Desktop and Codex are the clients documented and tested here. For another one, add what it expects, for example:

```json
{ "mcpServers": { "ssh-manager": { "command": "npx", "args": ["-y", "mcp-ssh-manager"] } } }
```

**Do I need Node.js?**
With npm, yes (Node 18 or later). The desktop application carries its own runtime and engine: install it and connect your AI tools from *Options → AI tools*, with no Node and no npm.

**How is this different from other SSH MCP servers?**
Most hand the agent a shell. This one lets you choose per server how far it goes, can hold requests until you approve them, keeps an audit trail, and has a desktop app and a browser interface to see it all. It also runs without any of that, as a plain engine configured from a `.env` or a TOML file, if that is what you want.

**Where are my passwords and keys kept?**
Key files stay where they are. Saved passwords and passphrases can go into the encrypted vault (AES-256-GCM, with the key in your operating system's keychain) rather than a `.env`.

**Is it free?**
Yes, it is MIT-licensed. The source is here, the package is on [npm](https://www.npmjs.com/package/mcp-ssh-manager) and the desktop apps are on the [releases page](https://github.com/bvisible/mcp-ssh-manager/releases).

---

## Reference

<details>
<summary><b>All 37 tools</b></summary>

<br>

**Core** — always enabled

| Tool | What it does |
|---|---|
| `ssh_list_servers` | Every configured server, with its group and mode |
| `ssh_execute` | Run a command. Falls back to the server's `DEFAULT_DIR` when no `cwd` is given |
| `ssh_upload` / `ssh_download` | Move a single file either way |
| `ssh_sync` | Bidirectional rsync, with real transfer counts |

**Backup & restore** (v2.1+)

| Tool | What it does |
|---|---|
| `ssh_backup_create` | MySQL, PostgreSQL, MongoDB or files — compressed, with metadata and retention |
| `ssh_backup_list` | Everything available, with size, date and retention |
| `ssh_backup_restore` | Restore one, including across databases |
| `ssh_backup_schedule` | Put it on cron, with automatic cleanup |

See the [Backup Guide](docs/BACKUP_GUIDE.md) and [examples/backup-workflow.md](examples/backup-workflow.md).

**Health & monitoring** (v2.2+)

| Tool | What it does |
|---|---|
| `ssh_health_check` | CPU, memory, disk, network, uptime, load — with an overall verdict |
| `ssh_service_status` | nginx, mysql, docker… on systemd or sysv |
| `ssh_process_manager` | List, inspect or kill; sort by CPU or memory |
| `ssh_alert_setup` | Thresholds, and what happens when one is crossed |
| `ssh_monitor`, `ssh_tail` | Live resource monitoring and log following |

**Databases** (v2.3+)

| Tool | What it does |
|---|---|
| `ssh_db_dump` | MySQL, PostgreSQL, MongoDB; optional gzip, optional table subset |
| `ssh_db_import` | Import a dump, `.gz` handled automatically |
| `ssh_db_list` | Databases, or the tables inside one |
| `ssh_db_query` | **`SELECT` only** — enforced, not suggested (MySQL: one line, no backslash) |

**Deployment & sessions**

| Tool | What it does |
|---|---|
| `ssh_deploy` | Files out, with permissions, backup and restart handled — see the [Deployment Guide](docs/DEPLOYMENT_GUIDE.md) |
| `ssh_execute_sudo` | Sudo, with the password on stdin rather than the command line |
| `ssh_session_*` | Persistent shells that keep their context between commands |
| `ssh_tunnel_*` | Local, remote and SOCKS forwarding |

**Organisation**

| Tool | What it does |
|---|---|
| `ssh_alias` | Short names for servers |
| `ssh_command_alias` | Short names for commands you keep retyping |
| `ssh_group_*`, `ssh_execute_group` | Run one thing across many machines |
| `ssh_hooks` | Automation hooks around SSH operations — see [Aliases and Hooks](docs/ALIASES_AND_HOOKS.md) |
| `ssh_profile` | Swap whole sets of aliases and hooks — `default`, `frappe`, `docker`, `nodejs`, or your own |

</details>

<details>
<summary><b>Spending less context — tool groups</b></summary>

<br>

All 37 tools cost roughly **43.5k tokens** of context. Most people don't need all of them.

```bash
ssh-manager tools configure     # interactive wizard
ssh-manager tools list          # what's on right now
ssh-manager tools enable monitoring
ssh-manager tools disable backup
```

| Mode | Tools | Context | Good for |
|---|---|---|---|
| **All** *(default)* | 37 | ~43.5k | The full set |
| **Minimal** | 5 | ~3.5k | Just SSH, and 92% of the context back |
| **Custom** | 5–37 | varies | Whatever you actually use |

Groups: **core** (5, always on) · **sessions** (4) · **monitoring** (6) · **backup** (4) · **database** (4) · **advanced** (14).

Fewer tools also means fewer approval prompts and a faster start. `ssh-manager tools export-claude` writes the matching auto-approval block.

📖 [Complete guide →](docs/TOOL_MANAGEMENT.md)

</details>

<details>
<summary><b>Bringing servers in from somewhere else</b></summary>

<br>

Nobody starts here. You have a `~/.ssh/config` with forty hosts, or a FileZilla
site manager, or a spreadsheet a colleague sent you.

```bash
ssh-manager import ~/.ssh/config          # the format is worked out for you
ssh-manager import --from transmit        # or read where a tool keeps its list
ssh-manager import --template servers.xlsx   # or get a form to fill in
```

| Source | How |
|---|---|
| **Spreadsheet** (`.xlsx`) | `--template` writes one with the columns filled in and three examples to type over |
| **CSV** | Comma or semicolon — Excel writes both, depending on where you live |
| **`~/.ssh/config`** | `Host`, `HostName`, `User`, `Port`, `IdentityFile`, `ProxyJump`. Wildcards are skipped, aliases collapse to one server |
| **FileZilla** | `sitemanager.xml`. SFTP sites only — an FTP bookmark is not an SSH server |
| **PuTTY** | An exported `.reg`. A `.ppk` key is refused with the `puttygen` line that converts it |
| **Termius** | JSON export, groups included |
| **MobaXterm** | `.mxtsessions`, folder becomes the group |
| **Transmit** | Its favourites, read directly (macOS) |

**Import is additive.** A name you already have comes back as "already
configured — left alone", never a silent overwrite; `--replace` if that is what
you want. Two rows with the same name become `web` and `web_2` rather than one.

**No password is ever read.** FileZilla keeps them base64-encoded, Transmit in
the keychain, PuTTY not at all. Copying a credential out of another
application's store is not a favour — it moves a secret you had forgotten into a
second place you now have to think about. Hosts, users, ports and key paths come
across; you are asked for a password once, when you first connect.

Going the other way:

```bash
ssh-manager export servers.xlsx     # or .csv, .env, .toml
```

Exports carry no passwords, no passphrases, no sudo passwords — an export is a
file people email each other and commit by accident.

</details>

<details>
<summary><b>Configuration — every field</b></summary>

<br>

Two interchangeable formats, read by the same loader: `.env` is the usual choice with Claude Code, TOML with Codex (from `SSH_CONFIG_PATH`, or `~/.codex/ssh-config.toml`). Both can coexist — the loader merges them.

The `.env` is `~/.ssh-manager/.env`, or the file `SSH_ENV_PATH` names. One that only sits in the project folder your agent was started in is **not** read (a server entry can run a command on your machine): move it, name it, or set `SSH_MANAGER_TRUST_PROJECT_ENV=1` — see [docs/MIGRATION.md](docs/MIGRATION.md#which-env-is-read).

```env
SSH_SERVER_[NAME]_HOST=hostname_or_ip
SSH_SERVER_[NAME]_USER=username
SSH_SERVER_[NAME]_PASSWORD=password          # or use a key
SSH_SERVER_[NAME]_KEYPATH=~/.ssh/key
SSH_SERVER_[NAME]_AGENT_PUBLIC_KEY_PATH=~/.ssh/id_ed25519.pub # alternative: select one key from SSH_AUTH_SOCK
SSH_SERVER_[NAME]_CERTPATH=~/.ssh/key-cert.pub # optional: OpenSSH certificate for KEYPATH
SSH_SERVER_[NAME]_PASSPHRASE=key_passphrase  # optional
SSH_SERVER_[NAME]_PORT=22                    # optional
SSH_SERVER_[NAME]_DEFAULT_DIR=/var/www       # optional working directory
SSH_SERVER_[NAME]_SUDO_PASSWORD=…            # optional, for automated deploys
SSH_SERVER_[NAME]_DESCRIPTION=…              # optional
SSH_SERVER_[NAME]_GROUP=production           # optional, free-form label
SSH_SERVER_[NAME]_PLATFORM=windows           # optional: linux (default) | windows
SSH_SERVER_[NAME]_PROXYJUMP=bastion          # optional: another server, as jump host
SSH_SERVER_[NAME]_PROXYCOMMAND=…             # optional: ncat, ssh -W, …
SSH_SERVER_[NAME]_FORWARD_AGENT=true         # optional, and a real security trade-off
SSH_SERVER_[NAME]_ANNOUNCE_AGENT=true        # optional: tell this host an AI agent is driving (off by default)
SSH_SERVER_[NAME]_MODE=readonly              # optional: unrestricted | readonly | restricted
# Approval is NOT a field here — it is set per server from the control plane and
# stored in the vault, so that a shell on one of your machines cannot switch off
# the gate that exists to stop it.
SSH_SERVER_[NAME]_AUDIT_LOG=~/audit.jsonl    # optional JSONL trail
```

The same thing in TOML:

```toml
[ssh_servers.production]
host = "prod.example.com"
user = "admin"
key_path = "~/.ssh/id_rsa"
port = 22
default_dir = "/var/www"
group = "production"
description = "Production server"

[ssh_servers.winhost]
host = "192.168.1.90"
user = "svc-ssh"
key_path = "~/.ssh/winhost_key"
port = 2222
platform = "windows"

[ssh_servers.internal]
host = "10.0.0.5"
user = "admin"
proxy_jump = "bastion"
```

**Selecting an SSH agent key** — use a public key file to select one identity from the existing agent at `SSH_AUTH_SOCK`, including compatible password-manager agents. The private key stays in the agent, which performs signing. For example:

```toml
[ssh_servers.agent_host]
host = "example.com"
user = "admin"
agent_public_key_path = "~/.ssh/id_ed25519.pub"
```

In the desktop application and the browser interface it is the *Agent public key* field of the server form, which also closes the password, private key and agent-forwarding inputs while it is set. The `.env` equivalent is `SSH_SERVER_[NAME]_AGENT_PUBLIC_KEY_PATH`; the internal configuration field is `agentPublicKeyPath`. This option fails if the public key file is missing or invalid, the agent is unavailable, or the agent does not offer a matching identity. It cannot be combined with `key_path`, `password`, `cert_path`, or enabled `forward_agent`; conflicting configuration is rejected. Omitting the option preserves the existing authentication behavior. `ssh_sync` uses system OpenSSH and does not apply this filter: configure its `IdentityFile` and `IdentitiesOnly yes` in your SSH client configuration separately.

**OpenSSH user certificates** — for servers that trust a certificate authority (`TrustedUserCAKeys`), point `CERTPATH` / `cert_path` at the certificate signed for `KEYPATH` (usually `<key>-cert.pub`). It is read on every connection, so a short-lived certificate renewed on disk needs no restart, and a missing file fails the connection instead of falling back to the bare key. It takes effect once `ssh2` ships certificate support ([mscdex/ssh2#1495](https://github.com/mscdex/ssh2/pull/1495)); until then the plain key is offered, as before. `ssh_sync` uses the system `ssh`, which finds `<key>-cert.pub` next to the key on its own.

**Loading order**, highest priority first: process environment → `.env` → the encrypted vault → TOML. A credential you deliberately put in the vault beats one left in a `.env`; an operator overriding for a single run still beats both.

**Profiles** bundle aliases and hooks per project type. Set one with `export SSH_MANAGER_PROFILE=frappe`, or switch from your assistant, which remembers it in `~/.ssh-manager/profile`. Ships with `default`, `frappe`, `docker` and `nodejs`; add your own in `profiles/`. Custom aliases and hooks also live in `~/.ssh-manager/`, so an upgrade keeps them.

More examples: [examples/codex-ssh-config.example.toml](examples/codex-ssh-config.example.toml).

</details>

<details>
<summary><b>Getting to machines you can't reach directly</b></summary>

<br>

**Through a bastion** — the tunnel is transparent, every tool works as usual:

```env
SSH_SERVER_BASTION_HOST=bastion.example.com
SSH_SERVER_BASTION_USER=jumpuser
SSH_SERVER_BASTION_KEYPATH=~/.ssh/bastion_key

SSH_SERVER_PRIVATE_HOST=10.0.0.5
SSH_SERVER_PRIVATE_USER=admin
SSH_SERVER_PRIVATE_PROXYJUMP=bastion
```

Chains work: if `bastion` itself has a `PROXYJUMP`, it's followed recursively. Circular references are detected and rejected.

**Through a SOCKS proxy or a custom command** — it runs locally and forwards to the host, with `%h` and `%p` for host and port:

```env
SSH_SERVER_SOCKS_PROXYCOMMAND="ncat --proxy 127.0.0.1:1080 --proxy-type socks5 %h %p"
SSH_SERVER_WINPROXY_PROXYCOMMAND="C:\Windows\System32\OpenSSH\ssh.exe -W %h:%p user@jump-host"
```

**Passphrase-protected keys** — load the key into `ssh-agent` and nothing else is needed; `SSH_AUTH_SOCK` is picked up automatically, the same mechanism plain `ssh` uses. Storing `PASSPHRASE` in the config works too, and is the less good option.

**Agent forwarding** (`FORWARD_AGENT=true`, off by default, per server) lets a process on the remote host authenticate to *other* hosts with your local keys — `git clone` over SSH on a server without copying a private key there.

> ⚠️ Anyone who can read the forwarded socket on that host — **root included** — can impersonate you against other hosts for the life of the connection. Only for servers you trust, exactly as `ssh_config(5)` advises.

**Telling your servers an agent is driving** (`ANNOUNCE_AGENT=true` per server, or `SSH_MANAGER_ANNOUNCE_AGENT=true` for all of them; off by default). Every command channel then carries `AI_AGENT=mcp-ssh-manager`, following the [AI_AGENT over SSH convention](https://github.com/mthamil107/whotyped/blob/main/docs/spec/ai-agent-over-ssh.md), so a host that records it can tell a session an agent drives from one a person drives — SSH cannot otherwise: same key, same user either way. Contributed by [@mthamil107](https://github.com/mthamil107) in [#84](https://github.com/bvisible/mcp-ssh-manager/pull/84).

- **The server has to accept it.** Stock OpenSSH ships `AcceptEnv LANG LC_*` and drops anything else silently. Add `AcceptEnv AI_AGENT` to `sshd_config` and reload; `$AI_AGENT` is then set for every command and shell the agent runs, for a profile, a wrapper or an audit hook to record.
- **Off by default, for two reasons.** Upgrading must not change what reaches your servers. And the request reaches *every* host whatever its `AcceptEnv` — sshd only declines to store it — so a host you do not control would learn an agent is on the other end, and could shape its output for one. `ANNOUNCE_AGENT=false` keeps one host silent under the global switch.
- **Covered:** commands, `ssh_tail --follow`, interactive sessions, and `ssh_sync` (via `SendEnv`, supported since OpenSSH 3.9). **Not covered:** SFTP transfers — ssh2 would fail the whole SFTP session on a server that refuses the variable — and port forwards, which have no environment.
- **A person is never announced.** Everything you do from the control plane — a shell, a file, a health probe, a command across a group — is yours, and reaches the server unlabelled.

**Groups** — tag servers and they become a group, with no extra file to maintain:

```env
SSH_SERVER_WEB1_GROUP=production
SSH_SERVER_WEB2_GROUP=production
```

Groups created with `ssh_group_manage` live in `.server-groups.json` and additionally carry execution settings (strategy, delay, stop-on-error). When a name exists in both places, **membership is the union** and the stored settings apply. Names are case-insensitive. A group that exists only through the `group` field is read-only for `ssh_group_manage` — change membership by editing the servers.

</details>

<details>
<summary><b>When something goes wrong</b></summary>

<br>

**Claude Code freezes or shows "Interrupted"** — almost always an output too large for the context. Output is auto-truncated and the default timeout is two minutes, but you can tune it:

```env
MCP_SSH_MAX_OUTPUT_LENGTH=5000    # default 10000 characters
MCP_SSH_DEFAULT_TIMEOUT=180000    # default 120000 ms
MCP_SSH_COMPACT_JSON=true         # fewer tokens per response
```

And prefer `tail -n 100 huge.log` over `cat huge.log` — the same advice you'd give a colleague.

**Tools don't show up** — `claude mcp list`, then restart Claude Code. `/mcp` inside Claude Code shows the live status.

**Connection failed** — `ssh-manager server test <name>` first; it tells you whether it's DNS, the firewall, or the credentials.

**Permission denied** — check `chmod 600 ~/.ssh/your_key`, then the username, then what that user is allowed to do on the host.

Still stuck? [Open an issue](https://github.com/bvisible/mcp-ssh-manager/issues) — include the server's `PLATFORM` and what `ssh-manager server test` said.

**Known limitations, honestly:**

- **Command timeouts are advisory.** ssh2 can't kill a remote process; on Linux and macOS hosts a `timeout` wrapper does it properly. On Windows hosts set `PLATFORM=windows` to skip that wrapper, which OpenSSH for Windows doesn't understand.
- **`ssh_sync` with password auth needs `sshpass`.** Keys are better anyway. On a Windows host, pass native paths like `local:C:\project` — drive-letter and UNC paths are converted to MSYS2 form, and a path already written as `/c/...` is passed through untouched rather than converted twice.
- **Connections are pooled and reused.** A stale one reconnects on next use; force it with `ssh_connection_status` and the `reconnect` action.

</details>

<details>
<summary><b>Working on the project</b></summary>

<br>

```bash
git clone https://github.com/bvisible/mcp-ssh-manager.git
cd mcp-ssh-manager && npm ci
./scripts/setup-hooks.sh      # pre-commit checks, including secret detection

npm test                      # 43 suites
npm run typecheck             # JSDoc through tsc, no build step
npm run test:all              # both, plus ./scripts/validate.sh
npm run test:preview          # isolated candidate fixture, restart and cleanup
```

The layout:

```
src/          index.js is the MCP server and its 37 tools; one module per domain
              (ssh-manager, config-loader, session-manager, backup-manager,
               health-monitor, database-manager, tunnel-manager, server-groups…)
cli/          the Bash CLI, plus the Node wrapper that makes it work on Windows
ui/           the control plane's React interface (v4)
desktop/      the Electron build (v4)
profiles/     frappe, docker, nodejs — and room for yours
scripts/      validation, and the rig that regenerates every screenshot and the video
docs/         guides, migration notes, security modes
```

Pull requests are welcome — [CONTRIBUTING.md](CONTRIBUTING.md) has the details. Shipping the desktop builds — signing, notarization, and why the Mac App Store is a different product rather than a further step — is in [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md).

Nothing in this README's imagery is taken by hand. `scripts/demo-env.mjs` stands up three real ssh2 servers on the loopback with a seeded vault, a pending approval and a live stream; `capture-screenshots.mjs` and `record-demo.mjs` drive Chrome over the DevTools protocol against it; `frame-screenshots.py` draws the browser and application windows, and `macbook-mockup.py` draws the laptop. After a UI change, re-run them rather than editing an image.

The hero animation ships twice, light and dark, swapped by `<picture>` on `prefers-color-scheme`. A single transparent GIF would have been simpler, but GIF alpha is one bit and transparency defeats its inter-frame compression: the same clip came out at **11.4 MB** transparent against 357 KB on a solid ground.

</details>

---

## What's new

**[4.11.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.11.0) — strict reads: on the servers you choose, only commands known to read run.** `readonly` names what writes and lets through what it does not know, such as a script or `python3 -c`. Turn on *Strict reads* under the mode of a server, or set `STRICT_READS=true`, and whatever is not a known read is refused, with the reason. It is off by default, and it refuses a lot: it suits an agent that looks at a server ([how it works](docs/SECURITY_MODES.md#strict-reads-only-what-is-known-to-read-runs)). This version also fixes a flaw of `readonly`: `git -c gc.recentObjectsHook=…` names a command that git can run during a fetch, and it was let through ([GHSA-q78v-fwgg-5h9v](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-q78v-fwgg-5h9v), reported by @hgrgr).

**[4.10.2](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.10.2) — three security fixes: `restricted`, `readonly`, and the `ssh-manager` command.** bash keeps the last argument of a command in `_`, and a calculation that names it, `$[_]`, runs the `$(…)` in its subscript. With `echo` allowed, one line ran any command on a server whose shell is bash ([GHSA-2h6j-j579-3gfm](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-2h6j-j579-3gfm), reported by @hgrgr). It is refused now, with the other names that the shell fills by itself (`BASH_REMATCH`, `DIRSTACK`…) and what runs an earlier line again (`fc -s`, `set -H`). Two more flaws, both reported by @htilly, are fixed. `readonly` let `git`, `sed`, `tar`, `sort` and others run a command or write a file through one of their options, such as `git -c core.pager='…'` or `sed -n 'w f'` ([GHSA-jq5g-9j66-5q55](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-jq5g-9j66-5q55)). The `ssh-manager` command read the `.env` of the folder it was started in, whose entries could run a command on your machine ([GHSA-w7jp-2h5p-589r](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-w7jp-2h5p-589r)): if your servers are in the `.env` of a project, move it to `~/.ssh-manager/.env` or name it with `SSH_MANAGER_ENV`.

**[4.10.1](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.10.1) — a security fix for servers in `restricted` or `readonly` mode.** `printf -v y x` sets a variable, as `y=x` does, and its text can spell a `$` as `\x24`. With `printf` allowed, `restricted` let two of them run any command on a server whose shell is bash ([GHSA-6pw4-c688-mrx2](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-6pw4-c688-mrx2), reported by @0NE-C0DEMAN). It is refused now. `readonly` and approval of destructive commands also read the options of a command as the command itself does: `bash -euo pipefail -c '…'` hid its script from them.

**[4.10.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.10.0) — a security fix for servers in `restricted` or `readonly` mode, and a new approval choice.** A shell reads some quoted text a second time and runs the `$(…)` in it: `ls $[ '$(touch x)' ]` runs `touch x` in bash, and the check took it for plain text ([GHSA-p5gf-4c5c-7r7w](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-p5gf-4c5c-7r7w)). It is checked now. The new choice, *Everything but reads*, lets the commands recognized as reads run at once and asks you about everything else ([discussion #262](https://github.com/bvisible/mcp-ssh-manager/discussions/262), asked for by @rortonuk). It is off until you choose it on a server.

**[4.9.1](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.9.1) — a security fix for servers in `restricted` or `readonly` mode.** On a server whose `sh` is `dash`, as on Debian and Ubuntu, `ls &>/dev/null touch x` runs `touch x` as well, and the check had only seen `ls` ([GHSA-mcgc-94j8-mw95](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mcgc-94j8-mw95)). Both readings are checked now, and `ls &>/dev/null` works as before. The npm package is also a third lighter ([#268](https://github.com/bvisible/mcp-ssh-manager/pull/268), by @JaviCKP).

**[4.9.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.9.0) — every server shows *Edit* and *Delete*, and deleting asks first.** Both were behind a pencil without a word ([#261](https://github.com/bvisible/mcp-ssh-manager/issues/261)), and one click deleted a server with its credentials. The question names the server, and says when a `.env` or a TOML file still declares it: agents keep reaching it through that file, without approval, until you remove it there too. `ssh-manager vault remove` says the same.

**[4.8.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.8.0) — `readonly` refuses the common commands that write, and a server can be renamed.** `readonly` stopped the destructive commands and let `touch`, `cp`, `sed -i`, `crontab -r` or `git pull` run (reported by @rortonuk); it refuses them now, and applies the server's denied patterns, which it ignored. **An agent that relies on such a command on a `readonly` server is refused after this update.** `readonly` and approval of destructive commands also read spellings that hid the command from them ([GHSA-xr4q-f9wf-hg64](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-xr4q-f9wf-hg64)). A server can be renamed in its *Edit* form: its credentials, approval and host key stay, and its old name keeps leading to it ([#257](https://github.com/bvisible/mcp-ssh-manager/issues/257)).

**[4.7.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.7.0) — one Waiting screen for every engine you follow, and the time left to answer.** The requests of an engine followed on another machine now wait next to your own, with a badge that names the server it is on, and you approve or refuse them there. The waiting time counts second by second instead of staying where it was, and the screen shows how long is left before the engine gives up ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229)).

**[4.6.3](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.6.3) — a security fix for Windows servers in `restricted`, `readonly` or with approval of destructive commands.** `restricted` splits a command as a Linux shell does, and PowerShell runs it: where the two split a line differently, as in `echo hi \; whoami`, a second command ran that no pattern had seen ([GHSA-x8qh-hwx9-qjfg](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-x8qh-hwx9-qjfg), reported by @GPLaider). On these servers `restricted` now accepts only what both read alike. Paths, pipes, quotes and variables still pass; script blocks (`{ … }`) and backticks are refused. Linux servers and unrestricted Windows servers behave as before.

**[4.6.2](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.6.2) — approving a request late no longer runs it when the AI client has given up.** A client, or a gateway such as MCPHub, that reaches its time limit cancels its request. The engine ignored that, so the request stayed on the screen and approving it ran a command nobody was waiting for. It is now withdrawn at once ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229), reported by @rortonuk). For a client that gives up without saying so, `SSH_MANAGER_APPROVAL_TIMEOUT_MS` shortens the wait. A command already running is not stopped.

**[4.6.1](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.6.1) — four security fixes, reported by @reyyanxahmed.** A MongoDB filter given to `ssh_db_query` could hide code in a regular expression ([GHSA-h8m2-qh43-84r8](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-h8m2-qh43-84r8)): what is sent is now written from the values that were read. On an account whose login shell is **fish**, a crafted value or command could run another one ([GHSA-3rg9-2f73-2843](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-3rg9-2f73-2843)): the quoting now means the same in every login shell. Both also reached `readonly` and `restricted` servers. From a Mac, or with rsync before 3.2.4, a remote path of `ssh_sync` could run a command on the target ([GHSA-5473-m7mp-jw9g](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-5473-m7mp-jw9g)). And three names were read as something else: a MongoDB database `notes.js`, a backup folder `!`, a dump named like an option ([GHSA-r6x9-5q4c-qqmf](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-r6x9-5q4c-qqmf)). Also: the engine's log stays around 20 MB, and a [guide to Docker](docs/DOCKER.md).

**[4.6.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.6.0) — pair the desktop application with an engine on another machine, once.** 4.5.0 let the application follow an engine elsewhere, but asked for a new link each time that engine or the application restarted. Tick *Pair this application with the engine* when you connect, and the application finds it again by itself ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229), asked by @rortonuk). The engine must start on the same port each time (`ssh-manager control --port 8722`). `ssh-manager control --paired` lists the paired applications, `--unpair <id|all>` removes them. Nothing changes if you do not tick the box. Also: `ssh_deploy` keeps every backup when the same file is deployed twice within one second.

**[4.5.1](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.5.1) — a security fix: `ssh_db_query` reads the names in a query as the database reads them.** The functions it refuses were looked for in the text of the query, so `U&"pg_read\005ffile"`, a name put together inside `query_to_xml` or `crosstab`, or MariaDB's `load_fıle` went through, and some functions that act despite a read-only transaction were not refused ([GHSA-f7v3-cqp6-jrxw](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-f7v3-cqp6-jrxw), reported by wei303bc1). An ordinary `crosstab('SELECT …')` still answers. Give the tool [a database account that can only read](docs/SECURITY_MODES.md#what-a-query-can-reach). Also: `ssh_deploy` makes the backup it announces, with `sudo` and on Windows, and says when there is none; and three fixes by @abhiishek-sharma: deploying to Windows ([#231](https://github.com/bvisible/mcp-ssh-manager/issues/231), reported by @austempest), the `filter` of `ssh_process_manager`, and restoring an uncompressed files backup.

**[4.5.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.5.0) — the desktop application follows an engine on another machine.** *Options → Remote engine*: choose the SSH server, paste the link `ssh-manager control` printed there. Its approval requests reach you as notifications on your own machine, and its interface opens in a window of its own. The control plane still listens on `127.0.0.1` only, the application reaches it through SSH ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229), asked by @rortonuk). Nothing changes until you connect. Also: the Waiting page shows a request raised while its connection was down.

**[4.4.16](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.16) — a security fix for Windows servers in `readonly`, `restricted` or with approval.** Lines were quoted and checked as for a Linux shell, while a `windows` server reads them with PowerShell or `cmd.exe`, so a file name, a database name, a folder or a command could carry a second command ([GHSA-5cpg-vc9p-rf7p](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-5cpg-vc9p-rf7p), reported privately). On such a server, values with shell characters and commands with typographic quotes or a backslash before a quote are now refused. Linux servers and unrestricted servers behave as before.

**[4.4.15](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.15) — a security fix: the MongoDB filter of `ssh_db_query` reads a key as the shell does.** The check refused `$where`, `$function` and `$accumulator` by the name of a key, but read `"\u0024where"` as `u0024where` while the mongo shell reads it as `$where`, so the escaped spelling ran JavaScript on the server through a read-only tool ([GHSA-mpp8-4j3q-mc28](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mpp8-4j3q-mc28), reported privately). A quoted key may now carry no escape except a backslash before a quote or a backslash; `\u0024`, `\x24`, `\u{24}`, an octal escape and a backslash before a line break are refused. A value is unchanged, and so is every ordinary filter.

**[4.4.14](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.14) — a security fix: `readonly` reads where a redirection writes.** Its built-in list refused a redirection to an absolute path outside `/tmp` and nothing else, so on a server in `readonly` a file could still be written through `>> ~/.ssh/authorized_keys`, `> /tmp/../etc/cron.d/x`, `> /tmpevil/x` or a bare name such as `> note`, which lands in the folder the shell is in ([GHSA-j939-75j9-hm29](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-j939-75j9-hm29), reported privately). `readonly` now allows a redirection only to `/dev/null`, `/dev/stdout`, `/dev/stderr` or a plain path below `/tmp/`. `restricted` also reads a redirection inside the script of `sh -c` and `eval`. A redirection to `/tmp/$USER.log` or to a path with `..` is now refused in `readonly`; `> /tmp/out.txt`, `2>/dev/null` and `2>&1` run as before.

**[4.4.13](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.13) — a security fix: `readonly`, `restricted` and approval `destructive` read nine more spellings of a command the way the shell runs it.** After 4.4.10 each of them still ran on a server where the plain command is refused or asked about: a redirection written `>|`, one cut by a backslash and a newline, a command behind an assignment whose value holds a blank, a launcher called by its path (`/usr/bin/env -- "rm"`), `docker container stop`, a parameter the line sets (`v=clean; git $v -fd`, `for`, `set --`, `read`, a function's arguments), `rm --recursive --force`, and a quoted name inside the script of `sh -c` ([GHSA-fvqx-3723-q9wg](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-fvqx-3723-q9wg), reported by @juckchang). The script of `sh -c` and `eval` is now read as a line of its own, and options in front of a verb (`git -C dir reset --hard`, `apt-get -y install`, `docker -H host stop`) are read. A loop that takes its words from input or a substitution is refused only where one of them stands as the command or as what `git`, `docker` or `systemctl` is asked to do.

**[4.4.12](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.12) — a security fix: `ssh-manager sync pull`, the terminal command, no longer copies symbolic links.** 4.4.9 fixed this for the `ssh_sync` tool, but the command of the same name in the terminal still let a compromised server plant a link and write through it ([GHSA-p468-8v3w-f9mx](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-p468-8v3w-f9mx), reported by @0xluk3). A pull from the terminal now leaves links behind, as `ssh_sync` does. Also: the vault and a recovery file refuse an authentication tag that is not 16 bytes ([GHSA-qc64-rg59-hf8m](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-qc64-rg59-hf8m), reported by @hufng07); low risk, and no existing file is affected.

**[4.4.11](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.11) — a security fix: `ssh-manager export` no longer writes passwords.** An export to `.env` or `.toml` wrote each server's password, key passphrase and sudo password in clear, the ones held in the encrypted vault included, while the command said that no password is included ([GHSA-pvxm-ghmq-49mq](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-pvxm-ghmq-49mq), reported by @agerescue). It now leaves the three out, as the `.csv` and `.xlsx` exports always did. **If you exported to `.env` or `.toml` with an earlier release, that file holds your passwords: delete it, and change them if it was shared or committed.** Also: the FileZilla import reads a site's remote directory as the path it stands for (#211, by @agerescue).

**[4.4.10](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.10) — two security fixes: `readonly`, `restricted` and approval `destructive` judge a command as the shell will run it.** A line sent into a persistent session could be rebuilt by the shell or the terminal after it had been checked ([GHSA-m8j2-5c59-g666](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m8j2-5c59-g666), high, reported by @hgrgr). A quote or a backslash inside a command name passed approval, and some redirections passed `readonly` ([GHSA-m78v-cj8x-vppq](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m78v-cj8x-vppq), high). Both are closed. On a server with `readonly`, `restricted` or approval, a session now has no terminal, so full-screen programs and password prompts do not work there, and approval may ask a little more often. These three remain guard rails, not a sandbox.

**[4.4.9](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.9) — a security fix: a transfer no longer rewrites SSH Manager's own settings, and a server cannot write outside the folder you pull into.** `ssh_download` could overwrite the vault, the hooks or the server configuration without a question ([GHSA-m2v5-gmvh-fr4g](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m2v5-gmvh-fr4g), high). An `ssh_sync` pull let the server write elsewhere through a symbolic link it sent ([GHSA-6hxv-f7w2-f858](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-6hxv-f7w2-f858), high). Both are closed. A pull no longer copies symbolic links, and a pull into a folder that holds SSH Manager's files, such as your home directory, is refused: name a subfolder.

**[4.4.8](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.8) — a security fix: the command you approve is the one that runs, and `readonly` and `restricted` keep tunnels on your machine.** An agent could rewrite a command alias while you were looking at the approval for it, and the server ran the new command ([GHSA-hv62-w4vq-89rp](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-hv62-w4vq-89rp), high). The alias is now read once. On a `readonly` or `restricted` server, `ssh_tunnel_create` refused nothing: it could listen on `0.0.0.0` or open a port on the server. Those two modes now allow only a tunnel on loopback, and approval `destructive` asks before a tunnel opens. Reported by @ucsurf.

**[4.4.7](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.7) — a security fix: `ssh_deploy` ignored the transfer root.** On a server with a `TRANSFER_ROOT`, a deploy could send any file of your machine to that server ([GHSA-w6p4-h278-pj6q](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-w6p4-h278-pj6q), high). It now refuses a file outside the root, as an upload does. Servers without a `TRANSFER_ROOT` are unaffected. Reported by @nicholaswilliamsons09. Also in this version: Options gains an About tab and reads in a calmer order, and the desktop application now quits when the system asks it to.

**[4.4.6](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.6) — copying from a shell works on Windows and Linux, and the `.xlsx` import is bounded.** Ctrl+Shift+C copies the selection; on Windows, Ctrl+C copies it too when something is selected and interrupts when nothing is, as in Windows Terminal. A right click in the desktop application opens a menu to copy and paste. An imported spreadsheet can no longer exhaust memory, and a styled empty cell no longer swallows the next one. Reported by @addy87; the first import limit is @ofri-peretz's work.

**[4.4.5](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.5) — a security fix: `readonly` mode let a command inside a subshell run.** `(rm -rf /srv/data)` has a `(` before its `rm`, not a blank, and the built-in list of destructive commands missed it ([GHSA-c577-5jq9-pqq3](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-c577-5jq9-pqq3), medium). A command is now also read inside `( )` and `{ }`, after `if`, `while`, `!` and a case pattern, behind a word that expands to nothing, and as zsh reads `=rm` and glob qualifiers. `restricted` mode was not affected. Reported by @InertFluid.

**[4.4.4](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.4) — a security fix: a path given to `ssh_sync` that starts with `-` was read as an option by rsync.** A pull to `local:--rsh=<command>` ran that command on the machine that runs the server ([GHSA-m727-8qhq-9f7f](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m727-8qhq-9f7f), high). `ssh_sync` now refuses a local or remote path that starts with `-` and always puts the two paths behind `--`. Also cross-spawn 7.1.2 (a critical advisory for Windows batch files, in the SDK's stdio client and the desktop build tools) and the pending dependency updates. Reported by @manus-use.

**[4.4.3](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.3) — a security fix: a database name that starts with `-` was read as an option by the database client.** A name such as `--execute=…` or `--init-command=…`, passed to a database tool, reached `mysql` as an option and bypassed the read-only transaction ([GHSA-mwc5-p6j7-hh4q](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mwc5-p6j7-hh4q), high). Every value a tool puts in a position where a command can read it as an option now refuses a leading `-`: database names, tables, import and backup files, tar paths, backup directories, the deploy target, the service name and the file of `ssh_tail`. Reported by @usdnr-dotcom.

**[4.4.2](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.2) — a session starts again on CentOS 7, and on a host that takes seconds to answer.** 4.4.1 sent a new session's set-up in a way bash 4.2 drops, so no session started on CentOS 7, and it gave the shell only five seconds to answer, too short behind a bastion. The set-up now goes on one line and the session waits up to thirty seconds. Found, traced and fixed by @nethinwei (#163, #180).

**[4.4.1](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.1) — sessions read what the shell answers, and a session command shows on the Live page.** Sending a command into a session reported it as failed on a server that echoes its input (a bastion that ignores the request to turn echo off), kept the old working directory after `cd` and `export`, and returned prompts and escape codes in the output. It now reads the shell's own answer, and the commands you send into a session appear on the Live page and in the history as `ssh_execute` ones do. Reported and traced to the line by @nethinwei (#163).

**[4.4.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.0) — keep the desktop app running when you close its window, readable dropdowns in dark mode, and `vim` works in the terminal.** *Options → Appearance* has a new, opt-in switch: with it on, closing the window leaves SSH Manager in the system tray (Windows, Linux) or the menu bar (macOS), so approval requests still reach you; nothing changes until you turn it on. Native `<select>` menus are no longer light text on a white menu in dark mode on Windows and Linux, and vim no longer freezes the interface's terminal on its first screen. From @AnA-0823 (#173, #174) and @congzhou09 (#175). See the [CHANGELOG](CHANGELOG.md#440---2026-11-26).

**[4.3.6](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.3.6) — a security fix: a project folder's `.env` could run a command on your machine.** The `.env` of the folder an MCP client was started in could define a server whose `PROXYCOMMAND` ran when a tool connected to it, before any SSH login and whatever the server's mode. That `.env` is no longer read unless you placed it (`~/.ssh-manager/.env`, your home's, the install folder's) or set `SSH_MANAGER_TRUST_PROJECT_ENV=1` in the environment of the engine; the engine says which file it left unread. If your servers were in a `.env` next to the project, move it to `~/.ssh-manager/.env` or name it with `SSH_ENV_PATH`. Reported by @Pythame (GHSA-wxcj-q5hp-wjrw). See the [CHANGELOG](CHANGELOG.md#436---2026-11-25).

**[4.3.5](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.3.5) — a security fix: `restricted` and `readonly` modes could be made to run a command their patterns deny.** A shell rewrites a word before it runs it (`r""m`, `r\m` and `r${x}m` are all `rm`), and the patterns were tested on the text as typed, so a denied command could ride behind an allowed launcher such as `find -exec` or `xargs`. Every command is now also tested as the shell reads it. If you use `restricted` or `readonly` mode, upgrade. Reported by @Pythame (GHSA-4fp4-fggm-cf5c). See the [CHANGELOG](CHANGELOG.md#435---2026-11-25).

**[4.3.4](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.3.4) — a security fix: `ssh_download` could write any file on your machine, even from a `readonly` server.** An agent that could not run a command on a `readonly` or `restricted` server could still have a file it had put on the server downloaded over `~/.zshrc` or into `~/.ssh/authorized_keys`. The local side of a transfer now has a transfer root: `readonly` and `restricted` servers download into `~/.ssh-manager/transfers`, and any server can name its own folder with `TRANSFER_ROOT`. If you download from such a server to a folder of your own, set `TRANSFER_ROOT` to it. (GHSA-2v9g-gm8g-mxgj) See the [CHANGELOG](CHANGELOG.md#434---2026-11-23).

**[4.3.3](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.3.3) — a security fix: `restricted` mode could be made to run a command its allowlist never saw.** A comment, a here-document, an ANSI-C quote (`$'…'`) or a parenthesis could hide a command from the check while the shell ran it. The allowlist now reads comments as comments and refuses those constructs, with a reason. Servers in `readonly` mode and servers without a mode are unaffected; if you use `restricted` mode, upgrade. Reported by @Fastyyy123 (GHSA-86xm-rv3h-r4f2). See the [CHANGELOG](CHANGELOG.md#433---2026-11-21).

**[4.3.2](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.3.2) — a command that fails no longer stays "running" on the Live page.** When a call threw instead of returning (a timeout, a dropped connection), or when the engine was closed mid-command, the Live entry read "running" until the control plane restarted. It now ends, as `exit -1`. Display only: nothing about the commands themselves changes. Found and traced by @TillNano (#159). See the [CHANGELOG](CHANGELOG.md#432---2026-11-21).

**[4.3.1](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.3.1) — a security fix: the approval card shows what a deploy or an upload will do.** A request without a command line used to read "(no command)", so a deploy could be approved without seeing its files, their target paths or its `restart` command. The card now shows them. Nothing else changes; upgrade. Reported by @Fastyyy123 (GHSA-vx67-5jmh-4xq2). See the [CHANGELOG](CHANGELOG.md#431---2026-11-20).

**[4.3.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.3.0) — French and Japanese interfaces, and the agent key in the server form.** The interface and the desktop menus now come in Français and 日本語 next to English and 简体中文 (*Options → Appearance → Language*; the Japanese is @zenk-sugimoto's), and a new language is three files and one command (`npm run lang -- add <code>`, see [Adding a language](ui/README.md#adding-a-language)). The server form has an *Agent public key* field, so a server can use one identity of your SSH agent without its private key reaching the engine (asked for by @TillNano), and Live and Activity show a command in full instead of cutting it off (@congzhou09). See the [CHANGELOG](CHANGELOG.md#430---2026-11-19).

**[4.2.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.2.0) — a Chinese interface, a fuller audit log, and a guard against raw ssh.** The interface and the desktop menus come in 简体中文 (*Options → Appearance → Language*; thanks to @xutianhao6). With `AUDIT_LOG` on, every tool now records what it did, not only a few. `ssh_execute` can start a long job in the background (`background: true`, an idea from @SEU-zhc), and the opt-in `ssh-manager guard` keeps an agent from running `ssh` in its own shell, where approval and audit do not apply (an idea from @fyq163). Fixed, thanks to @jaredshuai's fork: **backups that reported success when the dump had failed** (an empty archive, every night from `ssh_backup_schedule`), a corrupt archive restored in part, MongoDB backups that could not be restored, `ssh-manager server remove` deleting a look-alike server, editing a server turning read-only into unrestricted, remote tunnels that never worked, a database password in the audit log, and six simultaneous calls opening six connections. `ssh-manager codex setup` now exists. A tool that fails now sets `isError` in its reply. See the [CHANGELOG](CHANGELOG.md#420---2026-11-13).

**[4.1.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.1.0) — choose the agent key per server, and sudo in the audit log.** A server can name the one key of your SSH agent it uses, so an agent that holds many keys (a password manager's, say) no longer runs into `MaxAuthTries` before the right one is offered (thanks to @RebornOnce, [#128](https://github.com/bvisible/mcp-ssh-manager/pull/128)); with `AUDIT_LOG` on, `ssh_execute_sudo`, downloads, group commands and commands sent to a session now record what they did, never the sudo password ([#134](https://github.com/bvisible/mcp-ssh-manager/pull/134), thanks to @orshih6, reported by @revert12); [`llms-install.md`](llms-install.md) lets an agent set the server up for you; dependencies refreshed. Nothing to change on upgrade. See the [CHANGELOG](CHANGELOG.md#410---2026-11-13).

**[4.0.3](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.3) — a security release; upgrade.** `ssh_db_query`, the read-only tool, could run shell commands on the server through the `psql` and `mysql` clients' own commands (`\!`), including on servers in `readonly` or `restricted` mode ([GHSA-qmf5-hrhv-5hjm](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-qmf5-hrhv-5hjm), reported by @orshih6). Every version before it is affected. A MySQL query must now be one line without backslashes. See the [CHANGELOG](CHANGELOG.md#403---2026-11-05).

**[4.0.2](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.2) — commands reach a Mac, and the desktop terminal is your own.** Commands sent to a macOS server no longer fail with `timeout: command not found` before they start (thanks to Henrik Tilly, [#115](https://github.com/bvisible/mcp-ssh-manager/pull/115)); the desktop terminal starts a login shell, so what Homebrew installed is found as in Terminal or Warp, and PowerShell on Windows; keystrokes reach the shell in the order they were typed; dependencies refreshed. Nothing to change on upgrade.

**[4.0.1](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.1) — the application tells you about updates.** *Options → Updates*, a mark on the sidebar and a notification once per version, so a new release no longer goes unnoticed in a menu you never open; a tidier Servers toolbar; the interface is built when the package is made rather than committed (what you install is byte for byte the same); and the npm, registry and GitHub descriptions say what V4 is. No change to the engine's behaviour.

**[4.0.0](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.0.0) — the control plane.** See what an agent is running on your servers, with its output, and stop it before it runs. A desktop application for macOS, Windows and Linux, installed from the engine with `ssh-manager app`; an encrypted vault for credentials; human approval per server; a shell on your own machine alongside the remote ones. Everything new is opt-in — an npm install upgraded from 3.8.x keeps behaving as 3.8.x, which [a test installs from the registry and proves](docs/TESTING-V4.md). The Windows application is not code-signed in this release. [What changes and how to go back](docs/MIGRATION.md).

**v3.8.7 — a security release; upgrade.** Two advisories fixed: a partial server name or an alias escaped `readonly` and `restricted` mode ([GHSA-mq9f-5385-rjf4](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-mq9f-5385-rjf4)), and `ssh_backup_restore`'s `backupId` ran commands on the server ([GHSA-2wjh-xm9c-7qf9](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-2wjh-xm9c-7qf9)). See the [CHANGELOG](CHANGELOG.md#387---2026-10-25).

**v3.8.6 — a security release; upgrade.** Six advisories fixed. The default `on-error` hook let any SSH server you connect to run a command on your machine; `restricted` mode only checked how a line started; `ssh_db_query` could write; host keys were never compared. See the [CHANGELOG](CHANGELOG.md#386---2026-10-08).

**v3.8.5 — a security release.** Three command-injection advisories fixed, one of which defeated `readonly` mode. Upgrade if you use `ssh_backup_*`, `ssh_db_dump`, `ssh_service_status` or `ssh_tail`.

- **RCE bypassing `readonly` / `restricted`** ([GHSA-m793-whw6-f537](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-m793-whw6-f537)) — `ssh_service_status` and `ssh_tail` are read-only, so they stay enabled on servers you locked down, and neither quoted its arguments nor consulted the policy layer. A service name like `nginx; id > /tmp/pwned` executed.
- **RCE through `ssh_db_dump`** ([GHSA-796j-h5q5-jx6p](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-796j-h5q5-jx6p)) — the `stat` run after the dump interpolated the output path raw. The v3.6.7 patch had stopped one line short.
- **RCE through every `ssh_backup_*` tool** ([GHSA-qwwm-vrm9-4mw8](https://github.com/bvisible/mcp-ssh-manager/security/advisories/GHSA-qwwm-vrm9-4mw8)) — `backup-manager.js` had zero shell escaping across its nine builders while `database-manager.js` had 95.

Quoting now lives in one module so "did this builder quote its inputs?" has a single answer.

[Full changelog, every release back to v1.0.0 →](CHANGELOG.md)

---

<div align="center">

**[Documentation](docs/)** · **[Changelog](CHANGELOG.md)** · **[Security policy](SECURITY.md)** · **[Roadmap](ROADMAP-V4.md)** · **[Issues](https://github.com/bvisible/mcp-ssh-manager/issues)**

<br>

Built on the [Model Context Protocol](https://modelcontextprotocol.io), with [ssh2](https://github.com/mscdex/ssh2) doing the hard part.
MIT licensed — see [LICENSE](LICENSE).

<br>

Made with ❤️ for the Claude Code community

<br><br>

<a href="https://glama.ai/mcp/servers/@bvisible/mcp-ssh-manager">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@bvisible/mcp-ssh-manager/badge" alt="SSH Manager MCP server" />
</a>

</div>

## Also from us

**[Relais](https://github.com/bvisible/relais)**: several Claude accounts on one Mac, one workspace. Switch Claude Desktop and Claude Code between your work and personal accounts in one click, keep every conversation, and see each account's limits. Free and open source, for macOS.

## Validation before a release

The [V4 testing guide](docs/TESTING-V4.md) describes the offline suites, real npm
3.8.5 → V4 → rollback checks, browser flows, and platform release gates.
Use the [final V4 test guide](docs/FINAL-TEST-V4.md) to review the actual npm
package or desktop candidate with a disposable profile before publication.
