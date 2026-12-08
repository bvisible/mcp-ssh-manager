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
 *     (GHSA-m78v-cj8x-vppq).
 *
 * Each of those sets `problem` and the reading goes on as before, so a caller
 * that only wants the segments (readonly mode) still gets them.
 */

const CONTROL_OPERATORS = /^(;;|;&|&&|\|\||\|&)/;
const HARMLESS_WRITE_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);
const CUT_IN_TWO = 'a backslash that ends a line inside a word or an operator, which the shell removes before reading';
const TOO_DEEP = 'substitutions or ${…} nested deeper than they are read';
const TOO_MUCH = 'more text to read than the checks go through';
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
 * @property {string[]} segments - Each simple command, trimmed, in order
 * @property {string[]} substitutions - The command text inside every `$(…)`,
 *   backtick pair or process substitution, split the same way, nested ones included
 * @property {string[]} writes - Targets of redirections that open a file for
 *   writing; /dev/null, /dev/stdout, /dev/stderr and descriptor copies (`2>&1`)
 *   are not listed
 * @property {string|null} problem - Why the line could not be read, if it could not
 * @property {boolean} tooDeep - Whether substitutions nest deeper than they are read
 */

/**
 * @param {string} command
 * @param {number} [depth] - How many substitutions the text is already in
 * @returns {ShellSegments}
 */
