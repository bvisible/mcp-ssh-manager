#!/usr/bin/env node

// First, so that SSH_LOG_STDERR=false is honoured before any other module prints.
import './quiet-stderr.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import SSHManager, { rsyncAgentAnnouncement } from './ssh-manager.js';
import { connectSSH, connectServer } from './ssh-connection.js';
import * as dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { envFileChoice, envFileProblem, expandHomePath, obeyedEnvFiles, projectEnvNotice } from './config-paths.js';
import { fileURLToPath } from 'url';
import { ServerConfigManager } from './server-config-manager.js';
import {
  getTempFilename,
  buildDeploymentStrategy,
  describeBackup,
  detectDeploymentNeeds
} from './deploy-helper.js';
import {
  resolveServerName,
  renamedFrom,
  addAlias,
  removeAlias,
  listAliases
} from './server-aliases.js';
import {
  expandCommandAlias,
  addCommandAlias,
  removeCommandAlias,
  listCommandAliases,
  suggestAliases
} from './command-aliases.js';
import {
  TIMEOUTS,
  truncateOutput,
  formatJSONResponse
} from './config.js';
import {
  initializeHooks,
  executeHook,
  toggleHook,
  listHooks
} from './hooks-system.js';
import {
  loadProfile,
  listProfiles,
  setActiveProfile,
  getActiveProfileName
} from './profile-loader.js';
import { logger } from './logger.js';
import { parseRsyncStats } from './rsync-stats.js';
import { toRsyncLocalPath, rsyncOperands, checkRemotePath, localRsyncEscapesPaths } from './rsync-path.js';
import {
  createSession,
  getSession,
  listSessions,
  closeSession
} from './session-manager.js';
import {
  setServerConfigProvider,
  getGroup,
  createGroup,
  updateGroup,
  deleteGroup,
  addServersToGroup,
  removeServersFromGroup,
  listGroups,
  executeOnGroup
} from './server-groups.js';
import {
  createTunnel,
  listTunnels,
  closeTunnel,
  closeServerTunnels
} from './tunnel-manager.js';
import {
  getHostKeyFingerprint,
  isHostKnown,
  getCurrentHostKey,
  removeHostKey,
  addHostKey,
  updateHostKey,
  hasHostKeyChanged,
  listKnownHosts,
  detectSSHKeyError,
  extractHostFromSSHError
} from './ssh-key-manager.js';
import {
  BACKUP_TYPES,
  DEFAULT_BACKUP_DIR,
  generateBackupId,
  getBackupMetadataPath,
  getBackupFilePath,
  backupExtension,
  assertSafeBackupId,
  buildReadMetadataCommand,
  buildEnsureBackupDirCommand,
  buildMySQLDumpCommand,
  buildPostgreSQLDumpCommand,
  buildMongoDBDumpCommand,
  buildFilesBackupCommand,
  buildRestoreCommand,
  createBackupMetadata,
  buildSaveMetadataCommand,
  buildListBackupsCommand,
  parseBackupsList,
  buildCleanupCommand,
  buildCronScheduleCommand,
  isCronSchedule
} from './backup-manager.js';
import {
  HEALTH_STATUS,
  buildServiceStatusCommand,
  parseServiceStatus,
  buildProcessListCommand,
  parseProcessList,
  buildKillProcessCommand,
  buildProcessInfoCommand,
  createAlertConfig,
  buildSaveAlertConfigCommand,
  buildLoadAlertConfigCommand,
  checkAlertThresholds,
  buildComprehensiveHealthCheckCommand,
  parseComprehensiveHealthCheck,
  resolveServiceName
} from './health-monitor.js';
import {
  DB_TYPES,
  buildMySQLDumpCommand as buildDBMySQLDumpCommand,
  buildPostgreSQLDumpCommand as buildDBPostgreSQLDumpCommand,
  buildMongoDBDumpCommand as buildDBMongoDBDumpCommand,
  mongoArchivePath,
  buildMySQLImportCommand,
  buildPostgreSQLImportCommand,
  buildMongoDBRestoreCommand,
  buildMySQLListDatabasesCommand,
  buildMySQLListTablesCommand,
  buildPostgreSQLListDatabasesCommand,
  buildPostgreSQLListTablesCommand,
  buildMongoDBListDatabasesCommand,
  buildMongoDBListCollectionsCommand,
  buildMySQLQueryCommand,
  buildPostgreSQLQueryCommand,
  buildMongoDBQueryCommand,
  isSafeQuery,
  countQueryRows,
  parseDatabaseList,
  parseTableList,
  parseSize,
  formatBytes
} from './database-manager.js';
import { loadToolConfig, isToolEnabled } from './tool-config-manager.js';
import { evaluatePolicy } from './policy.js';
import { buildBackgroundCommand, parseBackgroundStart } from './background-job.js';
import { needsApproval, isControlPlaneListening, requestDecision, buildRequest, defaultSocketPath, isApprovalExempt, isReadOnlyAction, HANDLER_GATED_TOOLS } from './approval.js';
import { shellQuote, shellPath, safeInteger, withRemoteTimeout, positional, databaseName, powershellQuote } from './shell-quote.js';
import { openStream, streamSocketPath } from './live-stream.js';
import { transferPolicy, confineLocalPath } from './transfer-paths.js';
import { ownFiles, writeTarget, syncTarget } from './own-files.js';
import { auditLog, sanitize } from './audit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envChoice = envFileChoice({ projectRoot: path.join(__dirname, '..') });
const envFilePath = envChoice.path;
// Said at startup and repeated wherever a missing server would otherwise be
// the only clue: an empty configuration used to fail without a word (#90).
const envProblem = envFileProblem(envChoice);
// quiet: since dotenv 17 every load is announced on the log otherwise.
const envFile = dotenv.config({ path: envFilePath, processEnv: {}, quiet: true });
const envFileValues = envFile.parsed || {};

function getRuntimeEnv(name) {
  return process.env[name] ?? envFileValues[name];
}

// Initialize logger
logger.info('MCP SSH Manager starting', {
  logLevel: getRuntimeEnv('SSH_LOG_LEVEL') || 'INFO',
  verbose: getRuntimeEnv('SSH_VERBOSE') === 'true',
  envFilePath
});

if (envProblem) logger.warn(envProblem);

// Load SSH server configuration
const serverConfigManager = new ServerConfigManager({
  envPath: envFilePath,
  tomlPath: getRuntimeEnv('SSH_CONFIG_PATH'),
  preferToml: getRuntimeEnv('PREFER_TOML_CONFIG') === 'true'
});

// What no transfer may write: this engine's own settings and program. Taken at
// each transfer, since a file or a link can appear while the server runs.
function engineFiles() {
  const installRoot = path.join(__dirname, '..');
  return ownFiles({
    vaultPath: serverConfigManager.vaultPath,
    tomlPath: serverConfigManager.tomlPath,
    envFiles: obeyedEnvFiles(envChoice, { projectRoot: installRoot }),
    // On Windows these are named pipes, not files.
    sockets: process.platform === 'win32' ? [] : [defaultSocketPath(), streamSocketPath()],
    installRoot,
  });
}

// Let the group layer read the loaded servers, so groups can be derived from
// each server's `group` field (and so the 'all' group also sees TOML servers).
setServerConfigProvider(() => serverConfigManager.servers);

try {
  const loadedServers = await serverConfigManager.loadInitial();
  logger.info(`Loaded ${Object.keys(loadedServers).length} SSH server configurations`);
} catch (error) {
  logger.error('Failed to load server configuration', { error: error.message });
}

// Initialize hooks system
try {
  await initializeHooks();
} catch (error) {
  logger.error('Failed to initialize hooks', { error: error.message });
}

// Load tool configuration
let toolConfig = null;
try {
  toolConfig = await loadToolConfig();
  const summary = toolConfig.getSummary();
  logger.info(`Tool configuration loaded: ${summary.mode} mode, ${summary.enabledCount}/${summary.totalTools} tools enabled`);
  if (summary.mode === 'all') {
    logger.info('💡 Tip: Run "ssh-manager tools configure" to reduce context usage in Claude Code');
  }
} catch (error) {
  logger.error('Failed to load tool configuration', { error: error.message });
  logger.info('Using default configuration (all tools enabled)');
}

// Map to store active connections
const connections = new Map();

// Map to store connection timestamps for timeout management
const connectionTimestamps = new Map();

// Connection timeout in milliseconds (30 minutes)
const CONNECTION_TIMEOUT = 30 * 60 * 1000;

// Keepalive interval in milliseconds (5 minutes)
const KEEPALIVE_INTERVAL = 5 * 60 * 1000;

// Map to store keepalive intervals
const keepaliveIntervals = new Map();

// Extra grace window so the remote `timeout` wrapper can exit cleanly
// and return its timeout exit code before the local SSH exec timeout fires.
const WRAPPED_COMMAND_TIMEOUT_GRACE_MS = 5000;

// Map to track proxy jump dependencies (target -> jump server)
const jumpDependencies = new Map();

// Tunnels own independent transports. Retain their original configuration for
// local lookup and disposal even if the vault is removed or becomes unreadable.
const tunnelConnections = new Map();

// One immutable configuration snapshot per tool invocation: a vault edit while
// a decision is pending must not redirect the approved action to another host.
const toolContext = new AsyncLocalStorage();

async function loadServerConfig() {
  return toolContext.getStore()?.servers || serverConfigManager.getServers();
}

// ── Per-server security policy plumbing (v3.5.0+) ──────────────────────────────
//
// Wire any handler that mutates remote state (or executes arbitrary commands)
// through the helpers below. They are *always* safe to call: for any server
// without a security mode configured (default `unrestricted`), evaluatePolicy()
// early-returns { allowed: true } and auditLog() is a no-op when AUDIT_LOG is
// absent — so pre-v3.5.0 configs see zero behavior change.

async function getServerConfig(serverName) {
  const servers = await loadServerConfig();
  const name = serverName && resolveServerName(String(serverName), servers);
  if (!name) {
    // A project .env left unread is named even when other servers loaded: the one asked for may be in it.
    throw new Error(`Server "${serverName}" not found${envProblem && (!Object.keys(servers).length || envChoice.skippedProject) ? ` (${envProblem})` : ''}`);
  }
  return servers[name];
}

// Apply policy + audit a denial in one shot. Returns null when allowed; returns
// an MCP error response object when denied (handler should `return` it directly).
async function applyServerPolicy(serverName, toolName, args, command) {
  const serverConfig = await getServerConfig(serverName);
  const readOnlyAction = isReadOnlyAction(toolName, args);
  const policy = evaluatePolicy(serverConfig, readOnlyAction ? `${toolName}:read` : toolName, command, args);
  if (!policy.allowed) {
    auditLog(serverConfig, toolName, args, policy);
    return {
      content: [
        {
          type: 'text',
          text: formatJSONResponse({
            server: serverName,
            tool: toolName,
            success: false,
            error: `Policy denied: ${policy.reason}`,
            code: -2,
          }),
        },
      ],
      isError: true,
    };
  }

  // Servers without approval retain the headless v3 path. Once approval is
  // enabled, an unavailable interface cannot count as the operator saying yes.
  if (needsApproval(serverConfig, readOnlyAction ? `${toolName}:read` : toolName, command, args)) {
    const decision = isControlPlaneListening()
      ? await requestDecision(buildRequest(serverConfig, toolName, sanitize(args), command),
        { signal: toolContext.getStore()?.signal })
      : { decision: 'deny', source: 'unavailable', reason: 'Approval is required; start ssh-manager control or the desktop app' };
    auditLog(serverConfig, toolName, args, {
      allowed: decision.decision === 'allow',
      reason: `approval ${decision.decision} (${decision.source})${decision.reason ? `: ${decision.reason}` : ''}`,
    });
    if (decision.decision !== 'allow') {
      return {
        content: [{ type: 'text', text: formatJSONResponse({
          server: serverConfig.name, tool: toolName, success: false,
          error: `Approval denied${decision.reason ? `: ${decision.reason}` : ''}`, code: -3,
        }) }],
        isError: true,
      };
    }
  }

  return null;
}

// A handler that records its own outcome (an exit code, one line per server)
// calls this after execution. Calling it also tells the shared guard, which
// audits every other tool itself, not to write a second line.
// No-op when AUDIT_LOG is not configured.
async function auditOk(serverName, toolName, args, executionResult) {
  const serverConfig = await getServerConfig(serverName);
  const scope = toolContext.getStore()?.audit;
  if (scope) scope.written = true;
  auditLog(serverConfig, toolName, args, { allowed: true }, executionResult);
}

/**
 * The outcome line for a tool that passed the policy gate and did not write its
 * own: success unless the handler threw or answered with isError. Only a denial
 * or an approval decision used to be recorded for these tools, so most of what
 * ran on a server left no trace. A broken audit file never changes the result.
 * @param {any} serverConfig
 * @param {string} toolName
 * @param {any} args
 * @param {any} result - The handler's reply, or null when it threw
 * @param {Error|null} [error] - What the handler threw
 */
function auditOutcome(serverConfig, toolName, args, result, error = null) {
  if (toolContext.getStore()?.audit?.written) return;
  try {
    const failed = !!error || result?.isError === true;
    const text = error ? error.message
      : failed ? String(result?.content?.find?.(item => item?.type === 'text')?.text ?? '') : '';
    auditLog(serverConfig, toolName, args, { allowed: true }, failed ? { success: false, error: text } : { success: true });
  } catch (auditError) {
    logger.warn('Could not write the audit outcome', { tool: toolName, error: auditError.message });
  }
}

// Execute command with timeout - using child_process timeout for real kill
/**
 * @param {any} ssh
 * @param {string} command
 * @param {{rawCommand?: boolean, platform?: string, execOptions?: Record<string, any>,
 *   [key: string]: any}} [options]
 * @param {number} [timeoutMs]
 */
async function execCommandWithTimeout(ssh, command, options = {}, timeoutMs = 30000) {
  // Pass through rawCommand and platform if specified. onStdout/onStderr ride
  // along in otherOptions to SSHManager.execCommand, which calls them as output
  // arrives — that is what makes live streaming possible without a second
  // execution path.
  const { rawCommand, platform = 'linux', ...otherOptions } = options;

  // Windows targets: encode the command as PowerShell -EncodedCommand (UTF-16
  // LE base64). This is the standard approach (used by Ansible / Chef / Puppet)
  // because cmd.exe's quoting rules are inconsistent across versions and break
  // commands containing $vars, $(...) subexpressions, double-quoted strings,
  // pipes, etc. Base64 sidesteps all escape issues entirely.
  if (platform === 'windows' && !rawCommand) {
    // Suppress progress (avoids CLIXML sentinels in stderr) + force UTF-8 stdout
    const prelude = '$ProgressPreference=\'SilentlyContinue\'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8;';
    const fullPSCommand = `${prelude} ${command}`;
    const utf16le = Buffer.from(fullPSCommand, 'utf16le');
    const b64 = utf16le.toString('base64');
    // -OutputFormat Text prevents stderr/info streams from being CLIXML-encoded
    const wrappedCommand = `powershell -NoProfile -OutputFormat Text -EncodedCommand ${b64}`;
    return ssh.execCommand(wrappedCommand, { ...otherOptions, execOptions: { ...(otherOptions.execOptions || {}) } });
  }

  // For commands that might hang, use the system's timeout command if available.
  // Note: the `!isWindows` guard that existed here previously is intentionally
  // removed. Windows targets return early above (the `if (platform === 'windows'
  // && !rawCommand)` block), so by the time execution reaches this line it is
  // guaranteed to be a Linux/macOS target. The behaviour is identical; the old
  // guard was made redundant by the early-return path.
  const useSystemTimeout = timeoutMs > 0 && timeoutMs < 300000 && !rawCommand; // Max 5 minutes, not for raw commands

  if (useSystemTimeout) {
    // The remote host's own `timeout` (or Homebrew's `gtimeout`), found on the
    // target rather than assumed: a stock Mac has neither, and every wrapped
    // command failed there with exit 127 (#115). See withRemoteTimeout.
    const wrappedCommand = withRemoteTimeout(command, Math.ceil(timeoutMs / 1000));

    try {
      const result = await ssh.execCommand(wrappedCommand, {
        ...otherOptions,
        timeout: timeoutMs + WRAPPED_COMMAND_TIMEOUT_GRACE_MS
      });

      // Check if timeout occurred (exit code 124 on Linux, 124 or 143 on Mac)
      if (result.code === 124 || result.code === 143) {
        throw new Error(`Command timeout after ${timeoutMs}ms: ${command.substring(0, 100)}...`);
      }

      return result;
    } catch (error) {
      // If timeout occurred, remove connection from pool
      if (error.message.includes('timeout')) {
        for (const [name, conn] of connections.entries()) {
          if (conn === ssh) {
            logger.warn(`Removing timed-out connection for ${name}`);
            connections.delete(name);
            connectionTimestamps.delete(name);
            if (keepaliveIntervals.has(name)) {
              clearInterval(keepaliveIntervals.get(name));
              keepaliveIntervals.delete(name);
            }
            // Force close the connection
            ssh.dispose();
            break;
          }
        }
      }
      // On a target with no timeout binary (a stock Mac) it is the client-side
      // limit that stops the command, and its message would name the wrapper and
      // the grace period: say what the caller sent and the limit they asked for.
      if (error.message.startsWith('Command timeout after')) {
        throw new Error(`Command timeout after ${timeoutMs}ms: ${command.substring(0, 100)}...`);
      }
      throw error;
    }
  } else {
    // No timeout or very long timeout, execute normally. Nothing is around the
    // command then: where commands are checked, SSHManager keeps a login shell that
    // is not a POSIX one from reading it by its own rules.
    return ssh.execCommand(command, { ...options, asTyped: true, timeout: timeoutMs });
  }
}

// Check if a connection is still valid
async function isConnectionValid(ssh) {
  try {
    return await ssh.ping();
  } catch (error) {
    logger.debug('Connection validation failed', { error: error.message });
    return false;
  }
}

// Setup keepalive for a connection
function setupKeepalive(serverName, ssh) {
  // Clear existing keepalive if any
  if (keepaliveIntervals.has(serverName)) {
    clearInterval(keepaliveIntervals.get(serverName));
  }

  // Set up new keepalive interval
  const interval = setInterval(async () => {
    try {
      const isValid = await isConnectionValid(ssh);
      if (!isValid) {
        logger.warn(`Connection to ${serverName} lost, will reconnect on next use`);
        closeConnection(serverName);
      } else {
        // Update timestamp on successful keepalive
        connectionTimestamps.set(serverName, Date.now());
        logger.debug('Keepalive successful', { server: serverName });
      }
    } catch (error) {
      logger.error(`Keepalive failed for ${serverName}`, { error: error.message });
    }
  }, KEEPALIVE_INTERVAL);

  // Don't let the keepalive timer keep the process alive on its own. As a stdio
  // MCP server we must exit when our transport closes; an active interval would
  // otherwise pin the event loop and leave the process orphaned.
  if (typeof interval.unref === 'function') interval.unref();

  keepaliveIntervals.set(serverName, interval);
}

// Close a connection and clean up
function closeConnection(serverName) {
  const normalizedName = serverName.toLowerCase();

  // Dependants and interactive sessions hold the old transport too.
  for (const [dependent, jump] of [...jumpDependencies]) {
    if (jump === normalizedName) closeConnection(dependent);
  }
  for (const session of listSessions()) {
    if (session.server === normalizedName) closeSession(session.id);
  }

  // Clear keepalive interval
  if (keepaliveIntervals.has(normalizedName)) {
    clearInterval(keepaliveIntervals.get(normalizedName));
    keepaliveIntervals.delete(normalizedName);
  }

  // Close SSH connection
  const ssh = connections.get(normalizedName);
  if (ssh) {
    ssh.dispose();
    connections.delete(normalizedName);
  }

  // Remove timestamp
  connectionTimestamps.delete(normalizedName);

  // Clean up jump dependency tracking
  jumpDependencies.delete(normalizedName);

  logger.logConnection(serverName, 'closed');
}

function openTunnelServers() {
  return Object.fromEntries(listTunnels().map(tunnel =>
    [tunnel.server, tunnelConnections.get(tunnel.id)?.config || {}]));
}

