import path from 'path';
import crypto from 'crypto';
import { shellQuote, powershellQuote, positional } from './shell-quote.js';

/**
 * Deploy helper functions for secure file deployment
 */

/**
 * Generate a unique temporary filename
 */
export function getTempFilename(originalName) {
  const timestamp = Date.now();
  const random = crypto.randomBytes(4).toString('hex');
  // The local name is only a hint for whoever reads /tmp: keep the characters
  // that need no quoting anywhere, so the name stays inert in every command.
  const safe = text => text.replace(/[^A-Za-z0-9._-]/g, '_');
  const ext = safe(path.extname(originalName));
  const base = safe(path.basename(originalName, path.extname(originalName)));
  return `/tmp/${base}_${timestamp}_${random}${ext}`;
}

// A copy of the file in place, next to it. Each command prints the name of the copy it made, prints nothing
// when there was no file, and fails when the copy could not be made or the folder cannot be looked into.
// A name already taken gets _2, _3…: two deploys may fall in the same second, and the first copy is the one
// that holds the file as it was. A copy that fails is removed, so it must never be that one.
const FREE_COPY_NAME = 'copy=$file.bak.$(date +%Y%m%d_%H%M%S); first=$copy; n=2; ' +
  'while [ -e "$copy" ]; do copy=${first}_$n; n=$((n+1)); done; ';

function backupCommand(remotePath, platform) {
  if (platform === 'windows') {
    // try: Copy-Item on a file that another program holds writes an error and lets the script go on,
    // -ErrorAction Stop or not. [Console]: what the script writes itself is not wrapped nor put in CLIXML.
    return `$file = ${powershellQuote(remotePath)}; if (Test-Path -LiteralPath $file -PathType Leaf) { ` +
      '$first = $file + \'.bak.\' + (Get-Date -Format \'yyyyMMdd_HHmmss\'); $copy = $first; $n = 2; ' +
      'while (Test-Path -LiteralPath $copy) { $copy = $first + \'_\' + $n; $n++ }; ' +
      'try { Copy-Item -LiteralPath $file -Destination $copy -ErrorAction Stop; [Console]::Out.WriteLine($copy) } ' +
      'catch { [Console]::Error.WriteLine($_.Exception.Message); ' +
      'Remove-Item -Force -LiteralPath $copy -ErrorAction SilentlyContinue; exit 1 } }';
  }
  const target = shellQuote(remotePath);
  return `file=${target}; if [ -f "$file" ]; then ${FREE_COPY_NAME}` +
    'if cp "$file" "$copy"; then printf \'%s\\n\' "$copy"; else rm -f "$copy"; exit 1; fi; ' +
    `else [ -x ${shellQuote(path.posix.dirname(remotePath))} ]; fi`;
}

// The same with sudo, for a folder the account cannot write in. The copy keeps the owner and mode of the file.
const SUDO_BACKUP_SCRIPT = `file=$1; if [ -f "$file" ]; then ${FREE_COPY_NAME}` +
  'if cp -p "$file" "$copy"; then printf \'%s\\n\' "$copy"; else rm -f "$copy"; exit 1; fi; fi';

/**
 * What a deploy says about its backup step: the copy that was made, or that there is none and why.
 * @param {string} remotePath
 * @param {{ code: number|null, stdout: string, stderr: string }} result
 * @returns {string}
 */
export function describeBackup(remotePath, { code, stdout, stderr }) {
  if (code !== 0) {
    const reason = String(stderr || '').replace(/\s+/g, ' ').trim().slice(0, 300) || `exit code ${code}`;
    return `⚠️ backup: no copy of ${remotePath} was kept (${reason})`;
  }
  // By its start: a login file may print lines of its own.
  const copy = String(stdout || '').split(/\r?\n/).find(line => line.startsWith(`${remotePath}.bak.`));
  return copy ? `✅ backup: ${remotePath} → ${copy}` : `ℹ️ backup: no file at ${remotePath} yet, nothing to copy`;
}

/**
 * Build deployment strategy based on target path and permissions
 */
