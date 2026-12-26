/**
 * Backup Manager for MCP SSH Manager
 * Handles creation, listing, restoration, and scheduling of backups
 * Supports databases (MySQL, PostgreSQL, MongoDB) and file backups
 */

import path from 'path';
import crypto from 'crypto';
import { logger } from './logger.js';
import { shellQuote, safeInteger, positional, pathOperand, databaseName } from './shell-quote.js';
import { guardedDump, guardedFeed, mongoArchivePath } from './dump-guard.js';

// Backup types
export const BACKUP_TYPES = {
  MYSQL: 'mysql',
  POSTGRESQL: 'postgresql',
  MONGODB: 'mongodb',
  FILES: 'files',
  FULL: 'full'
};

// Default backup directory
export const DEFAULT_BACKUP_DIR = '/var/backups/ssh-manager';

/**
 * Generate unique backup ID
 */
export function generateBackupId(type, name) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const random = crypto.randomBytes(4).toString('hex');
  return `${type}_${name}_${timestamp}_${random}`;
}

/**
 * Get backup metadata file path
 */
export function getBackupMetadataPath(backupId, backupDir = DEFAULT_BACKUP_DIR) {
  return path.join(positional(backupDir, 'backupDir'), `${backupId}.meta.json`);
}

/**
 * Refuse a backup ID that is not one.
 *
 * GHSA-2wjh-xm9c-7qf9: ssh_backup_restore took `backupId` from the caller and
 * spliced the path built from it into `cat "…"`, where `$(...)` and backticks
 * still run — remote code execution through a tool that was only meant to
 * restore. Quoting (buildReadMetadataCommand) is the fix; this is the second
 * wall. An ID is a file name inside the backup directory, so a path separator,
 * a `..` segment or a control character can only mean somebody is reaching
 * elsewhere. Spaces and dots stay allowed: IDs carry the backup's name, and a
 * name that worked before must still restore.
 *
 * @param {unknown} backupId - As the caller sent it
 * @returns {string} The same ID, known to be a plain file name
 */
export function assertSafeBackupId(backupId) {
  const id = String(backupId ?? '');
  // eslint-disable-next-line no-control-regex
  if (!id || /[/\\\u0000-\u001f\u007f]/.test(id) || id === '.' || id === '..') {
    throw new Error(`Invalid backup ID: ${JSON.stringify(id)}`);
  }
  return id;
}

/**
 * Build the command that reads a backup's metadata (ssh_backup_restore).
 * @param {string} backupId - Checked with assertSafeBackupId
 * @param {string} [backupDir]
 * @returns {string}
 */
export function buildReadMetadataCommand(backupId, backupDir = DEFAULT_BACKUP_DIR) {
  return `cat ${shellQuote(getBackupMetadataPath(assertSafeBackupId(backupId), backupDir))}`;
}

/**
 * Build the command that makes sure the backup directory exists
 * (ssh_backup_create). Quoted like every other use of the directory: the
 * inline `mkdir -p "…"` it replaces was the half of GHSA-qwwm-vrm9-4mw8 that
 * the 3.8.x fix missed.
 * @param {string} [backupDir]
 * @returns {string}
 */
export function buildEnsureBackupDirCommand(backupDir = DEFAULT_BACKUP_DIR) {
  return `mkdir -p ${shellQuote(positional(backupDir, 'backupDir'))}`;
}

/**
 * Get backup file path
 */
export function getBackupFilePath(backupId, backupDir = DEFAULT_BACKUP_DIR, extension = '.gz') {
  return path.join(positional(backupDir, 'backupDir'), `${backupId}${extension}`);
}

/**
 * The extension of the file (or directory) a backup of this kind is stored as.
 * MongoDB is the one that differs: a compressed dump is the archive mongoArchivePath()
 * names, <id>.tar.gz, and an uncompressed one is the dump directory itself.
 * @param {string} type
 * @param {boolean} [compressed]
 */