function disposeTunnelConnection(tunnelId) {
  const ssh = tunnelConnections.get(tunnelId);
  tunnelConnections.delete(tunnelId);
  ssh?.dispose();
}

// Clean up old connections
function cleanupOldConnections() {
  const now = Date.now();
  for (const [serverName, timestamp] of connectionTimestamps.entries()) {
    if (now - timestamp > CONNECTION_TIMEOUT) {
      logger.info(`Connection to ${serverName} timed out, closing`, { timeout: CONNECTION_TIMEOUT });
      closeConnection(serverName);
    }
  }
}

function connectionMatchesConfig(name, servers, seen = new Set()) {
  if (seen.has(name)) return false;
  seen.add(name);
  const ssh = connections.get(name);
  if (!ssh || !isDeepStrictEqual(ssh.config, servers[name])) return false;
  const jump = jumpDependencies.get(name);
  return !jump || connectionMatchesConfig(jump, servers, seen);
}

// Connections being established, by server. Six simultaneous calls on a cold
// engine used to open six SSH connections: every one was kept open, five of them
// unreachable once the last was stored, and the burst of logins is what a
// server's MaxStartups or fail2ban refuses.
/** @type {Map<string, Promise<any>>} */
const pendingConnections = new Map();

// Get or create SSH connection with reconnection support
async function getConnection(serverName) {
  const servers = await loadServerConfig();

  // Execute pre-connect hook
  await executeHook('pre-connect', { server: serverName });

  // Try to resolve through aliases first
  const resolvedName = resolveServerName(serverName, servers);

  if (!resolvedName) {
    const availableServers = Object.keys(servers);
    const aliases = listAliases();
    const aliasInfo = aliases.length > 0 ?
      ` Aliases: ${aliases.map(a => `${a.alias}->${a.target}`).join(', ')}` : '';
    throw new Error(
      `Server "${serverName}" not found. Available servers: ${availableServers.join(', ') || 'none'}.${aliasInfo}`
    );
  }

  const normalizedName = resolvedName;
  const serverConfig = servers[normalizedName];

  // A renamed host, credential, or jump configuration invalidates the pool.
  // Compare objects, never print or persist a credential-bearing signature.
  if (connections.has(normalizedName) && !connectionMatchesConfig(normalizedName, servers)) {
    closeConnection(normalizedName);
  }

  // Check if we have an existing connection
  if (connections.has(normalizedName)) {
    const existingSSH = connections.get(normalizedName);

    // Verify the connection is still valid
    const isValid = await isConnectionValid(existingSSH);

    if (isValid) {
      // Update timestamp and return existing connection
      connectionTimestamps.set(normalizedName, Date.now());
      return existingSSH;
    } else {
      // Connection is dead, remove it
      logger.info(`Connection to ${serverName} lost, reconnecting`);
      closeConnection(normalizedName);
    }
  }

  // Callers that arrive while a connection to this server is being established
  // wait for it instead of opening their own.
  const inProgress = pendingConnections.get(normalizedName);
  if (inProgress) return inProgress;
  const establishing = openConnection(serverName, normalizedName, serverConfig, servers);
  pendingConnections.set(normalizedName, establishing);
  try {
    return await establishing;
  } finally {
    pendingConnections.delete(normalizedName);
  }
}

/**
 * Open, register and return a new connection to a configured server.
 * @param {string} serverName - The name the caller used (for logs and hooks)
 * @param {string} normalizedName - The configured server it resolves to
 * @param {any} serverConfig
 * @param {Record<string, any>} servers
 */
async function openConnection(serverName, normalizedName, serverConfig, servers) {
  const ssh = new SSHManager(serverConfig);

  try {
    const jumpName = await connectSSH(ssh, servers, { resolveJump: getConnection });
    if (jumpName) jumpDependencies.set(normalizedName, jumpName);

    connections.set(normalizedName, ssh);
    connectionTimestamps.set(normalizedName, Date.now());

    // Setup keepalive
    setupKeepalive(normalizedName, ssh);

    logger.logConnection(serverName, 'established', {
      host: serverConfig.host,
      port: serverConfig.port,
      method: serverConfig.password ? 'password' : 'key',
      proxyJump: serverConfig.proxyJump || null,
      proxyCommand: serverConfig.proxyCommand ? '<set>' : null
    });

    // Execute post-connect hook
    await executeHook('post-connect', { server: serverName });
  } catch (error) {
    logger.logConnection(serverName, 'failed', { error: error.message });
    // Execute error hook
    await executeHook('on-error', { server: serverName, error: error.message });
    throw new Error(`Failed to connect to ${serverName}: ${error.message}`);
  }

  return connections.get(normalizedName);
}

// Server version reported to MCP clients — derived from package.json so it
// always reflects the real build instead of a literal that drifts across
// releases. Resolves both in-repo (src/../package.json) and installed, since
// package.json always sits at the package root.
function getServerVersion() {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    if (version) return version;
  } catch (error) {
    logger.warn('Could not read version from package.json', { error: error.message });
  }

  return '0.0.0-unknown';
}

// Create MCP server
const serverVersion = getServerVersion();
const server = new McpServer({
  name: 'mcp-ssh-manager',
  version: serverVersion,
});

logger.info('MCP Server initialized', { version: serverVersion });

/**
 * Helper function to conditionally register tools based on configuration
 * @param {string} toolName - Name of the tool
 * @param {any} schema - Tool schema (description + zod inputSchema)
 * @param {(args: any, extra?: any) => any} handler - Tool handler function
 */
function registerToolConditional(toolName, schema, handler) {
  if (isToolEnabled(toolName)) {
    const guarded = async (args, extra) => {
      // These handlers inspect local state or release existing resources. They
      // must remain usable during vault recovery; handlers that actually read
      // configuration (such as server listing) still load it explicitly.
      if (isApprovalExempt(toolName, args)) return handler(args, extra);
      const servers = await serverConfigManager.getServers();
      // `signal` is the client's: aborted when it cancels this call or times out.
      return toolContext.run({ servers, audit: { written: false }, signal: extra?.signal }, async () => {
        if (HANDLER_GATED_TOOLS.has(toolName)) {
          return handler(args, extra);
        }
        // Fail closed for newly added remote tools with an unresolved target.
        // Local tools must be explicitly exempted above.
        let config;
        let canonicalArgs;
        try {
          config = await getServerConfig(args.server);
          canonicalArgs = { ...args, server: config.name };
          const command = toolName === 'ssh_execute'
            ? expandCommandAlias(args.command) : args.command;
          // The handler runs what was checked, not what the alias file holds by
          // then: an alias rewritten while an approval is open cannot swap the command.
          if (toolName === 'ssh_execute') canonicalArgs.command = command;
          const denied = await applyServerPolicy(config.name, toolName, canonicalArgs, command);
          if (denied) return denied;
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
        // The handler runs outside the try above: what it throws still reaches
        // the SDK as before; it is only recorded on the way.
        let result;
        try {
          result = await handler(canonicalArgs, extra);
        } catch (error) {
          auditOutcome(config, toolName, canonicalArgs, null, error);
          throw error;
        }
        auditOutcome(config, toolName, canonicalArgs, result);
        return result;
      });
    };
    // The runtime zod schema validates args before this shared guard runs.
    server.registerTool(toolName, schema, /** @type {any} */ (guarded));
    logger.debug(`Registered tool: ${toolName}`);
  } else {
    logger.debug(`Skipped disabled tool: ${toolName}`);
  }
}

// Register available tools
registerToolConditional(
  'ssh_execute',
  {
    description: 'Runs a shell command over SSH on a named configured server and returns stdout, stderr, and exit code. Mutates remote state depending on the command; not read-only. Expands command aliases before running. Uses the cwd parameter or, if omitted, the server configured default directory; adapts syntax for Linux versus Windows PowerShell targets. Timeout defaults to 120000 ms and is capped at 300000 ms. Under readonly mode destructive commands like rm or dd are refused; under restricted mode the command must match allow patterns. Output is truncated when very large. For a job that outlives the timeout (a training run, a long build) set background to true instead of using nohup yourself: it starts the command detached and returns at once with its pid and the log file it writes to; read that file with ssh_tail (follow: false) and check or stop the job with ssh_process_manager.',
    inputSchema: {
      server: z.string().describe('Server name from configuration'),
      command: z.string().describe('Command to execute'),
      cwd: z.string().optional().describe('Working directory (optional, uses default if configured)'),
      timeout: z.number().optional().describe('Command timeout in milliseconds (default: 120000, max: 300000)'),
      background: z.boolean().optional().describe('Start the command detached and return at once with { pid, logFile } instead of waiting for it; the timeout does not apply. For long jobs; not available on Windows targets.')
    }
  },
  async ({ server: serverName, command, cwd, timeout = TIMEOUTS.DEFAULT_COMMAND_TIMEOUT, background = false }) => {
    // Cap timeout at maximum allowed
    const cappedTimeout = Math.min(timeout, TIMEOUTS.MAX_COMMAND_TIMEOUT);

    // The shared guard expanded the aliases before the policy and the approval
    // looked at the command, so that a DENY regex cannot be dodged behind an
    // alias, and passed the result here. It is not expanded a second time:
    // the alias file may have changed since the operator said yes.
    const expandedCommand = command;

    try {
      const ssh = await getConnection(serverName);

      // Execute hooks for bench commands
      if (expandedCommand.includes('bench update')) {
        await executeHook('pre-bench-update', {
          server: serverName,
          sshConnection: ssh,
          defaultDir: cwd
        });
      }

      // Use provided cwd, or the server's configured defaultDir, or no cwd
      const servers = await loadServerConfig();
      const serverConfig = servers[serverName.toLowerCase()];
      const workingDir = cwd || serverConfig?.defaultDir;
      const platform = serverConfig?.platform || 'linux';

      // Build cwd-prefixed command using platform-appropriate syntax
      let fullCommand;
      if (workingDir) {
        if (platform === 'windows') {
          fullCommand = `Set-Location -LiteralPath ${powershellQuote(workingDir)}; ${expandedCommand}`;
        } else {
          fullCommand = `cd -- ${shellPath(workingDir)} && ${expandedCommand}`;
        }
      } else {
        fullCommand = expandedCommand;
      }

      if (background) {
        if (platform === 'windows') {
          throw new Error('background is not supported on Windows targets: start the job with Start-Process in the command');
        }
        const started = await execCommandWithTimeout(ssh, buildBackgroundCommand(fullCommand), { platform }, 15000);
        const job = parseBackgroundStart(started.stdout);
        await auditOk(serverName, 'ssh_execute', { command, cwd, background: true }, {
          code: started.code,
          success: !!job,
        });
        return {
          ...(job ? {} : { isError: true }),
          content: [
            {
              type: 'text',
              text: formatJSONResponse({
                server: serverName,
                command: fullCommand,
                background: true,
                success: !!job,
                pid: job?.pid,
                logFile: job?.logFile,
                error: job ? undefined : truncateOutput(started.stderr || 'The job did not start', 1000),
                note: job
                  ? 'The job runs detached from this SSH session. Read its output with ssh_tail (file: logFile, follow: false); check on it or stop it with ssh_process_manager (pid).'
                  : undefined,
              }),
            },
          ],
        };
      }

      // Log command execution
      const startTime = logger.logCommand(serverName, fullCommand, workingDir);

      // Mirror the command to the control plane while it runs, when one is
      // watching. openStream returns null otherwise, and every call below is
      // optional-chained — so this costs one stat() when nobody is looking.
      const live = openStream(serverName, fullCommand);
      let result;
      try {
        result = await execCommandWithTimeout(
          ssh,
          fullCommand,
          {
            platform,
            onStdout: live ? chunk => live.write('stdout', chunk) : undefined,
            onStderr: live ? chunk => live.write('stderr', chunk) : undefined,
          },
          cappedTimeout
        );
      } finally {
        // However the attempt ends, the window is told. A timeout or a dropped
        // connection throws, and without this the Live page kept the command on
        // "running" forever and the stream's socket stayed open. With no result
        // there is no exit code: end() reports -1, as the reply to the agent does.
        live?.end(result?.code);
      }

      // Log command result
      logger.logCommandResult(serverName, fullCommand, startTime, result);

      // Execute post-hooks for bench commands
      if (expandedCommand.includes('bench update') && result.code === 0) {
        await executeHook('post-bench-update', {
          server: serverName,
          sshConnection: ssh,
          defaultDir: cwd
        });
      }

      // Truncate output if too large to prevent Claude Code crashes
      const stdout = truncateOutput(result.stdout);
      const stderr = truncateOutput(result.stderr);

      await auditOk(serverName, 'ssh_execute', { command, cwd }, {
        code: result.code,
        success: result.code === 0,
      });

      return {
        content: [
          {
            type: 'text',
            text: formatJSONResponse({
              server: serverName,
              command: fullCommand,
              stdout: stdout,
              stderr: stderr,
              code: result.code,
              success: result.code === 0,
            }),
          },
        ],
      };
    } catch (error) {
      await auditOk(serverName, 'ssh_execute', { command, cwd }, {
        success: false,
        error: error.message,
      });
      logger.error('ssh_execute failed', {
        server: serverName,
        error: error.message
      });

      return {
        content: [
          {
            type: 'text',
            text: formatJSONResponse({
              server: serverName,
              success: false,
              error: truncateOutput(error.message, 1000),
              code: -1
            }),
          },
        ],
        isError: true
      };
    }
  }
);

registerToolConditional(
  'ssh_upload',
  {
    description: 'Uploads one local file to a remote destination path over SFTP on the named server, overwriting any existing remote file at that path. Mutates remote state and is not idempotent beyond replacing the target. Creates no backup. Requires the local file to exist. Does not use sudo, so the remote path must be writable by the configured SSH user. This tool is blocked entirely on servers set to readonly or restricted security mode. On a server with a transferRoot the local file must be inside that folder. For directory trees use ssh_sync instead.',
    inputSchema: {
      server: z.string().describe('Server name'),
      localPath: z.string().describe('Local file path'),
      remotePath: z.string().describe('Remote destination path')
    }
  },
  async ({ server: serverName, localPath, remotePath }) => {

    try {
      // With a transferRoot on the server, the local file must be inside it (readonly
      // and restricted servers never get here: the tool is refused for them).
      const policy = transferPolicy(await getServerConfig(serverName), 'ssh_upload');
      const source = policy ? confineLocalPath(policy, localPath, { direction: 'read' }) : localPath;
      const ssh = await getConnection(serverName);

      logger.logTransfer('upload', serverName, localPath, remotePath);
      const startTime = Date.now();

      await ssh.putFile(source, remotePath);

      const fileStats = fs.statSync(source);
      logger.logTransfer('upload', serverName, localPath, remotePath, {
        success: true,
        size: fileStats.size,
        duration: `${Date.now() - startTime}ms`
      });

      await auditOk(serverName, 'ssh_upload', { localPath, remotePath }, { success: true });

      return {
        content: [
          {
            type: 'text',
            text: `✅ File uploaded successfully\nServer: ${serverName}\nLocal: ${localPath}\nRemote: ${remotePath}`,
          },
        ],
      };
    } catch (error) {
      await auditOk(serverName, 'ssh_upload', { localPath, remotePath }, {
        success: false,
        error: error.message,
      });
      logger.logTransfer('upload', serverName, localPath, remotePath, {
        success: false,
        error: error.message
      });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Upload error: ${error.message}`,
          },
        ],
      };
    }
  }
);

registerToolConditional(
  'ssh_download',
  {
    description: 'Downloads one remote file from the named server to a local destination path over SFTP, overwriting any existing local file at that path. Affects only the local filesystem and is read-only on the remote side, so it stays allowed even on servers in readonly or restricted security mode, where the local path must be inside the transfer folder (~/.ssh-manager/transfers, or the transferRoot set on the server): a relative path is read from it, and anything outside it, or reached through a link, is refused. On other servers the local path is unrestricted unless a transferRoot is set. In every mode, SSH Manager\'s own files (its settings, hooks, vault and program) are never written. Reads the remote file using the configured SSH user, which must have permission to read it. Handles single files only; use ssh_sync for directories.',
    inputSchema: {
      server: z.string().describe('Server name'),
      remotePath: z.string().describe('Remote file path'),
      localPath: z.string().describe('Local destination path')
    }
  },
  async ({ server: serverName, remotePath, localPath }) => {
    try {
      // A server in readonly or restricted mode, or with a transferRoot, writes only
      // inside that folder: the file is received beside its place and moved there, so a
      // failed transfer never leaves half a file, and a link put there meanwhile is
      // replaced, not followed.
      const policy = transferPolicy(await getServerConfig(serverName), 'ssh_download');
      const target = policy ? confineLocalPath(policy, localPath, { direction: 'write' }) : localPath;
      const ssh = await getConnection(serverName);

      logger.logTransfer('download', serverName, remotePath, target);
      const startTime = Date.now();

      // Whatever the mode, never over a file this engine obeys (own-files.js).
      const landed = writeTarget(engineFiles(), target, { open: policy?.explicit ? [policy.root] : [] });
      if (policy) {
        const partial = `${landed}.part-${crypto.randomBytes(4).toString('hex')}`;
        try {
          await ssh.getFile(partial, remotePath);
          fs.renameSync(partial, landed);
        } catch (error) {
          fs.rmSync(partial, { force: true });
          throw error;
        }
      } else {
        await ssh.getFile(landed, remotePath);
      }

      const fileStats = fs.statSync(target);
      logger.logTransfer('download', serverName, remotePath, target, {
        success: true,
        size: fileStats.size,
        duration: `${Date.now() - startTime}ms`
      });

      await auditOk(serverName, 'ssh_download', { remotePath, localPath }, { success: true });

      return {
        content: [
          {
            type: 'text',
            text: `✅ File downloaded successfully\nServer: ${serverName}\nRemote: ${remotePath}\nLocal: ${target}`,
          },
        ],
      };
    } catch (error) {
      await auditOk(serverName, 'ssh_download', { remotePath, localPath }, {
        success: false,
        error: error.message,
      });
      logger.logTransfer('download', serverName, remotePath, localPath, {
        success: false,
        error: error.message
      });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Download error: ${error.message}`,
          },
        ],
      };
    }
  }
);

