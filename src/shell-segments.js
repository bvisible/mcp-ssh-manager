/**
 * Split a shell command line into the simple commands it would run, for the
 * per-server security policy.
 *
 * The policy used to test its regexes against the whole command line. An
 * allow pattern such as `^docker ps` therefore only checked how a line
 * started, and `docker ps; id` passed (GHSA-rfxw-26h6-7w42); a deny pattern
 * such as `^rm ` missed `echo x; rm -rf /data` for the same reason. Splitting
 * the line lets every command in a list or pipeline be checked on its own.
 *
 * This is a conservative reader, not a shell. Whatever it cannot place with
 * confidence is reported so the caller can refuse it: command substitution
 * (`$(…)`, backticks), process substitution, redirections that write to a
 * file, and the constructs below.
 *
 * What makes a reader like this unsafe is not what it refuses but where it
 * and the shell disagree about which text is quoted or a comment: whatever the
 * reader thinks is hidden, it does not check, and whatever it thinks is live
 * but the shell has hidden, it can swallow a real command into a quote
 * (GHSA-86xm-rv3h-r4f2). So:
 *
 *   - a `#` at the start of a word is a comment, to the end of its line, and
 *     the text of it is dropped: an apostrophe or a backslash in a comment must
 *     not open a quote or join two lines. `\<newline>` is a line continuation, which
 *     the shell removes before it looks for a comment, so it changes nothing here;
 *   - a `#` the shells read differently (next to `<>(){}`) is refused;
 *   - an unquoted `(` or `)` is refused: it is a subshell to sh, and a command to
 *     zsh (`=(cmd)`, `*(e:cmd:)`) and fish (`(cmd)`);
 *   - what hides text from this reader and that shells read in their own way is
 *     refused rather than guessed: here-documents (`<<`), ANSI-C quotes
 *     (`$'…'`, where `\'` does not end the string in bash, ksh and zsh but does
 *     in dash), and a `${…}` that is more than a plain name (`${x:-word}`,
 *     `${x#pattern}`, ksh's and bash's `${ command; }`);
 *   - a backslash that ends a line between two characters is refused: the shell
 *     joins them, so `$` and `(` on two lines are a substitution
 *     (GHSA-m78v-cj8x-vppq);
 *   - where some shells start another command and others do not, both readings are
 *     given: `ls &>f touch x` is `ls &` and `>f touch x` to dash and ksh, and zsh ends
 *     a command at a `}` that closes nothing when a backslash and a newline follow it.
 *
 * Each of those sets `problem` and the reading goes on as before, so a caller
 * that only wants the segments (readonly mode) still gets them.
 */