export function backupExtension(type, compressed = true) {
  if (type !== BACKUP_TYPES.MONGODB) return '.gz';
  return compressed ? '.tar.gz' : '';
}

/**
 * Build MySQL dump command
 */
export function buildMySQLDumpCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 3306,
    outputFile,
    singleTransaction = true,
    compress = true
  } = options;

  let command = 'mysqldump';

  // Connection parameters
  if (user) command += ` -u${shellQuote(user)}`;
  if (password) command += ` -p${shellQuote(password)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -P ${safeInteger(port, 3306)}`;

  // Dump options
  if (singleTransaction) command += ' --single-transaction';
  command += ' --routines --triggers';

  // Database name
  command += ` ${shellQuote(databaseName(database, 'database', 'mysql'))}`;

  // Output handling
  // A producer that fails must fail the whole command and leave no file: see dump-guard.js.
  return guardedDump(command, outputFile, compress);
}

/**
 * Build PostgreSQL dump command
 */
export function buildPostgreSQLDumpCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 5432,
    outputFile,
    compress = true
  } = options;

  // PostgreSQL uses PGPASSWORD environment variable
  let command = '';
  if (password) {
    command = `PGPASSWORD=${shellQuote(password)} `;
  }

  command += 'pg_dump';

  // Connection parameters
  if (user) command += ` -U ${shellQuote(user)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -p ${safeInteger(port, 5432)}`;

  // Dump options
  command += ' --format=custom --clean --if-exists';

  // Database name
  command += ` ${shellQuote(databaseName(database, 'database', 'postgresql'))}`;

  // Output handling
  // A producer that fails must fail the whole command and leave no file: see dump-guard.js.
  return guardedDump(command, outputFile, compress);
}

/**
 * Build MongoDB dump command
 */
export function buildMongoDBDumpCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 27017,
    outputDir,
    compress = true
  } = options;

  let command = 'mongodump';

  // Connection parameters
  if (host) command += ` --host ${shellQuote(host)}`;
  if (port) command += ` --port ${safeInteger(port, 27017)}`;
  if (user) command += ` --username ${shellQuote(user)}`;
  if (password) command += ` --password ${shellQuote(password)}`;

  // Database selection
  if (database) command += ` --db ${shellQuote(database)}`;

  // Output directory (also read positionally by the commands that follow)
  const dumpDir = pathOperand(outputDir, 'outputDir');
  command += ` --out ${shellQuote(dumpDir)}`;

  // Compress the output directory
  if (compress) {
    const archiveName = mongoArchivePath(dumpDir);
    // dirname/basename receive the quoted value, so the substitution itself
    // cannot be steered by the caller. Behind "./" the last part is a member of
    // the archive for tar, never an option.
    command += ` && tar -czf ${shellQuote(archiveName)} -C "$(dirname ${shellQuote(dumpDir)})" "./$(basename ${shellQuote(dumpDir)})"`;
    command += ` && rm -rf ${shellQuote(dumpDir)}`;
  }

  return command;
}

/**
 * Build files backup command (tar + gzip)
 */
export function buildFilesBackupCommand(options) {
  const {
    paths,
    outputFile,
    exclude = [],
    compress = true
  } = options;

  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('paths must be a non-empty array');
  }

  let command = 'tar';

  // Compression flag
  if (compress) {
    command += ' -czf';
  } else {
    command += ' -cf';
  }

  // Output file
  command += ` ${shellQuote(pathOperand(outputFile, 'outputFile'))}`;

  // Exclude patterns
  for (const pattern of exclude) {
    command += ` --exclude=${shellQuote(pattern)}`;
  }

  // Paths to backup
  command += ` ${paths.map(p => shellQuote(positional(p, 'path'))).join(' ')}`;

  return command;
}

/**
 * Build backup restore command based on type
 */