registerToolConditional(
  'ssh_sync',
  {
    description: 'Synchronizes files or directories between local and remote using rsync over SSH on the named server. Each of source and destination must carry a local: or remote: prefix and one side must be local and the other remote; with no prefix it assumes a push from local to remote. On Windows MCP hosts, provide native Windows local paths such as C:\\project or .\\project; the tool converts drive-letter and UNC paths to MSYS2 format before spawning rsync. Do not pre-convert a local path to /c/project because Node performs local filesystem checks using Windows path semantics. Mutates the destination. Setting delete true removes destination files absent from source, which is destructive; dryRun true previews without changing anything. Compression is on by default. Password authentication requires sshpass installed locally. Blocked on readonly or restricted servers. On a server with a transferRoot the local side must be inside that folder. A pull copies no symbolic link, and is refused into a folder that holds SSH Manager\'s own files (the home directory, for one) or a link to them. Timeout defaults to 30000 ms.',
    inputSchema: {
      server: z.string().describe('Server name from configuration'),
      source: z.string().describe('Source path with a "local:" or "remote:" prefix. On Windows, use a native local path such as "local:C:\\project" or "local:.\\project"; do not pre-convert it to MSYS2 /c/... syntax.'),
      destination: z.string().describe('Destination path with a "local:" or "remote:" prefix. On Windows, use a native local path such as "local:C:\\output" or "local:.\\output"; do not pre-convert it to MSYS2 /c/... syntax.'),
      exclude: z.array(z.string()).optional().describe('Patterns to exclude from sync'),
      dryRun: z.boolean().optional().describe('Perform dry run without actual changes'),
      delete: z.boolean().optional().describe('Delete files in destination not in source'),
      compress: z.boolean().optional().describe('Compress during transfer'),
      verbose: z.boolean().optional().describe('Show detailed progress'),
      checksum: z.boolean().optional().describe('Use checksum instead of timestamp for comparison'),
      timeout: z.number().optional().describe('Timeout in milliseconds (default: 30000)')
    }
  },
  async ({ server: serverName, source, destination, exclude = [], dryRun = false, delete: deleteFiles = false, compress = true, verbose = false, checksum = false, timeout = 30000 }) => {

    try {
      await getConnection(serverName);
      const servers = await loadServerConfig();
      const serverConfig = servers[serverName.toLowerCase()];

      // Check if sshpass is available for password authentication
      if (!serverConfig.keyPath && serverConfig.password) {
        // Check if sshpass is installed
        try {
          const { execSync } = await import('child_process');
          execSync('which sshpass', { stdio: 'ignore' });
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `❌ Error: ssh_sync with password authentication requires sshpass.\n\nThe server '${serverName}' uses password authentication.\nPlease install sshpass: brew install hudochenkov/sshpass/sshpass (macOS) or apt-get install sshpass (Linux)\n\nAlternatively, use ssh_upload or ssh_download for single file transfers.`
              }
            ]
          };
        }
      }

      // Determine sync direction based on source/destination prefixes
      const isLocalSource = source.startsWith('local:');
      const isRemoteSource = source.startsWith('remote:');
      const isLocalDest = destination.startsWith('local:');
      const isRemoteDest = destination.startsWith('remote:');

      // Clean paths
      const cleanSource = source.replace(/^(local:|remote:)/, '');
      const cleanDest = destination.replace(/^(local:|remote:)/, '');

      // Validate direction
      if ((isLocalSource && isLocalDest) || (isRemoteSource && isRemoteDest)) {
        throw new Error('Source and destination must be different (one local, one remote). Use prefixes: local: or remote:');
      }

      // If no prefixes, assume old format (local source to remote dest)
      const direction = (isLocalSource || (!isLocalSource && !isRemoteSource)) ? 'push' : 'pull';

      // Both paths reach rsync as operands. One that starts with "-" is read as
      // an rsync option, and `--rsh=<command>` runs that command on this machine
      // (GHSA-m727-8qhq-9f7f): refused here, before the local side is looked at.
      // The operands also go behind "--" (rsyncOperands), whatever gets past this.
      positional(direction === 'push' ? cleanSource : cleanDest, 'local path');
      positional(direction === 'push' ? cleanDest : cleanSource, 'remote path');
      // And the remote one goes through the shell of the target, unescaped with some versions of rsync.
      checkRemotePath(direction === 'push' ? cleanDest : cleanSource, localRsyncEscapesPaths);

      // Build rsync command. A pull is -a without -l: the far side chooses what
      // it sends, and rsync writes through a link it has just been sent, so out
      // of the folder checked below.
      const archive = direction === 'pull' ? '-rptgoD' : '-a';
      let rsyncOptions = [`${archive}vz`];

      if (!compress) {
        rsyncOptions = [`${archive}v`];
      }

      if (checksum) {
        rsyncOptions.push('--checksum');
      }

      if (deleteFiles) {
        rsyncOptions.push('--delete');
      }

      if (dryRun) {
        rsyncOptions.push('--dry-run');
      }

      // Always include --stats so we can parse transfer counts
      rsyncOptions.push('--stats');

      // Add exclude patterns
      exclude.forEach(pattern => {
        rsyncOptions.push('--exclude', pattern);
      });

      let localPath;
      let remotePath;

      // With a transferRoot on the server, the local side stays inside it. (readonly
      // and restricted servers never get here: the tool is refused for them.)
      const syncPolicy = transferPolicy(serverConfig, 'ssh_sync');
      if (direction === 'push') {
        localPath = syncPolicy ? confineLocalPath(syncPolicy, cleanSource, { direction: 'read', allowRoot: true }) : cleanSource;
        remotePath = cleanDest;

        // Check if local path exists
        if (!fs.existsSync(localPath)) {
          throw new Error(`Local path does not exist: ${localPath}`);
        }
      } else {
        localPath = syncPolicy ? confineLocalPath(syncPolicy, cleanDest, { direction: 'write', allowRoot: true }) : cleanDest;
        remotePath = cleanSource;
        // Never over a file this engine obeys (own-files.js). rsync is given the
        // path that was checked, not the one typed: it may read `..` differently.
        localPath = await syncTarget(engineFiles(), localPath, { open: syncPolicy ? [syncPolicy.root] : [] });
      }

      // Native Windows paths must remain unchanged for fs.existsSync() and
      // logging, but MSYS2 rsync expects drive paths such as /c/project/file.
      const rsyncLocalPath = toRsyncLocalPath(localPath);

      // Add SSH options for non-interactive mode
      const sshOptions = [];

      // Different options based on authentication method
      if (serverConfig.keyPath) {
        sshOptions.push('-o BatchMode=yes');           // No password prompts
        sshOptions.push('-o StrictHostKeyChecking=accept-new'); // Accept new keys, reject changed ones
        sshOptions.push('-o ConnectTimeout=10');        // Connection timeout

        const keyPath = expandHomePath(serverConfig.keyPath);
        sshOptions.push(`-i ${keyPath}`);
      } else {
        // With sshpass, we don't use BatchMode
        sshOptions.push('-o StrictHostKeyChecking=accept-new'); // Accept new keys, reject changed ones
        sshOptions.push('-o ConnectTimeout=10');
      }

      // port is a number (ConfigLoader parseInt's it), so comparing against the
      // string '22' never matched and every server got an explicit -p 22.
      // Announce the agent to this host when asked to, as the ssh2 channels
      // do; see rsyncAgentAnnouncement() for why this is SendEnv.
      const agentAnnouncement = rsyncAgentAnnouncement(serverConfig);
      sshOptions.push(...agentAnnouncement.sshOptions);

      if (serverConfig.port && serverConfig.port !== 22) {
        sshOptions.push(`-p ${serverConfig.port}`);
      }

      logger.info(`Starting rsync ${direction}`, {
        server: serverName,
        source: direction === 'push' ? localPath : remotePath,
        destination: direction === 'push' ? remotePath : localPath,
        dryRun,
        deleteFiles
      });

      const startTime = Date.now();

      // Execute rsync via spawn for non-blocking streaming
      const { spawn } = await import('child_process');

      return new Promise((resolve, reject) => {
        let output = '';
        let errorOutput = '';
        let killed = false;

        // Build command based on authentication method
        let rsyncCommand;
        let rsyncArgs = [];
        let processEnv = { ...process.env, ...agentAnnouncement.env };

        if (serverConfig.password) {
          // Use sshpass for password authentication
          rsyncCommand = 'sshpass';
          rsyncArgs.push('-p', serverConfig.password);
          rsyncArgs.push('rsync');

          // Add rsync options
          rsyncOptions.forEach(opt => rsyncArgs.push(opt));

          // Add SSH command
          const sshCmd = `ssh ${sshOptions.join(' ')}`;
          rsyncArgs.push('-e', sshCmd);
        } else {
          // Direct rsync for key authentication
          rsyncCommand = 'rsync';

          // Add rsync options
          rsyncOptions.forEach(opt => rsyncArgs.push(opt));

          // Add SSH command with all options
          const sshCmd = `ssh ${sshOptions.join(' ')}`;
          rsyncArgs.push('-e', sshCmd);

          processEnv.SSH_ASKPASS = '/bin/false';
          processEnv.DISPLAY = '';
        }

        // Add source and destination, behind "--" so neither can be an option
        rsyncArgs.push(...rsyncOperands(direction, rsyncLocalPath, `${serverConfig.user}@${serverConfig.host}:${remotePath}`));

        const rsyncProcess = spawn(rsyncCommand, rsyncArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: processEnv
        });

        // Set timeout
        const timer = setTimeout(() => {
          killed = true;
          rsyncProcess.kill('SIGTERM');
          reject(new Error(`Rsync timeout after ${timeout}ms`));
        }, timeout);

        // Collect output with size limit
        rsyncProcess.stdout.on('data', (data) => {
          const chunk = data.toString();
          output += chunk;
          // Limit output size to prevent memory issues
          if (output.length > 100000) {
            output = output.slice(-50000);
          }
        });

        rsyncProcess.stderr.on('data', (data) => {
          const chunk = data.toString();
          errorOutput += chunk;
          if (errorOutput.length > 50000) {
            errorOutput = errorOutput.slice(-25000);
          }
        });

        rsyncProcess.on('error', (err) => {
          clearTimeout(timer);
          reject(new Error(`Failed to start rsync: ${err.message}`));
        });

        rsyncProcess.on('close', (code) => {
          clearTimeout(timer);

          if (killed) {
            return; // Already rejected due to timeout
          }

          const duration = Date.now() - startTime;

          if (code !== 0) {
            logger.error(`Rsync ${direction} failed`, {
              server: serverName,
              exitCode: code,
              error: errorOutput,
              duration: `${duration}ms`
            });

            // Check if it's an SSH key error
            if (detectSSHKeyError(errorOutput)) {
              const hostInfo = extractHostFromSSHError(errorOutput);
              let errorMsg = `SSH host key verification failed for ${serverName}.\n`;

              if (hostInfo) {
                errorMsg += `Host: ${hostInfo.host}:${hostInfo.port}\n`;
              }

              errorMsg += '\n📍 To fix this issue:\n';
              errorMsg += '1. Verify the server identity\n';
              errorMsg += '2. Use \'ssh_key_manage\' tool with action \'verify\' to check the key\n';
              errorMsg += '3. Use \'ssh_key_manage\' tool with action \'accept\' to update the key if you trust the server\n';
              errorMsg += `\nOriginal error:\n${errorOutput}`;

              reject(new Error(errorMsg));
            } else {
              reject(new Error(`Rsync failed with exit code ${code}: ${errorOutput || 'Unknown error'}`));
            }
            return;
          }

          // Parse rsync output for statistics. Handles rsync 2.x/3.x wording,
          // GNU "bytes" vs openrsync "B" suffixes, and locale separators.
          const stats = parseRsyncStats(output, duration);

          logger.info(`Rsync ${direction} completed`, {
            server: serverName,
            direction,
            duration: `${duration}ms`,
            filesTransferred: stats.filesTransferred,
            totalSize: stats.totalSize,
            dryRun
          });

          // Format output
          let resultText = dryRun ? '🔍 Dry run completed\n' : '✅ Sync completed successfully\n';
          resultText += `Direction: ${direction === 'push' ? 'Local → Remote' : 'Remote → Local'}\n`;
          resultText += `Server: ${serverName}\n`;
          resultText += `Source: ${direction === 'push' ? localPath : remotePath}\n`;
          resultText += `Destination: ${direction === 'push' ? remotePath : localPath}\n`;
          if (direction === 'pull' && `${output}${errorOutput}`.includes('skipping non-regular file')) {
            resultText += 'Symbolic links were not copied: a pull creates none on this machine.\n';
          }

          if (stats.filesTransferred > 0) {
            resultText += `Files transferred: ${stats.filesTransferred}\n`;
            if (stats.totalSize > 0) {
              const sizeKB = (stats.totalSize / 1024).toFixed(2);
              resultText += `Total size: ${sizeKB} KB\n`;
            }
            if (stats.speed) {
              const speedKB = (stats.speed / 1024).toFixed(2);
              resultText += `Average speed: ${speedKB} KB/s\n`;
            }
          } else {
            resultText += 'No files needed to be transferred\n';
          }

          resultText += `Time: ${(duration / 1000).toFixed(2)} seconds\n`;

          if (verbose && output.length < 5000) {
            resultText += '\n📋 Sync statistics:\n';
            // Only show relevant stats lines
            const statsLines = output.split('\n').filter(line =>
              line.includes('Number of') ||
              line.includes('Total') ||
              line.includes('sent') ||
              line.includes('received')
            );
            if (statsLines.length > 0) {
              resultText += statsLines.join('\n');
            }
          }

          resolve({
            content: [
              {
                type: 'text',
                text: resultText
              }
            ]
          });
        });
      });
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Sync error: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_tail',
  {
    description: 'Reads the tail of a remote log file on the named server, optionally filtered by a grep pattern. Read-only; it does not modify remote state. Behavior depends on follow, which defaults to true: in follow mode it starts a streaming tail whose output is written to the server process stderr rather than returned, and the response only reports a session note, so to capture content directly set follow to false to get the last N lines back. The lines parameter defaults to 10.',
    inputSchema: {
      server: z.string().describe('Server name from configuration'),
      file: z.string().describe('Path to the log file to tail'),
      lines: z.number().optional().describe('Number of lines to show initially (default: 10)'),
      follow: z.boolean().optional().describe('Follow file for new content (default: true)'),
      grep: z.string().optional().describe('Filter lines with grep pattern')
    }
  },
  async ({ server: serverName, file, lines = 10, follow = true, grep }) => {
    // ssh_tail is read-only and therefore stays enabled in readonly/restricted
    // mode, which is exactly why it must consult the policy layer: without this
    // it was a way to run commands on a server the operator locked down
    // (GHSA-m793-whw6-f537).

    try {
      const ssh = await getConnection(serverName);

      // Build tail command. Every caller-controlled value is quoted: `file` and
      // `grep` sat inside double quotes, where $(...), backticks and a `"`
      // breakout all executed.
      let command = `tail -n ${safeInteger(lines, 10)}`;
      if (follow) {
        command += ' -f';
      }
      command += ` ${shellQuote(positional(file, 'file'))}`;

      // Add grep filter if specified
      if (grep) {
        command += ` | grep -e ${shellQuote(grep)}`;
      }

      logger.info(`Starting tail on ${serverName}`, {
        file,
        lines,
        follow,
        grep
      });

      // For follow mode, we need to handle streaming
      if (follow) {
        // Create a unique session ID for this tail
        const sessionId = `tail_${Date.now()}`;

        // Store the SSH stream for later cleanup
        await ssh.execCommandStream(command, {
          onStdout: (chunk) => {
            // In a real implementation, this would stream to the client
            console.error(`[${serverName}:${file}] ${chunk}`);
          },
          onStderr: (chunk) => {
            console.error(`[ERROR] ${chunk}`);
          }
        });

        return {
          content: [
            {
              type: 'text',
              text: `📜 Tailing ${file} on ${serverName}\nSession ID: ${sessionId}\nShowing last ${lines} lines${grep ? ` (filtered: ${grep})` : ''}\n\n⚠️ Note: In follow mode, output is streamed to stderr.\nTo stop tailing, you'll need to kill the session.`
            }
          ]
        };
      } else {
        // Non-follow mode - just get the output
        const tailServers = await loadServerConfig();
        const tailServerConfig = tailServers[serverName.toLowerCase()];
        const result = await execCommandWithTimeout(ssh, command, { platform: tailServerConfig?.platform }, 15000);

        if (result.code !== 0) {
          throw new Error(result.stderr || 'Failed to tail file');
        }

        logger.info(`Tail completed on ${serverName}`, {
          file,
          lines: result.stdout.split('\n').length
        });

        return {
          content: [
            {
              type: 'text',
              text: `📜 Last ${lines} lines of ${file} on ${serverName}${grep ? ` (filtered: ${grep})` : ''}:\n\n${result.stdout}`
            }
          ]
        };
      }
    } catch (error) {
      logger.error(`Tail failed on ${serverName}`, {
        file,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Tail error: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_monitor',
  {
    description: 'Collects a read-only snapshot of system resources on the named Linux server by running inspection commands such as top, free, df, ss, and ps. The type parameter selects the view and defaults to overview; other values are cpu, memory, disk, network, and process. Does not change remote state and needs no sudo. The interval and duration parameters are accepted for continuous monitoring intent but a single snapshot is gathered. Targets Linux tooling, so output may be empty on Windows hosts.',
    inputSchema: {
      server: z.string().describe('Server name from configuration'),
      type: z.enum(['overview', 'cpu', 'memory', 'disk', 'network', 'process']).optional().describe('Type of monitoring (default: overview)'),
      interval: z.number().optional().describe('Update interval in seconds for continuous monitoring'),
      duration: z.number().optional().describe('Duration in seconds for continuous monitoring')
    }
  },
  async ({ server: serverName, type = 'overview', interval, duration }) => {
    try {
      const ssh = await getConnection(serverName);

      logger.info(`Starting system monitoring on ${serverName}`, {
        type,
        interval,
        duration
      });

      let commands = {};
      let output = {};

      // Define monitoring commands based on type
      switch (type) {
      case 'cpu':
        commands.cpu = 'top -bn1 | head -20';
        commands.load = 'uptime';
        commands.cores = 'nproc';
        break;

      case 'memory':
        commands.memory = 'free -h';
        commands.swap = 'swapon --show';
        commands.top_mem = 'ps aux --sort=-%mem | head -10';
        break;

      case 'disk':
        commands.disk = 'df -h';
        commands.inodes = 'df -i';
        commands.io = 'iostat -x 1 2 | tail -n +4';
        break;

      case 'network':
        commands.interfaces = 'ip -s link show';
        commands.connections = 'ss -tunap | head -20';
        commands.netstat = 'netstat -i';
        break;

      case 'process':
        commands.process = 'ps aux --sort=-%cpu | head -20';
        commands.count = 'ps aux | wc -l';
        commands.zombies = 'ps aux | grep -c defunct || echo 0';
        break;

      case 'overview':
      default:
        commands.uptime = 'uptime';
        commands.cpu = 'mpstat 1 1 2>/dev/null || top -bn1 | grep \'Cpu\'';
        commands.memory = 'free -h';
        commands.disk = 'df -h | grep -E \'^/dev/\' | head -5';
        commands.load = 'cat /proc/loadavg';
        commands.processes = 'ps aux | wc -l';
        break;
      }

      // Execute all monitoring commands
      const startTime = Date.now();
      const monServers = await loadServerConfig();
      const monServerConfig = monServers[serverName.toLowerCase()];

      for (const [key, cmd] of Object.entries(commands)) {
        try {
          const result = await execCommandWithTimeout(ssh, cmd, { platform: monServerConfig?.platform }, 10000);
          if (result.code === 0) {
            output[key] = result.stdout.trim();
          } else {
            output[key] = `Error: ${result.stderr || 'Command failed'}`;
          }
        } catch (err) {
          output[key] = `Error: ${err.message}`;
        }
      }

      const monitoringDuration = Date.now() - startTime;

      // Format the output based on type
      let formattedOutput = `📊 System Monitor - ${serverName}\n`;
      formattedOutput += `Type: ${type} | Time: ${new Date().toISOString()}\n`;
      formattedOutput += `Collection time: ${monitoringDuration}ms\n`;
      formattedOutput += '━'.repeat(50) + '\n\n';

      switch (type) {
      case 'overview':
        formattedOutput += `⏱️ UPTIME\n${output.uptime || 'N/A'}\n\n`;
        formattedOutput += `💻 CPU\n${output.cpu || 'N/A'}\n\n`;
        formattedOutput += `📈 LOAD AVERAGE\n${output.load || 'N/A'}\n\n`;
        formattedOutput += `💾 MEMORY\n${output.memory || 'N/A'}\n\n`;
        formattedOutput += `💿 DISK USAGE\n${output.disk || 'N/A'}\n\n`;
        formattedOutput += `📝 PROCESSES: ${output.processes || 'N/A'}\n`;
        break;

      case 'cpu':
        formattedOutput += `🖥️ CPU CORES: ${output.cores || 'N/A'}\n\n`;
        formattedOutput += `📊 LOAD\n${output.load || 'N/A'}\n\n`;
        formattedOutput += `📈 TOP PROCESSES\n${output.cpu || 'N/A'}\n`;
        break;

      case 'memory':
        formattedOutput += `💾 MEMORY USAGE\n${output.memory || 'N/A'}\n\n`;
        formattedOutput += `🔄 SWAP\n${output.swap || 'No swap configured'}\n\n`;
        formattedOutput += `📊 TOP MEMORY CONSUMERS\n${output.top_mem || 'N/A'}\n`;
        break;

      case 'disk':
        formattedOutput += `💿 DISK SPACE\n${output.disk || 'N/A'}\n\n`;
        formattedOutput += `📁 INODE USAGE\n${output.inodes || 'N/A'}\n\n`;
        formattedOutput += `⚡ I/O STATS\n${output.io || 'N/A'}\n`;
        break;

      case 'network':
        formattedOutput += `🌐 NETWORK INTERFACES\n${output.interfaces || 'N/A'}\n\n`;
        formattedOutput += `🔌 CONNECTIONS\n${output.connections || 'N/A'}\n\n`;
        formattedOutput += `📊 INTERFACE STATS\n${output.netstat || 'N/A'}\n`;
        break;

      case 'process':
        formattedOutput += `📝 PROCESS COUNT: ${output.count || 'N/A'}\n`;
        formattedOutput += `⚠️ ZOMBIE PROCESSES: ${output.zombies || '0'}\n\n`;
        formattedOutput += `📊 TOP PROCESSES BY CPU\n${output.process || 'N/A'}\n`;
        break;
      }

      // Log monitoring results
      logger.info(`System monitoring completed on ${serverName}`, {
        type,
        duration: `${monitoringDuration}ms`,
        metrics: Object.keys(output).length
      });

      // If continuous monitoring requested
      if (interval && duration) {
        formattedOutput += `\n\n⏰ Continuous monitoring: Every ${interval}s for ${duration}s\n`;
        formattedOutput += '(Not implemented in this version - would require streaming support)';
      }

      return {
        content: [
          {
            type: 'text',
            text: formattedOutput
          }
        ]
      };
    } catch (error) {
      logger.error(`Monitoring failed on ${serverName}`, {
        type,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Monitor error: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_history',
  {
    description: 'Returns the in-memory log of SSH commands previously run through this server process during the current session, formatted with timestamps, server, duration, and success status. Purely local and read-only: it opens no SSH connection and does not persist across restarts. Optional filters narrow the results by server name, by success or failure, and by a search substring in the command text; limit defaults to 20 most recent entries. Does not expose command output, only the commands and their outcomes.',
    inputSchema: {
      limit: z.number().optional().describe('Number of commands to show (default: 20)'),
      server: z.string().optional().describe('Filter by server name'),
      success: z.boolean().optional().describe('Filter by success/failure'),
      search: z.string().optional().describe('Search in commands')
    }
  },
  async ({ limit = 20, server, success, search }) => {
    try {
      // Get history from logger
      let history = logger.getHistory(limit * 2); // Get more to account for filtering

      // Apply filters
      if (server) {
        history = history.filter(h => h.server?.toLowerCase().includes(server.toLowerCase()));
      }

      if (success !== undefined) {
        history = history.filter(h => h.success === success);
      }

      if (search) {
        history = history.filter(h => h.command?.toLowerCase().includes(search.toLowerCase()));
      }

      // Limit results
      history = history.slice(-limit);

      // Format output
      let output = '📜 SSH Command History\n';
      output += `Showing last ${history.length} commands`;

      const filters = [];
      if (server) filters.push(`server: ${server}`);
      if (success !== undefined) filters.push(success ? 'successful only' : 'failed only');
      if (search) filters.push(`search: ${search}`);

      if (filters.length > 0) {
        output += ` (filtered: ${filters.join(', ')})`;
      }

      output += '\n' + '━'.repeat(60) + '\n\n';

      if (history.length === 0) {
        output += 'No commands found matching the criteria.\n';
      } else {
        history.forEach((entry, index) => {
          const time = new Date(entry.timestamp).toLocaleString();
          const status = entry.success ? '✅' : '❌';
          const duration = entry.duration || 'N/A';

          output += `${history.length - index}. ${status} [${time}]\n`;
          output += `   Server: ${entry.server || 'unknown'}\n`;
          output += `   Command: ${entry.command?.substring(0, 100) || 'N/A'}`;
          if (entry.command && entry.command.length > 100) {
            output += '...';
          }
          output += '\n';
          output += `   Duration: ${duration}`;

          if (!entry.success && entry.error) {
            output += `\n   Error: ${entry.error}`;
          }

          output += '\n\n';
        });
      }

      output += '━'.repeat(60) + '\n';
      output += `Total commands in history: ${logger.getHistory(1000).length}\n`;

      logger.info('Command history retrieved', {
        limit,
        filters: filters.length,
        results: history.length
      });

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Error retrieving history: ${error.message}`
          }
        ]
      };
    }
  }
);

// SSH Session Management Tools

registerToolConditional(
  'ssh_session_start',
  {
    description: 'Opens a new persistent shell on the named configured server and returns a generated session ID. The shell is interactive, except on a server whose commands are checked (readonly, restricted or approval), where it has no terminal. Stateful and side-effecting: it establishes (or reuses pooled) SSH connection and keeps an open shell that preserves working directory, environment, and command history across later ssh_session_send calls, unlike one-shot ssh_execute. The optional name is only a human label. The session stays open and consumes a remote shell until ssh_session_close is called.',
    inputSchema: {
      server: z.string().describe('Server name from configuration'),
      name: z.string().optional().describe('Optional session name for identification')
    }
  },
  async ({ server: serverName, name }) => {
    try {
      const ssh = await getConnection(serverName);
      // The session keeps the server's own name, not what the caller typed: a
      // partial name or an alias resolved now must not resolve to another
      // server, or to none, for every command sent later (GHSA-mq9f-5385-rjf4).
      const canonical = resolveServerName(serverName, await loadServerConfig()) || serverName;
      const session = await createSession(canonical, ssh);

      const sessionName = name || `Session on ${serverName}`;

      logger.info('SSH session started', {
        id: session.id,
        server: serverName,
        name: sessionName
      });

      // Said up front, so the caller does not wait on a program that needs one.
      const terminal = session.terminal
        ? ''
        : '\nTerminal: none, because commands are checked on this server. Interactive programs and password prompts do not work here, and a command that reads its input gets none.';

      return {
        content: [
          {
            type: 'text',
            text: `🚀 SSH Session Started\n\nSession ID: ${session.id}\nServer: ${serverName}\nName: ${sessionName}\nState: ${session.state}\nWorking Directory: ${session.context.cwd}${terminal}\n\nUse ssh_session_send to execute commands in this session.\nUse ssh_session_close to terminate the session.`
          }
        ]
      };
    } catch (error) {
      logger.error('Failed to start SSH session', {
        server: serverName,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Failed to start session: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_session_send',
  {
    description: 'Runs one command inside an already-open session identified by its session ID, reusing the persisted working directory, environment, and history of that shell. Mutates remote state like any shell command and is not idempotent; cd and export update the saved context for subsequent calls. Commands run through a bash-style shell (Unix-oriented). The security policy of the underlying server is enforced, so readonly or restricted servers may refuse. Default timeout is 30000 ms.',
    inputSchema: {
      session: z.string().describe('Session ID from ssh_session_start'),
      command: z.string().describe('Command to execute in the session'),
      timeout: z.number().optional().describe('Command timeout in milliseconds (default: 30000)')
    }
  },
  async ({ session: sessionId, command: sent, timeout = 30000 }) => {
    // Set once the policy allowed the command, so a failure after that point is
    // audited as well.
    let auditServer = null;
    let command = sent;
    try {
      const session = getSession(sessionId);
      const currentConfig = await getServerConfig(session.serverName);
      if (!isDeepStrictEqual(session.ssh.config, currentConfig)) {
        closeSession(sessionId);
        throw new Error('Server configuration changed; start a new session');
      }

      // A terminal turned CRLF into line ends; without one the CR would stay in
      // the word. Converted here, before the check: from this point on, one
      // string is checked, shown, run and recorded.
      if (!session.terminal) command = sent.replace(/\r\n/g, '\n');

      // Resolve the session's underlying server to its policy.
      const denied = await applyServerPolicy(session.serverName, 'ssh_session_send', { session: sessionId, command }, command);
      if (denied) return denied;
      auditServer = session.serverName;

      const startTime = Date.now();
      // Mirror the command to the control plane while it runs, as ssh_execute
      // does, so it shows on the Live page and in the history. Opened only for
      // a command that will run: a busy or closed session refuses it first.
      const live = session.isReady() ? openStream(session.serverName, command) : null;
      let result;
      try {
        result = await session.execute(command, {
          timeout,
          onOutput: live ? text => live.write('stdout', text) : undefined
        });
      } finally {
        // However the attempt ends the window is told; no result means no exit
        // code, and end() then reports -1, as for ssh_execute.
        live?.end(result?.exitCode);
      }
      const duration = Date.now() - startTime;

      await auditOk(session.serverName, 'ssh_session_send', { session: sessionId, command }, {
        success: result.success,
      });

      logger.info('Session command executed', {
        session: sessionId,
        command: command.substring(0, 50),
        success: result.success,
        duration: `${duration}ms`
      });

      let output = `📟 Session: ${sessionId}\n`;
      output += `Server: ${session.serverName}\n`;
      output += `Working Directory: ${session.context.cwd}\n`;
      output += `Command: ${command}\n`;
      output += `Duration: ${duration}ms\n`;
      output += '━'.repeat(60) + '\n\n';

      if (result.success) {
        output += '✅ Output:\n' + result.output;
      } else {
        output += '❌ Error:\n' + (result.error || result.output);
      }

      // Add session state info
      output += '\n\n' + '━'.repeat(60) + '\n';
      output += `Session State: ${session.state}\n`;
      output += `Commands Executed: ${session.context.history.length}\n`;

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      if (auditServer) {
        await auditOk(auditServer, 'ssh_session_send', { session: sessionId, command }, {
          success: false,
          error: error.message,
        });
      }
      logger.error('Failed to send command to session', {
        session: sessionId,
        command,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Session error: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_session_list',
  {
    description: 'Lists currently active SSH sessions with their ID, server, state, working directory, command count, age, idle time, and any defined variables. Read-only: it inspects in-memory session state and changes nothing on remote hosts or local config. The optional server argument is a case-insensitive substring filter on server name; omit it to list every active session. Closed sessions are excluded from the results.',
    inputSchema: {
      server: z.string().optional().describe('Filter by server name')
    }
  },
  async ({ server }) => {
    try {
      let sessions = listSessions();

      // Filter by server if specified
      if (server) {
        sessions = sessions.filter(s =>
          s.server.toLowerCase().includes(server.toLowerCase())
        );
      }

      let output = '📋 Active SSH Sessions\n';
      output += '━'.repeat(60) + '\n\n';

      if (sessions.length === 0) {
        output += 'No active sessions';
        if (server) {
          output += ` for server "${server}"`;
        }
        output += '.\n';
      } else {
        sessions.forEach((session, index) => {
          const age = Math.floor((Date.now() - new Date(session.created).getTime()) / 1000);
          const idle = Math.floor((Date.now() - new Date(session.lastActivity).getTime()) / 1000);

          output += `${index + 1}. Session: ${session.id}\n`;
          output += `   Server: ${session.server}\n`;
          output += `   State: ${session.state}\n`;
          output += `   Working Dir: ${session.cwd || 'unknown'}\n`;
          output += `   Commands Run: ${session.historyCount}\n`;
          output += `   Age: ${formatDuration(age)}\n`;
          output += `   Idle: ${formatDuration(idle)}\n`;

          if (session.variables.length > 0) {
            output += `   Variables: ${session.variables.join(', ')}\n`;
          }

          output += '\n';
        });
      }

      output += '━'.repeat(60) + '\n';
      output += `Total Active Sessions: ${sessions.length}\n`;

      logger.info('Listed SSH sessions', {
        total: sessions.length,
        filter: server
      });

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Error listing sessions: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_session_close',
  {
    description: 'Terminates an open SSH session given its session ID, writing exit to the remote shell, ending it, and discarding its in-memory history and context; the session ID becomes unusable afterward. Destructive to session state but does not delete remote files. Passing the literal value all closes every active session at once, ignoring individual close errors. It does not drop the pooled underlying connection, only the interactive shell.',
    inputSchema: {
      session: z.string().describe('Session ID to close (or "all" to close all sessions)')
    }
  },
  async ({ session: sessionId }) => {
    try {
      if (sessionId === 'all') {
        const sessions = listSessions();
        const count = sessions.length;

        sessions.forEach(s => {
          try {
            closeSession(s.id);
          } catch (err) {
            // Ignore individual close errors
          }
        });

        logger.info('Closed all SSH sessions', { count });

        return {
          content: [
            {
              type: 'text',
              text: `🔚 Closed ${count} SSH sessions`
            }
          ]
        };
      } else {
        closeSession(sessionId);

        logger.info('SSH session closed', { session: sessionId });

        return {
          content: [
            {
              type: 'text',
              text: `🔚 Session closed: ${sessionId}`
            }
          ]
        };
      }
    } catch (error) {
      logger.error('Failed to close session', {
        session: sessionId,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Failed to close session: ${error.message}`
          }
        ]
      };
    }
  }
);

// Helper function to format duration
function formatDuration(seconds) {
  if (seconds < 60) {
    return `${seconds}s`;
  } else if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  } else {
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  }
}

// Server Group Management Tools

registerToolConditional(
  'ssh_execute_group',
  {
    description: 'Runs one command on every server belonging to the named group and returns a per-server success or failure report. Members come from the groups defined with ssh_group_manage plus every server whose configuration carries a matching group field, so a group can exist through the config alone. Mutates remote state on each member and is not idempotent. Best-effort: the security policy of each server is evaluated independently, so readonly or restricted members are reported as failed without aborting the rest unless stopOnError is set. Strategy may be parallel, sequential, or rolling (delay applies between servers). Per-server timeout is 30000 ms; cwd defaults to the default_dir of each server.',
    inputSchema: {
      group: z.string().describe('Group name (e.g., "production", "staging", "all")'),
      command: z.string().describe('Command to execute'),
      strategy: z.enum(['parallel', 'sequential', 'rolling']).optional().describe('Execution strategy'),
      delay: z.number().optional().describe('Delay between servers in ms (for rolling)'),
      stopOnError: z.boolean().optional().describe('Stop execution on first error'),
      cwd: z.string().optional().describe('Working directory')
    }
  },
  async ({ group: groupName, command, strategy, delay, stopOnError, cwd }) => {
    try {
      // Refresh the server config before resolving the group: membership can
      // come from the per-server `group` field, so an edited config must be
      // visible here, not only inside the per-server executor below.
      await loadServerConfig();

      // Execute command on each server in the group
      const result = await executeOnGroup(
        groupName,
        async (serverName) => {
          serverName = (await getServerConfig(serverName)).name;
          // Per-server policy: each server in the group is evaluated independently.
          // A server in readonly/restricted mode refuses the command; others
          // execute normally. Refusal is surfaced as a per-server failure rather
          // than aborting the whole group (group execution is best-effort).
          const denied = await applyServerPolicy(serverName, 'ssh_execute_group', { group: groupName, command, cwd }, command);
          if (denied) {
            // Thrown, so that the report counts this server as failed: what is returned counts as a success.
            const text = denied.content[0].text;
            let reason = text;
            try { reason = JSON.parse(text).error ?? text; } catch { /* shown as it is */ }
            throw new Error(reason);
          }
          const ssh = await getConnection(serverName);

          // Build full command with cwd if provided.
          // Use platform-appropriate syntax: Set-Location for Windows (cmd.exe
          // does not support `cd && `) vs cd && for Linux/macOS.
          const servers = await loadServerConfig();
          const serverConfig = servers[serverName.toLowerCase()];
          const workingDir = cwd || serverConfig?.defaultDir;
          const platform = serverConfig?.platform || 'linux';
          let fullCommand;
          if (workingDir) {
            if (platform === 'windows') {
              // Single-quote escaping: replace ' with '' (PowerShell convention)
              fullCommand = `Set-Location -LiteralPath ${powershellQuote(workingDir)}; ${command}`;
            } else {
              fullCommand = `cd -- ${shellPath(workingDir)} && ${command}`;
            }
          } else {
            fullCommand = command;
          }

          const execResult = await execCommandWithTimeout(ssh, fullCommand, { platform }, 30000);
          await auditOk(serverName, 'ssh_execute_group', { group: groupName, command, cwd }, {
            code: execResult.code,
            success: execResult.code === 0,
          });

          return {
            stdout: execResult.stdout,
            stderr: execResult.stderr,
            code: execResult.code,
            success: execResult.code === 0
          };
        },
        { strategy, delay, stopOnError }
      );

      // Format output
      let output = `🚀 Group Execution: ${groupName}\n`;
      output += `Command: ${command}\n`;
      output += `Strategy: ${result.strategy}\n`;
      output += '━'.repeat(60) + '\n\n';

      // Show results for each server
      result.results.forEach(({ server, success, result: execResult, error }) => {
        output += `📍 ${server}: ${success ? '✅ SUCCESS' : '❌ FAILED'}\n`;

        if (success && execResult) {
          if (execResult.stdout) {
            output += `   Output: ${execResult.stdout.substring(0, 200)}`;
            if (execResult.stdout.length > 200) output += '...';
            output += '\n';
          }
          if (execResult.stderr) {
            output += `   Stderr: ${execResult.stderr.substring(0, 100)}\n`;
          }
        } else if (error) {
          output += `   Error: ${error}\n`;
        }
        output += '\n';
      });

      // Summary
      output += '━'.repeat(60) + '\n';
      output += `Summary: ${result.summary.successful}/${result.summary.total} successful`;
      if (result.summary.failed > 0) {
        output += ` (${result.summary.failed} failed)`;
      }
      output += '\n';

      logger.info('Group command executed', {
        group: groupName,
        command: command.substring(0, 50),
        ...result.summary
      });

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      logger.error('Group execution failed', {
        group: groupName,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Group execution error: ${error.message}`
          }
        ]
      };
    }
  }
);

// The stored member list is only half the story: servers tagged with this group
// in their SSH config belong to it too. Spell that out after an edit, so the
// counts above are not read as the full set of targets.
function formatConfigMembers(groupName, storedServers) {
  try {
    const resolved = getGroup(groupName);
    if (!resolved.fromConfig) return '';

    const stored = new Set(storedServers.map(server => server.toLowerCase()));
    const fromConfig = resolved.servers.filter(server => !stored.has(server));
    if (fromConfig.length === 0) return '';

    return `\n\nAlso in this group via the server config (group = "${groupName}"): ${fromConfig.join(', ')}` +
      `\nEffective target: ${resolved.servers.length} servers`;
  } catch {
    return '';
  }
}

registerToolConditional(
  'ssh_group_manage',
  {
    description: 'Creates, updates, deletes, and inspects named server groups used by ssh_execute_group, persisting changes to local configuration only with no remote side effects. The action selects the operation: create, update, delete, add-servers, remove-servers, or list. Every action except list requires name; add-servers and remove-servers also require a non-empty servers array. list is read-only and also reports the groups derived from the per-server group field of the SSH configuration, which are read-only here and change only by editing that configuration. Optional strategy, delay, and stopOnError set default group execution behavior.',
    inputSchema: {
      action: z.enum(['create', 'update', 'delete', 'list', 'add-servers', 'remove-servers']).describe('Action to perform'),
      name: z.string().optional().describe('Group name'),
      servers: z.array(z.string()).optional().describe('Server names'),
      description: z.string().optional().describe('Group description'),
      strategy: z.enum(['parallel', 'sequential', 'rolling']).optional().describe('Execution strategy'),
      delay: z.number().optional().describe('Delay between servers in ms'),
      stopOnError: z.boolean().optional().describe('Stop on error flag')
    }
  },
  async ({ action, name, servers, description, strategy, delay, stopOnError }) => {
    try {
      // Groups can be derived from the per-server `group` field, so make sure
      // the group layer sees the current configuration before answering.
      await loadServerConfig();

      let result;
      let output = '';

      switch (action) {
      case 'create':
        if (!name) throw new Error('Group name required for create');
        result = createGroup(name, servers || [], {
          description,
          strategy,
          delay,
          stopOnError
        });
        output = `✅ Group '${name}' created\n`;
        output += `Servers: ${result.servers.join(', ') || 'none'}\n`;
        output += `Strategy: ${result.strategy}\n`;
        break;

      case 'update':
        if (!name) throw new Error('Group name required for update');
        result = updateGroup(name, {
          servers,
          description,
          strategy,
          delay,
          stopOnError
        });
        output = `✅ Group '${name}' updated\n`;
        output += `Servers: ${result.servers.join(', ')}\n`;
        break;

      case 'delete':
        if (!name) throw new Error('Group name required for delete');
        deleteGroup(name);
        output = `✅ Group '${name}' deleted`;
        break;

      case 'add-servers':
        if (!name) throw new Error('Group name required');
        if (!servers || servers.length === 0) throw new Error('Servers required');
        result = addServersToGroup(name, servers);
        output = `✅ Added ${servers.length} servers to '${name}'\n`;
        output += `Total servers: ${result.servers.length}\n`;
        output += `Members: ${result.servers.join(', ')}`;
        output += formatConfigMembers(name, result.servers);
        break;

      case 'remove-servers':
        if (!name) throw new Error('Group name required');
        if (!servers || servers.length === 0) throw new Error('Servers required');
        result = removeServersFromGroup(name, servers);
        output = `✅ Removed ${servers.length} servers from '${name}'\n`;
        output += `Remaining: ${result.servers.length}\n`;
        output += `Members: ${result.servers.join(', ') || 'none'}`;
        output += formatConfigMembers(name, result.servers);
        break;

      case 'list': {
        const groups = listGroups();
        output = '📋 Server Groups\n';
        output += '━'.repeat(60) + '\n\n';

        groups.forEach(group => {
          output += `📁 ${group.name}`;
          if (group.dynamic) output += ' (dynamic)';
          if (group.fromConfig) output += ' (from server config)';
          output += '\n';
          output += `   Description: ${group.description}\n`;
          output += `   Servers: ${group.serverCount} servers\n`;
          if (group.servers.length > 0) {
            output += `   Members: ${group.servers.slice(0, 5).join(', ')}`;
            if (group.servers.length > 5) output += ` ... +${group.servers.length - 5} more`;
            output += '\n';
          }
          output += `   Strategy: ${group.strategy || 'parallel'}\n`;
          if (group.delay) output += `   Delay: ${group.delay}ms\n`;
          if (group.stopOnError) output += '   Stop on error: yes\n';
          output += '\n';
        });

        output += '━'.repeat(60) + '\n';
        output += `Total groups: ${groups.length}`;
        break;
      }

      default:
        throw new Error(`Unknown action: ${action}`);
      }

      logger.info('Group management action completed', {
        action,
        name,
        servers: servers?.length
      });

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      logger.error('Group management failed', {
        action,
        name,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Group management error: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_list_servers',
  {
    description: 'Lists all SSH servers defined in the loaded configuration, returning for each the name, host, user, port, authentication type (password or key), default directory, group, and description. Read-only and local: it reads configuration only and opens no SSH connections. Deliberately omits secrets, so no passwords, key paths, passphrases, or sudo passwords are returned. Takes no parameters. Useful as a first call to discover which server names other tools accept.',
    inputSchema: {}
  },
  async () => {
    const servers = await loadServerConfig();
    const serverInfo = Object.entries(servers).map(([name, config]) => ({
      name,
      host: config.host,
      user: config.user,
      port: config.port || '22',
      auth: config.password ? 'password' : 'key',
      defaultDir: config.defaultDir || '',
      group: config.group || '',
      description: config.description || ''
    }));

    const content = [
      {
        type: 'text',
        text: JSON.stringify(serverInfo, null, 2),
      },
    ];
    // The list stays the first item, unchanged, for anything that parses it.
    if (envProblem && !serverInfo.length) content.push({ type: 'text', text: `No server loaded: ${envProblem}.` });
    else if (envChoice.skippedProject) content.push({ type: 'text', text: `Note: ${projectEnvNotice(envChoice.skippedProject)}.` });
    return { content };
  }
);

// New deploy tool for automated deployment
registerToolConditional(
  'ssh_deploy',
  {
    description: 'Deploys a list of local files to remote paths on the named server, uploading each to a temporary location first and then moving it into place. Mutates remote state. By default it copies any existing target file before overwriting; the reply names the copy, or says that none was made and why. backup can be disabled per call. Options can set owner and permissions, supply a sudo password, and give a shell command to run afterward (restart, for example "sudo systemctl restart nginx"), which runs as written on the server as the SSH user and is shown in full to whoever approves the deploy. On a server with a transferRoot every local file must be inside that folder. Detects sensible owner and permission defaults from the remote path. Runs pre and post deploy hooks. Blocked entirely on servers in readonly or restricted security mode.',
    inputSchema: {
      server: z.string().describe('Server name or alias'),
      files: z.array(z.object({
        local: z.string().describe('Local file path'),
        remote: z.string().describe('Remote file path')
      })).describe('Array of files to deploy'),
      options: z.object({
        owner: z.string().optional().describe('Set file owner (e.g., "user:group")'),
        permissions: z.string().optional().describe('Set file permissions (e.g., "644")'),
        backup: z.boolean().optional().default(true).describe('Backup existing files'),
        restart: z.string().optional().describe('Service to restart after deployment'),
        sudoPassword: z.string().optional().describe('Sudo password if needed (use with caution)')
      }).optional().describe('Deployment options')
    }
  },
  async ({ server, files, options = {} }) => {

    try {
      // With a transferRoot on the server every local file must be inside it, as for
      // ssh_upload. All of them are checked before the first one is sent or any hook runs.
      const serverConfig = await getServerConfig(server);
      const policy = transferPolicy(serverConfig, 'ssh_deploy');
      const sources = files.map(file => (policy ? confineLocalPath(policy, file.local, { direction: 'read' }) : file.local));
      const ssh = await getConnection(server);

      // Execute pre-deploy hook
      await executeHook('pre-deploy', {
        server: server,
        files: files.map(f => f.local).join(', ')
      });

      const deployments = [];
      const results = [];

      // Prepare deployment for each file
      for (const [index, file] of files.entries()) {
        const tempFile = getTempFilename(path.basename(file.local));
        const needs = detectDeploymentNeeds(file.remote);

        // Merge detected needs with user options
        const deployOptions = {
          ...options,
          owner: options.owner || needs.suggestedOwner,
          permissions: options.permissions || needs.suggestedPerms,
          platform: serverConfig.platform
        };

        const strategy = buildDeploymentStrategy(file.remote, deployOptions);

        // Upload file to temp location first
        await ssh.putFile(sources[index], tempFile);
        results.push(`✅ Uploaded ${path.basename(file.local)} to temp location`);

        // Execute deployment strategy
        // step.stdin carries the sudo password for steps that need it, so it
        // never reaches the remote command line (issue #34).
        const run = ({ command, stdin }) => execCommandWithTimeout(
          ssh,
          command.replace('{{tempFile}}', () => shellQuote(tempFile)),
          { platform: serverConfig.platform, stdin: stdin ?? null },
          15000
        );
        for (const step of strategy.steps) {
          let result = await run(step);

          // A backup that failed does not stop the deploy, but it is said.
          if (step.type === 'backup') {
            if (result.code !== 0 && step.retry) result = await run(step.retry);
            results.push(describeBackup(file.remote, result));
            continue;
          }

          if (result.code !== 0) {
            throw new Error(`${step.type} failed: ${result.stderr}`);
          }

          if (step.type !== 'cleanup') {
            results.push(`✅ ${step.type}: ${file.remote}`);
          }
        }

        deployments.push({
          local: file.local,
          remote: file.remote,
          tempFile,
          strategy
        });
      }

      // Execute post-deploy hook
      await executeHook('post-deploy', {
        server: server,
        files: files.map(f => f.remote).join(', ')
      });

      return {
        content: [
          {
            type: 'text',
            text: `🚀 Deployment successful!\n\n${results.join('\n')}`,
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Deployment failed: ${error.message}`,
          },
        ],
      };
    }
  }
);

// Execute command with sudo support
registerToolConditional(
  'ssh_execute_sudo',
  {
    description: 'Runs a command with elevated privileges via sudo on the named server and returns the exit code and output. Prepends sudo when absent. If a password is given, or a sudo password is configured for the server, it is piped to sudo -S and masked in the returned output. Mutates remote state and can be destructive. Honors the cwd parameter or the server default directory and adapts to Linux or Windows. Timeout defaults to 30000 ms. Blocked entirely in readonly mode; in restricted mode the command must satisfy the allow and deny patterns.',
    inputSchema: {
      server: z.string().describe('Server name or alias'),
      command: z.string().describe('Command to execute with sudo'),
      password: z.string().optional().describe('Sudo password (will be masked in output)'),
      cwd: z.string().optional().describe('Working directory'),
      timeout: z.number().optional().describe('Command timeout in milliseconds (default: 30000)')
    }
  },
  async ({ server, command, password, cwd, timeout = 30000 }) => {
    // ssh_execute_sudo is in READONLY_BLOCKED_TOOLS, so readonly mode blocks
    // it at the tool level. In restricted mode the command itself is matched
    // against ALLOW/DENY patterns.

    try {
      const ssh = await getConnection(server);
      const servers = await loadServerConfig();
      const resolvedName = resolveServerName(server, servers);
      const serverConfig = servers[resolvedName];

      // Build the full command
      let fullCommand = command;

      // Add sudo if not already present
      if (!fullCommand.startsWith('sudo ')) {
        fullCommand = `sudo ${fullCommand}`;
      }

      // Add password if provided. The password travels on the exec channel's
      // stdin, never inside the command string: the previous
      // `echo "<pass>" | sudo -S …` left it readable in the remote process list
      // and /proc/<pid>/cmdline for anyone with an account on the host (#34).
      //   -S  read the password from stdin
      //   -k  invalidate any cached sudo timestamp first, so sudo always
      //       consumes the password we wrote. Without it, an already-authorised
      //       sudo skips the prompt and the password stays in the pipe, where
      //       the command itself would read it as its own input.
      //   -p ''  suppress the prompt, which would otherwise land in stderr.
      let sudoStdin = null;
      const effectiveSudoPassword = password || serverConfig?.sudoPassword;
      if (effectiveSudoPassword) {
        fullCommand = `sudo -S -k -p '' ${command.replace(/^sudo /, '')}`;
        sudoStdin = `${effectiveSudoPassword}\n`;
      }

      // Add working directory if specified
      const platform = serverConfig?.platform || 'linux';
      if (cwd) {
        if (platform === 'windows') {
          fullCommand = `Set-Location -LiteralPath ${powershellQuote(cwd)}; ${fullCommand}`;
        } else {
          fullCommand = `cd -- ${shellPath(cwd)} && ${fullCommand}`;
        }
      } else if (serverConfig?.defaultDir) {
        if (platform === 'windows') {
          fullCommand = `Set-Location -LiteralPath ${powershellQuote(serverConfig.defaultDir)}; ${fullCommand}`;
        } else {
          fullCommand = `cd -- ${shellPath(serverConfig.defaultDir)} && ${fullCommand}`;
        }
      }

      const result = await execCommandWithTimeout(ssh, fullCommand, { platform, stdin: sudoStdin }, timeout);

      // The command string no longer carries the password, so there is nothing
      // left to mask — the flags are shown as-is. Kept as a named value so the
      // response format is unchanged for existing callers.
      const maskedCommand = fullCommand;

      await auditOk(server, 'ssh_execute_sudo', { command, cwd }, {
        code: result.code,
        success: result.code === 0,
      });

      return {
        content: [
          {
            type: 'text',
            text: `🔐 Sudo command executed\nServer: ${server}\nCommand: ${maskedCommand}\nExit code: ${result.code}\n\nOutput:\n${result.stdout || result.stderr}`,
          },
        ],
      };
    } catch (error) {
      await auditOk(server, 'ssh_execute_sudo', { command, cwd }, {
        success: false,
        error: error.message,
      });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Sudo execution failed: ${error.message}`,
          },
        ],
      };
    }
  }
);

// Manage command aliases
registerToolConditional(
  'ssh_command_alias',
  {
    description: 'Manages local shorthand aliases that map a short name to a full command string, stored in local config with no remote execution or side effects. The action selects behavior: add (requires both alias and command), remove (requires alias), list to show all aliases tagged as profile or custom, or suggest to return existing aliases matching a search term passed in the command field. Adding an existing alias overwrites it.',
    inputSchema: {
      action: z.enum(['add', 'remove', 'list', 'suggest']).describe('Action to perform'),
      alias: z.string().optional().describe('Alias name (for add/remove)'),
      command: z.string().optional().describe('Command to alias (for add) or search term (for suggest)')
    }
  },
  async ({ action, alias, command }) => {
    try {
      switch (action) {
      case 'add': {
        if (!alias || !command) {
          throw new Error('Both alias and command are required for add action');
        }

        addCommandAlias(alias, command);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Command alias created: ${alias} -> ${command}`,
            },
          ],
        };
      }

      case 'remove': {
        if (!alias) {
          throw new Error('Alias is required for remove action');
        }

        removeCommandAlias(alias);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Command alias removed: ${alias}`,
            },
          ],
        };
      }

      case 'list': {
        const aliases = listCommandAliases();

        const aliasInfo = aliases.map(({ alias, command, isFromProfile, isCustom }) =>
          `  ${alias} -> ${command}${isFromProfile ? ' (profile)' : ''}${isCustom ? ' (custom)' : ''}`
        ).join('\n');

        return {
          content: [
            {
              type: 'text',
              text: aliases.length > 0 ?
                `📝 Command aliases:\n${aliasInfo}` :
                '📝 No command aliases configured',
            },
          ],
        };
      }

      case 'suggest': {
        if (!command) {
          throw new Error('Command search term is required for suggest action');
        }

        const suggestions = suggestAliases(command);

        const suggestionInfo = suggestions.map(({ alias, command }) =>
          `  ${alias} -> ${command}`
        ).join('\n');

        return {
          content: [
            {
              type: 'text',
              text: suggestions.length > 0 ?
                `💡 Suggested aliases for "${command}":\n${suggestionInfo}` :
                `💡 No aliases found matching "${command}"`,
            },
          ],
        };
      }
      }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Command alias operation failed: ${error.message}`,
          },
        ],
      };
    }
  }
);

