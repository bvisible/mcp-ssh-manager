// Single POSIX shell-word quoting, shared by every builder that hands a string
// to a remote shell.
//
// It lived in database-manager.js after the v3.6.7 fix (CVE-2026-77383), and
// that is exactly why the same class of bug survived elsewhere: backup-manager,
// health-monitor and several inline commands in index.js never imported it and
// kept interpolating caller-controlled values raw. Keeping it in one module
// makes "did this builder quote its inputs?" a question with one answer.

const SQ = '\'';

/**
 * Quote a value for safe inclusion as a single POSIX shell word.
 *
 * Wraps the value in single quotes so the remote shell treats it literally — it
 * never interprets $(...), backticks, $VAR, ;, |, &, redirects, spaces, or
 * newlines inside the value. EVERY caller-controlled value interpolated into a
 * command string MUST go through this. Numbers are coerced to string;
 * null/undefined become an empty quoted word.
 *
 * Three characters are written outside the quotes, each behind a backslash: the
 * single quote, which would end them, and two that sh takes as they are there but
 * another login shell does not. fish reads \' and \\ inside single quotes as
 * escapes, so `x\'; command` ended them early (GHSA-3rg9-2f73-2843); csh and tcsh
 * replace a `!`. A line break inside quotes is still an error for these two: see
 * forAnyLoginShell().
 *
 * @param {any} value - Value to quote
 * @returns {string} The value as one safely quoted shell word
 */
