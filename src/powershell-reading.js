/*
 * Whether PowerShell splits a command line where `splitShellCommand` does.
 *
 * A `windows` server hands the line to PowerShell, and the security modes read it as a Linux shell
 * does. Where the two disagree on what is quoted, escaped or a comment, one command here is two there:
 * `echo hi \; whoami`, `echo @{a=whoami}`, `echo --% '| whoami #'` (GHSA-x8qh-hwx9-qjfg, and
 * GHSA-5cpg-vc9p-rf7p before it).
 *
 * This is not a list of such spellings, which would always miss one. It lists what both shells are known
 * to read alike, and a line made of anything else is reported. tests/test-windows-powershell.js compares
 * it with PowerShell's own parser on lines drawn at random.
 */

/** The dashes PowerShell takes for `-`. Two of them and a `%` end its reading of quotes. */
const DASH = '\\-\\u2013-\\u2015';

const READ_ALIKE = new RegExp([
  // Blanks, the end of a line, and what separates commands.
  '[ \\t]+', '\\r?\\n', '[;|&]',
  // A comment, where both see one: at the start of a word. `\ #` starts no word in a Linux shell.
  '(?<=^|[\\n;|&]|(?<!\\\\)[ \\t])#[^\\r\\n]*',
  // A string on one line. In double quotes, a variable, and no backtick or `$(`. A run of backslashes can
  // be read in one way only, or a string that is never closed would take exponential time.
  '\'[^\'\\r\\n]*\'',
  '"(?:[^"\\\\$`\\r\\n]|\\\\\\\\|\\\\(?![\\\\$`"\\r\\n])|\\\\?\\$(?![({])|\\$\\{[A-Za-z_]\\w*\\})*"',
  // A backslash means nothing to PowerShell: only before what needs no escaping, or at the end of a word.
  '\\\\\\\\', '\\\\(?=[ \\t]|$|#|\\$[A-Za-z_]|[^\\s\\p{Z}\\p{C}\'"`$;|&<>(){}@])',
  // A `#` inside a word.
  '(?<=[\\p{L}\\p{N}_./:\\\\-])#',
  // `$name`, and `${name}` where a word starts. In `$${…}` and `-x${…}` the `{…}` is a script block to PowerShell.
  '\\$(?![({\'"$])', '(?<=^|[\\s;|&])\\$\\{[A-Za-z_]\\w*\\}',
  // `@name`, and where a word starts a table of one plain value: `@{LogName='System'}`.
  '@(?![\'"({])',
  '(?<=^|[\\s;|&])@\\{[ \\t]*\\w+[ \\t]*=[ \\t]*(?:\'[^\'\\r\\n]*\'|"[^"\\\\$`\\r\\n]*"|\\d+)[ \\t]*\\}(?=[\\s;|&]|$)',
  `[${DASH}](?![${DASH}]%)`,
  // `2>&1`, whole. Where another redirection writes is checked by the caller.
  '>&[12](?=[\\s;|&]|$)', '>(?!&)',
  // The rest of a word. A blank or an invisible character outside ASCII is a blank to one of the two only.
  `[^\\s\\p{Z}\\p{C}'"\`\\\\#$@;|&<>(){}${DASH}]+`
].join('|'), 'uy');

/** How much of the line is quoted back in a refusal. */
const SHOWN = 24;

/**
 * Where PowerShell could read the line in its own way.
 * @param {string} command
 * @returns {string|null} The start of the text that is not read alike, or null when all of it is
 */
export function readApartByPowerShell(command) {
  READ_ALIKE.lastIndex = 0;
  while (READ_ALIKE.lastIndex < command.length) {
    const at = READ_ALIKE.lastIndex;
    if (!READ_ALIKE.test(command)) return command.slice(at, at + SHOWN);
  }
  return null;
}

/**
 * The line with what PowerShell puts around a command taken away, for the patterns that name a command to
 * refuse or to ask about. They look for it after a blank or a separator, and PowerShell also runs one after
 * `=`, `(` and `{`, and reads a backtick inside a name as nothing.
 * Text in quotes is read as a command only when it is not certain that PowerShell sees the quotes too.
 * @param {string} command
 * @returns {string[]}
 */
export function powershellReadings(command) {
  if (readApartByPowerShell(command) === null) {
    return [command.replace(/'[^']*'|"[^"]*"|=/g, text => (text === '=' ? ' ' : text))];
  }
  const open = command
    .replace(/<#[\s\S]*?(?:#>|$)/g, ' ')
    .replace(/`(\r?\n)?/g, (_, line) => (line ? ' ' : ''))
    .replace(/[=(){}\u0085\u180e]/g, ' ');
  const quotes = /['"\u2018-\u201e]/g;
  return [open.replace(quotes, ''), open.replace(quotes, ' ')];
}