const CONTROL_OPERATORS = /^(;;|;&|&&|\|\||\|&)/;
const HARMLESS_WRITE_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);
const CUT_IN_TWO = 'a backslash that ends a line inside a word or an operator, which the shell removes before reading';
const TOO_DEEP = 'substitutions or ${…} nested deeper than they are read';
const TOO_MUCH = 'more text to read than the checks go through';
const LAST_ARGUMENT = 'the parameter $_, which holds the last argument of the command before it';
/** `$_`, also with an operator (`${_:0}`, `${!_}`, `${_@P}`) and inside another expansion (`${x:+$_}`). */
const USES_LAST_ARGUMENT = /\$(?:_(?![A-Za-z0-9_])|\{(?:\([^()]{0,32}\))?[!#~=^+]{0,3}_[[}:=+?#%/^,@*~-])/;
/** Where a word holds `$name` or `$(…)`, in `marked`. No command line holds this character. */
const ANY_TEXT = '\0';
/** `$(…)` in `$(…)`, or `${…}` in `${…}`, that are followed. */
const NESTING_LIMIT = 32;
/** `${name}`, `${#name}`, `${1}`, `${@}`: a parameter, and nothing the shell reads further. */
const PLAIN_EXPANSION = /^\$\{(?:#?[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])\}/;

/**
 * Whether the backslash at `at` ends a line between two characters. The shell
 * removes both before reading on, which can put `$` and `(`, or `&` and `&`,
 * together. Beside a blank, where long commands are usually cut, it joins nothing.
 * @param {string} text
 * @param {number} at
 */
function gluesTwoLines(text, at) {
  const blank = ch => ch === undefined || ch === ' ' || ch === '\t' || ch === '\n';
  return text[at + 1] === '\n' && !blank(text[at - 1]) && !blank(text[at + 2]);
}

/**
 * Index of the `)` closing the `(` at `open`, skipping quoted text and nested
 * parentheses, or -1 when there is none.
 * @param {string} text
 * @param {number} open
 */
function closingParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '\'') {
      const end = text.indexOf('\'', i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      if (i >= text.length) return -1;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Index of the backtick closing the one before `start`, or -1.
 * @param {string} text
 * @param {number} start
 */
function closingBacktick(text, start) {
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '`') return i;
  }
  return -1;
}

/**
 * @typedef {object} ShellSegments
 * @property {string[]} segments - Each simple command, trimmed, in order; one that only some shells
 *   cut in several is followed by its pieces
 * @property {string[]} substitutions - The command text inside every `$(…)`,
 *   backtick pair or process substitution, split the same way, nested ones included
 * @property {string[]} writes - Targets of redirections that open a file for
 *   writing; /dev/null, /dev/stdout, /dev/stderr and descriptor copies (`2>&1`)
 *   are not listed
 * @property {string|null} problem - Why the line could not be read, if it could not
 * @property {boolean} tooDeep - Whether substitutions nest deeper than they are read
 */

/**
 * The commands of a line, those of its substitutions, and those in the text a builtin or a calculation reads again
 * (see `textReadAgain`), which are given as substitutions too.
 * @param {string} command
 * @returns {ShellSegments}
 */
export function splitShellCommand(command) {
  const result = splitAsTyped(command);
  if (!canHide(String(command))) return result;
  const seen = new Set();
  let size = 0;
  for (let read = [...result.segments, ...result.substitutions]; read.length;) {
    /** @type {string[]} */
    const next = [];
    for (const body of textReadAgain(read)) {
      if (seen.has(body)) continue;
      seen.add(body);
      size += body.length;
      if (seen.size > SCRIPT_COUNT || size > SCRIPT_TEXT) {
        result.tooDeep = true;
        result.problem ||= TOO_MUCH;
        return result;
      }
      const inner = splitAsTyped(body, 1);
      result.tooDeep ||= inner.tooDeep;
      result.writes.push(...inner.writes);
      next.push(...inner.segments, ...inner.substitutions);
      // Nothing to read in it: it is still something the line runs.
      if (!inner.segments.length && !inner.substitutions.length) result.substitutions.push(body);
    }
    result.substitutions.push(...next);
    read = next;
  }
  return result;
}

/**
 * @param {string} command
 * @param {number} [depth] - How many substitutions the text is already in
 * @returns {ShellSegments}
 */
function splitAsTyped(command, depth = 0) {
  /** @type {ShellSegments} */
  const result = { segments: [], substitutions: [], writes: [], problem: null, tooDeep: false };
  const text = String(command);
  let current = '';
  // True where a word could start: the start of the line, after unescaped blanks
  // and after ; & | or a newline. A `#` there is a comment; anywhere else it is
  // part of a word (`a#b`, `$#`, `16#ff`).
  let wordStart = true;
  // Where, in `current`, one shell or another starts a new command: at the `&` of `&>` and at such a `}`.
  /** @type {number[]} */
  let cuts = [];
  // The `{` of the word that are still open.
  let openBraces = 0;

  const endSegment = () => {
    if (current.trim()) result.segments.push(current.trim());
    if (cuts.length) {
      const pieces = [0, ...cuts.map(at => at + 1)].map((from, index) => current.slice(from, cuts[index]));
      // A piece that is only a redirection starts nothing: `ls &>/dev/null` is `ls` to all of them.
      const commands = pieces.filter((piece, index) => index === 0 || startsSomething(piece));
      if (commands.length > 1) result.segments.push(...commands.map(piece => piece.trim()).filter(Boolean));
      cuts = [];
    }
    current = '';
  };
  /** @param {string} body */
  const addSubstitution = body => {
    if (depth >= NESTING_LIMIT) {
      result.tooDeep = true;
      result.problem ||= TOO_DEEP;
      return;
    }
    const inner = splitAsTyped(body, depth + 1);
    result.tooDeep ||= inner.tooDeep;
    result.substitutions.push(...inner.segments, ...inner.substitutions);
    result.writes.push(...inner.writes);
    result.problem ||= inner.problem;
    if (!inner.segments.length && !inner.substitutions.length) result.substitutions.push(body);
  };
  // In backquotes the shell first removes the backslash before `$`, a backquote,
  // a backslash and (within double quotes) a quote: `r\$@m` there is `r$@m`.
  /** @param {string} body */
  const addBackquoted = body => {
    addSubstitution(body);
    const unescaped = body.replace(/\\([$`\\"])/g, '$1');
    if (unescaped !== body) addSubstitution(unescaped);
  };
  /** @param {string} reason */
  const fail = reason => {
    result.problem = reason;
    return result;
  };
  /**
   * Something this reader will not guess at. The line is not fit to be allowed,
   * but reading goes on, so the segments found are still reported.
   * @param {string} reason
   */
  const refuse = reason => {
    result.problem ||= reason;
  };

  for (let i = 0; i < text.length;) {
    const ch = text[i];

    if (ch === '\\') {
      // A backslash and a newline are removed by the shell before it reads
      // anything else: they leave the state of the word as it was.
      if (gluesTwoLines(text, i)) refuse(CUT_IN_TWO);
      current += text.slice(i, i + 2);
      if (text[i + 1] !== '\n') wordStart = false;
      i += 2;
      continue;
    }
    if (ch === '#') {
      if (wordStart) {
        // A comment: to the end of the line, and nothing in it is read.
        const newline = text.indexOf('\n', i);
        i = newline < 0 ? text.length : newline;
        continue;
      }
      if ('<>(){}'.includes(text[i - 1] ?? '')) refuse('a # next to a bracket or a redirection, which shells read differently');
    }
    if (ch === '\'') {
      const end = text.indexOf('\'', i + 1);
      if (end < 0) return fail('an unterminated single quote');
      current += text.slice(i, end + 1);
      wordStart = false;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      // Double quotes do not stop $(…) or backticks from running.
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') {
          // In double quotes only a `$` can take what follows it into a command.
          if (text[j + 1] === '\n' && text[j - 1] === '$') refuse(CUT_IN_TWO);
          j += 2;
          continue;
        }
        if (text[j] === '$' && text[j + 1] === '{') {
          const plain = PLAIN_EXPANSION.exec(text.slice(j));
          if (plain) { j += plain[0].length; continue; }
          refuse('a ${…} with an operator or a word in it, which shells read in their own way');
        }
        if (text[j] === '$' && text[j + 1] === '(') {
          const end = closingParen(text, j + 1);
          if (end < 0) return fail('an unterminated $(');
          addSubstitution(text.slice(j + 2, end));
          j = end + 1;
          continue;
        }
        if (text[j] === '`') {
          const end = closingBacktick(text, j + 1);
          if (end < 0) return fail('an unterminated backtick');
          addBackquoted(text.slice(j + 1, end));
          j = end + 1;
          continue;
        }
        j++;
      }
      if (j >= text.length) return fail('an unterminated double quote');
      current += text.slice(i, j + 1);
      wordStart = false;
      i = j + 1;
      continue;
    }
    if (ch === '$' && text[i + 1] === '\'') {
      refuse('ANSI-C quoting ($\'…\'), where shells disagree on where the string ends');
    }
    if (ch === '$' && text[i + 1] === '{') {
      const plain = PLAIN_EXPANSION.exec(text.slice(i));
      if (plain) {
        current += plain[0];
        wordStart = false;
        i += plain[0].length;
        continue;
      }
      refuse('a ${…} with an operator or a word in it, which shells read in their own way');
    }
    if (ch === '<' && text[i + 1] === '<') {
      if (text[i + 2] === '<') {
        // <<< is a here-string: one word, no body.
        current += '<<<';
        wordStart = false;
        i += 3;
        continue;
      }
      refuse('a here-document (<<), whose body is not a list of commands');
    }
    if ((ch === '$' || ch === '<' || ch === '>') && text[i + 1] === '(') {
      // $(…) command substitution, <(…) and >(…) process substitution.
      const end = closingParen(text, i + 1);
      if (end < 0) return fail(`an unterminated ${ch}(`);
      addSubstitution(text.slice(i + 2, end));
      current += text.slice(i, end + 1);
      wordStart = false;
      i = end + 1;
      continue;
    }
    if (ch === '`') {
      const end = closingBacktick(text, i + 1);
      if (end < 0) return fail('an unterminated backtick');
      addBackquoted(text.slice(i + 1, end));
      current += text.slice(i, end + 1);
      wordStart = false;
      i = end + 1;
      continue;
    }
    if (ch === '<' && text[i + 1] === '&') {
      // <& copies a descriptor or closes it: the & in it separates nothing.
      current += '<&';
      wordStart = false;
      i += 2;
      continue;
    }
    if (ch === '>' || (ch === '&' && text[i + 1] === '>') || (ch === '<' && text[i + 1] === '>')) {
      // >, >>, >|, &>, &>>, >&N and <> all open something for writing.
      if (ch === '&') cuts.push(current.length);
      let j = i + (ch === '>' ? 1 : 2);
      if (ch !== '<' && (text[j] === '>' || text[j] === '|')) j++;
      let copiesDescriptor = false;
      if (text[j] === '&') { copiesDescriptor = true; j++; }
      while (text[j] === ' ' || text[j] === '\t') j++;
      // The target is read through a backslash that ends a line, which the shell removes: `2>\<newline>/dev/null`
      // writes /dev/null, and `>\<newline>~/x` writes under the home folder.
      let k = j;
      while (text[k] === ' ' || text[k] === '\t' || (text[k] === '\\' && text[k + 1] === '\n')) k += text[k] === '\\' ? 2 : 1;
      const targetStart = k;
      while (k < text.length) {
        if (text[k] === '\\' && text[k + 1] === '\n') { k += 2; continue; }
        if (/[\s;&|<>()]/.test(text[k])) break;
        k++;
      }
      const target = text.slice(targetStart, k).replace(/\\\n/g, '');
      const harmless = (copiesDescriptor && /^(\d+|-)$/.test(target))
        || (ch !== '<' && HARMLESS_WRITE_TARGETS.has(target));
      if (!harmless) result.writes.push(target || '(no target)');
      // Only the operator is taken here. The target is read next, as any word is, so
      // that a substitution in it is seen and a quoted one ends where its quote does.
      current += text.slice(i, j);
      wordStart = false;
      i = j;
      continue;
    }
    if (ch === '(' || ch === ')') {
      // sh reads these as a subshell or a function body, never inside an argument; other shells
      // run commands from them: zsh's =(cmd) and glob qualifiers *(e:cmd:), fish's (cmd).
      // The login shell reads the line when it is not wrapped in `sh -c` (a timeout of
      // 300000, a session), so it is not enough to be right about sh.
      refuse('an unquoted parenthesis, which zsh and fish read as a command');
      current += ch;
      wordStart = false;
      i++;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      endSegment();
      wordStart = true;
      const operator = CONTROL_OPERATORS.exec(text.slice(i));
      i += operator ? operator[0].length : 1;
      continue;
    }
    if (wordStart) openBraces = 0;
    if (ch === '{') openBraces++;
    if (ch === '}' && --openBraces < 0) {
      // Only there: `a} b` on one line is an error to zsh, and `@{ a = 1 } -b` is a table to PowerShell.
      if (text.startsWith('\\\n', i + 1)) cuts.push(current.length);
      openBraces = 0;
    }
    current += ch;
    // Only a space or a tab is a blank to the shells; a form feed or a carriage return is part of a word.
    wordStart = ch === ' ' || ch === '\t';
    i++;
  }

  endSegment();
  return result;
}

// ── What the shell makes of a command before it runs ───────────────────────────────
//
// The deny patterns are written against the name of a command (`\brm\b`, `^rm `). A
// shell does not run the text it was given: it removes quotes and backslashes,
// joins lines at a backslash-newline, replaces a name that holds nothing with
// nothing, splits a word at the blanks a name holds, and expands braces. `r""m`,
// `r\m`, `r${x}m` and a backslash and a newline between the `r` and the `m` are all
// `rm` (GHSA-4fp4-fggm-cf5c). A pattern tested only against what was typed
// is therefore tested against a command the shell does not run, and any
// allowed command that starts another one (`find -exec`, `xargs`, `env`, `sed`,
// `awk`, `tar`, `git`, `make`, an interpreter) lets the rest through.
//
// A command can also stand inside a group: `(rm x)` and `{ rm x; }` run `rm` in
// every shell, `{rm x}` and `cat =(rm x)` in zsh, `echo (rm x)` in fish, and the
// word after `(`, `if`, `while`, `!` or a case pattern is a command
// (GHSA-c577-5jq9-pqq3). Each reading is therefore also made with every unquoted
// `(`, `)`, `{` and `}` read as a blank, and a quoted word is read as the command
// it can be. zsh reads `=rm` as the path of `rm`, and runs the code of a glob
// qualifier (`*(e:rm x:)`, `*(+rm)`): the first is read without its `=` where a
// command can stand, the second, which no reading follows, is reported.
//
// Everything above is a fixed rewrite, so it is read the same way the shell reads
// it and the pattern is tested on the result as well. What stands for text the
// reader cannot know (`$_`, `${x:-word}`, `{a,b}`: a line can make any of them
// spell a name) is reported, and restricted mode refuses it.
// What no reader can follow stays out of reach: a glob (`/bin/r?`), the value of a
// variable the line does not set, the text an interpreter runs (`sh -c`, `python -c`).
// A deny pattern is a guard rail against those, never a boundary around them.

const BRACE_GROUP = new RegExp('^(?:' + [
  /\{[^{}\s,]*(?:,[^{}\s,]*)+\}/,
  /\{(?:[^{}\s,.]|\.(?!\.))*\.\.[^{}\s,]*\}/,
  // An item in quotes can hold a blank: `{-c,'rm x'}`.
  /\{(?:[^{}\s,'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")*(?:,(?:[^{}\s,'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")*)+\}/
].map(part => part.source).join('|') + ')');
/** A word before the command: `NAME=value`, or a redirection. */
const ASSIGNMENT_OR_REDIRECTION = /^(?:[A-Za-z_][A-Za-z0-9_]*=|\d*[<>]|&>)/;
/** A word that gives a name a value: `NAME=value`, `NAME+=value`. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const NAME_EXPANSION = /^\$([A-Za-z_][A-Za-z0-9_]*)/;
/**
 * Reserved words and zsh's precommand modifiers: the word after one of them is a
 * command (`( "rm" x)`, `if "rm" x`, `! "rm" x`, zsh's `noglob "rm" x`).
 */
const BEFORE_A_COMMAND = new Set(['!', '(', '((', '{', '}', ')', 'if', 'then', 'else', 'elif', 'while', 'until', 'do',
  'coproc', 'noglob', 'nocorrect']);
/** A reserved word that ends the text, after which `(` opens a group: `if(rm x)`. */
const RESERVED_BEFORE = /(?:^|[^A-Za-z0-9_.])(?:if|then|else|elif|while|until|do)$/;
/** The readings of a word, in the order they are tried. */
const READINGS = /** @type {const} */ (['unquoted', 'bare', 'spaced', 'defaulted', 'split']);
/** Combinations a brace expansion is read to, so `{a,b}{c,d}{e,f}…` cannot grow without end. */
const BRACE_READINGS = 64;
/** Longest command whose brace expansions are read one combination at a time. */
const BRACED_COMMAND = 4096;
/** Characters of readings the patterns are tested on, so a line cannot hold the checks up. */
const READ_LIMIT = 4_000_000;

/**
 * Length of the `${…}` at the start of `text`, nested ones counted; the rest of the text when it never closes.
 * @param {string} text
 */
function bracedLength(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '$' && text[i + 1] === '{') { depth++; i++; continue; }
    if (text[i] === '}' && --depth === 0) return i + 1;
  }
  return text.length;
}

/**
 * Index of the quote ending the `$'…'` at the start of `text`, where bash, ksh
 * and zsh read `\'` as a quote inside the string; -1 when it never ends.
 * @param {string} text
 */
function ansiCEnd(text) {
  for (let i = 2; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '\'') return i;
  }
  return -1;
}

/**
 * The characters a `$'…'` string stands for: hexadecimal, octal and unicode
 * escapes and the usual letters; any other escaped character stands for itself.
 * @param {string} body
 */
function decodeAnsiC(body) {
  const letters = { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  return body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|[\s\S])/g, (_all, code) => {
    if (code[0] === 'x' && code.length > 1) return String.fromCharCode(parseInt(code.slice(1), 16));
    if (/^[uU]/.test(code) && code.length > 1) return String.fromCodePoint(Math.min(parseInt(code.slice(1), 16), 0x10ffff));
    if (/^[0-7]+$/.test(code)) return String.fromCharCode(parseInt(code, 8) & 0xff);
    return Object.hasOwn(letters, code) ? letters[code] : code;
  });
}

/**
 * Remove every backslash-newline pair the shell would remove: all of them outside
 * single quotes, and before anything else is read (`$\<newline>@` is `$@`).
 * @param {string} text
 */
function joinLines(text) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !inSingle) {
      if (text[i + 1] === '\n') { i++; continue; }
      out += ch + (text[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === '\'' && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    out += ch;
  }
  return out;
}

/**
 * @typedef {object} Reading
 * @property {string} unquoted - Quotes, backslashes and line continuations removed, names left in
 * @property {string} bare - Also with every name removed, as when it is unset
 * @property {string} spaced - With every name replaced by a blank, as when it holds blanks
 * @property {string} defaulted - With `${name:-word}` replaced by its word, as when the name is unset
 * @property {string} split - As `bare`, with `$IFS` read as the blank it holds unless the line changes it
 *   (`defaulted` reads it so too)
 */

/**
 * Read one word of a simple command the way the shell does before running it.
 *
 * @param {string} original - One word of a segment, as `splitShellCommand` returned it
 * @param {number} [depth] - How many `${…}` the word is already in
 * @returns {{read: Reading, opened: Reading, marked: string, grouped: boolean, unreadable: string|null, guessed: string|null, braces: boolean}}
 *   `read`: the readings of the word (see Reading);
 *   `marked`: without quotes, and with `ANY_TEXT` where a name or a `$(…)` stands for a text;
 *   `opened`: the same, with every unquoted `(`, `)`, `{` and `}` read as a blank;
 *   `grouped`: whether the word holds one of them, after which a command can start;
 *   `unreadable`: the first thing found that no reading follows (`$_`, a glob qualifier);
 *   `guessed`: the first thing found that is read by guesses (`${x:-word}`, `{a,b}`);
 *   `braces`: whether a brace expansion stands outside quotes
 */
function readOne(original, depth = 0) {
  const text = joinLines(original);
  /** @type {Reading} */
  const read = { unquoted: '', bare: '', spaced: '', defaulted: '', split: '' };
  /** @type {Reading} */
  const opened = { unquoted: '', bare: '', spaced: '', defaulted: '', split: '' };
  let marked = '';
  let grouped = false;
  let braces = false;
  // Inside a brace expansion, whose braces open no group: `(r{m,} x)` runs `rm`.
  let expanding = false;
  /** @type {string|null} */
  let unreadable = null;
  /** @type {string|null} */
  let guessed = null;
  let inDouble = false;
  /** @param {string} s */
  const plain = s => {
    for (const reading of [read, opened]) for (const kind of READINGS) reading[kind] += s;
    marked += s;
  };
  /** @param {string} s */
  const expansion = s => {
    const blank = s === '$IFS' || s === '${IFS}';
    marked += ANY_TEXT;
    for (const reading of [read, opened]) {
      reading.unquoted += s;
      reading.spaced += ' ';
      if (blank) { reading.split += ' '; reading.defaulted += ' '; }
    }
  };
  /**
   * `$_` is the last argument of the command before it: a line can set it
   * (`echo m; r$_`), so it is the one name the reader cannot treat as empty.
   * Every other name is read as unset, or as holding blanks, and the line cannot give it a value.
   * @param {string} name
   */
  const classify = name => {
    if (name.replace(/^#/, '') === '_') unreadable ||= LAST_ARGUMENT;
  };

  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === '\\') {
      const next = text[i + 1];
      // A backslash that ends the text is dropped by sh, bash, ksh and zsh (dash keeps it).
      if (next === undefined) { i++; continue; }
      if (next === '\n') { i += 2; continue; }
      // In double quotes a backslash only escapes these four characters.
      if (inDouble && !'$`"\\'.includes(next)) plain(ch);
      plain(next);
      i += 2;
      continue;
    }
    if (ch === '\'' && !inDouble) {
      const end = text.indexOf('\'', i + 1);
      plain(text.slice(i + 1, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === '"') { inDouble = !inDouble; i++; continue; }
    if (ch === '$') {
      const rest = text.slice(i);
      // $"…" is a quote with a translation; $'…' is a quote with escapes (bash, ksh, zsh).
      if (!inDouble && rest[1] === '"') { i++; continue; }
      if (!inDouble && rest[1] === '\'') {
        const end = ansiCEnd(rest);
        plain(decodeAnsiC(rest.slice(2, end < 0 ? rest.length : end)));
        i += end < 0 ? rest.length : end + 1;
        continue;
      }
      const braced = PLAIN_EXPANSION.exec(rest);
      if (braced) {
        classify(braced[0].slice(2, -1));
        expansion(braced[0]);
        i += braced[0].length;
        continue;
      }
      if (rest[1] === '{') {
        guessed ||= 'a ${…} with an operator or a word in it, which can stand for any text';
        const length = bracedLength(rest);
        if (depth === 0 && USES_LAST_ARGUMENT.test(rest.slice(0, length))) unreadable ||= LAST_ARGUMENT;
        // ${name:-word}, ${name-word}, ${name:=word}, ${name=word}: the word, when the name is unset.
        const fallback = /^\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=]([\s\S]*)\}$/.exec(rest.slice(0, length));
        if (fallback && depth >= NESTING_LIMIT) unreadable = TOO_DEEP;
        else if (fallback) {
          const word = readOne(fallback[1], depth + 1);
          unreadable ||= word.unreadable === TOO_DEEP ? TOO_DEEP : null;
          read.defaulted += word.read.unquoted;
          opened.defaulted += word.opened.unquoted;
        }
        expansion(rest.slice(0, length));
        i += length;
        continue;
      }
      if (rest[1] === '(') {
        // $(…) and $((…)): read as holding nothing, as `r$(true)m` is `rm`; what is inside is checked on its own.
        const end = closingParen(rest, 1);
        const length = end < 0 ? rest.length : end + 1;
        expansion(rest.slice(0, length));
        i += length;
        continue;
      }
      const named = NAME_EXPANSION.exec(rest);
      if (named) {
        classify(named[1]);
        expansion(named[0]);
        i += named[0].length;
        continue;
      }
      // $! is the last background job, and there is none in a command line of its own.
      if (/^\$[0-9@*!-]/.test(rest)) {
        expansion(rest.slice(0, 2));
        i += 2;
        continue;
      }
      if (/^\$[?#$]/.test(rest)) { plain(rest.slice(0, 2)); i += 2; continue; }
      plain('$');
      i++;
      continue;
    }
    if (ch === '`') {
      const end = closingBacktick(text, i + 1);
      const length = (end < 0 ? text.length : end + 1) - i;
      expansion(text.slice(i, i + length));
      i += length;
      continue;
    }
    if (ch === '{' && !inDouble && BRACE_GROUP.test(text.slice(i))) {
      braces = true;
      guessed ||= 'a brace expansion ({a,b}, {1..3}), which sh does not expand and bash, ksh and zsh do';
    }
    if (ch === '=' && !inDouble && (i === 0 || '(){}'.includes(text[i - 1])) && /[A-Za-z_]/.test(text[i + 1] ?? '')) {
      // zsh runs `=rm x` as the path of `rm` (its EQUALS option, on by default), wherever a command
      // can stand: `case a in a) =rm x`, `cat =(=rm x)`. Opened, the word is read without its `=`.
      for (const kind of READINGS) read[kind] += ch;
      i++;
      continue;
    }
    if (!inDouble && '(){}'.includes(ch)) {
      // `(` right after a word is a glob qualifier or a pattern to zsh, bash and ksh,
      // and zsh runs the code of `*(e:rm x:)` and `*(+rm)`; sh refuses the line.
      // `name()`, `a=(…)` and `<(…)` are left out.
      if (ch === '(' && ((i > 0 && !'(<>={'.includes(text[i - 1]) && text[i + 1] !== ')') || text[i + 1] === '#')) {
        unreadable ||= 'a parenthesis right after a word or before a #, which zsh reads as a glob qualifier that can run a command';
      }
      grouped = true;
      // A `(` right after a word opens no group (`truncate(schema)` in a pasted script),
      // and the shells that act on it are covered by the report above.
      const brace = (ch === '{' && BRACE_GROUP.test(text.slice(i))) || (ch === '}' && expanding);
      if (brace) expanding = ch === '{';
      const blank = !brace && (ch !== '(' || !/[A-Za-z0-9_]/.test(text[i - 1] ?? '') || RESERVED_BEFORE.test(text.slice(Math.max(0, i - 8), i)));
      for (const kind of READINGS) { read[kind] += ch; opened[kind] += blank ? ' ' : ch; }
      i++;
      continue;
    }
    plain(ch);
    i++;
  }
  return { read, opened, marked, grouped, unreadable, guessed, braces };
}

/**
 * What a text becomes when its brace expansions are carried out, for the
 * groups a shell would expand: `r{m,}` is `rm` and `r`.
 * @param {string} text
 * @returns {string[]}
 */
function expandBraces(text) {
  let results = [text];
  for (let round = 0; round < 8; round++) {
    const next = [];
    let changed = false;
    for (const current of results) {
      const group = /\{([^{}\s,]*(?:,[^{}\s,]*)+)\}/.exec(current);
      if (!group) { next.push(current); continue; }
      changed = true;
      for (const alternative of group[1].split(',')) {
        next.push(current.slice(0, group.index) + alternative + current.slice(group.index + group[0].length));
      }
    }
    results = next.slice(0, BRACE_READINGS);
    if (!changed) break;
  }
  return results;
}

/**
 * `/bin/rm -rf x` runs `rm`: the same command with the directory of its name left out.
 * The name is the first word that is not an assignment, a redirection or a reserved word (`if /bin/rm x`).
 * @param {string} text
 */
function withoutDirectory(text) {
  const words = text.split(/([ \t]+)/);
  let index = 0;
  while (index < words.length && (ASSIGNMENT_OR_REDIRECTION.test(words[index]) || BEFORE_A_COMMAND.has(words[index]))) index += 2;
  if (index >= words.length || !words[index].includes('/')) return null;
  words[index] = words[index].slice(words[index].lastIndexOf('/') + 1);
  return words.join('');
}

/** A redirection operator with nothing after it: the next word is what it names. */
const OPERATOR_ALONE = /^(?:\d*|&|\{[A-Za-z_]\w*\})(?:>>|>\||<>|>|<)$/;
/** A word that is one quoted string with nothing the shell would act on inside it. */
const QUOTED_STRING = /^(?:'[^']*'|"[^"$`\\]*")$/;
/**
 * How the options of a program are read, as `getopt` does: the letters that take a value (`values`) and the names
 * (`long`, separated by blanks), and those whose value is a command line of its own (`strings`, `longStrings`).
 * @typedef {{values?: string, long?: string, strings?: string, longStrings?: string}} OptionSpec
 */
/**
 * The programs that start another one, and how to find it among their words: `sudo -u root rm`, `env -S "rm -rf x"`.
 * `duration`: a word they wait for (`timeout 5 rm`), `skip`: how many words they take before the command
 * (`flock lockfile rm`), `lookup`: the option letters with which they only look a program up (`command -v su`),
 * `user`: the first word is who runs the command, which only an option gives (`runuser root -c "rm x"`).
 * `-exec` and the like are `find`'s.
 * @type {Map<string, OptionSpec & {duration?: boolean, skip?: number, lookup?: string, user?: boolean}>}
 */
const LAUNCHER_OPTIONS = new Map([
  ['-exec', {}], ['-execdir', {}], ['-ok', {}], ['-okdir', {}],
  ['xargs', { values: 'InPsEdaLJRS', long: 'arg-file delimiter max-args max-procs max-chars process-slot-var' }],
  ['env', { values: 'uCPa', long: 'unset chdir argv0', strings: 'S', longStrings: 'split-string' }],
  ['nice', { values: 'n', long: 'adjustment' }], ['nohup', {}], ['time', { values: 'of', long: 'output format' }],
  ['timeout', { values: 'ks', long: 'signal kill-after', duration: true, skip: 1 }],
  ['exec', { values: 'a' }], ['command', { lookup: 'vV' }], ['builtin', {}], ['setsid', {}],
  ['stdbuf', { values: 'ioe', long: 'input output error' }], ['ionice', { values: 'cnpPu', long: 'class classdata pid pgid uid' }],
  ['watch', { values: 'nqs', long: 'interval equexit shotsdir' }],
  ['parallel', { values: 'jPaSnNLIdDECJsU', long: `jobs max-procs arg-file arg-sep arg-file-sep colsep delimiter sshlogin sshloginfile results joblog timeout retries delay load nice
    tmpdir workdir env halt tagstring basefile block recstart recend max-args max-chars max-lines max-replace-args return transferfile memfree memsuspend` }],
  ['flock', { values: 'wE', long: 'timeout wait conflict-exit-code', strings: 'c', longStrings: 'command', skip: 1 }], ['doas', { values: 'uCa' }],
  ['sudo', { values: 'ugCprtThUacDR', long: 'user group host prompt chdir chroot close-from role type other-user command-timeout login-class auth-type' }],
  // What starts a program with other rights, limits, folders or processors.
  ['chroot', { long: 'userspec groups', skip: 1 }], ['setpriv', { long: 'reuid regid ruid euid rgid egid groups inh-caps ambient-caps bounding-set securebits pdeathsig selinux-label apparmor-profile' }],
  ['nsenter', { values: 'tSG', long: 'target setuid setgid' }], ['unshare', { values: 'RwSG', long: 'map-user map-users map-group map-groups setuid setgid root wd propagation setgroups monotonic boottime' }],
  ['systemd-run', { values: 'puEMHC', long: `unit property description slice uid gid nice working-directory setenv machine host background job-mode on-active on-boot on-startup on-unit-active
    on-unit-inactive on-calendar timer-property path-property socket-property service-type` }],
  ['run0', { values: 'ugDM', long: 'user group unit property description slice nice chdir setenv background machine' }], ['pkexec', { long: 'user' }],
  ['gosu', { skip: 1 }], ['su-exec', { skip: 1 }], ['setuidgid', { skip: 1 }], ['chpst', { values: 'uUbenlLCmdoprfct/' }], ['softlimit', { values: 'adfhlmoprstc' }],
  ['prlimit', { values: 'po', long: 'pid output' }], ['cpulimit', { values: 'lpPec', long: 'limit pid exe path cpu' }], ['taskset', { skip: 1 }],
  ['chrt', { values: 'TPD', long: 'sched-runtime sched-period sched-deadline', skip: 1 }], ['numactl', { values: 'CNmpiP', long: 'interleave membind cpunodebind physcpubind preferred' }],
  ['tini', { values: 'pe' }], ['dumb-init', { values: 'r', long: 'rewrite' }], ['dbus-run-session', { long: 'config-file dbus-daemon' }], ['ssh-agent', { values: 'aEOPt' }],
  ['caffeinate', { values: 'tw' }], ['faketime', { skip: 1 }], ['firejail', {}], ['valgrind', {}],
  ['strace', { values: 'aeEIopPsSuUXbO', long: 'attach output trace string-limit columns user summary-sort-by env argv0' }],
  ['start-stop-daemon', { values: 'pugncdrsNPIkRt', long: 'pidfile user group name chuid chdir chroot signal nicelevel procsched iosched umask retry pid ppid', strings: 'xa', longStrings: 'exec startas' }],
  ['sg', { strings: 'c', skip: 1 }],
  ['runuser', { values: 'ugGsw', long: 'user group supp-group shell whitelist-environment', strings: 'c', longStrings: 'command session-command', user: true }]
]);
/** How many words after a launcher are searched for the command it starts. */
const LAUNCHER_SCAN = 512;
/** What a word that starts another command follows: `find -exec "rm"`, `xargs "rm"`, `env "rm"`. */
const LAUNCHERS = new Set(LAUNCHER_OPTIONS.keys());

/**
 * The name of a program as the word is typed: without quotes or backslashes, and without its folder
 * (`/usr/bin/env` is `env`).
 * @param {string} word
 */
const nameOf = word => word.replace(/['"\\]/g, '').replace(/^.*\//, '');
/** A word without its quotes. @param {string} word */
const plainOf = word => (/['"\\]/.test(word) ? readOne(word).read.unquoted : word);
/** A word as an option is recognised: without its quotes, nor the names in it that can hold nothing (`-$x""c`). @param {string} word */
const optionOf = word => (/['"\\$`]/.test(word) ? readOne(word).read.bare : word);
/**
 * Whether a word can expand to none at all: `$x`, `$(true)`, and `"$@"` or `"${list[@]}"`, which the quotes do not keep.
 * @param {string} word
 */
const canVanish = word => /[$`]/.test(word) && (!/['"]/.test(word) || /\$(?:@|\{[^}]*@)/.test(word)) && readOne(word).read.bare === '';
/** A text as one word that the shell reads back. @param {string} text */
const asWord = text => `'${text.replace(/'/g, '\'\\\'\'')}'`;

/** Long options without a value, whose name is also how another one starts: `sudo --login` is not `--login-class`. */
const LONG_FLAGS = new Set(['login', 'tag', 'summary']);

/**
 * The option that stands at a place among the words of a command. Letters behind one `-` share it (`-nu root`); a value
 * stands in the same word or is the next one, and a long name takes it behind a `=` or as the next word. A long name can be
 * cut short: `--uns X` is `--unset X`.
 * @param {string[]} words - As typed
 * @param {number} at
 * @param {OptionSpec} spec
 * @returns {{flags: string, value: string|undefined, runs: boolean, separate: boolean, next: number}} `flags`: the letters without a
 *   value; `value`: the value, as a word; `runs`: whether it is a command line; `separate`: whether it is the next word; `next`: where the following option stands
 */
function optionAt(words, at, spec) {
  const word = optionOf(words[at]);
  /** @type {(flags: string, runs: boolean, rest: string|null) => ReturnType<typeof optionAt>} */
  const taken = (flags, runs, rest) => (rest === null
    ? { flags, runs, value: words[at + 1], separate: true, next: at + 2 }
    : { flags, runs, value: asWord(rest), separate: false, next: at + 1 });
  if (word.startsWith('--')) {
    const equals = word.indexOf('=');
    const name = word.slice(2, equals < 0 ? undefined : equals);
    /** @param {string|undefined} names */
    const among = names => name !== '' && name.length <= 32 && !LONG_FLAGS.has(name) && ` ${(names ?? '').replace(/\s+/g, ' ')}`.includes(` ${name}`);
    const runs = among(spec.longStrings);
    if (runs || among(spec.long)) return taken('', runs, equals < 0 ? null : word.slice(equals + 1));
    return { flags: '', runs: false, value: undefined, separate: false, next: at + 1 };
  }
  for (let i = 1; i < word.length; i++) {
    const runs = Boolean(spec.strings?.includes(word[i]));
    if (runs || spec.values?.includes(word[i])) return taken(word.slice(1, i), runs, word.slice(i + 1) || null);
  }
  return { flags: word.slice(1), runs: false, value: undefined, separate: false, next: at + 1 };
}

/**
 * Which words of a simple command are the command a launcher starts: the first word after it that is no option,
 * no value of an option and no assignment, whether it is quoted or not. `env -u X "rm"`, `/usr/bin/env -- "rm"`,
 * `timeout -s KILL 5 "rm"` and `sudo -u root -- "rm"` all start `rm`.
 * A launcher is followed for at most `LAUNCHER_SCAN` words: a command is never that far behind its options, and
 * a line of thousands of option-like words would otherwise be read once for each launcher in it. When the limit is
 * reached the line is flagged, so that the caller does not take the command for one it did not find.
 * @param {string[]} texts - The words of the command, as typed
 * @returns {boolean[] & {overflow: boolean, strings: string[]}} `strings`: the command lines given as the value of an option
 */
function launchedWords(texts) {
  const launched = texts.map(() => false);
  /** @type {string[]} */
  const strings = [];
  let overflow = false;
  /** @type {string[]|null} */
  let options = null;
  texts.forEach((text, at) => {
    // The line is refused once one launcher goes past the limit: the others are not followed.
    const spec = overflow ? undefined : LAUNCHER_OPTIONS.get(nameOf(text));
    if (!spec) return;
    options ??= texts.map(optionOf);
    let skip = spec.skip ?? 0;
    let user = spec.user ?? false;
    for (let j = at + 1; j < texts.length; j++) {
      if (j - at > LAUNCHER_SCAN) { overflow = true; break; }
      const word = options[j];
      if (word === '--') continue;
      if (word[0] === '-' && word.length > 1) {
        const option = optionAt(texts, j, spec);
        if (spec.lookup && !word.startsWith('--') && [...spec.lookup].some(letter => option.flags.includes(letter))) break;
        if (option.runs && option.value !== undefined) strings.push(option.value);
        if (option.runs && option.separate && j + 1 < texts.length) launched[j + 1] = true;
        // With an option that says who, the words after them are the command.
        if (user && (/^-[A-Za-z]*u/.test(word) || word.startsWith('--u'))) user = false;
        j = option.next - 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(plainOf(texts[j]))) continue;
      if (user) continue;
      if (spec.duration && /^\d+(?:\.\d+)?[smhd]?$/.test(word)) { skip = 0; continue; }
      if (skip-- > 0) continue;
      launched[j] = true;
      // `env $x rm y`: without a value, `$x` is no word, and the command is the next one.
      if (!canVanish(texts[j])) break;
    }
  });
  return Object.assign(launched, { overflow, strings });
}

/**
 * The words of a simple command, each with the blanks after it: split at a space or a tab that is not
 * quoted, escaped or inside `$(…)`, backticks or `${…}`.
 * @param {string} text
 * @returns {{text: string, gap: string}[]}
 */
function splitWords(text) {
  /** @type {{text: string, gap: string}[]} */
  const words = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\'') {
      const end = text.indexOf('\'', i + 1);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      const end = closingParen(text, i + 1);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') { i += bracedLength(text.slice(i)); continue; }
    if (ch === '`') {
      const end = closingBacktick(text, i + 1);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      let end = i;
      while (text[end] === ' ' || text[end] === '\t') end++;
      words.push({ text: text.slice(start, i), gap: text.slice(i, end) });
      start = end;
      i = end;
      continue;
    }
    i++;
  }
  if (start < text.length) words.push({ text: text.slice(start), gap: '' });
  return words;
}

/** A redirection operator, with the descriptor before it when that is all there is. */
const REDIRECTION = /^(?:\d+|&|\{[A-Za-z_]\w*\})?(?:<<<|<<-?|<>|<&|>>|>\||>&|<|>)|(?:<<<|<<-?|<>|<&|>>|>\||>&|&>|<|>)/;

/**
 * Where the first redirection operator of a word starts and ends, outside quotes.
 * @param {string} word
 * @returns {[number, number]|null}
 */
function redirectionIn(word) {
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '\'' || ch === '"') {
      const end = word.indexOf(ch, i + 1);
      i = end < 0 ? word.length : end;
      continue;
    }
    if (ch === '$' && word[i + 1] === '(') {
      const end = closingParen(word, i + 1);
      i = end < 0 ? word.length : end;
      continue;
    }
    const found = (i === 0 || '<>&'.includes(ch)) && REDIRECTION.exec(word.slice(i, i + 24));
    if (found && found.index === 0) return [i, i + found[0].length];
  }
  return null;
}

/**
 * Whether a piece of a command holds more than redirections and lines that go on.
 * @param {string} piece
 */
function startsSomething(piece) {
  const text = piece.replace(/\\\n/g, ' ').trim();
  return (withoutRedirections(text) ?? text) !== '';
}

/**
 * The command without its redirections, which the program never sees:
 * `systemctl 2>/dev/null stop x` stops `x`.
 * @param {string} segment
 * @returns {string|null} null when there is none
 */
function withoutRedirections(segment) {
  if (!segment.includes('<') && !segment.includes('>')) return null;
  let text = '';
  let target = false;
  let found = false;
  for (const word of splitWords(segment)) {
    if (target) { target = false; continue; }
    const at = redirectionIn(word.text);
    if (!at) { text += word.text + word.gap; continue; }
    found = true;
    // What stands before the operator is a word; what stands after it, its target.
    if (at[0] > 0) text += word.text.slice(0, at[0]) + word.gap;
    target = at[1] >= word.text.length;
  }
  return found ? text.trim() : null;
}

/**
 * Programs that start another, each with its options that take the next word as
 * their value: `sudo -u root systemctl` runs `systemctl`, `xargs -0 grep` runs
 * `grep`. `command -v` only looks a program up.
 */
const STARTS_ANOTHER = [
  ['sudo|doas', 'ugCprtThUa'],
  ['env', 'uCS'],
  ['xargs', 'InPsEdaL'],
  ['timeout', 'ks'],
  ['nice|ionice', 'ncp'],
  ['stdbuf', 'ioe'],
  ['time', 'of'],
  ['nohup|exec|command(?![ \\t]+-[A-Za-z]*[vV])|builtin|setsid', '']
];
/** What can stand before the name of the command that an anchored pattern starts at. */
const WRAPPERS = new RegExp('^(?:' + [
  /[!({}][ \t]*/,
  /(?:if|then|else|elif|while|until|do|coproc|noglob|nocorrect)[ \t]+/,
  /[A-Za-z_]\w*=[^ \t(]*[ \t]+/,
  /case[ \t]+[^ \t)]+[ \t]+in[ \t]+[^ \t)]*[ \t)][ \t]*/,
  ...STARTS_ANOTHER.map(([names, valued]) => new RegExp(
    `(?:${names})(?:[ \\t]+(?:${valued ? `-[${valued}][ \\t]+[^ \\t]+|` : ''}-[^ \\t]+|\\d+(?:\\.\\d+)?[smhd]?(?![^ \\t])))*[ \\t]+`))
].map(part => part.source).join('|') + ')+');
/** `find … -exec program`: what follows is a command of its own. */
const FIND_RUNS = /(?<=[ \t])-(?:exec|execdir|ok|okdir)[ \t]+/;

/** Texts to test the patterns on, which stop being collected at the limit. */
function collection() {
  /** @type {Set<string>} */
  const texts = new Set();
  let size = 0;
  /** @param {string} text */
  const add = text => {
    if (!text || size > READ_LIMIT || texts.has(text)) return;
    texts.add(text);
    size += text.length;
  };
  return {
    texts,
    full: () => size > READ_LIMIT,
    /** A command, the same with the directory of its name left out, and from where it starts after `do`, `then` or `{`. */
    command: text => {
      add(text);
      add(withoutDirectory(text) ?? '');
      const started = text.replace(IN_FRONT_OF_A_COMMAND, '');
      if (started !== text) {
        add(started);
        add(withoutDirectory(started) ?? '');
      }
    },
    add
  };
}

/**
 * A command whose quoted arguments were all read without their quotes. A pattern
 * counts on it only where it starts at the name of the command: `systemctl "stop" x`
 * is `systemctl stop x`, and `grep "kill" log` is still no `kill`.
 * @param {ReturnType<typeof collection>} anchored
 * @param {string} text
 */
function addAnchored(anchored, text) {
  for (const part of text.split(FIND_RUNS)) {
    // The text, the same without the folder of its first word, and what is left once the launchers and the
    // groups in front of the command are taken off: `/usr/bin/env -i /bin/rm x` is `rm x`.
    let current = part;
    for (let round = 0; round < 6; round++) {
      anchored.command(current);
      const stripped = current.replace(WRAPPERS, '');
      const bare = stripped !== current ? stripped : withoutDirectory(current) ?? current;
      if (bare === current) break;
      current = bare;
    }
    // Behind the other ways to write the options of a launcher: `sudo -nu root systemctl stop x`.
    const words = part.split(/[ \t]+/).filter(Boolean);
    if (words.some(word => LAUNCHERS.has(nameOf(word)))) for (const command of commandsIn(words).slice(1)) anchored.command(command.join(' '));
  }
}

/**
 * The forms of a text with its brace expansions carried out: each word replaced
 * by what it expands to, as the shell does (`{systemctl,stop,x}`), and, for a
 * short text, one form for each combination.
 * @param {string} text
 * @returns {string[]}
 */
function braceForms(text) {
  if (!text.includes('{')) return [text];
  const words = text.split(/([ \t]+)/)
    .map(word => (word.includes('{') && word.length <= BRACED_COMMAND ? expandBraces(word).join(' ') : word))
    .join('');
  return text.length <= BRACED_COMMAND ? [...expandBraces(text), words] : [words];
}

/**
 * The items of the first brace list of a word, each as typed, with what stands before and after the list.
 * @param {string} word
 * @returns {{before: string, items: string[], after: string}|null}
 */
function firstBraces(word) {
  let start = -1;
  let from = 0;
  /** @type {string[]} */
  let items = [];
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '\'' || ch === '"') {
      for (i++; i < word.length && word[i] !== ch; i++) if (ch === '"' && word[i] === '\\') i++;
      continue;
    }
    if (ch === '$' && word[i + 1] === '{') { i += bracedLength(word.slice(i)) - 1; continue; }
    // The innermost list: the one around it is met once this one is carried out.
    if (ch === '{') { start = i; from = i + 1; items = []; continue; }
    if (start < 0) continue;
    if (ch === ',') { items.push(word.slice(from, i)); from = i + 1; continue; }
    if (ch !== '}') continue;
    if (items.length) return { before: word.slice(0, start), items: [...items, word.slice(from, i)], after: word.slice(i + 1) };
    start = -1;
  }
  return null;
}

/**
 * The commands whose brace lists make words of their own, with the lists carried out: `sh {-c,'rm x'}` is `sh -c 'rm x'`.
 * @param {string[]} segments
 * @returns {string[]}
 */
const withWordsOfBraces = segments => segments.flatMap(segment => {
  if (!segment.includes('{') || !segment.includes(',')) return [];
  let found = false;
  const text = splitWords(segment).map(word => {
    let forms = [word.text];
    for (let round = 0; round < 8 && word.text.length <= BRACED_COMMAND && forms.length < BRACE_READINGS; round++) {
      const next = forms.flatMap(form => {
        const list = firstBraces(form);
        return list ? list.items.map(item => list.before + item + list.after) : [form];
      });
      if (next.length === forms.length) break;
      found = true;
      forms = next;
    }
    return forms.join(' ') + word.gap;
  }).join('');
  return found ? [text] : [];
});

/**
 * A word too long for its brace expansion to be carried out: nobody writes one,
 * so a line that holds it is not read to the end.
 * @param {string} word
 * @param {{braces: boolean}} reading
 */
const tooLongToExpand = (word, reading) => reading.braces && word.length > BRACED_COMMAND;

// ── Parameters the line gives a value ─────────────────────────────────────────────
//
// `v=clean; git $v -fd`, `for v in clean; do git $v -fd; done` and `set -- clean; git $1 -fd` all run
// `git clean -fd`, and a deny pattern tested on `git  -fd` never sees it (GHSA-fvqx-3723-q9wg). A parameter
// the line gives a plain word is read as that word, in every place the line uses it. One it fills from input
// (`read v`), from a substitution (`v=$(…)`) or from a glob holds a word the reader cannot know: it is refused
// where it stands as the command or as the word that tells a program what to do (`git $v`, `docker $v`, `env $v`).
// A parameter the line does not set stays what it was: read as unset, and as holding blanks.

/** Programs whose first words after their options are what they are asked to do, and how many of them are read. */
const VERB_TAKERS = new Map([
  ...['git', 'systemctl', 'docker', 'docker-compose', 'apt', 'apt-get', 'yum', 'dnf', 'pip', 'pip3', 'npm'].map(name => /** @type {[string, number]} */ ([name, 1])),
  /** @type {[string, number]} */ (['service', 2])
]);
const PARAMETER_AT = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*|[1-9][0-9]*|[@*])\}|([A-Za-z_][A-Za-z0-9_]*)|([1-9@*]))/y;
const FILLED_FROM_ELSEWHERE = 'a parameter that the line fills from input, a substitution or a glob, used as the command or as the word that says what a program does';
/** The words that start a command, and the groups and reserved words in front of it. */
const IN_FRONT_OF_A_COMMAND = /^(?:(?:then|do|else|elif|if|while|until|coproc(?:[ \t]+\w+(?=[ \t]*[({]))?|noglob|nocorrect)[ \t]+|[({!][ \t]*)+/;
/** Combinations of values, and texts in all, that are read before the rest of the line is left unread. */
const VALUE_COMBINATIONS = 64;
const VALUE_TEXTS = 512;

/** The head of a function definition: `f()`, `f ()`, `function f`, `function f()`. */
const FUNCTION_HEAD = /^(?:function[ \t]+[A-Za-z_][\w.-]*(?:[ \t]*\([ \t]*\))?|[A-Za-z_][\w.-]*[ \t]*\([ \t]*\))[ \t]*/;

/**
 * The words of a simple command, without the reserved words, groups and function heads that stand in front of it.
 * @param {string} segment
 */
const wordsOfCommand = segment => splitWords(segment.replace(FUNCTION_HEAD, '').replace(IN_FRONT_OF_A_COMMAND, '')).map(word => word.text);

/**
 * The word a text stands for, when it is plain: no expansion, no glob, no brace, nothing that makes two commands.
 * @param {string} word
 * @returns {string|null}
 */
function plainValue(word) {
  const outside = word.replace(/'[^']*'/g, '').replace(/\\[\s\S]/g, '');
  if (/[$`]/.test(outside) || /[*?[{}~]/.test(outside.replace(/"[^"]*"/g, ''))) return null;
  const reading = readOne(word);
  if (reading.unreadable || reading.guessed) return null;
  return /[;&|<>()\n]/.test(reading.read.unquoted) ? null : reading.read.unquoted;
}

/**
 * @typedef {Object} Parameters
 * @property {Map<string, Set<string>>} values - The plain words each name can hold
 * @property {Set<string>} dynamic - The names filled with a word the reader cannot know
 * @property {(string|null)[][]} lists - What `$1`, `$2`… can hold, null for a word that is not known
 */

/**
 * Where the line gives a name a value: assignments, `for`, `set --`, `read` and the like.
 * @param {string[]} segments
 * @param {Parameters|null} [around] - What the line around this one sets, when this one is a script it holds:
 *   `c=rm; eval '$c x'` runs `rm x`
 * @returns {Parameters}
 */
function parametersOf(segments, around = null) {
  /** @type {Map<string, Set<string>>} */
  const values = new Map([...around?.values ?? []].map(([name, known]) => [name, new Set(known)]));
  const dynamic = new Set(around?.dynamic);
  /** @type {(string|null)[][]} */
  const lists = [...around?.lists ?? []];
  /** @type {(name: string, word: string) => void} */
  const give = (name, word) => {
    const plain = plainValue(word);
    if (plain === null) dynamic.add(name);
    else (values.get(name) ?? values.set(name, new Set()).get(name))?.add(plain);
  };
  const names = words => words.filter(word => /^[A-Za-z_][A-Za-z0-9_]*$/.test(word));
  for (const segment of segments) {
    // What a function is called with is not followed: inside it, `$1`, `$@` and the like can be any word.
    if (FUNCTION_HEAD.test(segment.trim())) lists.push([null]);
    // A redirection can stand before an assignment: `2>/dev/null c=rm`.
    const words = wordsOfCommand(withoutRedirections(segment) ?? segment);
    let at = 0;
    while (at < words.length && ASSIGNMENT.test(words[at])) {
      const equals = words[at].indexOf('=');
      give(words[at].slice(0, equals).replace(/\+$/, ''), words[at].slice(equals + 1));
      at++;
    }
    const rest = words.slice(at + 1);
    const builtin = nameOf(words[at] ?? '');
    if (builtin === 'for' || builtin === 'select') {
      const loop = rest[0];
      if (!loop || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(loop)) continue;
      if (builtin === 'select' || rest[1] !== 'in') dynamic.add(loop);
      else for (const word of rest.slice(2)) give(loop, word);
    } else if (builtin === 'set') {
      const list = rest[0] === '--' ? rest.slice(1) : rest[0] && !/^[-+]/.test(rest[0]) ? rest : null;
      if (list) lists.push(list.map(plainValue));
    } else if (builtin === 'read' || builtin === 'mapfile' || builtin === 'readarray') {
      const found = [];
      for (let j = 0; j < rest.length; j++) {
        if (!/^-[A-Za-z]+$/.test(rest[j])) { found.push(rest[j]); continue; }
        if (/[pudnNtiOsCc]$/.test(rest[j])) j++;
        else if (/a$/.test(rest[j])) { found.push(rest[j + 1] ?? ''); j++; }
      }
      const filled = names(found);
      for (const name of filled.length ? filled : [builtin === 'read' ? 'REPLY' : 'MAPFILE']) dynamic.add(name);
    } else if (builtin === 'getopts') {
      for (const name of names([rest[1] ?? '', 'OPTARG', 'OPTIND'])) dynamic.add(name);
    } else if (['export', 'local', 'declare', 'typeset', 'readonly'].includes(builtin)) {
      for (const word of rest) {
        if (word.startsWith('-') || !ASSIGNMENT.test(word)) continue;
        const equals = word.indexOf('=');
        give(word.slice(0, equals).replace(/\+$/, ''), word.slice(equals + 1));
      }
    }
  }
  return { values, dynamic, lists };
}

/**
 * Each use of a parameter in a text, left out where single quotes hide it.
 * @param {string} text
 * @returns {{start: number, end: number, name: string}[]}
 */
function parameterUses(text) {
  const found = [];
  let single = false;
  let double = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !single) { i++; continue; }
    if (ch === '\'' && !double) { single = !single; continue; }
    if (ch === '"' && !single) { double = !double; continue; }
    if (ch !== '$' || single) continue;
    PARAMETER_AT.lastIndex = i;
    const use = PARAMETER_AT.exec(text);
    if (use) found.push({ start: i, end: i + use[0].length, name: use[1] ?? use[2] ?? use[3] });
  }
  return found;
}

/**
 * The line again for every plain value its parameters can hold: `git $v -fd` with `v=clean` is `git clean -fd`.
 * @param {string[]} segments
 * @param {ReturnType<typeof parametersOf>} parameters
 * @returns {{texts: string[], overflow: boolean}}
 */
function withValues(segments, parameters) {
  /** @param {string} name */
  const valuesOf = name => {
    if (/^[1-9][0-9]*$/.test(name)) {
      const found = parameters.lists.map(list => list[Number(name) - 1]);
      return [...new Set(found.map(value => (value === undefined ? '' : value)).filter(value => value !== null))];
    }
    if (name === '@' || name === '*') return [...new Set(parameters.lists.filter(list => !list.includes(null)).map(list => list.join(' ')))];
    return [...(parameters.values.get(name) ?? [])];
  };
  const texts = new Set();
  let overflow = false;
  if (!parameters.values.size && !parameters.lists.length) return { texts: [], overflow };
  for (const segment of segments) {
    const uses = parameterUses(segment);
    const names = [...new Set(uses.map(use => use.name))].filter(name => valuesOf(name).length);
    if (!names.length) continue;
    /** @type {Map<string, string>[]} */
    let combinations = [new Map()];
    for (const name of names) {
      combinations = combinations.flatMap(known => valuesOf(name).map(value => new Map(known).set(name, value)));
      if (combinations.length > VALUE_COMBINATIONS) { overflow = true; combinations = combinations.slice(0, VALUE_COMBINATIONS); }
    }
    for (const known of combinations) {
      let text = '';
      let from = 0;
      for (const use of uses) {
        if (!known.has(use.name)) continue;
        text += segment.slice(from, use.start) + known.get(use.name);
        from = use.end;
      }
      texts.add(text + segment.slice(from));
    }
    if (texts.size > VALUE_TEXTS) { overflow = true; break; }
  }
  return { texts: [...texts], overflow };
}

/**
 * A parameter the line fills with a word the reader cannot know, standing where it decides what runs: as the command,
 * as what a launcher starts, or as the first word a program such as `git` or `docker` is asked to do.
 * @param {string[]} segments
 * @param {ReturnType<typeof parametersOf>} parameters
 * @returns {string|null}
 */
function filledFromElsewhere(segments, parameters) {
  const unknownAt = position => parameters.lists.some(list => list[position] === null);
  /** @param {string} name */
  const isUnknown = name => parameters.dynamic.has(name)
    || (/^[1-9][0-9]*$/.test(name) && unknownAt(Number(name) - 1))
    || ((name === '@' || name === '*') && parameters.lists.some(list => list.includes(null)));
  if (!parameters.dynamic.size && !parameters.lists.some(list => list.includes(null))) return null;
  if (parameters.dynamic.has('PROMPT_COMMAND')) return FILLED_FROM_ELSEWHERE;
  /** @param {string} word */
  const refersToOne = word => parameterUses(word).some(use => isUnknown(use.name));
  for (const segment of segments) {
    const words = wordsOfCommand(segment);
    let at = 0;
    while (at < words.length) {
      if (OPERATOR_ALONE.test(words[at])) at += 2;
      else if (ASSIGNMENT_OR_REDIRECTION.test(words[at])) at++;
      else break;
    }
    if (at >= words.length) continue;
    if (refersToOne(words[at])) return FILLED_FROM_ELSEWHERE;
    if (scriptWordsOf(words).some(script => script.some(refersToOne))) return FILLED_FROM_ELSEWHERE;
    const launched = launchedWords(words);
    let verbs = VERB_TAKERS.get(nameOf(words[at])) ?? 0;
    for (let j = at + 1; j < words.length; j++) {
      if (launched[j] && refersToOne(words[j])) return FILLED_FROM_ELSEWHERE;
      // A short option is followed by its value (`git -C dir`), which is not what the program is asked to do.
      if (verbs > 0 && !words[j].startsWith('-') && !/^-[A-Za-z]$/.test(words[j - 1] ?? '')) {
        verbs--;
        if (refersToOne(words[j])) return FILLED_FROM_ELSEWHERE;
      }
    }
  }
  return null;
}

/**
 * Every reading of each command, for patterns that name a command to refuse:
 * the text as typed first, then what the shell makes of it (see above).
 *
 * @param {string[]} segments - What `splitShellCommand` returned
 * @param {Parameters|null} [around] - See `parametersOf`
 * @returns {{texts: string[], anchored: string[], valued: string[], parameters: Parameters, unreadable: string|null, guessed: string|null, overflow: boolean}}
 *   `valued`: the segments again, with the values the line gives its parameters;
 *   `anchored`: see `addAnchored`;
 *   `unreadable`: something no reading follows (`$_`), to refuse in every mode;
 *   `guessed`: something read by guesses (`${x:-word}`, `{a,b}`), which a mode
 *   that holds the line to an allowlist refuses;
 *   `overflow`: whether part of the line was left unread
 */
export function readSegments(segments, around = null) {
  const found = collection();
  const anchored = collection();
  let overflow = false;
  /** @type {string|null} */
  let unreadable = null;
  /** @type {string|null} */
  let guessed = null;
  const parameters = parametersOf(segments, around);
  const valued = withValues(segments, parameters);
  valued.texts.push(...withWordsOfBraces([...segments, ...valued.texts]));
  overflow ||= valued.overflow;
  unreadable ||= filledFromElsewhere(segments, parameters);
  for (const segment of [...segments, ...valued.texts].flatMap(each => [each, withoutRedirections(each) ?? ''])) {
    if (!segment) continue;
    found.add(segment);
    const words = splitWords(segment);
    const readings = words.map(word => readOne(word.text));
    for (const reading of readings) {
      unreadable ||= reading.unreadable;
      guessed ||= reading.guessed;
      overflow ||= reading.unreadable === TOO_DEEP;
    }
    overflow ||= words.some((word, index) => tooLongToExpand(word.text, readings[index]));
    // A word that is only a quoted string (`"kill -9"`) is an argument: it is read
    // as typed, or `grep "service x restart" log` would be a `service x restart`.
    // It is read when it can be the command: until a word that names one has been
    // seen (not a reserved word such as `(` or `if`, nor a word that can expand to
    // nothing, such as `$u` in `$u "rm" x`), after a launcher, and after a word that
    // holds `(`, `)`, `{` or `}` (`case a in a) "rm" x`).
    let commandSeen = false;
    const launched = launchedWords(words.map(word => word.text));
    overflow ||= launched.overflow;
    const kept = words.map((word, index) => {
      const before = words[index - 1]?.text ?? '';
      // What a redirection names is read without its quotes: `> "/etc/passwd"` writes it.
      const keep = commandSeen && !launched[index] && !LAUNCHERS.has(nameOf(before)) && !OPERATOR_ALONE.test(before) && QUOTED_STRING.test(word.text);
      if (!ASSIGNMENT_OR_REDIRECTION.test(word.text) && !BEFORE_A_COMMAND.has(word.text) && readings[index].read.bare.trim()) {
        commandSeen = true;
      }
      if (readings[index].grouped) commandSeen = false;
      return keep;
    });
    const joins = new Set();
    const unkept = new Set();
    // `x="a b" git clean`: the blank in the value of an assignment would split the reading, so that none
    // of them starts at `git`. The command is also read without the assignments that stand before it.
    let assignments = 0;
    while (assignments < words.length && ASSIGNMENT.test(words[assignments].text)) assignments++;
    for (const from of assignments ? [0, assignments] : [0]) {
      for (const side of /** @type {const} */ (['read', 'opened'])) {
        for (const kind of READINGS) {
          const join = (typed) => words.map((word, index) => (index < from ? '' : (typed && kept[index] ? word.text : readings[index][side][kind]) + word.gap)).join('');
          joins.add(join(true));
          if (kept.includes(true)) unkept.add(join(false));
        }
      }
    }
    for (const join of joins) {
      for (const variant of braceForms(join)) {
        found.command(variant.trim());
        // A redirection that only shows once the lines are joined and the quotes are gone: `2>\<newline> /dev/null`.
        const bare = withoutRedirections(variant.trim());
        if (bare) found.command(bare);
      }
    }
    for (const join of unkept) {
      for (const variant of braceForms(join)) {
        addAnchored(anchored, variant.trim());
        const bare = withoutRedirections(variant.trim());
        if (bare) addAnchored(anchored, bare);
      }
    }
  }
  return {
    texts: [...found.texts],
    anchored: [...anchored.texts],
    valued: valued.texts,
    parameters,
    unreadable,
    guessed,
    overflow: overflow || found.full() || anchored.full()
  };
}

// ── When the reading above may not be the shell's ──────────────────────────────
//
// After some constructs the reader can lose its place: it takes a quote in a
// here-document, in `$'…'`, in `${x:-'}'}` or in a comment inside `$(…)` for one
// that opens a string, and reads what follows as quoted. A backslash that ends a
// line can also cut `$(` in two (GHSA-m78v-cj8x-vppq). For such a line the
// patterns are also tested on a reading made word by word, with no quoting
// carried from one word to the next. It is stricter than the reading above, since
// a listed word inside a string can then pass for a command: only a quoted
// argument that could not start one is left as typed.
const MAY_MISLEAD = [
  /[^ \t\n]\\\n(?=[^ \t\n])/, // a backslash that ends a line between two characters
  /(?<!<)<<(?!<)/, // a here-document
  /\$'/, // ANSI-C quotes
  /\$\{(?!#?[A-Za-z_]\w*\}|\d+\}|[@*#?$!-]\})/, // `${…}` with an operator or a word
  /(?<!\$)\{#|[<>()}]#/, // a # next to a bracket
  /\\'/ // `\'` is a quote inside a single-quoted string to fish
];
/** A comment or a case pattern inside a substitution hides where it ends. */
const SUBSTITUTION = /\$\(|`|[<>]\(/;
const HIDES_THE_END = /#|\bcase\b/;

/** A backslash and a newline, when the backslash is not itself escaped. */
const CONTINUATION = /\\\n(?<=(?:^|[^\\])(?:\\\\)*\\\n)/g;
const COMMENT = /(?<=^|[ \t\n;&|(])#[^\n]*/g;
/** The same, stepping over the strings in quotes, where a `#` starts none. */
const COMMENT_OR_STRING = /("[^"\n]*"|'[^'\n]*')|(?<=^|[ \t\n;&|(])#[^\n]*/g;
/** A `case … esac` with no other one inside, so that the command around it stays. */
const CASE = /\bcase\b(?:(?!\bcase\b)[\s\S])*?\besac\b/g;
const WORD_BREAKS = /([ \t\r\n;&|()`]+)/;
// A `(` right after a word starts no command: `truncate(schema, 10)` in a pasted script.
const COMMAND_BREAKS = /(?:[\n;&|`)]|(?<![A-Za-z0-9_])\(|(?<=(?:^|[^A-Za-z0-9_.])(?:if|then|else|elif|while|until|do))\()+/;
/** A quoted word with nothing in it that could start a command. */
const QUOTED_WORD = /(?<=[ \t])(?:'[^'\n;&|()<>`$\\]*'|"[^"\n;&|()<>`$\\]*")(?=[ \t\r;&|()`<>]|$)/g;
const HELD = /(\d+)/g;
/** `2>&1`, `<&-`: no word of the command, and the `&` in it separates nothing. */
const DESCRIPTOR_COPY = /(?<!\d)\d*[<>]&[ \t]*(?:\d+|-)/g;
/** A redirection to or from a quoted name, which can hold blanks. */
const QUOTED_TARGET = /(?<!\d)\d*(?:>>|>\||[<>])[ \t]*(?:"[^"\n]*"|'[^'\n]*')/g;

const SEPARATOR = /[ \t\n;&|()<>`]/;
/** Substitutions inside substitutions that are followed. */
const SUBSTITUTION_ROUNDS = 6;
/** A here-document whose text is expanded: its delimiter is not quoted. */
const HERE_DOCUMENT = /(?<!<)<<-?[ \t]*[A-Za-z0-9_]/;
const EXPANDED_TO_NOTHING = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}|[@*])/g;
const JOINED_LINES = /(?<!\\)\\+\n/g;

/**
 * Whether the substitution found at `at` is a word of its own, quoted or not:
 * `echo "$(id)"`, as opposed to `r$(true)m` or `r""$(true)m`.
 * @param {string} text
 * @param {number} at
 * @param {number} length
 */
function standsAlone(text, at, length) {
  let before = at - 1;
  while (text[before] === '"' || text[before] === '\'') before--;
  let after = at + length;
  while (text[after] === '"' || text[after] === '\'') after++;
  return SEPARATOR.test(text[before] ?? ' ') && SEPARATOR.test(text[after] ?? ' ');
}

/**
 * Where each `$(…)` and each pair of backquotes starts and ends: parentheses are
 * counted and quotes are not looked at. Backquotes pair on one line only, so
 * that a lone one elsewhere does not pair with them.
 * @param {string} text
 * @returns {number[][]}
 */
function substitutionSpans(text) {
  const spans = [];
  const open = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') {
      open.push(text[i - 1] === '$' ? i - 1 : -1);
    } else if (text[i] === ')') {
      const at = open.pop() ?? -1;
      if (at >= 0) spans.push([at, i + 1]);
    }
  }
  for (const found of text.matchAll(/`[^`\n]*`/g)) spans.push([found.index, found.index + found[0].length]);
  return spans;
}

/**
 * A substitution that holds nothing leaves the word around it whole: `r$(true)m`
 * is `rm`. The texts, then each with the substitutions that are part of a word
 * taken out, innermost first, every step kept.
 * @param {string[]} texts
 * @returns {string[]}
 */
function withoutInnerSubstitutions(texts) {
  const results = new Set(texts);
  for (const text of texts) {
    let current = text;
    for (let round = 0; round < SUBSTITUTION_ROUNDS; round++) {
      let next = '';
      let from = 0;
      // By where they end, so that an inner one is met before the one around it.
      for (const [start, end] of substitutionSpans(current).sort((a, b) => a[1] - b[1])) {
        if (start < from || standsAlone(current, start, end - start)) continue;
        next += current.slice(from, start);
        from = end;
      }
      if (from === 0) break;
      current = next + current.slice(from);
      results.add(current);
    }
  }
  return [...results];
}

/**
 * The quoted arguments of a line set aside, so that they are read as typed. A
 * quoted word that follows a launcher or a reserved word can be a command.
 * @param {string} line
 */
function holdArguments(line) {
  /** @type {string[]} */
  const held = [];
  // A line that types the marks itself holds nothing: they could not be told apart.
  const typed = /[]/.test(line);
  const text = typed ? line : line.replace(QUOTED_WORD, (quoted, at) => {
    const before = /([^ \t;&|()`]+)[ \t]+$/.exec(line.slice(Math.max(0, at - 64), at))?.[1];
    if (!before || LAUNCHERS.has(nameOf(before)) || BEFORE_A_COMMAND.has(before) || ASSIGNMENT_OR_REDIRECTION.test(before)) return quoted;
    // The words of the command up to this one: after a launcher and its options, it is the command it starts.
    const earlier = line.slice(Math.max(0, at - 256), at).split(/[;&|()`\n]/).pop() ?? '';
    const texts = [...splitWords(earlier).map(word => word.text).filter(Boolean), quoted];
    if (launchedWords(texts)[texts.length - 1]) return quoted;
    return `${held.push(quoted) - 1}`;
  });
  return { text, restore: join => (held.length ? join.replace(HELD, (found, n) => held[n] ?? found) : join), holds: held.length > 0 };
}

/**
 * The command with each word read on its own, then each command in it.
 * @param {string} command
 * @param {Parameters|null} around - See `parametersOf`
 * @returns {{texts: string[], anchored: string[], overflow: boolean, unreadable: string|null}}
 */
function wordByWord(command, around) {
  // Lines joined as the shell joins them. A comment keeps its backslash to itself, so
  // the comments are also taken out first; they can hold the `)` that seems to end a
  // substitution, so they are taken out afterwards too, as are `case … esac`, whose
  // patterns end in one. And as the inside of backquotes reads, one backslash gone
  // before `$`, a backquote and a backslash.
  const uncommented = [command.replace(COMMENT, ''), command.replace(COMMENT_OR_STRING, (_, string) => string ?? '')];
  let bases = [...new Set([command, ...uncommented].map(text => text.replace(CONTINUATION, '').replace(DESCRIPTOR_COPY, ' ')))];
  bases = [...new Set([...bases, ...bases.map(text => text.replace(/\\([$`\\])/g, '$1'))])];
  // The shell expands what a here-document holds, single quotes or not, before another shell reads it: `'r${u}m'` is `'rm'`.
  if (HERE_DOCUMENT.test(command)) bases = [...new Set([...bases, ...bases.map(text => text.replace(EXPANDED_TO_NOTHING, '').replace(JOINED_LINES, ''))])];
  for (const [pattern, replacement] of /** @type {const} */ ([[COMMENT, ''], [CASE, ':'], [QUOTED_TARGET, ' ']])) {
    bases = [...new Set([...bases, ...bases.map(text => text.replace(pattern, replacement))])];
  }
  // Most lines are the same from one variant to the next: each is read once.
  const lines = collection();
  for (const text of withoutInnerSubstitutions(bases)) {
    for (const line of text.split('\n')) lines.add(line);
  }
  const found = collection();
  const anchored = collection();
  /** @type {Map<string, ReturnType<typeof readOne>>} */
  const read = new Map();
  const readWord = part => read.get(part) ?? read.set(part, readOne(part)).get(part);
  // `$_` is as much out of reach here as in the reading above, which may have missed it.
  let unreadable = null;
  let unexpanded = false;
  const joinsOf = text => {
    const parts = text.split(WORD_BREAKS); // words at even places, what separates them at odd ones
    const words = parts.map((part, index) => (index % 2 ? null : readWord(part)));
    words.forEach((word, index) => {
      if (word?.unreadable?.includes('$_')) unreadable = word.unreadable;
      // In quotes read one word at a time, a brace may be text.
      unexpanded ||= Boolean(word) && !/["']/.test(parts[index]) && tooLongToExpand(parts[index], word);
    });
    const joins = new Set();
    for (const side of /** @type {const} */ (['read', 'opened'])) {
      for (const kind of READINGS) joins.add(parts.map((part, index) => words[index]?.[side][kind] ?? part).join(''));
    }
    return joins;
  };
  const piecesOf = whole => [whole, ...whole.split(COMMAND_BREAKS)]
    .map(piece => piece.trim())
    .flatMap(piece => [piece, withoutRedirections(piece) ?? '']);

  for (const line of lines.texts) {
    if (found.full() || anchored.full()) break;
    const { text, restore, holds } = holdArguments(line);
    for (const join of joinsOf(text)) {
      for (const whole of braceForms(join)) {
        for (const piece of piecesOf(whole)) found.command(restore(piece));
      }
    }
    if (!holds) continue;
    for (const join of joinsOf(line)) {
      for (const whole of braceForms(join)) {
        for (const piece of piecesOf(whole)) addAnchored(anchored, piece);
      }
    }
  }
  // `c=rm; $c x` behind a here-document that holds a quote is still `rm x`.
  const pieces = [...found.texts];
  const valued = withValues(pieces, parametersOf(pieces, around));
  for (const text of valued.texts) found.command(text);
  return {
    texts: [...found.texts],
    anchored: [...anchored.texts],
    overflow: unexpanded || valued.overflow || lines.full() || found.full() || anchored.full(),
    unreadable
  };
}

/** Shells whose `-c` option takes a script, and how deep the scripts inside scripts are read. */
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'fish', 'rbash', 'mksh', 'ksh93', 'yash', 'csh', 'tcsh']);
/** Their long options that take the next word as their value. */
const SHELL_LONG_VALUES = /^--(?:rcfile|init-file|emulate)$/;
/** `fish` reads its options its own way: the script can stand in the same word, and `-C` takes one too. */
const FISH = { values: 'dfopD', long: 'debug debug-output features profile profile-startup', strings: 'cC', longStrings: 'command init-command' };
const SCRIPT_DEPTH = 4;
/** How many scripts one line can hold, and how much text in all, before the rest of them is left unread. */
const SCRIPT_COUNT = 256;
const SCRIPT_TEXT = 400_000;
/** The `$` in front of quotes: part of them to bash and ksh, a `$` of its own to zsh before `"`, and to dash before both. */
const KEPT_DOLLARS = [/(?<!\\)\$(?=")/g, /(?<!\\)\$(?=["'])/g];

/**
 * The scripts a shell is given behind its options, and where the words after them start. `-c` only says that the first word
 * that is no option is the script: `bash -c -e 'rm x'`, `bash -euo pipefail -c 'rm x'`. What could be the value of an option
 * (`pipefail`) is read as a script too, since not every shell takes the same ones.
 * @param {string} name
 * @param {string[]} words - What follows the name, as typed
 * @returns {{scripts: string[], after: number, overflow: boolean}}
 */
function shellScripts(name, words) {
  /** @type {string[]} */
  const scripts = [];
  let given = false;
  let values = 0;
  let at = 0;
  for (; at < words.length; at++) {
    if (at >= LAUNCHER_SCAN) return { scripts: given ? scripts : [], after: at, overflow: true };
    const word = optionOf(words[at]);
    if (word === '--' || word === '-' || (!given && word === '' && canVanish(words[at]))) continue;
    if (name === 'fish' && /^-./.test(word)) {
      const option = optionAt(words, at, FISH);
      if (option.runs && option.value !== undefined) { scripts.push(option.value); given = true; }
      at = option.next - 1;
      continue;
    }
    if (word.startsWith('--')) { if (SHELL_LONG_VALUES.test(word)) values++; continue; }
    if (/^[-+]./.test(word)) {
      given ||= /^[-+][A-Za-z]*c[A-Za-z]*$/.test(word);
      values += word.split(/[oO]/).length - 1;
      continue;
    }
    if (name === 'fish') break;
    scripts.push(words[at]);
    if (values-- <= 0) { at++; break; }
  }
  return { scripts: given ? scripts : [], after: at, overflow: false };
}

/**
 * The words that make up each script a command hands to a shell: the script behind `-c` of `sh`, `bash`…, and what
 * `eval` is given.
 * @param {string[]} words - The words of a simple command
 * @returns {string[][] & {overflow?: boolean}}
 */
function scriptWordsOf(words) {
  /** @type {string[][]} */
  const found = [];
  let overflow = false;
  for (const [at, word] of words.entries()) {
    const name = nameOf(word);
    if (name === 'eval') {
      // What comes after belongs to this script, another `eval` in it too.
      found.push(words.slice(optionOf(words[at + 1] ?? '') === '--' ? at + 2 : at + 1));
      break;
    }
    if (!SHELLS.has(name)) continue;
    const read = shellScripts(name, words.slice(at + 1, at + LAUNCHER_SCAN + 3));
    found.push(...read.scripts.map(script => [script]));
    // The line is refused: the other shells in it are not followed.
    if (read.overflow) { overflow = true; break; }
  }
  return Object.assign(found, { overflow });
}

/**
 * The script `trap` keeps for later: `trap 'rm x' EXIT` runs `rm x` when the shell ends.
 * @param {string[]} words
 * @returns {string[][]}
 */
function trapWordsOf(words) {
  return words.flatMap((word, at) => {
    if (nameOf(word) !== 'trap') return [];
    /** @type {string[][]} */
    const actions = [];
    for (const action of words.slice(at + 1, at + LAUNCHER_SCAN)) {
      if (optionOf(action) === '--') continue;
      if (action !== '-') actions.push([action]);
      if (!canVanish(action)) break;
    }
    return actions;
  });
}

/**
 * Commands that run the value of an option, and how their options are read, besides the launchers.
 * `hash -p file name` makes `name` run `file`.
 * @type {Map<string, OptionSpec>}
 */
const RUNS_A_VALUE = new Map(Object.entries({
  mapfile: { values: 'dnOsuc', strings: 'C' }, readarray: { values: 'dnOsuc', strings: 'C' }, hash: { strings: 'p' },
  compgen: { values: 'VoAGWFXPS', strings: 'C' }, complete: { values: 'oAGWFXPS', strings: 'C' },
  su: { values: 'gGsw', long: 'group supp-group shell whitelist-environment', strings: 'c', longStrings: 'command session-command' },
  script: { values: 'ITOEBmo', long: 'log-in log-out log-io log-timing echo output-limit logging-format', strings: 'c', longStrings: 'command' }
}));
/** A name that the shell runs as a script, given a value: `PROMPT_COMMAND='rm x'`. */
const RUN_BY_THE_PROMPT = /^PROMPT_COMMAND(?:\[[^\]]*\])?\+?=/;

/**
 * The scripts a command is given as the value of an option, wherever it stands among its words: `mapfile -tC 'rm x' y`.
 * @param {string[]} words
 * @returns {string[][] & {overflow: boolean}}
 */
function valueWordsOf(words) {
  let overflow = false;
  /** @type {string[][]} */
  const found = words.filter(word => RUN_BY_THE_PROMPT.test(plainOf(word))).map(word => [word.slice(word.indexOf('=') + 1)]);
  for (const [name, ...rest] of commandsIn(words)) {
    // `alias ls='rm x'` is for the next line: a session, or a script given to `sh`.
    if (nameOf(name) === 'alias') found.push(...rest.filter(word => /^[^-=][^=]*=/.test(plainOf(word))).map(word => [word.slice(word.indexOf('=') + 1)]));
    const spec = RUNS_A_VALUE.get(nameOf(name));
    if (!spec) continue;
    for (let at = 0; at < rest.length;) {
      if (at > LAUNCHER_SCAN) { overflow = true; break; }
      if (!/^-./.test(optionOf(rest[at]))) { at++; continue; }
      const option = optionAt(rest, at, spec);
      if (option.runs && option.value !== undefined) found.push([option.value]);
      at = option.next;
    }
  }
  found.push(...launchedWords(words).strings.map(script => [script]));
  return Object.assign(found, { overflow });
}

/**
 * The commands that `hash -p file name` gave another name, under the name of the file: `hash -p /bin/rm z; z -rf x` is
 * `/bin/rm -rf x`.
 * @param {string[]} segments
 * @returns {string[]}
 */
function underTheirFile(segments) {
  /** @type {Map<string, string>} */
  const files = new Map();
  for (const segment of segments) {
    if (!segment.includes('-')) continue;
    for (const [name, ...rest] of commandsIn(wordsOfCommand(segment))) {
      if (nameOf(optionOf(name)) !== 'hash') continue;
      let file;
      for (let at = 0; at < rest.length;) {
        const option = /^-./.test(optionOf(rest[at])) ? optionAt(rest, at, { strings: 'p' }) : null;
        if (option?.runs) file = option.value;
        else if (!option && file !== undefined) files.set(plainOf(rest[at]), file);
        at = option ? option.next : at + 1;
      }
    }
  }
  if (!files.size) return [];
  return segments.flatMap(segment => {
    const words = wordsOfCommand(segment);
    const found = words.map(word => files.get(plainOf(word)) ?? word);
    return found.some((word, index) => word !== words[index]) ? [found.join(' ')] : [];
  });
}

/**
 * The script a shell, or `source`, reads from a here-string: `bash <<< 'rm x'`.
 * @param {string} segment
 * @returns {string[][]}
 */
function hereScriptsOf(segment) {
  if (!segment.includes('<<<')) return [];
  const reads = commandsIn(wordsOfCommand(withoutRedirections(segment) ?? segment)).some(([name]) => SHELLS.has(nameOf(name)) || ['source', '.'].includes(nameOf(name)));
  if (!reads) return [];
  const words = wordsOfCommand(segment);
  return words.flatMap((word, index) => {
    const at = redirectionIn(word);
    if (!at || !word.slice(at[0], at[1]).endsWith('<<<')) return [];
    const script = word.slice(at[1]) || words[index + 1];
    return script ? [[script]] : [];
  });
}

/**
 * The scripts a command line hands to a shell, read without their quotes. `sh -c 'r""m -rf x'` runs `rm -rf x`, and
 * a pattern looking at the text as typed does not see it (GHSA-fvqx-3723-q9wg). An expansion in a word is read as
 * itself and as nothing: `eval r$u""m x` runs `rm x`.
 * @param {string[]} segments
 * @returns {string[] & {overflow: boolean}}
 */
function scriptsOf(segments) {
  /** @type {Set<string>} */
  const scripts = new Set();
  let overflow = false;
  for (const segment of segments) {
    const words = wordsOfCommand(segment);
    const given = scriptWordsOf(words);
    const values = valueWordsOf(words);
    overflow ||= Boolean(given.overflow) || values.overflow;
    for (const script of [...given, ...trapWordsOf(words), ...values, ...hereScriptsOf(segment)]) {
      if (scripts.size > SCRIPT_COUNT) { overflow = true; break; }
      for (const kind of /** @type {const} */ (['unquoted', 'bare'])) scripts.add(script.map(word => readOne(word).read[kind]).join(' '));
    }
  }
  return Object.assign([...scripts], { overflow });
}

/** A shell, its options with the value one can take, and the `-c` among them. */
const SCRIPT_LEFT = new RegExp(`(?:^|[ \\t/])(?:(?:${[...SHELLS].join('|')})(?:[ \\t]+[-+][^ \\t]+(?:[ \\t]+[^-+ \\t][^ \\t]*)?)*?[ \\t]+-[A-Za-z]*c[A-Za-z]*(?:[ \\t]+[-+][^ \\t]*)*|trap(?:[ \\t]+--)?)[ \\t]+(?=[^ \\t])`);
/**
 * The same where the quotes may have been read apart (see `wordByWord`): `sh -c touch x` can be what is left of
 * `sh -c 'touch x'`, so everything after `-c` is read as the script.
 * @param {string[]} texts
 * @returns {string[]}
 */
const scriptsLeftIn = texts => texts.flatMap(text => {
  const found = SCRIPT_LEFT.exec(text);
  return found ? [text.slice(found.index + found[0].length).replace(/['"]/g, '')] : [];
});

// ── Text that is read a second time ───────────────────────────────────────────────
//
// Quotes keep `$(…)` from running while the line is read. A calculation then reads its text again, and so does the
// subscript of a name, which is one: `printf -v 'a[$(rm x)]' y` runs `rm x` in bash and zsh, `[ 'a[$(rm x)]' -eq 0 ]` in
// ksh, `[[ 'a[$(rm x)]' -eq 0 ]]` in bash and ksh, and `echo $(( '$(rm x)' ))` in every shell, since a quote there does not
// quote. An assignment keeps the text for later: `y='a[$(rm x)]'; echo $((y))`, `PS4='$(rm x)'`, `BASH_ENV='$(rm x)' bash f`.
// What a program is given stays text: `grep '$(x)' f`, `awk '{print $(NF-1)}' f`.

/**
 * A line without a backslash hides nothing, unless it holds both an expansion and a quote. A backslash can write the expansion:
 * `\x24` is `$` to `printf`.
 * @param {string} text
 */
const canHide = text => text.includes('\\') || (/[$`]/.test(text) && /['"]/.test(text));
/** What a second reading runs: `$(…)`, backquotes, and the `${ …; }` of ksh and bash 5.3. */
const RUNS_WHEN_READ = /\$\(|`|\$\{[ \t\n|(]/g;
/** Builtins that calculate one of their words, take it for a name that can have a subscript, or expand it. */
const READS_AGAIN = new Set(['let', 'declare', 'typeset', 'local', 'export', 'readonly', 'integer', 'float', 'nameref', 'print', 'read', 'unset', 'wait',
  'getopts', 'mapfile', 'readarray', 'shift', 'ulimit', 'set', 'compgen', 'complete', 'exit', 'return', 'break', 'continue', 'for', 'select', 'repeat', 'zformat']);
/** Those that calculate with what a name holds, wherever the line filled it. */
const CALCULATES = new Set(['let', 'integer', 'float', 'nameref']);
/** Those that fill a name with a word that stands elsewhere on the line: `echo 'a[$(x)]' | read y`. */
const FILLS = new Set(['read', 'mapfile', 'readarray', 'getopts']);
/**
 * Those that leave a word in an array of bash: `DIRSTACK`, `BASH_ALIASES`, `BASH_CMDS`. `[[ … =~ … ]]` leaves one in `BASH_REMATCH`,
 * and every command leaves its last one in `_`.
 */
const KEEPS = new Set(['pushd', 'alias', 'hash']);
/** What makes `test` and `[` calculate, or take a word for a name: `-eq`, `-v`. */
const CALCULATING_TEST = /^-(?:eq|ne|lt|le|gt|ge|v|R)$/;
/**
 * A `printf` format whose words are all printed as they are. ksh calculates the others, and `*`.
 * A leading `0` is a flag, never the width: taken for either, it doubled the time with each word.
 */
const PLAIN_FORMAT = /^(?!-)(?:[^%]|%%|%[-+ #0]*(?:[1-9]\d*)?(?:\.\d*)?[sbcq])*$/;
/** An array, or an element of one, given a value: `x[1]=…`, and `['a']=…` inside `x=( … )`. */
const ELEMENT = /^(?!\[\[?$)[^=]*\[/;
/** What starts a calculation where the shell expands: `((`, `$((`, `$[`, `${x:…}`. */
const CALCULATION = /\(\(|\$\[|\$\{(?!#?\w+\}|[@*#?$!-]\})/;
/** `$x['…']`: zsh reads the subscript, blanks included. */
const SUBSCRIPT = /\$[#+=~^]*(?:[A-Za-z_]\w*|[0-9@*#?$!-])\[/;

/**
 * A text with what its quotes and backslashes hide left out: single quotes hide everything, double quotes all but `$`.
 * @param {string} text
 */
const expandedPart = text => text.replace(/\\[\s\S]|'[^']*(?:'|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)/g, (part, at) => {
  if (part[0] !== '"') return '_';
  return part.slice(1, -1).replace(/\\[\s\S]/g, '_').replace(/(^|[^$(])\(+/g, '$1_') + (text[at - 1] === '$' ? '_' : '');
});

/**
 * Whether a text, read as a calculation, can reach a `$(…)`: bash and ksh only run the one in a subscript, `a[$(x)]`.
 * `{print $(NF-1)}`, `$(x)` and `a[1] $(x)` hold none. A name can hold the bracket, `"$p"'$(x)]'`, or the `$`: `"a[$p(x)]"`.
 * @param {string} text - `marked`, see `readOne`, or what a command prints
 */
function runsInSubscript(text) {
  const marked = text.replace(/\[[\w ]*\]/g, '');
  const from = marked.search(/[\w\]]\[/);
  if (from >= 0 && marked.slice(from).search(RUNS_WHEN_READ) >= 0) return true;
  if (!marked.includes(ANY_TEXT)) return false;
  let name = false;
  let inside = false;
  // Whether something that runs was seen: the next bracket then closes what the name before it opened.
  let runs = false;
  for (const [sign] of marked.matchAll(/[[\]`]|\0\(?|\$\(|\$\{[ \t\n|(]/g)) {
    if (sign === '[') inside = true;
    else if (sign === ']') {
      if (runs && !inside) return true;
      inside = false;
    } else if (sign === ANY_TEXT) name = true;
    else {
      if (sign[0] === ANY_TEXT && inside) return true;
      runs ||= name || sign[0] === ANY_TEXT;
    }
  }
  return false;
}

/**
 * The commands in a word once its quotes are gone. Its own `$(…)` are left to the splitter, unless there is more.
 * One after the other, so that the caller can stop: a word can hold thousands.
 * @param {string} word
 * @param {boolean} everything - Also what stands between quotes inside its `$(…)`: a calculation reads what they print
 * @param {boolean} [calculated] - Whether the word itself is calculated, where no `name(` has another meaning than `$(`
 * @returns {Generator<string, void, undefined>}
 */
function* commandsHeldBy(word, everything, calculated = false) {
  if (!canHide(word) && !(calculated && word.includes('('))) return;
  const { read: { bare, unquoted }, marked } = readOne(word);
  if (marked.includes(`${ANY_TEXT}(`) && (calculated || runsInSubscript(marked))) {
    yield* commandsReadIn([marked.replaceAll(`${ANY_TEXT}(`, '$(').replaceAll(ANY_TEXT, '')], everything);
  }
  // What a name holds can have been written by `printf`, whose escapes the word still shows.
  const spelled = [unescaped(bare), unescaped(bare, false)].filter(text => text !== bare);
  yield* commandsReadIn(new Set([...(everything || bare.search(RUNS_WHEN_READ) >= 0 ? [unquoted, bare] : []), ...spelled]), everything);
}

/**
 * The commands that a second reading of these texts runs.
 * @param {Iterable<string>} texts - Without quotes
 * @param {boolean} everything - See `commandsHeldBy`
 * @returns {Generator<string, void, undefined>}
 */
function* commandsReadIn(texts, everything) {
  for (const text of texts) {
    const opening = new RegExp(RUNS_WHEN_READ);
    for (let found = opening.exec(text); found; found = opening.exec(text)) {
      const { 0: sign, index } = found;
      const from = index + (sign === '`' ? 1 : 2);
      const end = sign === '`' ? closingBacktick(text, from) : sign === '$(' ? closingParen(text, index + 1) : index + bracedLength(text.slice(index)) - 1;
      // The rest of the text, when it never ends.
      yield text.slice(from, end < 0 ? text.length : end);
      // What stands inside is read with it. A backquote that ends a pair opens nothing.
      if (!everything || sign === '`') opening.lastIndex = end < 0 ? text.length : end + 1;
    }
  }
}

/** An escape that `printf`, `echo` or `print` carries out, in one shell or another: `\x24`, `\044`, `\0044`, `\u0024`. */
const ESCAPE = /\\(?:x\{([0-9A-Fa-f]{1,8})\}|x([0-9A-Fa-f]{1,2})|[uU]([0-9A-Fa-f]{1,8})|(0?[0-7]{1,3})|([\s\S]))/g;
const NAMED_ESCAPES = new Map(Object.entries({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\' }));
/**
 * @param {string} text
 * @param {boolean} [four] - Whether a `0` stands before three more digits, as for `echo` and `%b`, or is one of three
 */
const unescaped = (text, four = true) => (text.includes('\\') ? text.replace(ESCAPE, (all, braced, hex, wide, octal, other) => {
  if (other !== undefined) return NAMED_ESCAPES.get(other) ?? all;
  if (octal !== undefined) return four || octal.length < 4 ? String.fromCharCode(parseInt(octal, 8) & 0xff) : String.fromCharCode(parseInt(octal.slice(0, 3), 8)) + octal[3];
  const code = parseInt(braced ?? hex ?? wide, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
}) : text);
/** An escape that stands for a character anyone could have typed. */
const spellsOut = text => text.includes('\\') && [...text.matchAll(ESCAPE)].some(found => found[5] === undefined && /^[ -~]/.test(unescaped(found[0])));

/** One conversion of a `printf` format: its place among the words, its width and precision, its letter. */
const CONVERSION = /%(?:%|(?:(\d{1,6})\$)?[-+ #0']*(\*|\d+)?(?:\.(\*|\d*))?[hlLjzt]*(?:\([^)%]*\))?([A-Za-z]))/g;
/**
 * What `printf` writes: the format, with the words in place of its conversions, again until no word is left.
 * @param {string} format
 * @param {string[]} words
 * @param {boolean} four - See `unescaped`
 */
function formatted(format, words, four) {
  let text = '';
  let at = 0;
  do {
    const before = at;
    let from = 0;
    for (const found of format.matchAll(CONVERSION)) {
      text += unescaped(format.slice(from, found.index), four);
      from = found.index + found[0].length;
      const [all, place, width, precision, letter] = found;
      if (all === '%%') { text += '%'; continue; }
      if (width === '*') at++;
      const most = precision === '*' ? Number(words[at++]) : precision === undefined ? Infinity : Number(precision);
      const word = (place ? words[Number(place) - 1] : words[at++]) ?? '';
      text += (letter === 'b' ? unescaped(word) : letter === 'c' ? word.slice(0, 1) : word).slice(0, Number.isNaN(most) ? undefined : most);
    }
    text += unescaped(format.slice(from), four);
    if (at === before) break;
  } while (at < words.length && text.length <= SCRIPT_TEXT);
  return text;
}

/** A pattern of file names that `-v` fits. */
const COULD_BE_V = /^(?:-?[*?]|-\[|\[[^\]]*-)/;
/** How `printf` and the `print` of ksh and zsh read their options: the value of `-v` is the name they set. */
const PRINTS = new Map([['printf', { values: 'v' }], ['print', { values: 'vfuCxX' }], ['echo', {}]]);

/**
 * What the `printf`, `print` and `echo` of a command write, in the ways the shells read its escapes, and the name that holds it
 * when none of it is shown: `printf -v y x` is `y=x`.
 * @param {string} segment
 * @returns {{name: string|null, texts: string[], words: string[], format: string|undefined}[]} `format`: as typed
 */
function printedBy(segment) {
  return commandsIn(wordsOfCommand(withoutRedirections(segment) ?? segment)).flatMap(([first, ...rest]) => {
    const command = nameOf(optionOf(first));
    const spec = PRINTS.get(command);
    if (!spec) return [];
    /** @type {string|null} */
    let name = null;
    /** @type {string|undefined} */
    let format;
    let at = 0;
    while (at < rest.length) {
      const word = optionOf(rest[at]);
      if (word === '--') { at++; break; }
      if (word === '' && canVanish(rest[at])) { at++; continue; }
      // `printf -? y x`, where a file is named `-v`.
      if (COULD_BE_V.test(word) && command !== 'echo' && /[*?[]/.test(rest[at].replace(/'[^']*'|"[^"]*"|\\[\s\S]/g, ''))) {
        name = plainOf(rest[at + 1] ?? '');
        at += 2;
        continue;
      }
      if (!/^-[A-Za-z]/.test(word) || (command === 'echo' && !/^-[neE]+$/.test(word))) break;
      const option = optionAt(rest, at, spec);
      // The letter in front of a value is the last one without which the flags end.
      const letter = word[1 + option.flags.length];
      if (option.value !== undefined && letter === 'v') name = plainOf(option.value);
      if (option.value !== undefined && letter === 'f') format = option.value;
      at = option.next;
    }
    const words = rest.slice(at).map(plainOf);
    const texts = [true, false].map(four => (command === 'printf' ? formatted(words[0] ?? '', words.slice(1), four) : unescaped(words.join(' '), four)));
    return [{ name, texts: [...new Set(texts)], words, format: command === 'printf' ? rest[at] : format }];
  });
}

/**
 * The names a command sets with `printf -v` or `print -v`, each as the assignment it is.
 * @param {string} segment
 * @returns {string[]}
 */
const storedBy = segment => printedBy(segment).flatMap(({ name, texts }) => (name !== null && /^[A-Za-z_]\w*(?:\[[^\]\s]*\])?$/.test(name) ? texts.map(text => `${name}=${asWord(text)}`) : []));

/** An assignment in a calculation: `y=1`, `y+=1`, `y++`. */
const COUNTED = /(?:^|[^=!<>]|<<|>>)=(?!=)|\+\+|--/;
/**
 * The name that a `$[y=1]` of bash and zsh sets.
 * @param {string} text
 * @returns {string|null}
 */
function countedIn(text) {
  let single = false;
  let double = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !single) i++;
    else if (ch === '\'' && !double) single = !single;
    else if (ch === '"' && !single) double = !double;
    else if (ch === '$' && text[i + 1] === '[' && !single) {
      const from = i + 2;
      // Up to the bracket that closes it, or to the end of the text when a quote could hide one.
      for (let depth = 1, end = from; ; end++) {
        if (text[end] === '[') depth++;
        else if (text[end] === ']') depth--;
        else if (text[end] === '\'' || text[end] === '"' || text[end] === '\\') end = text.length;
        if (depth && end < text.length) continue;
        const inside = text.slice(from, end);
        if (COUNTED.test(inside)) return /[A-Za-z_]\w*/.exec(inside)?.[0] ?? inside;
        i = end;
        break;
      }
    }
  }
  return null;
}

/**
 * The name a command sets without an assignment: `printf -v y x`, `printf %n y`, `echo $[y=1]`. An allow pattern for `printf` does not
 * show it, and in a session the name stays: `PATH` decides what the next line runs, and a calculation runs
 * the `$(…)` a name holds.
 * @param {string} segment
 * @returns {string|null}
 */
export function nameSetBy(segment) {
  for (const { name, words, format } of printedBy(segment)) {
    if (name !== null) return name;
    if (format === undefined || !format.includes('n')) continue;
    for (const text of new Set([plainOf(format), optionOf(format)])) {
      if ([...text.matchAll(CONVERSION)].some(found => found[4] === 'n')) return words[1] ?? '';
    }
  }
  return segment.includes('$[') ? countedIn(segment) : null;
}

/**
 * The texts that `printf` and `echo` write with escapes in place of plain characters, which hide what a shell then reads:
 * `printf '\x72\x6d x' | sh`. They are read as commands.
 * @param {string[]} segments
 * @returns {string[]}
 */
const spelledOut = segments => segments.flatMap(segment => (segment.includes('\\') ? printedBy(segment).flatMap(({ texts, words }) => (words.some(spellsOut) ? texts : [])) : []));

/**
 * The commands in the subscripts that a line holds as text, wherever the text goes. A name that the shell fills by itself can hand it
 * to a calculation that stands elsewhere, in a function or in the next line of a session: `echo 'a[$(x)]'; echo $[_]`.
 * @param {string[]} segments
 * @returns {string[]}
 */
const heldInSubscripts = segments => segments.flatMap(segment => {
  if (!canHide(segment)) return [];
  const words = splitWords(segment).map(word => word.text).filter(word => canHide(word) && runsInSubscript(readOne(word).marked));
  return [...words.flatMap(word => [...commandsHeldBy(word, false)]), ...commandsReadIn(new Set(printedBy(segment).flatMap(each => each.texts).filter(runsInSubscript)), false)];
});

/**
 * The words of a simple command that its shell reads again, as typed, and whether it calculates with names.
 * @param {string} segment
 * @returns {{words: string[], calculates: boolean, fills: boolean, reads: boolean}} `reads`: whether it holds anything that reads a text again
 */
function readAgainIn(segment) {
  const all = splitWords(segment).map(word => word.text);
  const words = wordsOfCommand(withoutRedirections(segment) ?? segment);
  const commands = commandsIn(words);
  const start = words.length - (commands.at(-1)?.length ?? 0);
  const expanded = expandedPart(segment);
  // `NAME=value` before the command, or for the one that `env` starts.
  const own = new Set(words.slice(0, start).filter(word => ASSIGNMENT.test(word)));
  let calculates = CALCULATION.test(expanded);
  let fills = FUNCTION_HEAD.test(segment.trim());
  let whole = calculates || SUBSCRIPT.test(expanded);
  /** @type {Map<string, string>} */
  const known = new Map();
  const unquoted = word => known.get(word) ?? known.set(word, readOne(word).read.unquoted).get(word) ?? '';
  for (let at = 1; at < all.length; at++) if (all[at] === '=~') own.add(all[at - 1]);
  for (const [first, ...rest] of commands) {
    const read = readOne(first).read;
    for (const name of new Set([nameOf(first), nameOf(read.unquoted), nameOf(read.bare)])) {
      const counts = CALCULATES.has(name)
        // The subscript in `z[y]=1` is a calculation with what `y` holds.
        || /^[A-Za-z_]\w*\[[^\]]*[A-Za-z_$`]/.test(read.unquoted)
        || (READS_AGAIN.has(name) && !FILLS.has(name) && rest.some(word => /^-[A-Za-z]*[inEF]/.test(unquoted(word))))
        || (['test', '[', '[['].includes(name) && rest.some(word => /^\$\w+$/.test(word) || CALCULATING_TEST.test(unquoted(word))))
        || (name === 'printf' && (!PLAIN_FORMAT.test(unquoted(rest[0] ?? '')) || /[$`]/.test(expandedPart(rest[0] ?? ''))));
      calculates ||= counts;
      whole ||= counts || READS_AGAIN.has(name) || ELEMENT.test(first);
      fills ||= FILLS.has(name);
      if (KEEPS.has(name)) for (const word of rest) if (runsInSubscript(readOne(word).marked)) own.add(word);
      // `bash -c 'script' args`: the script calculates with them.
      const script = SHELLS.has(name) ? shellScripts(name, rest) : null;
      if (script?.scripts.length) for (const word of rest.slice(script.after)) own.add(word);
    }
  }
  return { words: whole ? all : [...own], calculates, fills, reads: whole };
}

/**
 * The commands in the quoted text that the commands of a line read a second time.
 * @param {string[]} segments - The commands, as typed
 * @returns {Generator<string, void, undefined>}
 */
function* textReadAgain(segments) {
  const read = [...segments, ...segments.flatMap(storedBy)].map(segment => ({ segment, ...readAgainIn(segment) }));
  // A name that the line fills from elsewhere, and a word that a function is called with, can hold any text of the line.
  const anywhere = read.some(each => each.calculates) && read.some(each => each.fills || SUBSTITUTION.test(expandedPart(each.segment)));
  // The shell fills `_` with the last word of any command: a subscript that stands elsewhere on the line is read as well.
  const reads = read.some(each => each.reads);
  for (const { segment, words, calculates } of read) {
    for (const word of anywhere ? splitWords(segment).map(each => each.text) : words) yield* commandsHeldBy(word, anywhere || calculates, calculates);
    if (reads && !anywhere && canHide(segment)) {
      for (const { text } of splitWords(segment)) if (canHide(text) && runsInSubscript(readOne(text).marked)) yield* commandsHeldBy(text, false);
    }
    if (anywhere) for (const { texts } of printedBy(segment)) yield* commandsReadIn(texts, true);
  }
}

/** How many commands that launchers start are followed in one simple command. */
const LAUNCHED_LIMIT = 64;

/**
 * Where commands start in the words of a simple command, each from its name on: the command itself, and those its
 * launchers start. `find . -exec env A=1 touch {} +` holds `find …`, `env …` and `touch …`.
 * @param {string[]} words
 * @returns {string[][] & {overflow: boolean}}
 */
export function commandsIn(words) {
  let at = 0;
  // `case x in a) touch f;; b) rm f;; esac`: a command starts after the pattern, in the same word or the next one.
  if (words[0] === 'case') at = Math.max(words.indexOf('in', 2), 0) + 1;
  const pattern = words.findIndex((word, index) => index >= at && word.includes(')'));
  // In a reading without its brackets, the pattern cannot be told from a command: another reading has them.
  if (at > 0 && pattern < 0) return Object.assign([], { overflow: false });
  if (pattern >= 0 && (at > 0 || pattern === 0) && /^[^(]*\)/.test(words[pattern])) {
    words = [words[pattern].replace(/^[^)]*\)/, ''), ...words.slice(pattern + 1)];
    at = 0;
  }
  while (at < words.length && (ASSIGNMENT.test(words[at]) || BEFORE_A_COMMAND.has(words[at]) || !words[at])) at++;
  if (at >= words.length) return Object.assign([], { overflow: false });
  const launched = launchedWords(words);
  const starts = [at];
  for (let i = at + 1; i < words.length && starts.length <= LAUNCHED_LIMIT; i++) if (launched[i]) starts.push(i);
  return Object.assign(starts.map(start => words.slice(start)), { overflow: launched.overflow || starts.length > LAUNCHED_LIMIT });
}

/**
 * Every command the texts hold, each as its words without their quotes and without its redirections.
 * @param {string[]} texts
 * @returns {{commands: string[][], overflow: boolean}}
 */
function commandsOfTexts(texts) {
  const commands = [];
  const seen = new Set();
  let overflow = false;
  for (const text of texts) {
    const line = withoutRedirections(text) ?? text;
    if (seen.has(line)) continue;
    seen.add(line);
    const words = wordsOfCommand(line).map(word => (/['"\\]/.test(word) ? readOne(word).read.unquoted : word));
    const found = commandsIn(words);
    overflow ||= found.overflow;
    commands.push(...found);
    // `GIT_PAGER='rm x' git log` sets a variable that git runs, as `export GIT_PAGER='rm x'` does.
    const set = words.findIndex(word => !ASSIGNMENT.test(word) && !BEFORE_A_COMMAND.has(word) && word !== '');
    const assigned = (set < 0 ? words : words.slice(0, set)).filter(word => ASSIGNMENT.test(word));
    if (assigned.length) commands.push(['export', ...assigned]);
  }
  return { commands, overflow };
}

const RUNS_HISTORY = 'the history of the shell (fc, set -H), which runs the text of an earlier line again';
/** A line without one of these words does not reach the history. */
const MAY_REPLAY = /(?:^|[\s/;&|({])(?:fc|hist|set|shopt|\w*sh)(?=\s|$)|SHELLOPTS/;
/**
 * Whether a command runs an earlier line again, or makes bash replace `!$` with its text, which then loses its quotes:
 * `fc -s`, `set -H`, `bash -o histexpand`. Listing the history (`fc -l`), or naming its file to zsh (`fc -R f`), runs nothing.
 * @param {string[]} words - Without quotes
 */
function replaysHistory([first, ...rest]) {
  const name = nameOf(first);
  // `hist` is the `fc` of ksh, and a name that a calculation can hold: `((hist))`.
  if (name === 'fc' || name === 'hist') {
    const end = rest.findIndex(word => !/^-./.test(word) || word === '--');
    const letters = (end < 0 ? rest : rest.slice(0, end)).join('').replace(/[-\d]/g, '');
    return /[se]/.test(letters) || (name === 'fc' && !/[^nr]/.test(letters));
  }
  const option = name === 'shopt' ? rest.some(word => /^-\w*s/.test(word)) : name === 'set' || SHELLS.has(name);
  if (!option) return false;
  for (let at = 0; at < rest.length && /^[-+]./.test(rest[at]) && rest[at] !== '--'; at++) {
    if (name !== 'shopt' && /^-[A-Za-z]*H/.test(rest[at])) return true;
    if (name !== 'shopt' && !/^[-+][A-Za-z]*[oO]$|^--(?:rcfile|init-file)$/.test(rest[at])) continue;
    if (/^-/.test(rest[at]) && rest.slice(at + 1).includes('histexpand')) return true;
    at += name === 'shopt' ? 0 : 1;
  }
  return false;
}

/**
 * What the patterns naming a command to refuse, or to ask about, are tested on:
 * the line as typed, each command in it as the shell reads it, and the
 * word-by-word reading when the line may be misread.
 *
 * @param {string} command
 * @param {number} [depth] - How many scripts (`sh -c`, `eval`) the line is already inside
 * @param {{read: Set<string>, size: number, around: Parameters|null}} [state] - The scripts already read, each once, and
 *   what the line around this one sets
 * @returns {{finds: (pattern: RegExp) => boolean, commands: () => {commands: string[][], overflow: boolean}, unreadable: string|null,
 *   guessed: string|null, overflow: boolean, writes: string[]}}
 *   `finds`: whether a pattern, without the `g` or `y` flag, matches one of the
 *   readings; `commands`: the commands the line starts, as words, for a check that looks at names and options;
 *   `writes`: the targets of the redirections that open a file, in the line and in the
 *   scripts inside it, as typed; the others as in `readSegments`
 */
export function commandReadings(command, depth = 0, state = { read: new Set(), size: 0, around: null }) {
  const { around } = state;
  const { segments, substitutions, writes, problem, tooDeep } = splitShellCommand(command);
  // `printf -v c 'rm x'; $c` is `c='rm x'; $c`.
  const typed = [...segments, ...substitutions];
  typed.push(...typed.flatMap(storedBy), ...underTheirFile(typed));
  const main = readSegments(typed, around);
  const misleading = MAY_MISLEAD.some(re => re.test(command))
    || (SUBSTITUTION.test(command) && HIDES_THE_END.test(command))
    || Boolean(problem?.startsWith('an unterminated'));
  const other = misleading ? wordByWord(command, around) : { texts: [], anchored: [], overflow: false, unreadable: null };
  // A script handed to `sh -c` or `eval` is a line of its own, read the same way.
  const scripts = scriptsOf([...typed, ...main.valued, ...other.texts]);
  // What is left of a script without its quotes tells its commands, not where a redirection in it writes.
  const left = new Set([...(misleading ? scriptsLeftIn(other.texts) : []), ...spelledOut(typed), ...heldInSubscripts(typed)]);
  for (const script of scripts) left.delete(script);
  let unreadScripts = scripts.overflow || (depth >= SCRIPT_DEPTH && scripts.length > 0);
  /** @type {ReturnType<typeof commandReadings>[]} */
  const inner = [];
  for (const script of depth < SCRIPT_DEPTH ? new Set([...scripts, ...left]) : []) {
    // `eval eval eval … x` holds a script for each word, and each of them the ones after it.
    if (!script.trim() || state.read.has(script)) continue;
    if (state.read.size >= SCRIPT_COUNT || (state.size > 0 && state.size + script.length > SCRIPT_TEXT)) { unreadScripts = true; break; }
    state.read.add(script);
    state.size += script.length;
    const reading = commandReadings(script, depth + 1, Object.assign(state, { around: main.parameters }));
    inner.push(left.has(script) ? { ...reading, writes: [], unreadable: null, guessed: null } : reading);
  }
  // A script reads that `$` a second time: `eval r$""@m x` runs `r$@m x` in dash and zsh, which is `rm x`.
  const kept = new Set(scripts.length > 0 ? KEPT_DOLLARS.map(dollar => command.replace(dollar, '\\$')) : []);
  kept.delete(command);
  for (const line of kept) {
    if (state.read.has(line)) continue;
    state.read.add(line);
    inner.push(commandReadings(line, depth, Object.assign(state, { around })));
  }
  const texts = [...new Set([command, ...main.texts, ...other.texts])];
  const anchored = [...new Set([...main.anchored, ...other.anchored])];
  const replays = [...main.texts, ...other.texts].some(text => MAY_REPLAY.test(text))
    && (main.texts.some(text => text.includes('SHELLOPTS=') && text.includes('histexpand')) || commandsOfTexts([...main.texts, ...other.texts]).commands.some(replaysHistory));
  // The approval asks about a line that was not read to its end.
  const overflow = tooDeep || main.overflow || other.overflow || unreadScripts || replays || inner.some(each => each.overflow);
  return {
    finds: pattern => texts.some(text => pattern.test(text)) || anchored.some(text => pattern.exec(text)?.index === 0) || inner.some(each => each.finds(pattern)),
    commands: () => {
      const own = commandsOfTexts([...main.texts, ...other.texts]);
      const deeper = inner.map(each => each.commands());
      return { commands: [...own.commands, ...deeper.flatMap(each => each.commands)], overflow: own.overflow || deeper.some(each => each.overflow) };
    },
    unreadable: main.unreadable ?? other.unreadable ?? (replays ? RUNS_HISTORY : null) ?? inner.find(each => each.unreadable)?.unreadable ?? (tooDeep ? TOO_DEEP : overflow ? TOO_MUCH : null),
    guessed: main.guessed ?? inner.find(each => each.guessed)?.guessed ?? null,
    overflow,
    writes: [...writes, ...inner.flatMap(each => each.writes)]
  };
}

/**
 * Why the name of the command in a segment cannot be trusted as typed, or null.
 * An allow pattern is tested on the text as typed, so a name that is written with
 * a quote, a backslash, a name or a glob (`ls""x`, `\ls`, `/bin/r?`) is not
 * the name the pattern was matched against.
 *
 * @param {string} segment
 * @returns {string|null}
 */
export function commandWordProblem(segment) {
  const words = segment.split(/[ \t]+/);
  let index = 0;
  // `NAME=value` before the command, and a redirection, are not the command.
  while (index < words.length && ASSIGNMENT_OR_REDIRECTION.test(words[index])) index++;
  const word = words[index] ?? '';
  if (word === '[' || word === '[[') return null;
  if (/['"\\$*?[{`]/.test(word)) {
    return 'the name of the command is written with a quote, a backslash, a variable or a glob, so it is not the name the pattern was matched against';
  }
  return null;
}

