// Human-in-the-loop approval — the v4 control plane hook.
//
// The engine can pause an action and ask a person before touching a machine.
// That is the one thing a command line cannot offer well and the whole reason
// the control plane exists: `readonly` mode is a blunt yes/no decided in
// advance, while approval is a decision taken with the actual command in view.
//
// How it stays out of the way:
//
//   * **Off unless asked for.** No `approval` setting on a server, no socket
//     listening → this module is never consulted and nothing changes.
//   * **It cannot wedge an agent.** Every wait has a deadline, and what happens
//     at the deadline is configurable. A crashed control plane must fail one
//     action, not hang the session forever.
//   * **Secrets never travel.** The request carries the same sanitized view the
//     audit log records, so a password cannot leak into a UI or its logs.
//
// Protocol: one JSON object per line over a local stream socket. The engine
// writes a request and waits for a reply carrying the same `id`. Newline-
// delimited JSON keeps a control plane implementable in any language, and
// debuggable with `nc`.

import net from 'net';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import { READONLY_BLOCKED_TOOLS, COMMAND_BEARING_TOOLS, effectiveMode, evaluatePolicy } from './policy.js';
import { powershellReadings } from './powershell-reading.js';
import { onlyReads, onlyReadsOnWindows } from './reading-commands.js';
import { commandReadings } from './shell-segments.js';
import { logger } from './logger.js';

/** Never ask (default — v3 behaviour). */
const ASK_NEVER = 'never';
/** Ask only for actions that change or destroy remote state. */
const ASK_DESTRUCTIVE = 'destructive';
/** Ask for everything but what is known to read: a program nobody knows asks. */
const ASK_EXCEPT_READS = 'except-reads';
/** Ask for everything that reaches a machine. */
const ASK_ALWAYS = 'always';

export const VALID_APPROVAL_MODES = new Set([ASK_NEVER, ASK_DESTRUCTIVE, ASK_EXCEPT_READS, ASK_ALWAYS]);

// The tools that `except-reads` lets run, with the reading actions of the tools that also change something. A tool
// that is not here asks, so a new one has to be placed. A download is not: it writes a file on this machine.
const READING_TOOLS = new Set([
  'ssh_health_check', 'ssh_service_status', 'ssh_monitor', 'ssh_tail', 'ssh_db_list', 'ssh_db_query', 'ssh_backup_list',
  'ssh_session_start', 'ssh_connection_status', 'ssh_process_manager:read', 'ssh_alert_setup:read', 'ssh_key_manage:read',
]);

// These operations inspect local state or release resources that are already
// open. Closing a connection must remain possible when the approval UI is gone.
const APPROVAL_EXEMPT_TOOLS = new Set([
  'ssh_list_servers', 'ssh_history', 'ssh_session_list', 'ssh_session_close',
  'ssh_tunnel_list', 'ssh_tunnel_close', 'ssh_alias', 'ssh_command_alias',
  'ssh_hooks', 'ssh_profile', 'ssh_group_manage',
]);

// These two identify their targets through a session or a group, so their
// handlers apply the same gate after resolving each underlying server.
export const HANDLER_GATED_TOOLS = new Set(['ssh_session_send', 'ssh_execute_group']);

/** Whether this invocation only inspects local state or closes a connection. */
export function isApprovalExempt(toolName, args = {}) {
  return APPROVAL_EXEMPT_TOOLS.has(toolName)
    || (toolName === 'ssh_connection_status' && args.action !== 'reconnect')
    || (toolName === 'ssh_key_manage' && args.action === 'list');
}

/** Read actions on tools that also offer mutations retain readonly access. */
export function isReadOnlyAction(toolName, args = {}) {
  return (toolName === 'ssh_process_manager' && args.action !== 'kill')
    || (toolName === 'ssh_alert_setup' && args.action !== 'set')
    || (toolName === 'ssh_key_manage' && ['verify', 'check', 'list'].includes(args.action));
}

// sun_path limit for Unix domain sockets: 104 bytes on macOS/BSD, 108 on Linux.
// Take the smaller so a path that works on one platform works on both.
export const MAX_SOCKET_PATH = 104;