export function buildRestoreCommand(backupType, backupFile, options = {}) {
  switch (backupType) {
  case BACKUP_TYPES.MYSQL:
    return buildMySQLRestoreCommand(backupFile, options);
  case BACKUP_TYPES.POSTGRESQL:
    return buildPostgreSQLRestoreCommand(backupFile, options);
  case BACKUP_TYPES.MONGODB:
    return buildMongoDBRestoreCommand(backupFile, options);
  case BACKUP_TYPES.FILES:
    return buildFilesRestoreCommand(backupFile, options);
  default:
    throw new Error(`Unknown backup type: ${backupType}`);
  }
}

/**
 * Build MySQL restore command
 */
function buildMySQLRestoreCommand(backupFile, options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 3306
  } = options;

  let command = '';

  command = 'mysql';

  // Connection parameters
  if (user) command += ` -u${shellQuote(user)}`;
  if (password) command += ` -p${shellQuote(password)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -P ${safeInteger(port, 3306)}`;
  if (database) command += ` ${shellQuote(databaseName(database, 'database', 'mysql'))}`;

  // A gzip file is verified whole before mysql reads a byte of it (dump-guard.js).
  if (backupFile.endsWith('.gz')) return guardedFeed(backupFile, command);
  return `cat ${shellQuote(positional(backupFile, 'backupFile'))} | ${command}`;
}

/**
 * Build PostgreSQL restore command
 */
function buildPostgreSQLRestoreCommand(backupFile, options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 5432
  } = options;

  let command = '';
  if (password) {
    command = `PGPASSWORD=${shellQuote(password)} `;
  }

  command += 'pg_restore';

  // Connection parameters
  if (user) command += ` -U ${shellQuote(user)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -p ${safeInteger(port, 5432)}`;
  if (database) command += ` -d ${shellQuote(databaseName(database, 'database', 'postgresql'))}`;

  // Restore options
  command += ' --clean --if-exists';

  // Handle compressed files
  if (backupFile.endsWith('.gz')) return guardedFeed(backupFile, command);
  command += ` ${shellQuote(positional(backupFile, 'backupFile'))}`;

  return command;
}

/**
 * Build MongoDB restore command
 */
function buildMongoDBRestoreCommand(backupFile, options) {
  const {
    user,
    password,
    host = 'localhost',
    port = 27017,
    drop = true
  } = options;

  let command = '';

  // Extract if compressed
  if (backupFile.endsWith('.tar.gz')) {
    const archive = pathOperand(backupFile, 'backupFile');
    const extractDir = archive.replace('.tar.gz', '');
    command = `tar -xzf ${shellQuote(archive)} -C "$(dirname ${shellQuote(archive)})" && `;
    command += 'mongorestore';

    if (drop) command += ' --drop';
    if (host) command += ` --host ${shellQuote(host)}`;
    if (port) command += ` --port ${safeInteger(port, 27017)}`;
    if (user) command += ` --username ${shellQuote(user)}`;
    if (password) command += ` --password ${shellQuote(password)}`;

    command += ` ${shellQuote(positional(extractDir, 'backupFile'))}`;
    command += ` && rm -rf ${shellQuote(extractDir)}`;
  } else {
    command = 'mongorestore';
    if (drop) command += ' --drop';
    if (host) command += ` --host ${shellQuote(host)}`;
    if (port) command += ` --port ${safeInteger(port, 27017)}`;
    if (user) command += ` --username ${shellQuote(user)}`;
    if (password) command += ` --password ${shellQuote(password)}`;
    command += ` ${shellQuote(positional(backupFile, 'backupFile'))}`;
  }

  return command;
}

/**
 * Build files restore command
 */
function buildFilesRestoreCommand(backupFile, options) {
  const { targetPath = '/' } = options;

  // Verified whole before anything is overwritten. A backup made with compress: false
  // has a .gz name too, and is read as the plain tar file it is (dump-guard.js).
  if (backupFile.endsWith('.gz') || backupFile.endsWith('.tgz')) {
    return guardedFeed(backupFile, `tar -xf - -C ${shellQuote(targetPath)}`);
  }
  return `tar -xf ${shellQuote(pathOperand(backupFile, 'backupFile'))} -C ${shellQuote(targetPath)}`;
}

