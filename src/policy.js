/**
 * Per-server security policy evaluation.
 *
 * Three modes, opt-in per server via config (MODE field):
 *   - "unrestricted" (default): no change vs. pre-v3.5.0 behavior. Early-return.
 *   - "readonly":   blocks mutating tools entirely; for ssh_execute / ssh_execute_sudo /
 *                   ssh_execute_group / ssh_session_send, blocks commands matching the
 *                   built-in destructive denylist below.
 *   - "restricted": every command on the line (each part of a list or pipeline)
 *                   must match at least one ALLOW_PATTERNS regex, and neither the
 *                   line nor any of its commands may match a DENY_PATTERNS regex.
 *                   DENY wins over ALLOW. Command substitution and redirections
 *                   that write a file are refused: they run or change things the
 *                   patterns never see.
 *
 * `strictReads` (STRICT_READS) is a switch on top of the mode: only what is known to read runs, and what nobody
 * listed is refused. The two modes above judge what they know, and let the rest of a command line through or leave
 * it to the patterns; this one does not.
 *
 * Returns { allowed: boolean, reason?: string } — never throws. Callers translate
 * a refusal into an MCP-level error response.
 */

import { logger } from './logger.js';
import { powershellReadings, readApartByPowerShell } from './powershell-reading.js';
import { whyNotARead } from './reading-commands.js';
import { cmdletWrites, writingCommand } from './readonly-commands.js';
import { commandReadings, commandsIn, commandWordProblem, nameSetBy, splitShellCommand } from './shell-segments.js';

const MODE_UNRESTRICTED = 'unrestricted';
const MODE_READONLY = 'readonly';
const MODE_RESTRICTED = 'restricted';

export const VALID_MODES = new Set([MODE_UNRESTRICTED, MODE_READONLY, MODE_RESTRICTED]);

// Tools that mutate remote state and are unconditionally blocked in readonly mode.
// Read-only tools (ssh_download, ssh_list_servers, ssh_health_check, ssh_db_query, ssh_tail,
// ssh_monitor, ssh_history, ssh_*_list, ssh_*_status, ssh_db_list) are not listed and
// pass through.
export const READONLY_BLOCKED_TOOLS = new Set([
  'ssh_upload',
  'ssh_deploy',
  'ssh_sync',
  'ssh_execute_sudo',
  'ssh_backup_create',
  'ssh_backup_restore',
  'ssh_backup_schedule',
  'ssh_db_import',
  'ssh_db_dump',
  'ssh_key_manage',
  'ssh_alert_setup',
  'ssh_process_manager',
]);

// Tools whose command argument we want to filter against the readonly built-in
// denylist and the restricted ALLOW/DENY regexes.
export const COMMAND_BEARING_TOOLS = new Set([
  'ssh_execute',
  'ssh_execute_sudo',
  'ssh_execute_group',
  'ssh_session_send',
]);

// Built-in destructive command regex denylist applied in readonly mode to any
// command passed to a COMMAND_BEARING_TOOL. Patterns are intentionally simple
// substring/word matches — not a security boundary, just a guard rail against
// accidental destructive commands when an operator opts a server into readonly.
//
// The common commands that write are judged by their name and options in
// readonly-commands.js. The server's own DENY_PATTERNS are refused on top of both.
//
// A command name is also read after `/bin/` and `/sbin/` (so `/usr/bin/rm`, and
// `./bin/rm` behind `find -exec`, are `rm`). They are the folders programs live
// in; a directory of any other name is not read as one, or `cat /etc/pam.d/su`
// would be a `su`.
// A program's verb can be preceded by options, and an option can take the next word as its
// value: `git -C dir reset --hard`, `apt-get -y install x`, `docker -H host stop x`,
// `systemctl --user stop x`. Up to six are read; the value is a word that is no option.
const OPTIONS = String.raw`(?:\s+-[^\s;&|<>]+(?:\s+[^\s;&|<>-][^\s;&|<>]*)?){0,6}`;
/** Where a command name can start: the line, a separator, or the folder programs live in. */
const AT_A_NAME = String.raw`(^|[\s;&|]|\/s?bin\/)`;
/** `name`, then its options, then what must follow them. */
const program = (name, rest) => new RegExp(`${AT_A_NAME}${name}${OPTIONS}\\s+${rest}`);
const DOCKER_OBJECTS = '(?:container|image|volume|network|builder|buildx|service|stack|swarm|secret|config|node|plugin|context|trust|manifest)';
const COMPOSE_STOPS = '(?:down|rm|stop|kill|restart|pause|unpause)';

