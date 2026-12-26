import path from 'path';
import { spawnSync } from 'child_process';

/**
 * Convert a local path into the POSIX-style path expected by an MSYS2 rsync.
 *
 * Node must keep using the native Windows path for filesystem checks. Only the
 * argument handed to rsync is converted, otherwise a drive prefix such as
 * `C:` is parsed by rsync as a remote host name.
 *
 * @param {string} localPath
 * @param {{ platform?: NodeJS.Platform, cwd?: string }} [options]
 * @returns {string}
 */
export function toRsyncLocalPath(localPath, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return localPath;
  if (localPath.length === 0) {
    throw new Error('Local rsync path cannot be empty');
  }

  const cwd = options.cwd ?? process.cwd();

  // Already in MSYS2 form — a drive mount (/c/project) or a UNC share
  // (//server/share). Pass it through untouched instead of resolving it against
  // the current drive, which would produce /c/c/project. Windows users hit this
  // bug before it was fixed and worked around it by pre-converting their paths;
  // silently double-mounting those would trade one broken path for another.
  // The test is deliberately narrow: only a single-letter first segment is a
  // drive mount, so a genuine rooted path such as /Users/me still converts.
  if (/^\/[A-Za-z](\/|$)/.test(localPath) || localPath.startsWith('//')) {
    return localPath;
  }

  const preserveTrailingSeparator = /[\\/]$/.test(localPath);
  let nativePath = localPath;

  // Normalize Windows extended-length paths before resolving them. MSYS2
  // understands drive mounts and UNC paths, but not the \\?\ device prefix.
  if (/^\\\\\?\\UNC\\/i.test(nativePath)) {
    nativePath = `\\\\${nativePath.slice(8)}`;
  } else if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(nativePath)) {
    nativePath = nativePath.slice(4);
  } else if (/^\\\\\?\\/.test(nativePath)) {
    throw new Error(`Unsupported Windows device path for rsync: ${localPath}`);
  }

  // Relative paths already work in MSYS2/Cygwin and must remain relative to
  // the MCP process working directory. Only normalize their separators.
  // Drive-relative paths (C:folder) still contain rsync's remote separator, so
  // resolve those before conversion as well.
  if (!path.win32.isAbsolute(nativePath) && !/^[A-Za-z]:/.test(nativePath)) {
    return nativePath.replaceAll('\\', '/');
  }

  const absolutePath = path.win32.resolve(cwd, nativePath);
  const driveMatch = /^([A-Za-z]):[\\/](.*)$/.exec(absolutePath);
  let rsyncPath;

  if (driveMatch) {
    const [, drive, rest] = driveMatch;
    rsyncPath = `/${drive.toLowerCase()}/${rest.replaceAll('\\', '/')}`;
  } else if (absolutePath.startsWith('\\\\')) {
    rsyncPath = `//${absolutePath.slice(2).replaceAll('\\', '/')}`;
  } else {
    throw new Error(`Unable to convert Windows path for rsync: ${localPath}`);
  }

  if (preserveTrailingSeparator && !rsyncPath.endsWith('/')) {
    rsyncPath += '/';
  }

  return rsyncPath;
}

/**
 * The two paths of an rsync transfer, in rsync's order, behind "--".
 *
 * Each path is a caller's word. rsync reads an operand that starts with "-" as
 * one of its own options, and `--rsh=<command>` makes it run that command on
 * this machine to open the connection (GHSA-m727-8qhq-9f7f). ssh_sync refuses
 * such a path before it gets here; "--" ends rsync's options as well, so that
 * a path can never be one, whatever reaches this point.
 *
 * @param {'push'|'pull'} direction
 * @param {string} localPath - The local path as rsync must see it (toRsyncLocalPath)
 * @param {string} remoteTarget - user@host:path
 * @returns {string[]}
 */
export function rsyncOperands(direction, localPath, remoteTarget) {
  return direction === 'push' ? ['--', localPath, remoteTarget] : ['--', remoteTarget, localPath];
}

/**
 * Whether this rsync escapes the remote path before it puts it in the command line
 * of the target. GNU rsync does since 3.2.4, unless RSYNC_OLD_ARGS asks for the old
 * way. Older ones do not, and neither does openrsync, the one macOS has.
 *
 * @param {string} version - What `rsync --version` prints
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function rsyncEscapesPaths(version, env = process.env) {
  if (/openrsync/i.test(version)) return false;
  if (env.RSYNC_OLD_ARGS && env.RSYNC_OLD_ARGS !== '0') return false;
  const m = /^rsync\s+version\s+v?(\d+)\.(\d+)\.(\d+)/m.exec(version);
  if (!m) return false;
  const [major, minor, patch] = m.slice(1).map(Number);
  return major > 3 || (major === 3 && (minor > 2 || (minor === 2 && patch >= 4)));
}

/** The same question for the rsync this machine would run. */
export function localRsyncEscapesPaths() {
  const run = spawnSync('rsync', ['--version'], { encoding: 'utf8', timeout: 5000 });
  return rsyncEscapesPaths(run.stdout || '');
}

// Characters that start a command, or send its output to a file, in one login shell or another. Refused
// wherever they are: whether quotes cover them depends on the shell that reads the path.
const STARTS_A_COMMAND = /[`;&|<>()\r\n]|\$(?!\w|\{\w+\})/;

/**
 * Whether a remote path holds a second word that is not a plain path: rsync on the
 * target would read `data --log-file=x` as a path and an option.
 * @param {string} remotePath
 */
function holdsAnotherArgument(remotePath) {
  const words = remotePath
    .replace(/\\[^\r\n]/g, m => (/\s/.test(m[1]) ? '_' : m[1])) // an escaped space is part of the name
    .replace(/'[^']*'|"[^"]*"/g, m => m.slice(1, -1).replace(/\s/g, '_')) // and so is one inside quotes
    .split(/\s+/).slice(1).filter(Boolean);
  return words.some(word => !/^[\p{L}\p{N}_./~*?[@%+=:,]/u.test(word));
}

/**
 * Check the remote path of a transfer against the shell of the target.
 *
 * rsync starts itself there through ssh, with the path in the command line. Where
 * rsync does not escape it, the account's login shell runs what it holds:
 * `data/$(command)` (GHSA-5473-m7mp-jw9g). It cannot be escaped here instead: `~`,
 * `*`, `$HOME` and a space escaped by hand work today because that shell reads them.
 * A path that would start a command, or add an option, is refused; where rsync does
 * escape, the path is a name whatever it holds and nothing is refused.
 *
 * @param {string} remotePath
 * @param {() => boolean} escapes - Asked only for a path that would be refused
 * @returns {string} The path, unchanged
 */
export function checkRemotePath(remotePath, escapes) {
  const command = STARTS_A_COMMAND.test(remotePath);
  if (!command && !holdsAnotherArgument(remotePath)) return remotePath;
  if (escapes()) return remotePath;
  throw new Error(`remote path refused: the rsync of this machine hands it to the shell of the server as it is, and that shell would read ${command ? 'a command' : 'an option'} in it. Use ssh_upload or ssh_download for this path, or install rsync 3.2.4 or later here.`);
}