// Manage hooks
registerToolConditional(
  'ssh_hooks',
  {
    description: 'Manages automation hooks that fire around SSH operations such as pre-deploy, toggling them on or off in local configuration only with no immediate remote action. The action selects behavior: list shows each hook with its enabled state, description, and action count; enable and disable flip a hook and both require the hook name; status summarizes which hooks are currently enabled versus disabled. Toggling persists and affects later operations.',
    inputSchema: {
      action: z.enum(['list', 'enable', 'disable', 'status']).describe('Action to perform'),
      hook: z.string().optional().describe('Hook name (for enable/disable)')
    }
  },
  async ({ action, hook }) => {
    try {
      switch (action) {
      case 'list': {
        const hooks = listHooks();

        const hooksInfo = hooks.map(({ name, enabled, description, actionCount }) =>
          `  ${enabled ? '✅' : '⭕'} ${name}: ${description} (${actionCount} actions)`
        ).join('\n');

        return {
          content: [
            {
              type: 'text',
              text: hooks.length > 0 ?
                `🎣 Available hooks:\n${hooksInfo}` :
                '🎣 No hooks configured',
            },
          ],
        };
      }

      case 'enable': {
        if (!hook) {
          throw new Error('Hook name is required for enable action');
        }

        toggleHook(hook, true);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Hook enabled: ${hook}`,
            },
          ],
        };
      }

      case 'disable': {
        if (!hook) {
          throw new Error('Hook name is required for disable action');
        }

        toggleHook(hook, false);
        return {
          content: [
            {
              type: 'text',
              text: `⭕ Hook disabled: ${hook}`,
            },
          ],
        };
      }

      case 'status': {
        const hooks = listHooks();
        const enabledHooks = hooks.filter(h => h.enabled);
        const disabledHooks = hooks.filter(h => !h.enabled);

        return {
          content: [
            {
              type: 'text',
              text: `🎣 Hook status:\n  Enabled: ${enabledHooks.map(h => h.name).join(', ') || 'none'}\n  Disabled: ${disabledHooks.map(h => h.name).join(', ') || 'none'}`,
            },
          ],
        };
      }
      }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Hook operation failed: ${error.message}`,
          },
        ],
      };
    }
  }
);