const READONLY_DENY_REGEX = [
  /(^|[\s;&|]|\/s?bin\/)rm(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)rmdir(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)mv(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)dd(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)mkfs(\.|\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)chmod(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)chown(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)truncate(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)tee(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)sudo(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)su(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)kill(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)pkill(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)killall(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)shutdown(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)reboot(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)halt(\s|$)/,
  /(^|[\s;&|]|\/s?bin\/)poweroff(\s|$)/,
  program('systemctl', '(restart|stop|reload|start|enable|disable|mask)'),
  /(^|[\s;&|]|\/s?bin\/)service\s+\S+\s+(restart|stop|reload|start)/,
  // `docker container stop x` is `docker stop x`, and `docker compose down` stops them all (GHSA-fvqx-3723-q9wg).
  program('docker', '(rm|stop|restart|kill|prune|system)'),
  program('docker', `${DOCKER_OBJECTS}\\s+(?:rm|remove|stop|restart|kill|prune|pause|unpause|leave|disable)`),
  program('docker', `compose${OPTIONS}\\s+${COMPOSE_STOPS}`),
  program('docker-compose', COMPOSE_STOPS),
  program('apt(-get)?', '(install|remove|purge|upgrade|update)'),
  program('yum', '(install|remove|update|upgrade)'),
  program('dnf', '(install|remove|update|upgrade)'),
  program('pip3?', '(install|uninstall)'),
  program('npm', '(install|uninstall|publish)'),
  // `git reset --hard`, `git push --force` (or -f) and `git clean` with its force option, in any order of the
  // options (`clean -df`, `clean -d -f`, `clean --force`).
  program('git', String.raw`(reset(?:\s+[^\s;&|<>]+){0,6}?\s+--hard|push\s+(?!\s)(?:(?![\s;&|]git\s+push\s).)*?(?:--force|(?<=\s)-[A-Za-z]*f[A-Za-z]*(?=\s|$))|clean(?:\s+-[^\s;&|<>]*)*?\s+-{1,2}[A-Za-z-]*f[A-Za-z-]*(?=[\s;&|]|$))`),
  // `>|` overrides noclobber and `>&file` writes both streams to a file: `>` and a `|` or `&` before the path.
  />[|&]?\s*\/(?!dev\/null|dev\/stdout|dev\/stderr|tmp)/, // redirect to non-tmp/non-devnull file
  />>\s*\/(?!dev\/null|tmp)/,                          // append-redirect to non-tmp file
  /\|\s*sh(\s|$)/,
  /\|\s*bash(\s|$)/,
  /curl\s+(?!\s)(?:(?!curl\s)[^|])*\|\s*(sh|bash)/,
  /wget\s+(?!\s)(?:(?!wget\s)[^|])*\|\s*(sh|bash)/,
];

/**
 * Whether `readonly` lets a redirection write to this target, as the parser read it from the line.
 * Only the null device, the standard streams and a plain path below /tmp/ qualify. A target that is
 * relative, starts with `~`, holds a `..` segment, or is written with an expansion, a glob, a brace
 * or a quote the reader cannot resolve is somewhere else as far as the reader can tell: `$$`, the
 * process number, is the one expansion that is only digits.
 *
 * @param {string} target
 * @returns {boolean}
 */
