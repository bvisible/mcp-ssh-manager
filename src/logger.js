/**
 * Logger module for MCP SSH Manager
 * Provides structured logging with levels and optional verbose mode
 */

import fs from 'fs';
import path from 'path';
import { managerHome } from './config-paths.js';

// Log levels
/**
 * Log level constants. Exported as part of the package's public surface so a
 * consumer can map SSH_LOG_LEVEL values; nothing inside the repository imports
 * it, hence the @public tag telling knip this export is deliberate.
 * @public
 */
export const LOG_LEVELS = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3
};

// Colors for terminal output
const COLORS = {
  DEBUG: '\x1b[36m', // Cyan
  INFO: '\x1b[32m',  // Green
  WARN: '\x1b[33m',  // Yellow
  ERROR: '\x1b[31m', // Red
  RESET: '\x1b[0m'
};

// Icons for each level
const ICONS = {
  DEBUG: '🔍',
  INFO: '✅',
  WARN: '⚠️',
  ERROR: '❌'
};

// Field names whose values must never be written to a log, matched
// case-insensitively against the whole key (so `sudoPassword`, `SSH_PASSWORD`
// and `passphrase` are all caught).
// Exported so the audit log and the approval request redact with the same rule:
// a list of its own went stale (dbPassword reached the audit log in clear text).
export const SECRET_KEY_PATTERN = /(pass(word|phrase)?|secret|token|credential|privatekey|private_key|apikey|api_key|auth)/i;
const REDACTED = '[redacted]';

/**
 * Deep-copy a value with the value of any secret-looking key replaced.
 * Cycles are broken so a self-referencing object cannot hang the logger.
 * @param {any} value - Value to redact
 * @param {WeakSet<object>} [seen] - Objects already visited on this path
 * @returns {any} A redacted copy safe to serialise
 */
function redactSecrets(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) return value.map(item => redactSecrets(item, seen));

  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redactSecrets(item, seen);
  }
  return out;
}

// How large the log in the manager home gets before it starts again.
const DEFAULT_LOG_LIMIT_MB = 10;

/**
 * The limit, in bytes, for the log in use; 0 for none. A file the user named
 * with SSH_LOG_FILE may have its own rotation, or be kept on purpose, so it has
 * a limit only when SSH_LOG_MAX_MB sets one.
 * @returns {number}
 */
function logLimit() {
  const set = process.env.SSH_LOG_MAX_MB?.trim();
  const megabytes = set ? Number(set) : NaN;
  if (Number.isFinite(megabytes) && megabytes >= 0) return megabytes * 1024 * 1024;
  return process.env.SSH_LOG_FILE ? 0 : DEFAULT_LOG_LIMIT_MB * 1024 * 1024;
}

/**
 * Start the log again once it has reached `limit`, keeping the part before it
 * as `<log>.1`. Every engine of the machine appends to this file, one per
 * client, and each opens it by name for each line: renaming it loses nothing.
 * @param {string} log
 * @param {number} limit - In bytes
 */