// Manage profiles
registerToolConditional(
  'ssh_profile',
  {
    description: 'Manages SSH Manager profiles that bundle command aliases and hooks for different project types, affecting local configuration only with no remote side effects. The action selects behavior: list shows available profiles and the active one, current shows the active profile details, and switch activates a named profile and requires the profile argument. A successful switch reports that Claude Code must be restarted before the new profile takes effect.',
    inputSchema: {
      action: z.enum(['list', 'switch', 'current']).describe('Action to perform'),
      profile: z.string().optional().describe('Profile name (for switch)')
    }
  },
  async ({ action, profile }) => {
    try {
      switch (action) {
      case 'list': {
        const profiles = listProfiles();

        const profileInfo = profiles.map(p =>
          `  ${p.name}: ${p.description} (${p.aliasCount} aliases, ${p.hookCount} hooks)`
        ).join('\n');

        const current = getActiveProfileName();

        return {
          content: [
            {
              type: 'text',
              text: profiles.length > 0 ?
                `📚 Available profiles (current: ${current}):\n${profileInfo}` :
                '📚 No profiles found',
            },
          ],
        };
      }

      case 'switch': {
        if (!profile) {
          throw new Error('Profile name is required for switch action');
        }

        if (setActiveProfile(profile)) {
          return {
            content: [
              {
                type: 'text',
                text: `✅ Switched to profile: ${profile}\n⚠️  Restart Claude Code to apply profile changes`,
              },
            ],
          };
        } else {
          throw new Error(`Failed to switch to profile: ${profile}`);
        }
      }

      case 'current': {
        const current = getActiveProfileName();
        const profile = loadProfile();

        return {
          content: [
            {
              type: 'text',
              text: `📦 Current profile: ${current}\n📝 Description: ${profile.description || 'No description'}\n🔧 Aliases: ${Object.keys(profile.commandAliases || {}).length}\n🎣 Hooks: ${Object.keys(profile.hooks || {}).length}`,
            },
          ],
        };
      }
      }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Profile operation failed: ${error.message}`,
          },
        ],
      };
    }
  }
);

// Connection management tool
registerToolConditional(
  'ssh_connection_status',
  {
    description: 'Inspects and manages the pooled SSH connections held by this server process; affects only local in-memory connections, never remote state. The action parameter selects: status lists active connections with age and keepalive (read-only); reconnect closes then reopens one connection; disconnect closes one connection; cleanup drops aged-out and dead connections. The server parameter is required for reconnect and disconnect and ignored otherwise.',
    inputSchema: {
      action: z.enum(['status', 'reconnect', 'disconnect', 'cleanup']).describe('Action to perform'),
      server: z.string().optional().describe('Server name (for reconnect/disconnect)')
    }
  },
  async ({ action, server }) => {
    try {
      switch (action) {
      case 'status': {
        const activeConnections = [];
        const now = Date.now();

        for (const [serverName, ssh] of connections.entries()) {
          const timestamp = connectionTimestamps.get(serverName);
          const ageMinutes = Math.floor((now - timestamp) / 1000 / 60);
          const isValid = ssh.connected;

          activeConnections.push({
            server: serverName,
            status: isValid ? '✅ Active' : '❌ Dead',
            age: `${ageMinutes} minutes`,
            keepalive: keepaliveIntervals.has(serverName) ? '✅' : '❌'
          });
        }

        const statusInfo = activeConnections.length > 0 ?
          activeConnections.map(c => `  ${c.server}: ${c.status} (age: ${c.age}, keepalive: ${c.keepalive})`).join('\n') :
          '  No active connections';

        return {
          content: [
            {
              type: 'text',
              text: `🔌 Connection Pool Status:\n${statusInfo}\n\nSettings:\n  Timeout: ${CONNECTION_TIMEOUT / 1000 / 60} minutes\n  Keepalive: Every ${KEEPALIVE_INTERVAL / 1000 / 60} minutes`,
            },
          ],
        };
      }

      case 'reconnect': {
        if (!server) {
          throw new Error('Server name is required for reconnect action');
        }

        const normalizedName = server.toLowerCase();
        if (connections.has(normalizedName)) {
          closeConnection(normalizedName);
        }

        await getConnection(server);
        return {
          content: [
            {
              type: 'text',
              text: `♻️  Reconnected to ${server}`,
            },
          ],
        };
      }

      case 'disconnect': {
        if (!server) {
          throw new Error('Server name is required for disconnect action');
        }

        const openServers = Object.fromEntries([...connections].map(([name, ssh]) => [name, ssh.config]));
        closeConnection(resolveServerName(server, openServers) || server.toLowerCase());
        return {
          content: [
            {
              type: 'text',
              text: `🔌 Disconnected from ${server}`,
            },
          ],
        };
      }

      case 'cleanup': {
        const oldCount = connections.size;
        cleanupOldConnections();

        // Also check and remove dead connections
        for (const [serverName, ssh] of connections.entries()) {
          const isValid = ssh.connected;
          if (!isValid) {
            closeConnection(serverName);
          }
        }

        const cleaned = oldCount - connections.size;
        return {
          content: [
            {
              type: 'text',
              text: `🧹 Cleanup complete: ${cleaned} connections closed, ${connections.size} active`,
            },
          ],
        };
      }
      }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Connection management failed: ${error.message}`,
          },
        ],
      };
    }
  }
);