function isReadonlyWriteTarget(target) {
  // A backslash that ends a line is removed by the shell before it reads on: `2>\<newline>/dev/null` is `2>/dev/null`.
  const joined = target.replace(/\\\n/g, '');
  const quoted = /^(["'])(.*)\1$/s.exec(joined);
  const plain = (quoted ? quoted[2] : joined).replace(/\$\$/g, '1');
  if (/^\/dev\/(?:null|stdout|stderr)$/.test(plain)) return true;
  if (!/^\/tmp\/[A-Za-z0-9._+@%=,:/-]+$/.test(plain)) return false;
  return !/(?:^|\/)\.\.(?:\/|$)/.test(plain);
}

/** How deep the commands held by options are followed, and how many of them on a line. */
const OPTION_DEPTH = 4;
const OPTION_COUNT = 200;

/**
 * The first command that writes, among those a line starts.
 * @param {{commands: string[][], overflow: boolean}} read
 * @param {boolean} windows
 * @returns {string|null|undefined}
 */
function commandThatWrites({ commands, overflow }, windows) {
  if (overflow) return 'a command among more than are read';
  /** @type {Map<string, boolean>} */
  const judged = new Map();
  let depth = 0;
  const context = {
    mayWrite: isReadonlyWriteTarget, windows, commandsIn,
    /** @param {string} line */
    commandsOf: line => commandReadings(line).commands().commands,
    /**
     * Whether a command held by an option would be refused as a line of its own. One that holds another, and so on, is
     * followed to a depth, and so many of them on a line: past that the line is refused.
     * @param {string} line
     */
    refuses: line => {
      const known = judged.get(line);
      if (known !== undefined) return known;
      if (depth >= OPTION_DEPTH || judged.size >= OPTION_COUNT) return true;
      judged.set(line, true);
      depth++;
      const { finds, commands: inner, unreadable, writes } = commandReadings(line);
      const found = inner();
      const refused = Boolean(unreadable) || found.overflow || READONLY_DENY_REGEX.some(finds) || writes.some(target => !isReadonlyWriteTarget(target))
        || found.commands.some(words => writingCommand(words, context) !== null);
      depth--;
      judged.set(line, refused);
      return refused;
    }
  };
  return commands.map(words => writingCommand(words, context)).find(Boolean);
}

/**
 * Compile a list of regex source strings into RegExp objects.
 * Invalid regexes are logged and skipped (returned list may be shorter than input).
 *
 * @param {string[]} patterns
 * @param {string} contextLabel - for log messages ("ALLOW" / "DENY")
 * @param {string} serverName
 * @returns {RegExp[]}
 */
function compilePatterns(patterns, contextLabel, serverName) {
  const compiled = [];
  for (const src of patterns) {
    if (!src || typeof src !== 'string') continue;
    try {
      compiled.push(new RegExp(src));
    } catch (err) {
      logger.warn(
        `Invalid ${contextLabel}_PATTERNS regex for server "${serverName}": /${src}/ — ignored (${err.message})`
      );
    }
  }
  return compiled;
}

// Per-server compiled-regex cache, keyed by server name. Patterns rarely change at runtime
// (they're loaded once from config), so this avoids recompiling on every tool call.
const compiledCache = new Map();

function getCompiledPatterns(serverConfig) {
  const key = serverConfig.name;
  const cached = compiledCache.get(key);
  // Cache invalidation: if the raw pattern strings change, drop the cached entry.
  if (
    cached &&
    cached.allowSrc === (serverConfig.allowPatterns || []).join('') &&
    cached.denySrc === (serverConfig.denyPatterns || []).join('')
  ) {
    return cached;
  }
  const allow = compilePatterns(serverConfig.allowPatterns || [], 'ALLOW', key);
  const deny = compilePatterns(serverConfig.denyPatterns || [], 'DENY', key);
  const entry = {
    allow,
    deny,
    allowSrc: (serverConfig.allowPatterns || []).join(''),
    denySrc: (serverConfig.denyPatterns || []).join(''),
  };
  compiledCache.set(key, entry);
  return entry;
}

// The address ssh_tunnel_create listens on when no localHost is given.
const TUNNEL_DEFAULT_HOST = '127.0.0.1';

/**
 * Is this a listening address that only this machine can reach?
 * An empty value is the tool's own default, 127.0.0.1. Anything else that is not
 * spelled as loopback (a wildcard, a LAN address, a name) is read as reachable
 * from elsewhere: a name could resolve to anything.
 * @param {unknown} host
 * @returns {boolean}
 */
function isLoopbackHost(host) {
  if (host === undefined || host === null || host === '') return true;
  if (typeof host !== 'string') return false;
  if (host.toLowerCase() === 'localhost' || host === '::1') return true;
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(octets) && octets.slice(1).every(octet => Number(octet) <= 255);
}

/**
 * ssh_tunnel_create under readonly and restricted: a tunnel that stays on this
 * machine (a local forward or a SOCKS proxy on loopback) is how a database or an
 * internal page is reached, and stays allowed. One that listens for other
 * machines, or a remote forward that opens a port on the server, is an exposure
 * these modes exist to prevent.
 * @param {any} serverConfig
 * @param {string} mode
 * @param {any} args - the tool arguments, as validated by the tool's schema
 * @returns {{ allowed: boolean, reason?: string }}
 */
function evaluateTunnelCreate(serverConfig, mode, args) {
  const refuse = why => ({
    allowed: false,
    reason: `Tool "ssh_tunnel_create" refused on server "${serverConfig.name}" (mode: ${mode}): ${why}.`,
  });
  if (!args || typeof args !== 'object') return refuse('the tunnel request could not be checked');
  if (args.type === 'remote') {
    return refuse('a remote forward opens a port on the server');
  }
  if (args.type !== 'local' && args.type !== 'dynamic') {
    return refuse(`the tunnel type ${JSON.stringify(args.type)} could not be checked`);
  }
  if (!isLoopbackHost(args.localHost)) {
    return refuse(`it would listen on ${JSON.stringify(args.localHost)}, and only ${TUNNEL_DEFAULT_HOST}, 127.x.x.x, ::1 or localhost keep it on this machine`);
  }
  return { allowed: true };
}

/**
 * The tools that run on a server with `strictReads`, besides the ones that carry a command. A tool that is not here is
 * refused, so a new one has to be placed. Not `ssh_tunnel_create`, which reaches services that can be written to, nor
 * `ssh_db_query`: a query can call a function of the database that no list knows.
 */
const STRICT_READ_TOOLS = new Set([
  'ssh_health_check', 'ssh_service_status', 'ssh_monitor', 'ssh_tail', 'ssh_db_list', 'ssh_backup_list', 'ssh_session_start',
  'ssh_connection_status', 'ssh_download', 'ssh_process_manager:read', 'ssh_alert_setup:read', 'ssh_key_manage:read',
]);

/**
 * The mode that applies. `strictReads` on a server without a mode makes it read only: somebody who turned it on did not
 * mean a server without limits.
 * @param {any} serverConfig
 * @returns {string}
 */
export function effectiveMode(serverConfig) {
  const mode = serverConfig?.mode || MODE_UNRESTRICTED;
  return serverConfig?.strictReads && mode === MODE_UNRESTRICTED ? MODE_READONLY : mode;
}

/**
 * What `strictReads` refuses, after the mode has let it through.
 * @param {any} serverConfig
 * @param {string} toolName
 * @param {string} [command]
 * @param {any} [args]
 * @returns {{allowed: boolean, reason?: string}}
 */
function evaluateStrictReads(serverConfig, toolName, command, args) {
  const refuse = (/** @type {string} */ what) => ({ allowed: false, reason: `${what}. This server only runs what is known to read.` });
  if (!COMMAND_BEARING_TOOLS.has(toolName)) {
    return STRICT_READ_TOOLS.has(toolName) ? { allowed: true }
      : refuse(`Tool "${toolName}" is disabled on server "${serverConfig.name}" (strict reads)`);
  }
  const refused = `Command refused on server "${serverConfig.name}" (strict reads)`;
  if (typeof command !== 'string') return refuse(`${refused}: no command was given`);
  if (args?.background) return refuse(`${refused}: a background job writes its output to a file on the server`);
  const why = whyNotARead(command, String(serverConfig.platform).toLowerCase() === 'windows');
  return why === null ? { allowed: true } : refuse(`${refused}: ${why}`);
}

/**
 * Whether commands on this server are checked or asked about before they run.
 * What is read then has to be what runs.
 * @param {any} serverConfig
 * @returns {boolean}
 */
export function commandsAreChecked(serverConfig) {
  if (effectiveMode(serverConfig) !== MODE_UNRESTRICTED) return true;
  return String(serverConfig?.approval ?? 'never').toLowerCase() !== 'never';
}

// A command has no use for a control character, and in a session one changes the
// line after it was checked: the shell's history characters are moved onto two
// of them (see session-manager.js). Tab and newline stay. The session turns CRLF
// into newlines before the check, so no carriage return is left here.
// eslint-disable-next-line no-control-regex
const SESSION_CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;
// For the other tools a lone carriage return matters: PowerShell ends a command there.
const LONE_CR = /\r(?!\n)/;

/**
 * Refuse a command holding characters that change what runs after it was read.
 * @returns {{ allowed: false, reason: string } | null}
 */
function rewritingCharacter(serverConfig, toolName, command) {
  if (typeof command !== 'string' || !COMMAND_BEARING_TOOLS.has(toolName)) return null;
  const mode = serverConfig?.mode;
  let why = null;
  if (toolName === 'ssh_session_send') {
    if (commandsAreChecked(serverConfig) && SESSION_CONTROL.test(command)) {
      why = 'it holds a control character or a lone carriage return, which a session may read as something other than what was checked';
    }
  } else if (mode && mode !== MODE_UNRESTRICTED && LONE_CR.test(command)) {
    why = 'it holds a lone carriage return, which some shells read as the start of another command';
  }
  return why ? { allowed: false, reason: `Command refused on server "${serverConfig.name}": ${why}.` } : null;
}

// A `windows` server hands the line to PowerShell or cmd.exe, while it is built and read here with the
// quoting of a Linux shell (GHSA-5cpg-vc9p-rf7p). On a server that checks what runs:
// PowerShell takes typographic quotes for quotes, and a backslash does not escape a quote there, so
// `Get-Date "a\"; other; \""` is one command to the check and two to PowerShell.
const WINDOWS_COMMAND_DIFFERENCE = /[\u2018-\u201e]|\\["']/;
// A value goes into the line in POSIX quotes, which cmd.exe does not read at all: only characters
// that mean nothing to either shell are accepted, and no word that would be taken for an option.
const WINDOWS_PLAIN_VALUE = /^[\p{Ll}\p{Lu}\p{Lt}\p{Lo}\p{M}\p{Nd} _.,:;+=@#~\-/\\*?[\](){}]*$/u;
const OPTION_WORD = /(^| )-(?=[^ ])/;
// Their strings reach no command line: SFTP paths, a session's label, a search of the local history.
const WINDOWS_UNQUOTED_TOOLS = new Set(['ssh_upload', 'ssh_download', 'ssh_session_start', 'ssh_history', 'ssh_tunnel_create']);

/** The first string in the arguments that a Windows shell could read as more than a value. */
function unsafeWindowsValue(value, name) {
  if (typeof value === 'string') {
    return WINDOWS_PLAIN_VALUE.test(value) && !OPTION_WORD.test(value) ? null : name;
  }
  if (!value || typeof value !== 'object') return null;
  for (const [key, inner] of Object.entries(value)) {
    const found = unsafeWindowsValue(inner, Array.isArray(value) ? name : key);
    if (found) return found;
  }
  return null;
}

/**
 * Refuse, on a checked `windows` server, what its shells would read differently from the check.
 * @returns {{ allowed: false, reason: string } | null}
 */
function windowsReading(serverConfig, toolName, command, args) {
  if (serverConfig?.platform !== 'windows' || !commandsAreChecked(serverConfig)) return null;
  let why = null;
  if (COMMAND_BEARING_TOOLS.has(toolName)) {
    if (typeof command === 'string' && WINDOWS_COMMAND_DIFFERENCE.test(command)) {
      why = 'the command holds a typographic quote, or a backslash before a quote, which PowerShell does not read as this check does';
    }
  } else if (toolName === 'ssh_db_query') {
    why = 'a query cannot be quoted for a Windows shell';
  } else if (!WINDOWS_UNQUOTED_TOOLS.has(toolName)) {
    // `server` names our own configuration entry, it reaches no command line.
    const rest = Object.fromEntries(Object.entries(args ?? {}).filter(([key]) => key !== 'server'));
    const name = unsafeWindowsValue(rest, '');
    if (name) why = `"${name}" holds a character or an option that a Windows shell could read as part of the command`;
  }
  return why ? { allowed: false, reason: `Tool "${toolName}" refused on server "${serverConfig.name}" (windows): ${why}.` } : null;
}

/**
 * Evaluate whether a tool invocation is allowed under the server's policy.
 *
 * Performance: in the common case (mode === 'unrestricted' or undefined), this
 * returns immediately with no allocations beyond the result object.
 *
 * @param {Object} serverConfig - the server config object from config-loader.js
 * @param {string} toolName     - MCP tool name (e.g. "ssh_execute")
 * @param {string} [command]    - optional command string for COMMAND_BEARING_TOOLS
 * @param {any} [args]          - the tool arguments, read only by ssh_tunnel_create
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function evaluatePolicy(serverConfig, toolName, command, args) {
  const verdict = evaluateMode(serverConfig, toolName, command, args);
  // Last, and only on what the mode lets through: the switch can refuse more, and never less.
  return verdict.allowed && serverConfig?.strictReads ? evaluateStrictReads(serverConfig, toolName, command, args) : verdict;
}

/**
 * What the mode of the server says. Same arguments and result as `evaluatePolicy`.
 * @param {any} serverConfig
 * @param {string} toolName
 * @param {string} [command]
 * @param {any} [args]
 * @returns {{ allowed: boolean, reason?: string }}
 */
function evaluateMode(serverConfig, toolName, command, args) {
  // Applies to approval too, which leaves the mode unrestricted.
  const rewritten = rewritingCharacter(serverConfig, toolName, command);
  if (rewritten) return rewritten;
  const windows = windowsReading(serverConfig, toolName, command, args);
  if (windows) return windows;

  // Backward-compat fast path: no server config, missing mode, or unrestricted mode
  // → identical behavior to pre-v3.5.0. Not a single regex is compiled or matched.
  const mode = effectiveMode(serverConfig);
  if (mode === MODE_UNRESTRICTED) {
    return { allowed: true };
  }

  if (mode === MODE_READONLY) {
    if (READONLY_BLOCKED_TOOLS.has(toolName)) {
      return {
        allowed: false,
        reason: `Tool "${toolName}" is disabled on server "${serverConfig.name}" (mode: readonly).`,
      };
    }
    if (toolName === 'ssh_tunnel_create') return evaluateTunnelCreate(serverConfig, mode, args);
    if (COMMAND_BEARING_TOOLS.has(toolName) && typeof command === 'string') {
      // The whole line, then each command in it, including those inside $(…)
      // and backticks: `echo $(rm -rf x)` has no space before its `rm`.
      // Each of them as the shell reads it too: `r\<newline>m`, `r""m` and `r${x}m` are `rm`.
      // And as the command it is inside a group: `(rm x)`, `{rm x}` and `if "rm" x` run `rm` (GHSA-c577-5jq9-pqq3).
      const { finds, commands, unreadable, writes } = commandReadings(command);
      if (unreadable) {
        return {
          allowed: false,
          reason: `Command refused on server "${serverConfig.name}" (mode: readonly): it uses ${unreadable}, which the destructive patterns cannot follow.`,
        };
      }
      const isWindows = serverConfig.platform === 'windows';
      const windowsTexts = isWindows ? powershellReadings(command) : [];
      /** @param {RegExp} re */
      const named = re => finds(re) || windowsTexts.some(text => re.test(text));
      // The form of a server offers denied patterns in this mode too: up to 4.7.0 they were read in `restricted` only.
      const denied = getCompiledPatterns(serverConfig).deny.find(named);
      if (denied) {
        return {
          allowed: false,
          reason: `Command refused on server "${serverConfig.name}" (mode: readonly): matches DENY pattern ${denied}.`,
        };
      }
      const destructive = READONLY_DENY_REGEX.find(named);
      if (destructive) {
        return {
          allowed: false,
          reason: `Command refused on server "${serverConfig.name}" (mode: readonly): matches built-in destructive pattern ${destructive}.`,
        };
      }
      // Where a redirection writes is read from the line, not matched as typed: `~/.ssh/authorized_keys`,
      // `/tmp/../etc/cron.d/x` and `note` are not absolute paths outside /tmp as typed, and each writes a file.
      const stray = writes.find(target => !isReadonlyWriteTarget(target));
      if (stray !== undefined) {
        return {
          allowed: false,
          reason: `Command refused on server "${serverConfig.name}" (mode: readonly): it redirects output to "${stray}", and readonly only lets a redirection write to /dev/null, /dev/stdout, /dev/stderr or a plain path under /tmp/.`,
        };
      }
      const writing = commandThatWrites(commands(), isWindows) ?? windowsTexts.map(cmdletWrites).find(Boolean);
      if (writing) {
        return {
          allowed: false,
          reason: `Command refused on server "${serverConfig.name}" (mode: readonly): "${writing}" changes something as it is used here.`,
        };
      }
    }
    return { allowed: true };
  }

  if (mode === MODE_RESTRICTED) {
    const { allow, deny } = getCompiledPatterns(serverConfig);

    // For non-command-bearing tools in restricted mode, fall back to readonly semantics
    // (block mutating tools, allow read-only tools). This means restricted mode is a
    // strict superset of readonly's tool-level blocks plus command-level allowlisting.
    if (!COMMAND_BEARING_TOOLS.has(toolName)) {
      if (READONLY_BLOCKED_TOOLS.has(toolName)) {
        return {
          allowed: false,
          reason: `Tool "${toolName}" is disabled on server "${serverConfig.name}" (mode: restricted blocks mutating tools by default).`,
        };
      }
      if (toolName === 'ssh_tunnel_create') return evaluateTunnelCreate(serverConfig, mode, args);
      return { allowed: true };
    }

    if (typeof command !== 'string') {
      // Defensive: command-bearing tool called without a command? Refuse.
      return {
        allowed: false,
        reason: `Tool "${toolName}" requires a command argument under restricted mode.`,
      };
    }

    const refuse = why => ({
      allowed: false,
      reason: `Command refused on server "${serverConfig.name}" (mode: restricted): ${why}.`,
    });

    // Each pattern is tested against every command on the line, not the line
    // as a whole: tested against the line, `^docker ps` only checked how it
    // started, and `docker ps; id` passed (GHSA-rfxw-26h6-7w42).
    const { segments, substitutions, problem } = splitShellCommand(command);

    // A DENY pattern is tested on what each command is as typed and on what the
    // shell makes of it: `r""m`, `r\m`, `r${x}m` and a backslash-newline inside the
    // name all run `rm` (GHSA-4fp4-fggm-cf5c). The ALLOW patterns stay on the text as typed.
    // `writes` holds the redirections of the script of `sh -c` and `eval` too, which are a line of their own.
    const { finds, unreadable, guessed, writes } = commandReadings(command);
    const denied = deny.find(finds);
    if (denied) return refuse(`matches DENY pattern ${denied}`);

    if (allow.length === 0) {
      return refuse('no ALLOW_PATTERNS configured — restricted mode requires an explicit allowlist');
    }

    if (problem) return refuse(`the command could not be checked (${problem})`);
    if (unreadable || guessed) return refuse(`the command could not be checked (${unreadable ?? guessed})`);
    if (substitutions.length) {
      return refuse('command substitution ($(…), backticks, <(…)) runs commands the allowlist cannot check');
    }
    if (writes.length) {
      return refuse(`redirecting output to "${writes[0]}" writes a file, which restricted mode does not allow`);
    }
    if (!segments.length) return refuse('empty command');
    // The segments are the commands of a Linux shell: on a `windows` server they have to be PowerShell's too.
    const apart = serverConfig.platform === 'windows' ? readApartByPowerShell(command) : null;
    if (apart !== null) {
      return refuse(`the command could not be checked (PowerShell may run something else from ${JSON.stringify(apart)} on: `
        + 'on a windows server, no backslash before an operator, no backtick, script block, stop-parsing token or string over two lines)');
    }

    for (const segment of segments) {
      const unsafeName = commandWordProblem(segment);
      if (unsafeName) return refuse(`the command could not be checked (${unsafeName})`);
      if (!allow.some(re => re.test(segment))) {
        return refuse(segments.length > 1
          ? `"${segment}" does not match any ALLOW_PATTERNS (every command in a list or pipeline must)`
          : 'does not match any ALLOW_PATTERNS');
      }
      // `printf -v y x` is `y=x`, which no pattern for `printf` shows (GHSA-6pw4-c688-mrx2).
      const name = nameSetBy(segment);
      if (name !== null) return refuse(`it sets the variable "${name}", as "${name}=value" would, and what a variable holds can decide what runs next`);
    }
    return { allowed: true };
  }

  // Unknown mode — fail-closed with a clear message rather than silently allowing.
  return {
    allowed: false,
    reason: `Unknown security mode "${mode}" for server "${serverConfig.name}". Valid: ${[...VALID_MODES].join(', ')}.`,
  };
}

// Exposed for tests only.
export function _clearCompiledCache() {
  compiledCache.clear();
}