export function buildDeploymentStrategy(remotePath, options = {}) {
  const {
    sudoPassword = null,
    owner = null,
    permissions = null,
    backup = true,
    restart = null,
    platform = 'linux'
  } = options;

  const strategy = {
    steps: [],
    requiresSudo: false
  };

  // Every value below reaches the remote shell. Up to 3.8.5 the path sat in
  // double quotes, where $(…) still runs, and owner and permissions were bare.
  const quote = platform === 'windows' ? powershellQuote : shellQuote;
  const target = quote(positional(remotePath, 'remotePath'));

  // Step 1: Determine if we need sudo
  const needsSudo = remotePath.startsWith('/etc/') ||
                    remotePath.startsWith('/var/') ||
                    remotePath.startsWith('/usr/') ||
                    owner || permissions;

  if (needsSudo) {
    strategy.requiresSudo = true;
  }

  // A step that needs the sudo password carries it as `stdin`, never inside
  // `command`. Interpolating it (`echo "<pass>" | sudo -S …`) published the
  // password to the remote process list and /proc/<pid>/cmdline (issue #34).
  // See the ssh_execute_sudo handler for what -S -k -p '' each do.
  const sudoPrefix = sudoPassword ? 'sudo -S -k -p \'\' ' : 'sudo ';
  const withSudoStdin = (step) => (sudoPassword ? { ...step, stdin: `${sudoPassword}\n` } : step);

  // Step 2: Backup existing file if requested. `retry` is run if `command` failed: the account first, as
  // always, then sudo where the deploy uses it. Every file of /etc went without a backup before that.
  if (backup) {
    strategy.steps.push({
      type: 'backup',
      command: backupCommand(remotePath, platform),
      ...(needsSudo && platform !== 'windows' && {
        retry: withSudoStdin({ command: `${sudoPrefix}sh -c ${shellQuote(SUDO_BACKUP_SCRIPT)} sh ${target}` })
      })
    });
  }

  // Step 3: Copy from temp to final location
  const copyCmd = needsSudo ?
    `${sudoPrefix}cp {{tempFile}} ${target}` :
    `cp {{tempFile}} ${target}`;

  strategy.steps.push(needsSudo ? withSudoStdin({
    type: 'copy',
    command: copyCmd
  }) : {
    type: 'copy',
    command: copyCmd
  });

  // Step 4: Set ownership if specified
  if (owner) {
    strategy.steps.push(withSudoStdin({
      type: 'chown',
      command: `${sudoPrefix}chown -- ${quote(owner)} ${target}`
    }));
  }

  // Step 5: Set permissions if specified
  if (permissions) {
    strategy.steps.push(withSudoStdin({
      type: 'chmod',
      command: `${sudoPrefix}chmod -- ${quote(permissions)} ${target}`
    }));
  }

  // Step 6: Restart service if specified
  if (restart) {
    strategy.steps.push({
      type: 'restart',
      command: restart
    });
  }

  // Step 7: Cleanup temp file. In Windows PowerShell `rm` is Remove-Item, which
  // refuses `-f` as ambiguous between -Filter and -Force (#231).
  strategy.steps.push({
    type: 'cleanup',
    command: platform === 'windows'
      ? 'Remove-Item -Force -LiteralPath {{tempFile}}'
      : 'rm -f {{tempFile}}'
  });

  return strategy;
}

/**
 * Parse deployment configuration from file path patterns
 * Examples:
 *   /home/user/app/file.js -> normal deploy
 *   /etc/nginx/sites-available/site -> needs sudo
 *   /var/www/html/index.html -> needs sudo
 */
export function detectDeploymentNeeds(remotePath) {
  const needs = {
    sudo: false,
    suggestedOwner: null,
    suggestedPerms: null
  };

  // System directories that typically need sudo
  if (remotePath.startsWith('/etc/')) {
    needs.sudo = true;
    needs.suggestedOwner = 'root:root';
    needs.suggestedPerms = '644';
  } else if (remotePath.startsWith('/var/www/')) {
    needs.sudo = true;
    needs.suggestedOwner = 'www-data:www-data';
    needs.suggestedPerms = '644';
  } else if (remotePath.includes('/nginx/')) {
    needs.sudo = true;
    needs.suggestedOwner = 'root:root';
    needs.suggestedPerms = '644';
  } else if (remotePath.includes('/apache/') || remotePath.includes('/httpd/')) {
    needs.sudo = true;
    needs.suggestedOwner = 'www-data:www-data';
    needs.suggestedPerms = '644';
  } else if (remotePath.includes('/frappe-bench/')) {
    // For ERPNext/Frappe deployments
    needs.sudo = false;
    needs.suggestedOwner = null; // Will be handled by the app
    needs.suggestedPerms = '644';
  }

  return needs;
}