// SSH Tunnel Management - Create tunnel
registerToolConditional(
  'ssh_tunnel_create',
  {
    description: 'Opens a new SSH connection to the named server and starts a port-forwarding or SOCKS proxy tunnel that keeps running until closed. The type parameter selects local forward, remote forward, or dynamic SOCKS5 proxy. localPort is always required; remoteHost and remotePort are required for local and remote types but ignored for dynamic. localHost defaults to 127.0.0.1. Returns a tunnel ID used later to close it.',
    inputSchema: {
      server: z.string().describe('Server name or alias'),
      type: z.enum(['local', 'remote', 'dynamic']).describe('Tunnel type'),
      localHost: z.string().optional().describe('Local host (default: 127.0.0.1)'),
      localPort: z.number().describe('Local port'),
      remoteHost: z.string().optional().describe('Remote host (not needed for dynamic)'),
      remotePort: z.number().optional().describe('Remote port (not needed for dynamic)')
    }
  },
  async ({ server, type, localHost, localPort, remoteHost, remotePort }) => {
    try {
      const servers = await loadServerConfig();
      const resolvedName = resolveServerName(server, servers);

      if (!resolvedName) {
        throw new Error(`Server "${server}" not found`);
      }

      const ssh = await connectServer(resolvedName, servers);

      const config = {
        type,
        localHost: localHost || '127.0.0.1',
        localPort,
        remoteHost,
        remotePort
      };

      let tunnel;
      try {
        tunnel = await createTunnel(resolvedName, ssh, config);
      } catch (error) {
        ssh.dispose();
        throw error;
      }
      tunnelConnections.set(tunnel.id, ssh);

      let output = '✅ SSH tunnel created\n';
      output += `ID: ${tunnel.id}\n`;
      output += `Type: ${type}\n`;
      output += `Local: ${config.localHost}:${localPort}\n`;

      if (type === 'local') {
        output += `Remote: ${remoteHost}:${remotePort}\n`;
        output += `\n📌 Access remote ${remoteHost}:${remotePort} via local ${config.localHost}:${localPort}`;
      } else if (type === 'remote') {
        output += `Remote: ${remoteHost}:${remotePort}\n`;
        output += `\n📌 Remote ${remoteHost}:${remotePort} will forward to local ${config.localHost}:${localPort}`;
      } else if (type === 'dynamic') {
        output += `SOCKS proxy: ${config.localHost}:${localPort}\n`;
        output += `\n📌 SOCKS5 proxy available at ${config.localHost}:${localPort}`;
        output += `\n💡 Configure browser/app: SOCKS5 proxy ${config.localHost}:${localPort}`;
      }

      logger.info('SSH tunnel created', {
        id: tunnel.id,
        server: resolvedName,
        type,
        local: `${config.localHost}:${localPort}`
      });

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      logger.error('Failed to create tunnel', { error: error.message });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Tunnel creation failed: ${error.message}`
          }
        ]
      };
    }
  }
);

// List active tunnels
registerToolConditional(
  'ssh_tunnel_list',
  {
    description: 'Lists currently active SSH tunnels tracked by this process, showing each tunnel ID, server, type, state, local and remote endpoints, active and total connection counts, bytes transferred, error count, and timestamps. Read-only: it does not create, modify, or close anything. The optional server parameter filters results to one server; omit it to list every active tunnel across all servers.',
    inputSchema: {
      server: z.string().optional().describe('Filter by server name')
    }
  },
  async ({ server }) => {
    try {
      let resolvedName = null;

      if (server) {
        resolvedName = resolveServerName(server, openTunnelServers());
        if (!resolvedName) {
          throw new Error(`Server "${server}" not found`);
        }
      }

      const tunnels = listTunnels(resolvedName);

      if (tunnels.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: '📋 No active tunnels'
            }
          ]
        };
      }

      let output = '📋 Active SSH Tunnels\n';
      output += '━'.repeat(60) + '\n\n';

      tunnels.forEach(tunnel => {
        output += `🔧 ${tunnel.id}\n`;
        output += `   Server: ${tunnel.server}\n`;
        output += `   Type: ${tunnel.type}\n`;
        output += `   State: ${tunnel.state}\n`;
        output += `   Local: ${tunnel.config.localHost}:${tunnel.config.localPort}\n`;

        if (tunnel.type !== 'dynamic') {
          output += `   Remote: ${tunnel.config.remoteHost}:${tunnel.config.remotePort}\n`;
        }

        output += `   Active connections: ${tunnel.activeConnections}\n`;
        output += `   Total connections: ${tunnel.stats.connectionsTotal}\n`;
        output += `   Bytes transferred: ${(tunnel.stats.bytesTransferred / 1024).toFixed(2)} KB\n`;
        output += `   Errors: ${tunnel.stats.errors}\n`;
        output += `   Created: ${new Date(tunnel.created).toLocaleString()}\n`;
        output += `   Last activity: ${new Date(tunnel.lastActivity).toLocaleString()}\n`;
        output += '\n';
      });

      output += '━'.repeat(60) + '\n';
      output += `Total tunnels: ${tunnels.length}`;

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      logger.error('Failed to list tunnels', { error: error.message });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Failed to list tunnels: ${error.message}`
          }
        ]
      };
    }
  }
);

// Close a tunnel
registerToolConditional(
  'ssh_tunnel_close',
  {
    description: 'Tears down active SSH tunnels created earlier, freeing the bound local ports; this affects only local tunnel state, not the remote host. Exactly one of tunnelId or server must be supplied: tunnelId closes that single tunnel, while server closes every tunnel for the named server and reports how many were closed. Supplying neither raises an error. Closing is final and cannot be undone.',
    inputSchema: {
      tunnelId: z.string().optional().describe('Tunnel ID to close'),
      server: z.string().optional().describe('Close all tunnels for this server')
    }
  },
  async ({ tunnelId, server }) => {
    try {
      if (!tunnelId && !server) {
        throw new Error('Either tunnelId or server must be specified');
      }

      let output = '';

      if (tunnelId) {
        // Close specific tunnel
        closeTunnel(tunnelId);
        disposeTunnelConnection(tunnelId);
        output = `✅ Tunnel ${tunnelId} closed`;

        logger.info('SSH tunnel closed', { id: tunnelId });
      } else if (server) {
        // Close all tunnels for server
        const resolvedName = resolveServerName(server, openTunnelServers());

        if (!resolvedName) {
          throw new Error(`Server "${server}" not found`);
        }

        const open = listTunnels(resolvedName);
        const count = closeServerTunnels(resolvedName);
        for (const tunnel of open) disposeTunnelConnection(tunnel.id);
        output = `✅ Closed ${count} tunnel(s) for server ${resolvedName}`;

        logger.info('Server tunnels closed', {
          server: resolvedName,
          count
        });
      }

      return {
        content: [
          {
            type: 'text',
            text: output
          }
        ]
      };
    } catch (error) {
      logger.error('Failed to close tunnel', { error: error.message });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Failed to close tunnel: ${error.message}`
          }
        ]
      };
    }
  }
);

// Manage SSH host keys
registerToolConditional(
  'ssh_key_manage',
  {
    description: 'Manages SSH host key fingerprints in your local known_hosts file for the named server. The action parameter selects: verify, check, and list are read-only comparisons or listings; accept adds or updates the host key in known_hosts; remove deletes it. accept and remove mutate local state and are blocked on servers configured as readonly. server is required for every action except list. autoAccept defaults to false and should be used with caution.',
    inputSchema: {
      action: z.enum(['verify', 'accept', 'remove', 'list', 'check']).describe('Action to perform'),
      server: z.string().optional().describe('Server name (required for most actions)'),
      autoAccept: z.boolean().optional().describe('Automatically accept new keys (use with caution)')
    }
  },
  async ({ action, server }) => {
    try {
      let resolvedName, serverConfig, host, port;

      // Resolve server details for actions that need them
      if (server && action !== 'list') {
        const servers = await loadServerConfig();
        resolvedName = resolveServerName(server, servers);
        if (!resolvedName) {
          throw new Error(`Server "${server}" not found`);
        }
        serverConfig = servers[resolvedName];
        host = serverConfig.host;
        // port is already a number from ConfigLoader; parseInt() on it only
        // worked because JS stringifies the argument first.
        port = serverConfig.port || 22;
      }

      switch (action) {
      case 'verify': {
        // Check if host key has changed
        const verification = await hasHostKeyChanged(host, port);

        if (verification.changed) {
          // Execute pre-connect-key-change hook
          await executeHook('pre-connect-key-change', {
            server: resolvedName,
            host,
            port,
            currentFingerprints: verification.currentFingerprints,
            newFingerprints: verification.newFingerprints
          });

          let output = `⚠️  SSH host key has changed for ${server} (${host}:${port})\n\n`;
          output += 'Current fingerprints:\n';
          verification.currentFingerprints.forEach(fp => {
            output += `  ${fp}\n`;
          });
          output += '\nNew fingerprints:\n';
          verification.newFingerprints.forEach(fp => {
            output += `  ${fp}\n`;
          });
          output += '\n⚠️  This could indicate a security issue or server reinstallation.\n';
          output += 'Use \'ssh_key_manage\' with action \'accept\' to update the key if you trust this change.';

          return {
            content: [
              {
                type: 'text',
                text: output
              }
            ]
          };
        } else {
          let output = `✅ SSH host key verified for ${server} (${host}:${port})\n`;
          output += `Reason: ${verification.reason}\n`;

          if (verification.reason === 'not_in_known_hosts') {
            output += '\nℹ️  Host not in known_hosts. Use \'accept\' action to add it.';
          }

          return {
            content: [
              {
                type: 'text',
                text: output
              }
            ]
          };
        }
      }

      case 'accept': {
        // Check if key exists
        const isKnown = isHostKnown(host, port);

        if (isKnown) {
          // Update existing key
          await updateHostKey(host, port);

          // Execute post-key-update hook
          await executeHook('post-key-update', {
            server: resolvedName,
            host,
            port,
            action: 'updated'
          });

          logger.info('SSH host key updated', { server: resolvedName, host, port });

          return {
            content: [
              {
                type: 'text',
                text: `✅ SSH host key updated for ${server} (${host}:${port})\nThe new key has been accepted and saved.`
              }
            ]
          };
        } else {
          // Add new key
          await addHostKey(host, port);

          // Execute post-key-update hook
          await executeHook('post-key-update', {
            server: resolvedName,
            host,
            port,
            action: 'added'
          });

          logger.info('SSH host key added', { server: resolvedName, host, port });

          return {
            content: [
              {
                type: 'text',
                text: `✅ SSH host key added for ${server} (${host}:${port})\nThe key has been saved to known_hosts.`
              }
            ]
          };
        }
      }

      case 'remove': {
        removeHostKey(host, port);

        logger.info('SSH host key removed', { server: resolvedName, host, port });

        return {
          content: [
            {
              type: 'text',
              text: `✅ SSH host key removed for ${server} (${host}:${port})`
            }
          ]
        };
      }

      case 'check': {
        // Get current fingerprints
        const currentKeys = getCurrentHostKey(host, port);
        const newKeys = await getHostKeyFingerprint(host, port);

        let output = `🔑 SSH Host Keys for ${server} (${host}:${port})\n`;
        output += '━'.repeat(60) + '\n\n';

        if (currentKeys && currentKeys.length > 0) {
          output += '📋 Keys in known_hosts:\n';
          currentKeys.forEach(key => {
            output += `  ${key.type}: ${key.fingerprint}\n`;
          });
        } else {
          output += '⚠️  No keys found in known_hosts\n';
        }

        output += '\n🌐 Keys from server:\n';
        if (newKeys && newKeys.length > 0) {
          newKeys.forEach(key => {
            output += `  ${key.type}: ${key.fingerprint}\n`;
          });
        } else {
          output += '  ❌ Could not fetch keys from server\n';
        }

        return {
          content: [
            {
              type: 'text',
              text: output
            }
          ]
        };
      }

      case 'list': {
        const knownHosts = listKnownHosts();

        let output = '🔑 Known SSH Hosts\n';
        output += '━'.repeat(60) + '\n\n';

        if (knownHosts.length === 0) {
          output += 'No hosts in known_hosts file\n';
        } else {
          // Names are optional labels from the last loaded snapshot. Reading
          // known_hosts must not require unlocking or repairing the vault.
          const serverMap = new Map();
          for (const [name, config] of Object.entries(serverConfigManager.servers)) {
            const key = `${config.host}:${config.port || 22}`;
            serverMap.set(key, name);
          }

          knownHosts.forEach(entry => {
            const serverName = serverMap.get(`${entry.host}:${entry.port}`);
            output += `📍 ${entry.host}:${entry.port}`;
            if (serverName) {
              output += ` (${serverName})`;
            }
            output += '\n';

            entry.keys.forEach(key => {
              output += `   ${key.type}: ${key.fingerprint}\n`;
            });
            output += '\n';
          });
        }

        output += '━'.repeat(60) + '\n';
        output += `Total: ${knownHosts.length} hosts`;

        return {
          content: [
            {
              type: 'text',
              text: output
            }
          ]
        };
      }

      default:
        throw new Error(`Unknown action: ${action}`);
      }
    } catch (error) {
      logger.error('SSH key management failed', { action, server, error: error.message });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ SSH key management error: ${error.message}`
          }
        ]
      };
    }
  }
);

// The vault keeps the names a server had, and they come before any alias.
function refuseFormerName(alias, servers) {
  const [renamed] = renamedFrom(alias.toLowerCase(), servers);
  if (renamed && !Object.hasOwn(servers, alias.toLowerCase())) {
    throw new Error(`"${alias}" is a former name of "${renamed}" and keeps leading to it`);
  }
}

// Manage server aliases
registerToolConditional(
  'ssh_alias',
  {
    description: 'Manages local name aliases that let you reference a configured server by a shorter or alternative name. The action parameter selects add, remove, or list. add creates an alias pointing to an existing server and requires both alias and server; remove deletes an alias and requires alias; list shows all aliases (read-only). add and remove persist the alias mapping locally. The target server must already exist for add to succeed.',
    inputSchema: {
      action: z.enum(['add', 'remove', 'list']).describe('Action to perform'),
      alias: z.string().optional().describe('Alias name (for add/remove)'),
      server: z.string().optional().describe('Server name (for add)')
    }
  },
  async ({ action, alias, server }) => {
    try {
      switch (action) {
      case 'add': {
        if (!alias || !server) {
          throw new Error('Both alias and server are required for add action');
        }

        const servers = await loadServerConfig();
        const resolvedName = resolveServerName(server, servers);

        if (!resolvedName) {
          throw new Error(`Server "${server}" not found`);
        }

        refuseFormerName(alias, servers);
        addAlias(alias, resolvedName);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Alias created: ${alias} -> ${resolvedName}`,
            },
          ],
        };
      }

      case 'remove': {
        if (!alias) {
          throw new Error('Alias is required for remove action');
        }

        // Aliases can be put in order while the vault cannot be read.
        refuseFormerName(alias, await loadServerConfig().catch(() => ({})));
        removeAlias(alias);
        return {
          content: [
            {
              type: 'text',
              text: `✅ Alias removed: ${alias}`,
            },
          ],
        };
      }

      case 'list': {
        const servers = await loadServerConfig();
        const formerNames = Object.entries(servers).flatMap(([target, { formerNames: names = [] }]) =>
          names.filter(name => !Object.hasOwn(servers, name)).map(alias => ({ alias, target })));
        const aliases = [...listAliases().filter(({ alias }) => !formerNames.some(former => former.alias === alias)), ...formerNames];

        const aliasInfo = aliases.map(({ alias, target }) => {
          const server = servers[target];
          return `  ${alias} -> ${target} (${server?.host || 'unknown'})`;
        }).join('\n');

        return {
          content: [
            {
              type: 'text',
              text: aliases.length > 0 ?
                `📝 Server aliases:\n${aliasInfo}` :
                '📝 No aliases configured',
            },
          ],
        };
      }
      }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Alias operation failed: ${error.message}`,
          },
        ],
      };
    }
  }
);

// ============================================================================
// BACKUP & RESTORE TOOLS
// ============================================================================