function restartLog(log, limit) {
  if (fs.statSync(log).size < limit) return;
  // The file itself, so that a link to it stays a link.
  const file = fs.realpathSync(log);
  if (!fs.statSync(file).isFile()) return;

  // One engine at a time: a second one, late by a moment, would put the new and
  // nearly empty log in the place of the part just kept. Nobody waits for this;
  // the others go on writing.
  const lock = `${file}.lock`;
  try {
    fs.closeSync(fs.openSync(lock, 'wx', 0o600));
  } catch (error) {
    // Held for milliseconds, so an old one is what a killed engine left behind.
    if (error.code === 'EEXIST' && Math.abs(Date.now() - fs.statSync(lock).mtimeMs) > 60_000) fs.rmSync(lock);
    return;
  }
  try {
    const { size } = fs.statSync(file);
    if (size < limit) return;
    fs.renameSync(file, `${file}.1`);
    // Left by a version without a limit, it can be any size: keep its end.
    if (size > 2 * limit) keepEnd(`${file}.1`, size, limit);
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Cut a log to its last whole lines, at most `limit` bytes of them.
 * @param {string} file
 * @param {number} size - Its size now
 * @param {number} limit
 */
function keepEnd(file, size, limit) {
  const end = Buffer.alloc(Math.floor(limit));
  const source = fs.openSync(file, 'r');
  let read;
  try { read = fs.readSync(source, end, 0, end.length, size - end.length); } finally { fs.closeSync(source); }
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, end.subarray(end.indexOf('\n[') + 1, read), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

class Logger {
  constructor() {
    // Set log level from environment variable
    const envLevel = process.env.SSH_LOG_LEVEL?.toUpperCase() || 'INFO';
    this.currentLevel = LOG_LEVELS[envLevel] ?? LOG_LEVELS.INFO;

    // Enable verbose mode from environment
    this.verbose = process.env.SSH_VERBOSE === 'true';

    // Initialize command history
    this.commandHistory = this.loadCommandHistory();
  }

  /**
   * Where the log goes. SSH_LOG_FILE wins; otherwise ssh-manager.log in the
   * manager home, beside the .env. Up to 3.8.5 the default was inside the
   * installed package: lost on upgrade, readable by every local user, and a
   * write into the install directory (issue #87). The home is never created
   * just for a log, so a user who keeps no settings there gets stderr only,
   * and starting the server leaves a pristine home pristine.
   * @returns {string|null}
   */
  get logFile() {
    return process.env.SSH_LOG_FILE || this.homeFile('ssh-manager.log');
  }

  /**
   * The command history behind ssh_history, under the same rule. Overridable
   * for the same reason the log is: a host that runs the engine from somewhere
   * it must not write — inside a signed application bundle, where one added
   * file breaks the seal and macOS then refuses to launch it — has to be able
   * to say where these go.
   * @returns {string|null}
   */
  get historyFile() {
    return process.env.SSH_HISTORY_FILE || this.homeFile('command-history.json');
  }

  /** @param {string} name */
  homeFile(name) {
    const home = managerHome();
    return fs.existsSync(home) ? path.join(home, name) : null;
  }

  /**
   * Load command history from file
   */
  loadCommandHistory() {
    try {
      const file = this.historyFile;
      if (file && fs.existsSync(file)) {
        const data = fs.readFileSync(file, 'utf8');
        return JSON.parse(data);
      }
    } catch (error) {
      // Ignore errors, start with empty history
    }
    return [];
  }

  /**
   * Save command to history
   */
  saveCommandToHistory(command, server, result) {
    const entry = {
      timestamp: new Date().toISOString(),
      server,
      command,
      success: result.success,
      duration: result.duration,
      error: result.error
    };

    this.commandHistory.push(entry);

    // Keep only last 1000 commands
    if (this.commandHistory.length > 1000) {
      this.commandHistory = this.commandHistory.slice(-1000);
    }

    try {
      const file = this.historyFile;
      if (file) fs.writeFileSync(file, JSON.stringify(this.commandHistory, null, 2), { mode: 0o600 });
    } catch (error) {
      // Ignore write errors
    }
  }

  /**
   * Format log message with timestamp and level
   */
  formatMessage(level, message, data = {}) {
    const timestamp = new Date().toISOString();
    const levelName = Object.keys(LOG_LEVELS).find(key => LOG_LEVELS[key] === level) || 'INFO';

    // Console format with colors
    const consoleFormat = `${COLORS[levelName]}${ICONS[levelName]} [${timestamp}] [${levelName}]${COLORS.RESET} ${message}`;

    // File format without colors
    const fileFormat = `[${timestamp}] [${levelName}] ${message}`;

    // Add data if present, with secrets redacted first. This is deliberately
    // done here rather than at each call site: a logger for an SSH manager will
    // eventually be handed a whole server config, and one forgotten call would
    // write a production password to ~/.ssh-manager.log and to stderr, where
    // the MCP host captures it. Redacting structurally means no call site can
    // leak one.
    let dataStr = '';
    if (Object.keys(data).length > 0) {
      dataStr = '\n  ' + JSON.stringify(redactSecrets(data), null, 2).replace(/\n/g, '\n  ');
    }

    return {
      console: consoleFormat + (this.verbose && dataStr ? dataStr : ''),
      file: fileFormat + dataStr
    };
  }

  /**
   * Main log function
   */
  log(level, message, data = {}) {
    // Check if we should log this level
    if (level < this.currentLevel) {
      return;
    }

    const formatted = this.formatMessage(level, message, data);

    // Output to stderr for proper MCP logging
    console.error(formatted.console);

    // Also write to file, readable by its owner only: it records the commands
    // run on remote servers.
    try {
      const file = this.logFile;
      if (file) {
        const limit = logLimit();
        // Absent on the first line, or a folder nothing can be renamed in: the
        // log then goes on as it is.
        if (limit) try { restartLog(file, limit); } catch { /* append anyway */ }
        fs.appendFileSync(file, formatted.file + '\n', { mode: 0o600 });
      }
    } catch (error) {
      // Ignore file write errors
    }
  }

  // Convenience methods
  debug(message, data) {
    this.log(LOG_LEVELS.DEBUG, message, data);
  }

  info(message, data) {
    this.log(LOG_LEVELS.INFO, message, data);
  }

  warn(message, data) {
    this.log(LOG_LEVELS.WARN, message, data);
  }

  error(message, data) {
    this.log(LOG_LEVELS.ERROR, message, data);
  }

  /**
   * Log SSH command execution
   */
  logCommand(server, command, cwd = null) {
    const logData = {
      server,
      command: this.verbose ? command : command.substring(0, 100) + (command.length > 100 ? '...' : ''),
      cwd
    };

    if (this.verbose) {
      this.debug('Executing SSH command', logData);
    } else {
      this.info(`SSH execute on ${server}`, { command: logData.command });
    }

    return Date.now(); // Return start time for duration calculation
  }

  /**
   * Log SSH command result
   */
  logCommandResult(server, command, startTime, result) {
    const duration = Date.now() - startTime;

    const resultData = {
      success: !result.code,
      duration: `${duration}ms`,
      error: result.code ? result.stderr : undefined
    };

    // Save to history
    this.saveCommandToHistory(command, server, resultData);

    if (result.code) {
      this.error(`Command failed on ${server}`, resultData);
    } else if (this.verbose) {
      this.debug(`Command completed on ${server}`, resultData);
    }
  }

  /**
   * Log SSH connection events
   */
  logConnection(server, event, data = {}) {
    const message = `SSH connection ${event}: ${server}`;

    switch (event) {
    case 'established':
      this.info(message, data);
      break;
    case 'reused':
      this.debug(message, data);
      break;
    case 'closed':
      this.info(message, data);
      break;
    case 'failed':
      this.error(message, data);
      break;
    default:
      this.debug(message, data);
    }
  }

  /**
   * Log file transfer operations
   */
  logTransfer(operation, server, source, destination, result = null) {
    const data = { server, source, destination };

    if (result) {
      data.success = result.success;
      data.size = result.size;
      data.duration = result.duration;
    }

    const message = `File ${operation} ${result ? (result.success ? 'completed' : 'failed') : 'started'}`;

    if (result && !result.success) {
      this.error(message, data);
    } else {
      this.info(message, data);
    }
  }

  /**
   * Get command history
   */
  getHistory(limit = 100) {
    return this.commandHistory.slice(-limit);
  }

  /**
   * Clear logs and history
   */
  clear() {
    this.commandHistory = [];
    try {
      if (this.historyFile) fs.writeFileSync(this.historyFile, '[]', { mode: 0o600 });
      if (this.logFile) {
        fs.writeFileSync(this.logFile, '', { mode: 0o600 });
        if (logLimit()) fs.rmSync(`${fs.realpathSync(this.logFile)}.1`, { force: true });
      }
      this.info('Logs and history cleared');
    } catch (error) {
      this.error('Failed to clear logs', { error: error.message });
    }
  }
}

// Export singleton instance
export const logger = new Logger();