// Commands that destroy data or take a service down. Deliberately short: this
// decides what interrupts a human, and a list that cries wolf gets clicked
// through without reading, which is worse than no prompt at all.
const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*\s+)*-?[a-zA-Z]*[rf]/,
  // The long options, and the shorter forms GNU rm accepts of them (`--rec`, `--f`): `rm --recursive --force x`.
  // Stops where `rm` comes again, so that a long line repeating it is read in linear time.
  /\brm\s+(?:(?!\brm\s)\S+\s+)*--(?:r|f|no-p)[a-z-]*(?=[\s=]|$)/,
  // Written so that each stops where the same name comes again: `.*` would take
  // quadratic time on a long line that repeats it.
  /\bdd\s+(?!\s)(?:(?!\bdd\s).)*?\bof=/,
  /\bmkfs(\.\w+)?\b/,
  /\b(shutdown|reboot|halt|poweroff)\b/,
  /\bsystemctl\s+(stop|disable|mask)\b/,
  /\b(drop|truncate)\s+(database|table|schema)\b/i,
  /\bchown\s+-R\b/,
  /\bchmod\s+-R\s+0?777\b/,
  // No \b before -F: a space and a hyphen are both non-word characters,
  // so there is no word boundary between them and the pattern never matched.
  /\b(?:iptables|nft)\b(?:(?!\b(?:iptables|nft)\b).)*?\s(-F|--flush|flush)(\s|$)/,
  /:\(\)\s*\{(?:(?!:\(\)\s*\{).)*?\}\s*;/,
];