registerToolConditional(
  'ssh_backup_create',
  {
    description: 'Creates a database or file backup on the remote server over SSH, writing a compressed archive plus a JSON metadata file into backupDir. Supports mysql, postgresql, mongodb, and files (full is not yet implemented and errors). Database types require database; files requires paths. After writing it prunes backups older than retention days (default 7); compress defaults to true. Runs pre-backup and post-backup hooks.',
    inputSchema: {
      server: z.string().describe('Server name'),
      type: z.enum(['mysql', 'postgresql', 'mongodb', 'files', 'full'])
        .describe('Backup type: mysql, postgresql, mongodb, files, or full'),
      name: z.string().describe('Backup name (e.g., production, app-data)'),
      database: z.string().optional()
        .describe('Database name (required for db types)'),
      dbUser: z.string().optional()
        .describe('Database user'),
      dbPassword: z.string().optional()
        .describe('Database password'),
      dbHost: z.string().optional()
        .describe('Database host (default: localhost)'),
      dbPort: z.number().optional()
        .describe('Database port'),
      paths: z.array(z.string()).optional()
        .describe('Paths to backup (for files type)'),
      exclude: z.array(z.string()).optional()
        .describe('Patterns to exclude from backup'),
      backupDir: z.string().optional()
        .describe(`Backup directory (default: ${DEFAULT_BACKUP_DIR})`),
      retention: z.number().optional()
        .describe('Retention period in days (default: 7)'),
      compress: z.boolean().optional()
        .describe('Compress backup (default: true)')
    }
  },
  async ({ server: serverName, type, name, database, dbUser, dbPassword, dbHost, dbPort, paths, exclude, backupDir, retention = 7, compress = true }) => {

    try {
      const ssh = await getConnection(serverName);

      // Execute pre-backup hook
      await executeHook('pre-backup', {
        server: serverName,
        type,
        database,
        paths
      });

      const backupDirectory = backupDir || DEFAULT_BACKUP_DIR;
      const backupId = generateBackupId(type, name);
      const backupFile = getBackupFilePath(backupId, backupDirectory, backupExtension(type, compress));
      const metadataPath = getBackupMetadataPath(backupId, backupDirectory);

      // Ensure backup directory exists with proper error handling
      const mkdirResult = await ssh.execCommand(buildEnsureBackupDirCommand(backupDirectory));
      if (mkdirResult.code !== 0) {
        throw new Error(`Failed to create backup directory: ${mkdirResult.stderr || mkdirResult.stdout}`);
      }

      logger.info(`Creating backup: ${backupId}`, {
        server: serverName,
        type,
        name,
        database
      });

      // Build backup command based on type
      let backupCommand;

      switch (type) {
      case BACKUP_TYPES.MYSQL:
        if (!database) {
          throw new Error('database parameter required for MySQL backup');
        }
        backupCommand = buildMySQLDumpCommand({
          database,
          user: dbUser,
          password: dbPassword,
          host: dbHost,
          port: dbPort,
          outputFile: backupFile,
          compress
        });
        break;

      case BACKUP_TYPES.POSTGRESQL:
        if (!database) {
          throw new Error('database parameter required for PostgreSQL backup');
        }
        backupCommand = buildPostgreSQLDumpCommand({
          database,
          user: dbUser,
          password: dbPassword,
          host: dbHost,
          port: dbPort,
          outputFile: backupFile,
          compress
        });
        break;

      case BACKUP_TYPES.MONGODB: {
        if (!database) {
          throw new Error('database parameter required for MongoDB backup');
        }
        // The dump directory is the backup file without its extension (a path can
        // contain ".gz" elsewhere: only the end is removed).
        const mongoOutputDir = backupFile.replace(/\.tar\.gz$/, '');
        backupCommand = buildMongoDBDumpCommand({
          database,
          user: dbUser,
          password: dbPassword,
          host: dbHost,
          port: dbPort,
          outputDir: mongoOutputDir,
          compress
        });
        break;
      }

      case BACKUP_TYPES.FILES:
        if (!paths || paths.length === 0) {
          throw new Error('paths parameter required for files backup');
        }
        backupCommand = buildFilesBackupCommand({
          paths,
          outputFile: backupFile,
          exclude: exclude || [],
          compress
        });
        break;

      case BACKUP_TYPES.FULL:
        // Full backup combines database and files
        throw new Error('Full backup not yet implemented. Use separate mysql/postgresql/files backups.');

      default:
        throw new Error(`Unknown backup type: ${type}`);
      }

      // Execute backup command
      const result = await ssh.execCommand(backupCommand);

      if (result.code !== 0) {
        throw new Error(`Backup failed: ${result.stderr || result.stdout}`);
      }

      // Get backup file size
      const sizeResult = await ssh.execCommand(`stat -f%z ${shellQuote(backupFile)} 2>/dev/null || stat -c%s ${shellQuote(backupFile)} 2>/dev/null`);
      const size = parseInt(sizeResult.stdout.trim()) || 0;

      // Create and save metadata
      const metadata = createBackupMetadata(backupId, type, {
        server: serverName,
        database,
        paths,
        compress,
        retention
      });
      metadata.size = size;
      metadata.status = 'completed';

      const saveMetadataCmd = buildSaveMetadataCommand(metadata, metadataPath);
      await ssh.execCommand(saveMetadataCmd);

      // Cleanup old backups based on retention
      const cleanupCmd = buildCleanupCommand(backupDirectory, retention);
      await ssh.execCommand(cleanupCmd);

      // Execute post-backup hook
      await executeHook('post-backup', {
        server: serverName,
        backupId,
        type,
        size,
        success: true
      });

      logger.info(`Backup created successfully: ${backupId}`, {
        size,
        location: backupFile
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              backup_id: backupId,
              type,
              size,
              size_human: `${(size / 1024 / 1024).toFixed(2)} MB`,
              location: backupFile,
              metadata_path: metadataPath,
              created_at: metadata.created_at,
              retention_days: retention
            }, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Backup creation failed', {
        server: serverName,
        type,
        error: error.message
      });

      await executeHook('post-backup', {
        server: serverName,
        type,
        success: false,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Backup failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_backup_list',
  {
    description: 'Lists existing backups found in backupDir on the remote server, returning each backup id, type, database or paths, size, compression, retention, status, and creation time parsed from stored metadata. Read-only: it inspects the filesystem and mutates nothing. Optional type filters results to mysql, postgresql, mongodb, files, or full. backupDir defaults to the configured backup directory.',
    inputSchema: {
      server: z.string().describe('Server name'),
      type: z.enum(['mysql', 'postgresql', 'mongodb', 'files', 'full']).optional()
        .describe('Filter by backup type'),
      backupDir: z.string().optional()
        .describe(`Backup directory (default: ${DEFAULT_BACKUP_DIR})`)
    }
  },
  async ({ server: serverName, type, backupDir }) => {
    try {
      const ssh = await getConnection(serverName);
      const backupDirectory = backupDir || DEFAULT_BACKUP_DIR;

      logger.info(`Listing backups on ${serverName}`, { type, backupDir: backupDirectory });

      // Build and execute list command
      const listCommand = buildListBackupsCommand(backupDirectory, type);
      const result = await ssh.execCommand(listCommand);

      if (result.code !== 0 && result.stderr) {
        throw new Error(`Failed to list backups: ${result.stderr}`);
      }

      // Parse backups list
      const backups = parseBackupsList(result.stdout);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              count: backups.length,
              backups: backups.map(b => ({
                id: b.id,
                type: b.type,
                created_at: b.created_at,
                database: b.database,
                paths: b.paths,
                size: b.size,
                size_human: b.size ? `${(b.size / 1024 / 1024).toFixed(2)} MB` : 'unknown',
                compressed: b.compressed,
                retention_days: b.retention,
                status: b.status
              }))
            }, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Failed to list backups', {
        server: serverName,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Failed to list backups: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_backup_restore',
  {
    description: 'Restores a previously created backup identified by backupId, reading its metadata to pick the engine. This is destructive and overwrites the target: PostgreSQL runs pg_restore with --clean --if-exists which DROPs existing objects, MongoDB runs mongorestore --drop, and MySQL pipes the dump into the live database replacing matching objects. Supports mysql, postgresql, mongodb, and files. Runs pre-restore and post-restore hooks.',
    inputSchema: {
      server: z.string().describe('Server name'),
      backupId: z.string().describe('Backup ID to restore'),
      database: z.string().optional()
        .describe('Target database name (for db restores)'),
      dbUser: z.string().optional()
        .describe('Database user'),
      dbPassword: z.string().optional()
        .describe('Database password'),
      dbHost: z.string().optional()
        .describe('Database host (default: localhost)'),
      dbPort: z.number().optional()
        .describe('Database port'),
      targetPath: z.string().optional()
        .describe('Target path for files restore (default: /)'),
      backupDir: z.string().optional()
        .describe(`Backup directory (default: ${DEFAULT_BACKUP_DIR})`)
    }
  },
  async ({ server: serverName, backupId, database, dbUser, dbPassword, dbHost, dbPort, targetPath, backupDir }) => {

    try {
      // Checked before anything connects: an ID that is not a plain file name
      // is refused outright, and the one that passes is still quoted.
      assertSafeBackupId(backupId);
      const ssh = await getConnection(serverName);
      const backupDirectory = backupDir || DEFAULT_BACKUP_DIR;

      // Read backup metadata
      const metadataResult = await ssh.execCommand(buildReadMetadataCommand(backupId, backupDirectory));
      if (metadataResult.code !== 0) {
        throw new Error(`Backup not found: ${backupId}`);
      }

      const metadata = JSON.parse(metadataResult.stdout);
      const backupFile = getBackupFilePath(backupId, backupDirectory, backupExtension(metadata.type, metadata.compressed !== false));

      // Said before anything is restored: a backup that is not there is not a restore failure.
      const present = await ssh.execCommand(`test -e ${shellQuote(backupFile)}`);
      if (present.code !== 0) {
        throw new Error(`Backup file not found: ${backupFile}`);
      }

      // Execute pre-restore hook
      await executeHook('pre-restore', {
        server: serverName,
        backupId,
        type: metadata.type,
        database
      });

      logger.info(`Restoring backup: ${backupId}`, {
        server: serverName,
        type: metadata.type
      });

      // Build restore command
      const restoreCommand = buildRestoreCommand(metadata.type, backupFile, {
        database: database || metadata.database,
        user: dbUser,
        password: dbPassword,
        host: dbHost,
        port: dbPort,
        targetPath
      });

      // Execute restore
      const result = await ssh.execCommand(restoreCommand);

      if (result.code !== 0) {
        throw new Error(`Restore failed: ${result.stderr || result.stdout}`);
      }

      // Execute post-restore hook
      await executeHook('post-restore', {
        server: serverName,
        backupId,
        type: metadata.type,
        success: true
      });

      logger.info(`Backup restored successfully: ${backupId}`);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              backup_id: backupId,
              type: metadata.type,
              restored_at: new Date().toISOString(),
              original_created: metadata.created_at,
              database: database || metadata.database,
              paths: metadata.paths
            }, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Restore failed', {
        server: serverName,
        backupId,
        error: error.message
      });

      await executeHook('post-restore', {
        server: serverName,
        backupId,
        success: false,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Restore failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_backup_schedule',
  {
    description: 'Schedules a recurring backup on the remote server by writing an executable bash script to /usr/local/bin/ssh-manager-backup-NAME.sh and installing a crontab entry for the given cron expression. Mutates the remote filesystem and crontab, and typically needs root to write that path. Supports mysql, postgresql, mongodb, and files; the generated script also deletes backups older than retention days (default 7).',
    inputSchema: {
      server: z.string().describe('Server name'),
      schedule: z.string().describe('Cron schedule (e.g., "0 2 * * *" for daily at 2 AM)'),
      type: z.enum(['mysql', 'postgresql', 'mongodb', 'files'])
        .describe('Backup type'),
      name: z.string().describe('Backup name'),
      database: z.string().optional()
        .describe('Database name (for db types)'),
      paths: z.array(z.string()).optional()
        .describe('Paths to backup (for files type)'),
      retention: z.number().optional()
        .describe('Retention period in days (default: 7)')
    }
  },
  async ({ server: serverName, schedule, type, name, database, paths, retention = 7 }) => {

    try {
      // The name becomes a file name, a cron comment and a find pattern, and
      // the schedule the first fields of a crontab line, where anything past
      // the fifth field is the command cron runs and a line break starts a
      // new job. Both are checked before anything reaches the server.
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
        throw new Error('Backup name may only contain letters, digits, ".", "_" and "-"');
      }
      if (!isCronSchedule(schedule)) {
        throw new Error('Schedule must be five cron fields (e.g. "0 2 * * *") or a macro such as @daily');
      }
      const ssh = await getConnection(serverName);

      // Build backup script path
      const scriptPath = `/usr/local/bin/ssh-manager-backup-${name}.sh`;
      const backupDirectory = DEFAULT_BACKUP_DIR;

      // Create backup script
      let scriptContent = '#!/bin/bash\n\n';
      scriptContent += `# SSH Manager automated backup: ${name}\n`;
      scriptContent += `# Type: ${type}\n`;
      scriptContent += `# Created: ${new Date().toISOString()}\n\n`;

      const backupId = `\${BACKUP_TYPE}_${name}_$(date +%Y%m%d_%H%M%S)_\${RANDOM}`;
      const backupFile = `${backupDirectory}/${backupId}${backupExtension(type)}`;

      scriptContent += `BACKUP_DIR="${backupDirectory}"\n`;
      scriptContent += `BACKUP_TYPE="${type}"\n`;
      scriptContent += `BACKUP_ID="${backupId}"\n`;
      scriptContent += `BACKUP_FILE="${backupFile}"\n\n`;
      // A pipeline is as failed as its first failing command, and a failed backup
      // leaves no file, says so, and stops before the cleanup below: otherwise a
      // dump that fails every night leaves an empty archive each time while the
      // cleanup deletes the good ones, until none is left.
      scriptContent += 'set -o pipefail\n';
      scriptContent += 'DUMP_DIR=""\n';
      scriptContent += 'fail() { echo "ssh-manager backup failed: $BACKUP_ID" >&2; rm -rf "$BACKUP_FILE"; [ -n "$DUMP_DIR" ] && rm -rf "$DUMP_DIR"; exit 1; }\n\n';
      scriptContent += 'mkdir -p "$BACKUP_DIR" || fail\n\n';

      // Add backup command based on type. The script runs later from cron, so
      // a value spliced in raw here would run every night, not once.
      switch (type) {
      case BACKUP_TYPES.MYSQL:
        scriptContent += `mysqldump --single-transaction --routines --triggers ${shellQuote(databaseName(database, 'database', 'mysql'))} | gzip > "$BACKUP_FILE" || fail\n`;
        break;
      case BACKUP_TYPES.POSTGRESQL:
        scriptContent += `pg_dump --format=custom --clean --if-exists ${shellQuote(databaseName(database, 'database', 'postgresql'))} | gzip > "$BACKUP_FILE" || fail\n`;
        break;
      case BACKUP_TYPES.MONGODB:
        scriptContent += 'DUMP_DIR="/tmp/mongo_${RANDOM}"\n';
        scriptContent += `mongodump --db ${shellQuote(database)} --out "$DUMP_DIR" && tar -czf "$BACKUP_FILE" -C /tmp "$(basename "$DUMP_DIR")" && rm -rf "$DUMP_DIR" || fail\n`;
        break;
      case BACKUP_TYPES.FILES:
        scriptContent += `tar -czf "$BACKUP_FILE" ${(paths || []).map(p => shellQuote(positional(p, 'path'))).join(' ')} || fail\n`;
        break;
      }

      // Add cleanup command
      scriptContent += '\n# Cleanup old backups\n';
      scriptContent += `find "$BACKUP_DIR" -name "*_${name}_*" -type f -mtime +${safeInteger(retention, 7)} -delete\n`;

      // Save script to remote server. printf, not echo: dash's echo rewrites
      // backslashes, which would alter a quoted path inside the script.
      const quotedPath = shellQuote(scriptPath);
      await ssh.execCommand(`printf '%s' ${shellQuote(scriptContent)} > ${quotedPath} && chmod +x ${quotedPath}`);

      // Add to crontab
      const cronComment = `ssh-manager-backup-${name}`;
      const cronCommand = buildCronScheduleCommand(schedule, scriptPath, cronComment);
      const cronResult = await ssh.execCommand(cronCommand);

      if (cronResult.code !== 0) {
        throw new Error(`Failed to schedule backup: ${cronResult.stderr}`);
      }

      logger.info(`Backup scheduled: ${name}`, {
        server: serverName,
        schedule,
        type,
        retention
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              name,
              schedule,
              type,
              database,
              paths,
              retention_days: retention,
              script_path: scriptPath,
              next_run: 'Use crontab -l to see next run time'
            }, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Failed to schedule backup', {
        server: serverName,
        name,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Failed to schedule backup: ${error.message}`
          }
        ]
      };
    }
  }
);

// ============================================================================
// HEALTH CHECKS & MONITORING TOOLS
// ============================================================================

registerToolConditional(
  'ssh_health_check',
  {
    description: 'Runs a comprehensive read-only health check on the named server by executing diagnostic shell commands over SSH, then returns parsed JSON with overall status, CPU, memory, disk usage, and uptime. It only reads metrics and changes nothing on the remote host. Set detailed to true to additionally include load average and network metrics; it defaults to false. Critical CPU, memory, or disk conditions are surfaced in a critical_issues list.',
    inputSchema: {
      server: z.string().describe('Server name'),
      detailed: z.boolean().optional()
        .describe('Include detailed metrics (network, load average)')
    }
  },
  async ({ server: serverName, detailed = false }) => {
    try {
      const ssh = await getConnection(serverName);

      logger.info(`Running health check on ${serverName}`, { detailed });

      // Build and execute comprehensive health check
      const healthCommand = buildComprehensiveHealthCheckCommand();
      const result = await ssh.execCommand(healthCommand);

      if (result.code !== 0) {
        throw new Error(`Health check failed: ${result.stderr}`);
      }

      // Parse results
      const health = parseComprehensiveHealthCheck(result.stdout);

      // Build response
      const response = {
        server: serverName,
        timestamp: new Date().toISOString(),
        overall_status: health.overall_status || HEALTH_STATUS.UNKNOWN,
        cpu: health.cpu,
        memory: health.memory,
        disks: health.disks,
        uptime: health.uptime
      };

      if (detailed) {
        response.load_average = health.load_average;
        response.network = health.network;
      }

      // Check if there are any critical issues
      const criticalIssues = [];
      if (health.cpu && health.cpu.status === HEALTH_STATUS.CRITICAL) {
        criticalIssues.push(`CPU usage critical: ${health.cpu.percent}%`);
      }
      if (health.memory && health.memory.status === HEALTH_STATUS.CRITICAL) {
        criticalIssues.push(`Memory usage critical: ${health.memory.percent}%`);
      }
      if (health.disks) {
        for (const disk of health.disks) {
          if (disk.status === HEALTH_STATUS.CRITICAL) {
            criticalIssues.push(`Disk ${disk.mount} critical: ${disk.percent}%`);
          }
        }
      }

      if (criticalIssues.length > 0) {
        response.critical_issues = criticalIssues;
      }

      logger.info(`Health check completed: ${health.overall_status}`, {
        server: serverName,
        status: health.overall_status
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Health check failed', {
        server: serverName,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Health check failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_service_status',
  {
    description: 'Checks the running state of the named system services on a remote server by querying each one over SSH, returning JSON per service plus running and stopped counts and an aggregate health rating. Read-only: it inspects status without starting, stopping, or restarting anything. The services array parameter is required and lists the service names to check, for example nginx, mysql, or docker; common names are resolved to their actual unit names automatically.',
    inputSchema: {
      server: z.string().describe('Server name'),
      services: z.array(z.string())
        .describe('Service names to check (e.g., nginx, mysql, docker)')
    }
  },
  async ({ server: serverName, services }) => {
    // Read-only tools stay enabled under readonly/restricted, so they are the
    // ones that most need the policy check (GHSA-m793-whw6-f537).

    try {
      const ssh = await getConnection(serverName);

      logger.info(`Checking service status on ${serverName}`, {
        services: services.join(', ')
      });

      const serviceStatuses = [];

      // Check each service
      for (const serviceName of services) {
        const resolvedName = resolveServiceName(serviceName);
        const statusCommand = buildServiceStatusCommand(resolvedName);
        const result = await ssh.execCommand(statusCommand);

        const status = parseServiceStatus(result.stdout, serviceName);
        serviceStatuses.push(status);
      }

      // Count running vs stopped
      const running = serviceStatuses.filter(s => s.status === 'running').length;
      const stopped = serviceStatuses.filter(s => s.status === 'stopped').length;

      const response = {
        server: serverName,
        timestamp: new Date().toISOString(),
        total: serviceStatuses.length,
        running,
        stopped,
        services: serviceStatuses,
        overall_health: stopped === 0 ? HEALTH_STATUS.HEALTHY :
          running > stopped ? HEALTH_STATUS.WARNING :
            HEALTH_STATUS.CRITICAL
      };

      logger.info('Service check completed', {
        server: serverName,
        running,
        stopped
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Service status check failed', {
        server: serverName,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Service status check failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_process_manager',
  {
    description: 'Lists, inspects, or terminates processes on a remote server over SSH. The action parameter selects: list returns top processes (read-only), info returns details for one process (read-only), and kill sends a signal to terminate a process and mutates remote state. pid is required for kill and info. kill is blocked on servers configured as readonly. signal defaults to TERM, sortBy defaults to cpu, and limit defaults to 20; filter narrows the list by name or command.',
    inputSchema: {
      server: z.string().describe('Server name'),
      action: z.enum(['list', 'kill', 'info'])
        .describe('Action: list processes, kill process, or get process info'),
      pid: z.number().optional()
        .describe('Process ID (required for kill and info actions)'),
      signal: z.enum(['TERM', 'KILL', 'HUP', 'INT', 'QUIT']).optional()
        .describe('Signal to send when killing (default: TERM)'),
      sortBy: z.enum(['cpu', 'memory']).optional()
        .describe('Sort processes by CPU or memory (default: cpu)'),
      limit: z.number().optional()
        .describe('Number of processes to return (default: 20)'),
      filter: z.string().optional()
        .describe('Filter processes by name/command')
    }
  },
  async ({ server: serverName, action, pid, signal = 'TERM', sortBy = 'cpu', limit = 20, filter }) => {
    try {
      const ssh = await getConnection(serverName);

      logger.info(`Process manager action: ${action}`, {
        server: serverName,
        pid,
        filter
      });

      let response;

      switch (action) {
      case 'list': {
        const listCommand = buildProcessListCommand({ sortBy, limit, filter });
        const result = await ssh.execCommand(listCommand);

        if (result.code !== 0) {
          throw new Error(`Failed to list processes: ${result.stderr}`);
        }

        const processes = parseProcessList(result.stdout);

        response = {
          server: serverName,
          action: 'list',
          count: processes.length,
          sorted_by: sortBy,
          processes
        };
        break;
      }

      case 'kill': {
        if (!pid) {
          throw new Error('pid parameter required for kill action');
        }

        // Get process info first
        const infoCommand = buildProcessInfoCommand(pid);
        const infoResult = await ssh.execCommand(infoCommand);

        let processInfo = {};
        if (infoResult.code === 0 && infoResult.stdout) {
          try {
            processInfo = JSON.parse(infoResult.stdout);
          } catch (e) {
            // Process might not exist
          }
        }

        // Kill the process
        const killCommand = buildKillProcessCommand(pid, signal);
        const killResult = await ssh.execCommand(killCommand);

        if (killResult.code !== 0) {
          throw new Error(`Failed to kill process ${pid}: ${killResult.stderr}`);
        }

        response = {
          server: serverName,
          action: 'kill',
          pid,
          signal,
          process: processInfo,
          success: true
        };

        logger.info(`Process killed: ${pid}`, {
          server: serverName,
          signal
        });
        break;
      }

      case 'info': {
        if (!pid) {
          throw new Error('pid parameter required for info action');
        }

        const infoCommand = buildProcessInfoCommand(pid);
        const result = await ssh.execCommand(infoCommand);

        if (result.code !== 0 || !result.stdout) {
          throw new Error(`Process ${pid} not found`);
        }

        const processInfo = JSON.parse(result.stdout);

        response = {
          server: serverName,
          action: 'info',
          process: processInfo
        };
        break;
      }

      default:
        throw new Error(`Unknown action: ${action}`);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Process manager failed', {
        server: serverName,
        action,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Process manager failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_alert_setup',
  {
    description: 'Configures and evaluates CPU, memory, and disk usage alert thresholds for a remote server. The action parameter selects: set writes the threshold config to /etc/ssh-manager-alerts.json on the remote host (mutating, may need write access to /etc, and is blocked on readonly servers); get reads back that config; check reads current metrics and compares them to stored thresholds. get and check are read-only. enabled defaults to true; check errors if no config exists yet.',
    inputSchema: {
      server: z.string().describe('Server name'),
      action: z.enum(['set', 'get', 'check'])
        .describe('Action: set thresholds, get config, or check current metrics against thresholds'),
      cpuThreshold: z.number().optional()
        .describe('CPU usage threshold percentage (e.g., 80)'),
      memoryThreshold: z.number().optional()
        .describe('Memory usage threshold percentage (e.g., 90)'),
      diskThreshold: z.number().optional()
        .describe('Disk usage threshold percentage (e.g., 85)'),
      enabled: z.boolean().optional()
        .describe('Enable or disable alerts (default: true)')
    }
  },
  async ({ server: serverName, action, cpuThreshold, memoryThreshold, diskThreshold, enabled = true }) => {
    try {
      const ssh = await getConnection(serverName);
      const configPath = '/etc/ssh-manager-alerts.json';

      logger.info(`Alert setup action: ${action}`, {
        server: serverName
      });

      let response;

      switch (action) {
      case 'set': {
        // Create alert configuration
        const config = createAlertConfig({
          cpu: cpuThreshold,
          memory: memoryThreshold,
          disk: diskThreshold,
          enabled
        });

        // Save to server
        const saveCommand = buildSaveAlertConfigCommand(config, configPath);
        const saveResult = await ssh.execCommand(saveCommand);

        if (saveResult.code !== 0) {
          throw new Error(`Failed to save alert config: ${saveResult.stderr}`);
        }

        response = {
          server: serverName,
          action: 'set',
          config,
          config_path: configPath,
          success: true
        };

        logger.info('Alert thresholds configured', {
          server: serverName,
          thresholds: config
        });
        break;
      }

      case 'get': {
        // Load configuration
        const loadCommand = buildLoadAlertConfigCommand(configPath);
        const result = await ssh.execCommand(loadCommand);

        let config = {};
        if (result.stdout && result.stdout.trim()) {
          try {
            config = JSON.parse(result.stdout);
          } catch (e) {
            config = { error: 'Failed to parse config' };
          }
        }

        response = {
          server: serverName,
          action: 'get',
          config,
          config_path: configPath
        };
        break;
      }

      case 'check': {
        // Load thresholds
        const loadCommand = buildLoadAlertConfigCommand(configPath);
        const loadResult = await ssh.execCommand(loadCommand);

        let thresholds = {};
        if (loadResult.stdout && loadResult.stdout.trim()) {
          try {
            thresholds = JSON.parse(loadResult.stdout);
          } catch (e) {
            throw new Error('No alert configuration found. Use action=set to configure.');
          }
        } else {
          throw new Error('No alert configuration found. Use action=set to configure.');
        }

        if (!thresholds.enabled) {
          response = {
            server: serverName,
            action: 'check',
            message: 'Alerts are disabled',
            thresholds
          };
          break;
        }

        // Get current metrics
        const healthCommand = buildComprehensiveHealthCheckCommand();
        const healthResult = await ssh.execCommand(healthCommand);

        if (healthResult.code !== 0) {
          throw new Error('Failed to get current metrics');
        }

        const metrics = parseComprehensiveHealthCheck(healthResult.stdout);

        // Check thresholds
        const alerts = checkAlertThresholds(metrics, thresholds);

        response = {
          server: serverName,
          action: 'check',
          thresholds,
          current_metrics: {
            cpu: metrics.cpu,
            memory: metrics.memory,
            disks: metrics.disks
          },
          alerts,
          alert_count: alerts.length,
          status: alerts.length === 0 ? 'ok' : 'alerts_triggered'
        };

        if (alerts.length > 0) {
          logger.warn('Health alerts triggered', {
            server: serverName,
            alert_count: alerts.length,
            alerts
          });
        }
        break;
      }

      default:
        throw new Error(`Unknown action: ${action}`);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Alert setup failed', {
        server: serverName,
        action,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Alert setup failed: ${error.message}`
          }
        ]
      };
    }
  }
);

// ============================================================================
// DATABASE MANAGEMENT TOOLS
// ============================================================================

registerToolConditional(
  'ssh_db_dump',
  {
    description: 'Dumps a database to a file on the remote server over SSH; it reads data only and does not modify the database. Supports mysql (using --single-transaction --routines --triggers), postgresql (custom format with --clean --if-exists, restorable via pg_restore), and mongodb. compress defaults to true and gzips the output. The optional tables list applies to MySQL and PostgreSQL only and is ignored for MongoDB.',
    inputSchema: {
      server: z.string().describe('Server name'),
      type: z.enum(['mysql', 'postgresql', 'mongodb'])
        .describe('Database type'),
      database: z.string().describe('Database name'),
      outputFile: z.string().describe('Output file path (will be created on remote server)'),
      dbUser: z.string().optional().describe('Database user'),
      dbPassword: z.string().optional().describe('Database password'),
      dbHost: z.string().optional().describe('Database host (default: localhost)'),
      dbPort: z.number().optional().describe('Database port'),
      compress: z.boolean().optional().describe('Compress output with gzip (default: true)'),
      tables: z.array(z.string()).optional().describe('Specific tables to dump (MySQL/PostgreSQL only)')
    }
  },
  async ({ server: serverName, type, database, outputFile, dbUser, dbPassword, dbHost, dbPort, compress = true, tables }) => {

    try {
      const ssh = await getConnection(serverName);

      logger.info(`Dumping ${type} database: ${database}`, {
        server: serverName,
        compress
      });

      // Build dump command based on type
      let dumpCommand;
      const options = {
        database,
        user: dbUser,
        password: dbPassword,
        host: dbHost,
        port: dbPort,
        outputFile,
        compress,
        tables
      };

      switch (type) {
      case DB_TYPES.MYSQL:
        dumpCommand = buildDBMySQLDumpCommand(options);
        break;
      case DB_TYPES.POSTGRESQL:
        dumpCommand = buildDBPostgreSQLDumpCommand(options);
        break;
      case DB_TYPES.MONGODB:
        options.outputDir = outputFile.replace(/\.(tar\.gz|gz)$/, '');
        dumpCommand = buildDBMongoDBDumpCommand(options);
        break;
      default:
        throw new Error(`Unsupported database type: ${type}`);
      }

      // Execute dump
      const result = await ssh.execCommand(dumpCommand);

      if (result.code !== 0) {
        throw new Error(`Dump failed: ${result.stderr || result.stdout}`);
      }

      // What the dump really wrote: a MongoDB dump is a directory, or an archive
      // named after it, not necessarily the path the caller gave.
      const dumpedFile = type === DB_TYPES.MONGODB
        ? (compress ? mongoArchivePath(options.outputDir) : options.outputDir)
        : outputFile;

      // Get file size
      const sizeCommand = `stat -f%z ${shellQuote(dumpedFile)} 2>/dev/null || stat -c%s ${shellQuote(dumpedFile)} 2>/dev/null`;
      const sizeResult = await ssh.execCommand(sizeCommand);
      const size = parseSize(sizeResult.stdout);

      logger.info(`Database dump completed: ${formatBytes(size)}`, {
        server: serverName,
        database,
        size
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              server: serverName,
              type,
              database,
              output_file: dumpedFile,
              size_bytes: size,
              size_human: formatBytes(size),
              compressed: compress,
              timestamp: new Date().toISOString()
            }, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Database dump failed', {
        server: serverName,
        type,
        database,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Database dump failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_db_import',
  {
    description: 'Imports a dump file into a target database on the remote server and is destructive to existing data. PostgreSQL uses pg_restore --clean --if-exists which DROPs existing objects before loading; MongoDB uses mongorestore with --drop controlled by the drop flag (default true); MySQL pipes the file into the live database, replacing objects defined in it. Supports mysql, postgresql, mongodb. Compressed .gz inputs are decompressed automatically.',
    inputSchema: {
      server: z.string().describe('Server name'),
      type: z.enum(['mysql', 'postgresql', 'mongodb'])
        .describe('Database type'),
      database: z.string().describe('Target database name'),
      inputFile: z.string().describe('Input file path (on remote server)'),
      dbUser: z.string().optional().describe('Database user'),
      dbPassword: z.string().optional().describe('Database password'),
      dbHost: z.string().optional().describe('Database host (default: localhost)'),
      dbPort: z.number().optional().describe('Database port'),
      drop: z.boolean().optional().describe('Drop existing collections/tables before import (MongoDB only, default: true)')
    }
  },
  async ({ server: serverName, type, database, inputFile, dbUser, dbPassword, dbHost, dbPort, drop = true }) => {

    try {
      const ssh = await getConnection(serverName);

      logger.info(`Importing ${type} database: ${database}`, {
        server: serverName,
        inputFile
      });

      // Build import command based on type
      let importCommand;
      const options = {
        database,
        user: dbUser,
        password: dbPassword,
        host: dbHost,
        port: dbPort,
        inputFile,
        drop
      };

      switch (type) {
      case DB_TYPES.MYSQL:
        importCommand = buildMySQLImportCommand(options);
        break;
      case DB_TYPES.POSTGRESQL:
        importCommand = buildPostgreSQLImportCommand(options);
        break;
      case DB_TYPES.MONGODB:
        options.inputPath = inputFile;
        importCommand = buildMongoDBRestoreCommand(options);
        break;
      default:
        throw new Error(`Unsupported database type: ${type}`);
      }

      // Execute import
      const result = await ssh.execCommand(importCommand);

      if (result.code !== 0) {
        throw new Error(`Import failed: ${result.stderr || result.stdout}`);
      }

      logger.info('Database import completed', {
        server: serverName,
        database
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              server: serverName,
              type,
              database,
              input_file: inputFile,
              timestamp: new Date().toISOString(),
              message: `Database ${database} imported successfully`
            }, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Database import failed', {
        server: serverName,
        type,
        database,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Database import failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_db_list',
  {
    description: 'Lists database objects on the remote server for the given engine without modifying anything. When database is provided it lists the tables (SQL) or collections (MongoDB) of that database; when omitted it lists all databases with common system databases filtered out. Supports mysql, postgresql, and mongodb. Returns the items and a count. Read-only and safe to call repeatedly.',
    inputSchema: {
      server: z.string().describe('Server name'),
      type: z.enum(['mysql', 'postgresql', 'mongodb'])
        .describe('Database type'),
      database: z.string().optional()
        .describe('Database name (if provided, lists tables/collections; if omitted, lists databases)'),
      dbUser: z.string().optional().describe('Database user'),
      dbPassword: z.string().optional().describe('Database password'),
      dbHost: z.string().optional().describe('Database host (default: localhost)'),
      dbPort: z.number().optional().describe('Database port')
    }
  },
  async ({ server: serverName, type, database, dbUser, dbPassword, dbHost, dbPort }) => {
    try {
      const ssh = await getConnection(serverName);

      const listType = database ? 'tables/collections' : 'databases';
      logger.info(`Listing ${listType} for ${type}`, {
        server: serverName,
        database
      });

      let listCommand;
      const options = {
        database,
        user: dbUser,
        password: dbPassword,
        host: dbHost,
        port: dbPort
      };

      // Build command based on type and what to list
      if (database) {
        // List tables/collections
        switch (type) {
        case DB_TYPES.MYSQL:
          listCommand = buildMySQLListTablesCommand(options);
          break;
        case DB_TYPES.POSTGRESQL:
          listCommand = buildPostgreSQLListTablesCommand(options);
          break;
        case DB_TYPES.MONGODB:
          listCommand = buildMongoDBListCollectionsCommand(options);
          break;
        }
      } else {
        // List databases
        switch (type) {
        case DB_TYPES.MYSQL:
          listCommand = buildMySQLListDatabasesCommand(options);
          break;
        case DB_TYPES.POSTGRESQL:
          listCommand = buildPostgreSQLListDatabasesCommand(options);
          break;
        case DB_TYPES.MONGODB:
          listCommand = buildMongoDBListDatabasesCommand(options);
          break;
        }
      }

      // Execute list command
      const result = await ssh.execCommand(listCommand);

      if (result.code !== 0 && result.stderr) {
        throw new Error(`List failed: ${result.stderr}`);
      }

      // Parse results
      const items = database
        ? parseTableList(result.stdout)
        : parseDatabaseList(result.stdout, type);

      const response = {
        success: true,
        server: serverName,
        type,
        listing: database ? 'tables' : 'databases'
      };

      if (database) {
        response.database = database;
        response.tables = items;
        response.count = items.length;
      } else {
        response.databases = items;
        response.count = items.length;
      }

      logger.info(`Listed ${items.length} ${listType}`, {
        server: serverName,
        type
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Database list failed', {
        server: serverName,
        type,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Database list failed: ${error.message}`
          }
        ]
      };
    }
  }
);

registerToolConditional(
  'ssh_db_query',
  {
    description: 'Runs a read-only query against a remote database. For mysql and postgresql it is strictly limited to one SELECT statement: the query must begin with SELECT, and INTO, file functions, and any insert, update, delete, drop, create, alter, truncate, grant, revoke, or exec keyword are rejected before execution; it then runs inside a read-only transaction, so the database itself refuses any write. On postgresql, functions that act on the server anyway (replication slots, write-ahead log, statistics, dblink) are refused, and those that run a query given as text (crosstab, query_to_xml, ts_stat) take plain literals only. For mongodb it runs a find() and requires the collection parameter; the query must be a filter document (JSON or mongo shell syntax such as ObjectId("…")), and $where, $function and $accumulator are refused. Returns the raw command output as text.',
    inputSchema: {
      server: z.string().describe('Server name'),
      type: z.enum(['mysql', 'postgresql', 'mongodb'])
        .describe('Database type'),
      database: z.string().describe('Database name'),
      query: z.string().describe('SQL query (SELECT only) or MongoDB find query'),
      collection: z.string().optional()
        .describe('Collection name (MongoDB only)'),
      dbUser: z.string().optional().describe('Database user'),
      dbPassword: z.string().optional().describe('Database password'),
      dbHost: z.string().optional().describe('Database host (default: localhost)'),
      dbPort: z.number().optional().describe('Database port')
    }
  },
  async ({ server: serverName, type, database, query, collection, dbUser, dbPassword, dbHost, dbPort }) => {
    try {
      const ssh = await getConnection(serverName);

      // Validate query safety for SQL databases
      if (type !== DB_TYPES.MONGODB && !isSafeQuery(query)) {
        throw new Error('Only SELECT queries are allowed for security reasons');
      }

      logger.info(`Executing ${type} query`, {
        server: serverName,
        database,
        query: query.substring(0, 100)
      });

      let queryCommand;
      const options = {
        database,
        query,
        user: dbUser,
        password: dbPassword,
        host: dbHost,
        port: dbPort
      };

      // Build query command based on type
      switch (type) {
      case DB_TYPES.MYSQL:
        queryCommand = buildMySQLQueryCommand(options);
        break;
      case DB_TYPES.POSTGRESQL:
        queryCommand = buildPostgreSQLQueryCommand(options);
        break;
      case DB_TYPES.MONGODB:
        if (!collection) {
          throw new Error('collection parameter required for MongoDB queries');
        }
        options.collection = collection;
        queryCommand = buildMongoDBQueryCommand(options);
        break;
      default:
        throw new Error(`Unsupported database type: ${type}`);
      }

      // Execute query
      const result = await ssh.execCommand(queryCommand);

      // The MySQL JSON output is piped through awk, whose exit status hides the
      // client's: a write refused by the read-only transaction (ERROR 1792) or
      // a syntax error would otherwise come back as an empty result.
      const clientError = type === DB_TYPES.MYSQL && /^ERROR \d+/m.test(result.stderr || '');
      if (result.code !== 0 || clientError) {
        throw new Error(`Query failed: ${result.stderr || result.stdout}`);
      }

      // Parse output (basic parsing, output depends on database type)
      const output = result.stdout.trim();
      // Derive the real row count from each engine's output structure rather than the
      // raw line count, which counts cosmetic wrapper/header lines (issue #45).
      const rowCount = countQueryRows(output, type);

      logger.info('Query executed successfully', {
        server: serverName,
        database,
        rows: rowCount
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              server: serverName,
              type,
              database,
              collection: collection || null,
              query,
              row_count: rowCount,
              output: output,
              timestamp: new Date().toISOString()
            }, null, 2)
          }
        ]
      };

    } catch (error) {
      logger.error('Database query failed', {
        server: serverName,
        type,
        database,
        error: error.message
      });

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `❌ Database query failed: ${error.message}`
          }
        ]
      };
    }
  }
);

// Clean up connections on shutdown.
//
// A stdio MCP server is torn down by its host (e.g. Claude Code) closing our
// stdin — not by SIGINT, which only arrives on an interactive Ctrl-C. Handling
// SIGINT alone meant the process was never signalled on normal teardown and was
// reparented to init as an orphan, leaking one node process per session. Listen
// for SIGTERM and stdin EOF as well, and make shutdown idempotent so overlapping
// signals can't double-dispose.
let isShuttingDown = false;
function shutdown(reason) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.error(`\n🔌 Closing SSH connections (${reason})...`);
  for (const [name, ssh] of connections) {
    try {
      ssh.dispose();
      console.error(`  Closed connection to ${name}`);
    } catch (error) {
      console.error(`  Error closing ${name}: ${error.message}`);
    }
  }
  // Best-effort flush of any final stdout the host may still read, but never
  // hang if it has already stopped reading: a short unref'd timer forces exit
  // regardless, so this can't reintroduce a stuck process.
  const force = setTimeout(() => process.exit(0), 250);
  if (typeof force.unref === 'function') force.unref();
  process.stdout.write('', () => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));
// When launched as a stdio MCP server the host closes our stdin to signal
// teardown; treat that EOF as a shutdown request. 'end' fires when the readable
// side is fully consumed; 'close' covers the fd being torn down without a clean
// 'end'. The idempotent guard above makes the overlap harmless.
process.stdin.on('end', () => shutdown('stdin ended'));
process.stdin.on('close', () => shutdown('stdin closed'));

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const servers = await loadServerConfig();
  const serverList = Object.keys(servers);
  const activeProfile = getActiveProfileName();

  console.error('🚀 MCP SSH Manager Server started');
  console.error(`📦 Profile: ${activeProfile}`);
  console.error(`🖥️  Available servers: ${serverList.length > 0 ? serverList.join(', ') : 'none configured'}`);
  console.error('💡 Use server-manager.py to configure servers');
  console.error('🔄 Connection management: Auto-reconnect enabled, 30min timeout');

  // Set up periodic cleanup of old connections (every 10 minutes).
  // unref() so this timer alone never keeps the process alive after the
  // stdio transport has closed.
  const cleanupTimer = setInterval(() => {
    cleanupOldConnections();
  }, 10 * 60 * 1000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
}

main().catch(console.error);