export function shellQuote(value) {
  if (value === null || value === undefined) return SQ + SQ;
  // Close the quotes, write the character behind a backslash, open them again.
  return SQ + String(value).replace(/['\\!]/g, character => `${SQ}\\${character}${SQ}`) + SQ;
}

/**
 * Quote one value for PowerShell. It takes U+2018 to U+201B for a single quote as well, so each of
 * the five is doubled: doubling only `\'` let `x\u2019; command; \u2018` out of the string (GHSA-5cpg-vc9p-rf7p).
 *
 * @param {string} value
 * @returns {string} The value as one single-quoted PowerShell string
 */
export function powershellQuote(value) {
  return SQ + String(value).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&') + SQ;
}

// A control character (NUL, newline, tab, escape...) has no place in a name or a path.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * A caller-controlled word that goes into a command as an argument, without
 * letting the program read it as an option.
 *
 * shellQuote() keeps the SHELL from interpreting a value; it cannot keep the
 * PROGRAM from doing so: `'--execute=DROP TABLE t'` is one perfectly quoted word
 * and mysql still takes it for its --execute option, which makes it ignore
 * stdin, where the read-only transaction travels (GHSA-mwc5-p6j7-hh4q).
 * `--init-command`, `--host`, tar's `--checkpoint-action` and the like reach the
 * same way. A name that starts with "-" can never be selected positionally
 * anyway, so refusing it costs a legitimate caller nothing; a relative path
 * written `./-name` is fine.
 *
 * Use it on every positional argument built from a tool argument, and quote
 * the result: `shellQuote(positional(database, 'database'))`.
 *
 * @param {any} value - The value the caller supplied
 * @param {string} [label] - What it is, for the error message
 * @returns {string} The value as text, unchanged
 */
export function positional(value, label = 'value') {
  const text = String(value ?? '');
  if (text.startsWith('-')) {
    throw new Error(`${label} must not start with "-": the command it goes to would read it as an option (a relative path can be written ./name)`);
  }
  if (CONTROL_CHARACTERS.test(text)) {
    throw new Error(`${label} must not contain control characters`);
  }
  return text;
}

/**
 * A database name, checked like positional() and, where the client reads more
 * than a name from that word, for what it must not carry.
 *
 * psql and pg_dump take a value with "=" or a postgres:// prefix for a whole
 * connection string, and the mongo shell reads host/name and host:port/name:
 * either way the word could send the connection, and the password with it,
 * somewhere else. The mongo shell also runs its first word as a script when it
 * ends in .js, or holds a dot and names a file that exists (GHSA-r6x9-5q4c-qqmf);
 * MongoDB allows no dot in a database name.
 *
 * @param {any} value - The name the caller supplied
 * @param {string} [label] - What it is, for the error message
 * @param {'mysql'|'postgresql'|'mongodb'} [engine] - Which client reads it
 * @returns {string} The name as text, unchanged
 */
export function databaseName(value, label = 'database', engine = 'mysql') {
  const text = positional(value, label);
  if (engine === 'postgresql' && (text.includes('=') || /^postgres(?:ql)?:\/\//i.test(text))) {
    throw new Error(`${label} must be a database name, not a connection string`);
  }
  if (engine === 'mongodb' && /[/:.]/.test(text)) {
    throw new Error(`${label} must be a database name, not a script, a host or a connection string`);
  }
  return text;
}

/**
 * A path for `find` or `tar`, which read some relative ones as something else:
 * find takes a first word such as `!` or `(` for a test, and then searches the
 * current folder (with -delete, it cleans that one: GHSA-r6x9-5q4c-qqmf), and
 * GNU tar takes `host:file` for an archive on another machine. Behind `./` it is
 * the same path and nothing else.
 *
 * @param {any} value - The path the caller supplied
 * @param {string} [label] - What it is, for the error message
 * @returns {string} The same path, a relative one starting with ./
 */
export function pathOperand(value, label = 'path') {
  const text = positional(value, label);
  return text === '' || /^\.{0,2}(?:\/|$)/.test(text) ? text : `./${text}`;
}

/** Quote a POSIX path while preserving the documented ~/ home shorthand. */
export function shellPath(value) {
  const text = String(value);
  if (text === '~') return '"$HOME"';
  if (text.startsWith('~/')) return `"$HOME"/${shellQuote(text.slice(2))}`;
  return shellQuote(text);
}

// Finds the timeout binary on the target, then runs the command under it. Run by
// `sh` with the seconds as $1 and the command as $2, so neither is ever spliced
// into this text. Stock Linux has `timeout`; macOS has neither unless Homebrew's
// coreutils adds `gtimeout`; with neither, the command still runs (the local SSH
// exec timeout bounds it) instead of failing with exit 127 (#115).
const REMOTE_TIMEOUT_SCRIPT = 'if t=$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null);'
  + ' then exec "$t" "$1" sh -c "$2"; else exec sh -c "$2"; fi';

/**
 * Wrap a command so the remote host kills it after `seconds`.
 *
 * The result is a single simple command made only of single-quoted words
 * (`sh -c '<script>' sh <seconds> '<command>'`), because the SSH server hands it
 * to the account's login shell, which is not always a POSIX one: csh and tcsh
 * (FreeBSD's root, some old accounts) reject `$(...)` and `if ... fi` written at
 * the top level, and a wrapper that resolves the binary there failed on them
 * where the old bare `timeout ...` worked. The probing happens inside `sh`.
 *
 * @param {string} command - The command as the user wrote it, run by `sh -c`
 * @param {number} seconds - Whole seconds before the remote side kills it
 * @returns {string} The wrapped command
 */
export function withRemoteTimeout(command, seconds) {
  return `sh -c ${shellQuote(REMOTE_TIMEOUT_SCRIPT)} sh ${safeInteger(seconds, 1)} ${shellQuote(command)}`;
}

// Rebuilds the line from $1 (see forAnyLoginShell) and gives it to the account's
// own shell when that is a POSIX one, as the SSH server would have, else to sh.
// The final dot keeps the line breaks $(...) would drop from the end.
const ANY_LOGIN_SHELL_SCRIPT = 'c=$(printf %b. "$1"); c=${c%.};'
  + ' case "${SHELL##*/}" in bash|zsh|ksh*|mksh|dash|ash) exec "$SHELL" -c "$c";; esac; exec sh -c "$c"';

/**
 * Write a command line so that every login shell runs it as sh reads it.
 *
 * The SSH server gives a line to the account's login shell. fish and csh read
 * quotes, `!` and line breaks by other rules than the ones our checks follow, so
 * a line that was checked could run as another one. The result is one simple
 * command of single-quoted words, on one line, that holds none of these: each is
 * an escape that `printf %b` turns back, inside sh.
 *
 * @param {string} line - A whole POSIX command line
 * @returns {string}
 */
export function forAnyLoginShell(line) {
  const encoded = String(line).replace(/['\\!\r\n]/g,
    character => `\\0${character.charCodeAt(0).toString(8).padStart(3, '0')}`);
  return `sh -c ${SQ}${ANY_LOGIN_SHELL_SCRIPT}${SQ} sh ${SQ}${encoded}${SQ}`;
}

/**
 * Coerce a value to a safe non-negative integer for use in a command.
 *
 * Numeric tool arguments (line counts, ports, retention days) are declared as
 * z.number() but still land inside command strings, where a non-finite or
 * fractional value would serialise into something the shell reads oddly.
 *
 * @param {any} value - Value to coerce
 * @param {number} fallback - Value used when the input is not a finite number
 * @returns {number} A non-negative integer
 */
export function safeInteger(value, fallback) {
  let n;
  try {
    n = Number(value);
  } catch {
    return fallback; // an object that cannot become a number at all (found by the property test)
  }
  if (!Number.isFinite(n)) return fallback;
  // Capped: above 2^53 a number is no longer exact, and from 1e21 up it prints
  // as "1e+21", which no command reads as a count (found by the property test).
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(n)));
}