/**
 * Create backup metadata object
 */
export function createBackupMetadata(backupId, type, options = {}) {
  return {
    id: backupId,
    type,
    created_at: new Date().toISOString(),
    server: options.server || 'unknown',
    database: options.database || null,
    paths: options.paths || [],
    size: null, // Will be filled after backup
    compressed: options.compress !== false,
    retention: options.retention || 7, // days
    status: 'pending',
    error: null
  };
}

/**
 * Build command to save metadata to remote server
 */
export function buildSaveMetadataCommand(metadata, metadataPath) {
  const jsonData = JSON.stringify(metadata, null, 2);
  // The metadata carries caller-supplied fields (database name, paths...), so
  // both the payload and the destination go through shellQuote rather than
  // hand-rolled escaping.
  return `echo ${shellQuote(jsonData)} > ${shellQuote(metadataPath)}`;
}

/**
 * Build command to list backups from remote server
 */
export function buildListBackupsCommand(backupDir = DEFAULT_BACKUP_DIR, type = null) {
  let command = `find ${shellQuote(pathOperand(backupDir, 'backupDir'))} -name '*.meta.json' -type f`;

  if (type) {
    command += ` | grep ${shellQuote(`${type}_`)}`;
  }

  // Read and parse each metadata file
  command += ' | while read -r file; do cat "$file"; echo "---"; done';

  return command;
}

/**
 * Parse list backups output
 */
export function parseBackupsList(output) {
  if (!output || !output.trim()) {
    return [];
  }

  const backups = [];
  const metadataBlocks = output.split('---').filter(b => b.trim());

  for (const block of metadataBlocks) {
    try {
      const metadata = JSON.parse(block.trim());
      backups.push(metadata);
    } catch (error) {
      logger.warn('Failed to parse backup metadata', { error: error.message, block });
    }
  }

  // Sort by created_at descending
  return backups.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
}

/**
 * Build cleanup old backups command (based on retention)
 */
export function buildCleanupCommand(backupDir = DEFAULT_BACKUP_DIR, retentionDays = 7) {
  // Find backup files older than retention period and delete them
  return `find ${shellQuote(pathOperand(backupDir, 'backupDir'))} -name '*_*_*' -type f -mtime +${safeInteger(retentionDays, 7)} -delete`;
}

/**
 * Build cron schedule command
 */
export function buildCronScheduleCommand(schedule, backupCommand, cronComment) {
  // A crontab line is data here, not a command to evaluate: the whole line goes
  // through shellQuote so a schedule or comment carrying quotes cannot break
  // out of the echo and run something else. backupCommand is built by the
  // builders above, which quote their own arguments.
  //
  // Quoting the echo was the 3.8.5 fix, and it was not enough: cron reads
  // everything after the fifth field as the command to run, and a line break
  // as the start of another job, so `* * * * * curl … | sh #` installed a job
  // of the caller's choosing. The schedule must now be a schedule.
  if (!isCronSchedule(schedule)) {
    throw new Error('Schedule must be five cron fields (e.g. "0 2 * * *") or a macro such as @daily');
  }
  const comment = String(cronComment).replace(/[\r\n]+/g, ' ');
  const cronLine = `${schedule.trim()} ${backupCommand} # ${comment}`;
  return `(crontab -l 2>/dev/null; echo ${shellQuote(cronLine)}) | crontab -`;
}

/**
 * Whether a string is a crontab schedule and nothing more: five time fields,
 * or one of cron's @ macros.
 * @param {any} schedule
 * @returns {boolean}
 */
export function isCronSchedule(schedule) {
  if (typeof schedule !== 'string') return false;
  const text = schedule.trim();
  if (/^@(yearly|annually|monthly|weekly|daily|midnight|hourly|reboot)$/.test(text)) return true;
  const fields = text.split(/[ \t]+/);
  return fields.length === 5 && fields.every(field => /^[0-9A-Za-z*/,-]+$/.test(field));
}