export function splitShellCommand(command, depth = 0) {
  /** @type {ShellSegments} */
  const result = { segments: [], substitutions: [], writes: [], problem: null, tooDeep: false };
  const text = String(command);
  let current = '';
  // True where a word could start: the start of the line, after unescaped blanks
  // and after ; & | or a newline. A `#` there is a comment; anywhere else it is
  // part of a word (`a#b`, `$#`, `16#ff`).
  let wordStart = true;

  const endSegment = () => {
    if (current.trim()) result.segments.push(current.trim());
    current = '';
  };
  /** @param {string} body */
  const addSubstitution = body => {
    if (depth >= NESTING_LIMIT) {
      result.tooDeep = true;
      result.problem ||= TOO_DEEP;
      return;
    }
    const inner = splitShellCommand(body, depth + 1);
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
      let j = i + (ch === '>' ? 1 : 2);
      if (ch !== '<' && (text[j] === '>' || text[j] === '|')) j++;
      let copiesDescriptor = false;
      if (text[j] === '&') { copiesDescriptor = true; j++; }
      while (text[j] === ' ' || text[j] === '\t') j++;
      let k = j;
      while (k < text.length && !/[\s;&|<>()]/.test(text[k])) k++;
      const target = text.slice(j, k);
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

const BRACE_GROUP = /^(?:\{[^{}\s,]*(?:,[^{}\s,]*)+\}|\{(?:[^{}\s,.]|\.(?!\.))*\.\.[^{}\s,]*\})/;
/** A word before the command: `NAME=value`, or a redirection. */
const ASSIGNMENT_OR_REDIRECTION = /^(?:[A-Za-z_][A-Za-z0-9_]*=|\d*[<>]|&>)/;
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
 * @returns {{read: Reading, opened: Reading, grouped: boolean, unreadable: string|null, guessed: string|null, braces: boolean}}
 *   `read`: the readings of the word (see Reading);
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
  };
  /** @param {string} s */
  const expansion = s => {
    const blank = s === '$IFS' || s === '${IFS}';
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
    if (name.replace(/^#/, '') === '_') unreadable ||= 'the parameter $_, which holds the last argument of the command before it';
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
  return { read, opened, grouped, unreadable, guessed, braces };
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
/** What a word that starts another command follows: `find -exec "rm"`, `xargs "rm"`, `env "rm"`. */
const LAUNCHERS = new Set(['-exec', '-execdir', '-ok', '-okdir', 'xargs', 'env', 'nice', 'nohup', 'time', 'timeout',
  'exec', 'command', 'builtin', 'setsid', 'stdbuf', 'ionice', 'watch', 'parallel', 'flock', 'doas', 'sudo']);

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
    /** A command, and the same with the directory of its name left out. */
    command: text => {
      add(text);
      add(withoutDirectory(text) ?? '');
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
    anchored.command(part);
    anchored.command(part.replace(WRAPPERS, ''));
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
 * A word too long for its brace expansion to be carried out: nobody writes one,
 * so a line that holds it is not read to the end.
 * @param {string} word
 * @param {{braces: boolean}} reading
 */
const tooLongToExpand = (word, reading) => reading.braces && word.length > BRACED_COMMAND;

/**
 * Every reading of each command, for patterns that name a command to refuse:
 * the text as typed first, then what the shell makes of it (see above).
 *
 * @param {string[]} segments - What `splitShellCommand` returned
 * @returns {{texts: string[], anchored: string[], unreadable: string|null, guessed: string|null, overflow: boolean}}
 *   `anchored`: see `addAnchored`;
 *   `unreadable`: something no reading follows (`$_`), to refuse in every mode;
 *   `guessed`: something read by guesses (`${x:-word}`, `{a,b}`), which a mode
 *   that holds the line to an allowlist refuses;
 *   `overflow`: whether part of the line was left unread
 */
export function readSegments(segments) {
  const found = collection();
  const anchored = collection();
  let overflow = false;
  /** @type {string|null} */
  let unreadable = null;
  /** @type {string|null} */
  let guessed = null;
  for (const segment of segments.flatMap(each => [each, withoutRedirections(each) ?? ''])) {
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
    const kept = words.map((word, index) => {
      const before = words[index - 1]?.text ?? '';
      // What a redirection names is read without its quotes: `> "/etc/passwd"` writes it.
      const keep = commandSeen && !LAUNCHERS.has(before) && !OPERATOR_ALONE.test(before) && QUOTED_STRING.test(word.text);
      if (!ASSIGNMENT_OR_REDIRECTION.test(word.text) && !BEFORE_A_COMMAND.has(word.text) && readings[index].read.bare.trim()) {
        commandSeen = true;
      }
      if (readings[index].grouped) commandSeen = false;
      return keep;
    });
    const joins = new Set();
    const unkept = new Set();
    for (const side of /** @type {const} */ (['read', 'opened'])) {
      for (const kind of READINGS) {
        joins.add(words.map((word, index) => (kept[index] ? word.text : readings[index][side][kind]) + word.gap).join(''));
        if (kept.includes(true)) unkept.add(words.map((word, index) => readings[index][side][kind] + word.gap).join(''));
      }
    }
    for (const join of joins) {
      for (const variant of braceForms(join)) found.command(variant.trim());
    }
    for (const join of unkept) {
      for (const variant of braceForms(join)) addAnchored(anchored, variant.trim());
    }
  }
  return {
    texts: [...found.texts],
    anchored: [...anchored.texts],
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
    if (!before || LAUNCHERS.has(before) || BEFORE_A_COMMAND.has(before) || ASSIGNMENT_OR_REDIRECTION.test(before)) return quoted;
    return `${held.push(quoted) - 1}`;
  });
  return { text, restore: join => (held.length ? join.replace(HELD, (found, n) => held[n] ?? found) : join), holds: held.length > 0 };
}

/**
 * The command with each word read on its own, then each command in it.
 * @param {string} command
 * @returns {{texts: string[], anchored: string[], overflow: boolean, unreadable: string|null}}
 */
function wordByWord(command) {
  // Lines joined as the shell joins them. A comment keeps its backslash to itself, so
  // the comments are also taken out first; they can hold the `)` that seems to end a
  // substitution, so they are taken out afterwards too, as are `case … esac`, whose
  // patterns end in one. And as the inside of backquotes reads, one backslash gone
  // before `$`, a backquote and a backslash.
  const uncommented = [command.replace(COMMENT, ''), command.replace(COMMENT_OR_STRING, (_, string) => string ?? '')];
  let bases = [...new Set([command, ...uncommented].map(text => text.replace(CONTINUATION, '').replace(DESCRIPTOR_COPY, ' ')))];
  bases = [...new Set([...bases, ...bases.map(text => text.replace(/\\([$`\\])/g, '$1'))])];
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
  return {
    texts: [...found.texts],
    anchored: [...anchored.texts],
    overflow: unexpanded || lines.full() || found.full() || anchored.full(),
    unreadable
  };
}

/**
 * What the patterns naming a command to refuse, or to ask about, are tested on:
 * the line as typed, each command in it as the shell reads it, and the
 * word-by-word reading when the line may be misread.
 *
 * @param {string} command
 * @returns {{finds: (pattern: RegExp) => boolean, unreadable: string|null, guessed: string|null, overflow: boolean}}
 *   `finds`: whether a pattern, without the `g` or `y` flag, matches one of the
 *   readings; the others as in `readSegments`
 */
export function commandReadings(command) {
  const { segments, substitutions, problem, tooDeep } = splitShellCommand(command);
  const main = readSegments([...segments, ...substitutions]);
  const misleading = MAY_MISLEAD.some(re => re.test(command))
    || (SUBSTITUTION.test(command) && HIDES_THE_END.test(command))
    || Boolean(problem?.startsWith('an unterminated'));
  const other = misleading ? wordByWord(command) : { texts: [], anchored: [], overflow: false, unreadable: null };
  const texts = [...new Set([command, ...main.texts, ...other.texts])];
  const anchored = [...new Set([...main.anchored, ...other.anchored])];
  const overflow = tooDeep || main.overflow || other.overflow;
  return {
    finds: pattern => texts.some(text => pattern.test(text)) || anchored.some(text => pattern.exec(text)?.index === 0),
    unreadable: main.unreadable ?? other.unreadable ?? (tooDeep ? TOO_DEEP : overflow ? TOO_MUCH : null),
    guessed: main.guessed,
    overflow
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