// `$_` holds the last argument of the command before, so a line can complete a
// name with it (`echo m; r$_`) or make it one, which no reading follows. As a
// plain argument (`mkdir new && cd $_`) it does neither. Where it is followed as
// PowerShell or Perl would follow theirs (`$_.Name`, `$_ = …`), it is not one.
const NAME_FROM_LAST_ARGUMENT = new RegExp([
  /[A-Za-z]["']*\$\{?_(?![A-Za-z0-9_])/,
  /\$(?:\{_\}|_(?![A-Za-z0-9_]))["']*[A-Za-z]/,
  /(?:^|[;&|\n]|\b(?:then|do|else|if|while|exec|command|env|nohup|xargs)\b|-exec(?:dir)?\b)[ \t]*["']*\$\{?_(?![A-Za-z0-9_]|\}?["']*[ \t]*(?:[.=[]|->))/
].map(part => part.source).join('|'));

/**
 * Where the control plane listens.
 *
 * A Unix socket on POSIX, a named pipe on Windows. Both live outside the
 * project directory so a repository copy never carries one.
 * @returns {string} Socket path
 */
export function defaultSocketPath() {
  if (process.env.SSH_MANAGER_APPROVAL_SOCKET) return process.env.SSH_MANAGER_APPROVAL_SOCKET;
  if (process.platform === 'win32') return '\\\\.\\pipe\\mcp-ssh-manager-approval';
  const home = process.env.SSH_MANAGER_HOME || path.join(os.homedir(), '.ssh-manager');
  return path.join(home, 'approval.sock');
}

/**
 * Approval mode for a server, defaulting to never.
 * @param {any} serverConfig - Resolved server config
 * @returns {string} One of VALID_APPROVAL_MODES
 */
export function approvalMode(serverConfig) {
  // Only the vault reaches this field: ConfigLoader does not read `approval`
  // from a .env, a TOML file or the environment. An environment variable would
  // be the easiest of all to set from inside a compromised shell.
  const raw = serverConfig?.approval ?? ASK_NEVER;
  const normalized = String(raw).toLowerCase();
  if (!VALID_APPROVAL_MODES.has(normalized)) {
    logger.warn(`Unknown approval mode "${raw}", requiring approval`, {
      server: serverConfig?.name,
    });
    return ASK_ALWAYS;
  }
  return normalized;
}

/**
 * Would this action change remote state, or destroy something?
 *
 * Reuses the classification the security modes already rely on, so a tool
 * blocked by `readonly` is the same tool that prompts under `destructive`.
 * Creating a tunnel prompts too.
 *
 * @param {string} toolName - MCP tool name
 * @param {string} [command] - Command string, for command-bearing tools
 * @param {string} [platform] - The server's platform, `windows` for PowerShell
 * @returns {boolean} True when the action deserves a human
 */
export function isDestructive(toolName, command, platform) {
  if (READONLY_BLOCKED_TOOLS.has(toolName)) return true;
  // A tunnel opens a network path to or from the server. readonly still allows
  // one that stays on this machine, so it is not in that set, but a human is
  // asked before one opens.
  if (toolName === 'ssh_tunnel_create') return true;
  if (COMMAND_BEARING_TOOLS.has(toolName) && typeof command === 'string') {
    // On what the shell makes of the line, as well as on the line: `r""m` is `rm`.
    // PowerShell's `$_` is the object in the pipe, not the last argument.
    const windows = String(platform).toLowerCase() === 'windows';
    if (!windows && NAME_FROM_LAST_ARGUMENT.test(command)) return true;
    if (windows && powershellReadings(command).some(text => DESTRUCTIVE_COMMAND_PATTERNS.some(re => re.test(text)))) return true;
    // A line that could not be read to the end is one to ask about.
    const { finds, overflow } = commandReadings(command);
    return overflow || DESTRUCTIVE_COMMAND_PATTERNS.some(finds);
  }
  return false;
}

/**
 * Is this action known to read, and nothing else?
 *
 * The opposite question from `isDestructive`, with the opposite answer to what nobody knows: here it is no.
 * @param {any} serverConfig - Resolved server config
 * @param {string} toolName - MCP tool name
 * @param {string} [command] - Command string
 * @param {any} [args] - The tool arguments
 * @returns {boolean}
 */
function isKnownRead(serverConfig, toolName, command, args) {
  if (READING_TOOLS.has(toolName)) return true;
  // As root, even a read is worth a look: it reaches every file of the machine.
  if (!COMMAND_BEARING_TOOLS.has(toolName) || toolName === 'ssh_execute_sudo' || typeof command !== 'string') return false;
  // A job that is left running writes its output to a file on the server.
  if (args?.background) return false;
  const platform = serverConfig?.platform;
  const reads = String(platform).toLowerCase() === 'windows' ? onlyReadsOnWindows : onlyReads;
  // What the other lists refuse is no read either, should the two ever disagree.
  return reads(command) && !isDestructive(toolName, command, platform)
    && evaluatePolicy({ name: ASK_EXCEPT_READS, mode: 'readonly', platform }, toolName, command).allowed;
}

/**
 * Does this action need a human's decision?
 * @param {any} serverConfig - Resolved server config
 * @param {string} toolName - MCP tool name
 * @param {string} [command] - Command string
 * @param {any} [args] - The tool arguments
 * @returns {boolean} True when approval must be requested
 */
export function needsApproval(serverConfig, toolName, command, args) {
  const mode = approvalMode(serverConfig);
  if (mode === ASK_NEVER) return false;
  if (mode === ASK_ALWAYS) return true;
  if (mode === ASK_EXCEPT_READS) return !isKnownRead(serverConfig, toolName, command, args);
  return isDestructive(toolName, command, serverConfig?.platform);
}

/**
 * Is a control plane listening?
 *
 * Checked before every request rather than cached: the UI can be started and
 * stopped at any time, and a stale "yes" would make the engine wait on a socket
 * nobody is reading.
 *
 * @param {string} [socketPath] - Socket to test
 * @returns {boolean} True when something is there to ask
 */
export function isControlPlaneListening(socketPath = defaultSocketPath()) {
  if (process.platform === 'win32') return true; // named pipes: only connect() can tell

  // Unix sockets cap their path at sun_path — 104 bytes on macOS/BSD, 108 on
  // Linux. Past it, bind() fails with a misleading EADDRINUSE on a path where
  // nothing is listening, which costs an hour to diagnose. Say it plainly.
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
    logger.warn(
      `Approval socket path is ${Buffer.byteLength(socketPath)} bytes, over the ${MAX_SOCKET_PATH}-byte limit — `
      + 'no control plane can listen there. Set SSH_MANAGER_APPROVAL_SOCKET to a shorter path.',
      { socketPath }
    );
    return false;
  }

  try {
    return fs.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

/**
 * Ask the control plane to decide, and wait.
 *
 * @param {Object} request - What the human is being asked to approve
 * @param {Object} [options] - Socket path and deadline
 * @param {string} [options.socketPath] - Where to connect
 * @param {number} [options.timeoutMs] - How long to wait
 * @param {AbortSignal} [options.signal] - Aborted when the MCP client gives up on the request
 * @returns {Promise<{decision: 'allow'|'deny', reason?: string, source: string}>}
 *   `source` says who decided: the operator, the timeout default, or the client
 *   that cancelled.
 */
export function requestDecision(request, options = {}) {
  const socketPath = options.socketPath || defaultSocketPath();
  const { signal } = options;
  const timeoutMs = options.timeoutMs
    ?? Number(process.env.SSH_MANAGER_APPROVAL_TIMEOUT_MS || 120000);

  return new Promise(resolve => {
    let settled = false;
    /** @type {import('net').Socket|null} */
    let socket = null;

    // Every exit path goes through here, so the socket is closed exactly once
    // and a late reply can never resolve a promise twice.
    const finish = (decision, reason, source) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (socket) { socket.removeAllListeners(); socket.destroy(); }
      resolve({ decision, reason, source });
    };

    // A client that stopped waiting reads no answer. Closing the socket withdraws
    // the question, so approving it late cannot run what nobody waits for.
    const cancel = () => finish('deny', 'The client cancelled the request before a decision', 'cancelled');

    const timer = setTimeout(() => {
      // The deadline is the safety net: a control plane that crashed mid-review,
      // or an operator who walked away, must not leave the agent hanging.
      finish('deny', `No decision within ${timeoutMs}ms`, 'timeout');
    }, timeoutMs);

    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });

    try {
      socket = net.createConnection(socketPath);
    } catch (error) {
      finish('deny', `Cannot reach the control plane: ${error.message}`, 'error');
      return;
    }

    let buffer = '';

    socket.on('connect', () => {
      // With the deadline, so that the screen can say how long is left to answer.
      socket?.write(`${JSON.stringify({ ...request, timeoutMs })}\n`);
    });

    socket.on('data', chunk => {
      buffer += chunk.toString();
      // One JSON object per line; anything after the first complete line is
      // ignored, since one request has exactly one answer.
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline));
        if (reply.id !== request.id) {
          finish('deny', 'Control plane replied about a different request', 'error');
          return;
        }
        finish(
          reply.decision === 'allow' ? 'allow' : 'deny',
          reply.reason,
          'operator'
        );
      } catch (error) {
        finish('deny', `Unreadable reply: ${error.message}`, 'error');
      }
    });

    socket.on('error', error => {
      // No listener, wrong permissions, socket removed mid-flight. Denying is
      // the safe reading: approval was requested and did not happen.
      finish('deny', `Control plane unreachable: ${error.message}`, 'error');
    });

    socket.on('close', () => {
      finish('deny', 'Control plane closed the connection without deciding', 'error');
    });
  });
}

/**
 * Build the request handed to the control plane.
 *
 * @param {any} serverConfig - Resolved server config
 * @param {string} toolName - MCP tool name
 * @param {any} sanitizedArgs - Arguments, already stripped of secrets
 * @param {string} [command] - Command string
 * @returns {Object} The request object
 */
export function buildRequest(serverConfig, toolName, sanitizedArgs, command) {
  return {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    server: serverConfig?.name,
    host: serverConfig?.host,
    user: serverConfig?.user,
    mode: effectiveMode(serverConfig),
    tool: toolName,
    command,
    destructive: !isReadOnlyAction(toolName, sanitizedArgs) && isDestructive(toolName, command, serverConfig?.platform),
    args: sanitizedArgs,
  };
}
