# Security Policy

## Supported Versions

Only the latest published `mcp-ssh-manager` release on npm receives security fixes.
Please upgrade to the newest version before reporting an issue.

| Version | Supported |
| ------- | --------- |
| latest  | ✅        |
| older   | ❌        |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues,
discussions, or pull requests.**

Report privately through either channel:

- **GitHub Private Vulnerability Reporting** (preferred) — open the
  [**Security** tab](https://github.com/bvisible/mcp-ssh-manager/security/advisories)
  of this repository and click **Report a vulnerability**. This keeps the report,
  discussion, and any resulting advisory private until a fix is released.
- **Email** — <security@neoservice.ai> (or <jeremy@bvisible.ch>).

Please include, as far as you can:

- the affected version and the affected tool(s) or source area,
- a description of the vulnerability and its impact,
- a minimal proof of concept or reproduction steps, and
- any suggested remediation.

To keep proof-of-concept work safe, validate against **local package source and
your own owned test boundary** — do not exercise third-party hosts or
maintainer infrastructure.

## Disclosure Process

- We aim to acknowledge a report within **72 hours**.
- We will confirm the issue, determine affected versions, and prepare a fix,
  keeping you informed along the way.
- Fixes are released as a new npm version accompanied by a
  [GitHub Security Advisory](https://github.com/bvisible/mcp-ssh-manager/security/advisories)
  (with a CVE where warranted).
- We are happy to **credit reporters** in the advisory and release notes.
  Let us know the name/handle you would like used, or if you prefer to remain anonymous.

## Scope Notes

`mcp-ssh-manager` executes commands on remote hosts on behalf of an AI assistant. What a server allows is set per
server, and not every setting is a barrier. The ones that are decide what is a vulnerability.

**Please report in private**, whatever the version it started in:

- a server with **strict reads** on (`STRICT_READS`, since 4.11.0) that runs something other than a read, or runs a command its
  list does not know;
- a server in `restricted` mode that runs a command none of its allow patterns matches, or writes a file through a redirection;
- a tool that the mode of the server disables and that runs anyway;
- an argument of a tool that becomes a command on the server (`ssh_db_list`, `ssh_tail`, `ssh_service_status`…), and a query that
  `ssh_db_query` accepts and that writes;
- an approval that is skipped, or asked for something else than what runs;
- a file written or read on your own machine outside the folder that the settings allow, or a secret of the vault that leaks;
- anything that lets a server, a cloned repository or a web page act on the machine that runs the engine.

**Please open a public issue**, as for any bug:

- a command line that writes and that **`readonly` lets through while strict reads is off**. `readonly` names the commands
  that write, and a list of what is forbidden is never complete: it does not look into a script or an interpreter, and says so.
  It is a guard rail against accidents. We fix what is reported, in the next version, with a line in the changelog and no advisory.
  The same goes for approval of destructive requests, which uses the same list;
- a command that only reads and that a mode refuses.

Turn on strict reads where `readonly` has to hold, and connect with an account that cannot write where nothing may go wrong.
See [docs/SECURITY_MODES.md](docs/SECURITY_MODES.md#strict-reads-only-what-is-known-to-read-runs).

Two things are not defects of this project: what an account can do once a command is allowed, and what the programs of the server do
when they are asked to read (`ls` is the `ls` of that machine, `git status` follows the settings of that repository).
