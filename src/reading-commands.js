/**
 * What approval `except-reads` lets run without asking: the lines whose every command is known to read.
 *
 * `readonly-commands.js` names the commands that write, and what it does not know passes. This is the other way
 * round: it names what reads, option by option, and what it does not know asks (discussion #262). So a program, an
 * option or a spelling that is missing here costs one question, and never a change nobody saw.
 *
 * Two rules keep it that way:
 *   - A program is in `RULES` with the options it may be given. `ANY` is only for one that writes no file, starts no
 *     other program and changes nothing, whatever its options.
 *   - A line is read by a grammar small enough that sh, bash, zsh, ksh and fish agree on it. Anything else is not read.
 *
 * Reading is not harmless in every sense: `cat` shows a private key as well as a log. The account decides that.
 */
import path from 'node:path';
import { commandReadings, splitShellCommand } from './shell-segments.js';
import { readApartByPowerShell } from './powershell-reading.js';

/**
 * A word of a command, as the shell hands it to the program.
 * @typedef {Object} Word
 * @property {string} text - Without its quotes
 * @property {boolean} known - Whether this is exactly the word: no variable and no glob in it
 * @property {boolean} operand - Whether it can be no option, and is not several words split at blanks
 */

/**
 * How a program may be called. Letters and names that are not listed are refused, and so is a long option cut short.
 * @typedef {Object} Options
 * @property {string} [flags] - The letters of the short options that take no value
 * @property {string} [values] - The letters of those that take one: the rest of the word, or the next word
 * @property {string} [long] - The names of the long options that take none, or one behind `=`
 * @property {string} [longValues] - The names of those that also take the next word
 * @property {string} [words] - Words accepted as they are: `-version`, `-br`
 * @property {boolean} [number] - Whether `-20` is accepted
 * @property {number} [max] - How many other words there can be
 * @property {RegExp} [operands] - What each of the other words looks like
 * @property {string} [needs] - One of these options has to be there
 * @property {boolean} [ordered] - Whether an option may only stand before the other words, where some systems stop
 *   reading them: `uniq a -c` writes a file named `-c` on macOS
 * @property {boolean} [bare] - With `verbs`: whether the program may be called without one
 * @property {Record<string, Rule>} [verbs] - What it may be asked to do, by the first word that is no option
 */

/** @typedef {'any'|Options|((words: Word[], depth: number) => boolean)} Rule */

const ANY = 'any';
/** Scripts and containers that are followed into one another. */
const DEPTH = 3;
/** The longest line that is read. A longer one is for a human to look at. */
const LONGEST = 8192;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;

/** @param {string} [text] */
const setOf = text => new Set((text ?? '').split(/\s+/).filter(Boolean));

/**
 * The words of a command that are no option, or null when it holds an option that is not listed.
 * @param {Word[]} words - What follows the name
 * @param {Options} options
 * @param {boolean} [first] - Stop at the first word that is no option, and return it with all that follows
 * @param {Set<string>} [given] - Filled with the options it holds: `-l`, `--list`
 * @returns {Word[]|null}
 */
function operandsOf(words, options, first = false, given = new Set()) {
  const { flags = '', values = '', number = false } = options;
  const long = setOf(options.long);
  const longValues = setOf(options.longValues);
  const exact = setOf(options.words);
  /** @type {Word[]} */
  const operands = [];
  /** A value the program would take for an option is one this reader would have skipped. @param {Word|undefined} word */
  const isValue = word => word !== undefined && word.operand && (!word.text.startsWith('-') || /^-\d+$/.test(word.text));
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!word.operand) return null;
    const { text, known } = word;
    if (options.ordered && operands.length && text.startsWith('-') && text !== '-') return null;
    if (text === '--') return first ? words.slice(i + 1) : [...operands, ...words.slice(i + 1)];
    if (!text.startsWith('-') || text === '-') {
      if (first) return words.slice(i);
      operands.push(word);
      continue;
    }
    if (!known) return null;
    if (exact.has(text) || (number && /^-\d+$/.test(text))) { given.add(text); continue; }
    if (text.startsWith('--')) {
      const [name] = text.slice(2).split('=', 1);
      given.add(`--${name}`);
      if (longValues.has(name)) {
        if (!text.includes('=') && !isValue(words[++i])) return null;
      } else if (!long.has(name)) {
        return null;
      }
      continue;
    }
    for (let at = 1; at < text.length; at++) {
      given.add(`-${text[at]}`);
      if (flags.includes(text[at])) continue;
      if (!values.includes(text[at])) return null;
      if (at === text.length - 1 && !isValue(words[++i])) return null;
      break;
    }
  }
  return operands;
}

/**
 * Whether a program called this way only reads.
 * @param {Rule} rule
 * @param {Word[]} words - What follows the name
 * @param {number} depth
 * @returns {boolean}
 */
function follows(rule, words, depth) {
  if (rule === ANY) return true;
  if (typeof rule === 'function') return rule(words, depth);
  if (rule.verbs) {
    const rest = operandsOf(words, rule, true);
    if (!rest) return false;
    if (!rest.length) return rule.bare === true;
    const [verb, ...after] = rest;
    return verb.known && Object.hasOwn(rule.verbs, verb.text) && follows(rule.verbs[verb.text], after, depth);
  }
  /** @type {Set<string>} */
  const given = new Set();
  const operands = operandsOf(words, rule, false, given);
  if (!operands) return false;
  // `a*` is as many words as there are names that match.
  if (rule.max !== undefined && (operands.length > rule.max || operands.some(word => !word.known))) return false;
  if (rule.operands && !operands.every(word => word.known && /** @type {RegExp} */ (rule.operands).test(word.text))) return false;
  return !rule.needs || [...setOf(rule.needs)].some(option => given.has(option));
}

/** The same rule for each of these words. @param {string} names @param {Rule} rule @returns {Record<string, Rule>} */
const each = (names, rule) => Object.fromEntries([...setOf(names)].map(name => [name, rule]));

/** Only these words, one after the other: `node --version`. @param {...string} calls @returns {Rule} */
const only = (...calls) => words => words.every(word => word.known) && calls.includes(words.map(word => word.text).join(' '));

/**
 * A command started by another one.
 * @param {Word[]} words - From its name on
 * @param {number} depth
 */
const startsRead = (words, depth) => words.length > 0 && depth < DEPTH && readsOnly(words, depth + 1);

/**
 * The same, when words nobody can see are added to it: file names from `find` or `xargs`.
 * Only a program that reads whatever it is given can take them.
 * @param {Word[]} words
 */
function readsWhateverFollows(words) {
  const name = nameOf(words[0]);
  return name !== null && RULES.get(name) === ANY;
}

// ── Programs whose arguments are a language of their own ───────────────────────────

const FIND_TESTS = setOf(`-name -iname -path -ipath -wholename -iwholename -regex -iregex -regextype -type -xtype -size -mtime -mmin -atime -amin -ctime -cmin -newer -anewer -cnewer
  -newermt -maxdepth -mindepth -user -group -uid -gid -perm -links -inum -samefile -fstype -used -printf -lname -ilname`);
const FIND_WORDS = setOf('-print -print0 -ls -prune -quit -empty -not -a -and -o -or -xdev -mount -depth -daystart -follow -noleaf -readable -writable -executable -nouser -nogroup -true -false -L -H -P -E -x');

/** @type {Rule} */
const find = words => {
  for (let i = 0; i < words.length; i++) {
    const { text, known, operand } = words[i];
    if (!operand) return false;
    if (!text.startsWith('-')) continue;
    if (!known) return false;
    if (FIND_WORDS.has(text)) continue;
    if (FIND_TESTS.has(text)) {
      if (!words[++i]?.operand) return false;
      continue;
    }
    // `-execdir` looks its program up from the folder it is in.
    if (text !== '-exec') return false;
    // BusyBox ends it at any `+`, the others at the one behind `{}`.
    const end = words.findIndex((word, at) => at > i && (word.text === ';' || word.text === '+'));
    if (end < 0 || (words[end].text === '+' && words[end - 1].text !== '{}')) return false;
    const inner = words.slice(i + 1, end);
    if (!inner.length || !readsWhateverFollows(inner)) return false;
    i = end;
  }
  return true;
};

/**
 * `xargs` hands over what it reads. With `-I ls ls x`, what it reads also takes the place of `ls`: only `{}` stands for a name.
 * @type {Rule}
 */
const xargs = words => {
  const at = words.findIndex(word => word.text === '-I');
  const rest = at >= 0 && words[at + 1]?.text === '{}' ? [...words.slice(0, at), ...words.slice(at + 2)] : words;
  const inner = operandsOf(rest, { flags: '0rt', values: 'nLPds', words: '-I{}', long: 'null no-run-if-empty', longValues: 'max-args max-procs delimiter' }, true);
  return Boolean(inner?.length) && readsWhateverFollows(/** @type {Word[]} */ (inner));
};

/**
 * An awk program that starts nothing and writes nothing. `>` compares until something is printed, and writes a file after it.
 * @param {string} program
 */
function awkReads(program) {
  const text = program.replaceAll('||', ' ');
  if (/[|@]|\\\r?\n|system|getline/.test(text)) return false;
  const print = text.indexOf('print');
  return print < 0 || !text.includes('>', print);
}
/** @type {Rule} */
const awk = words => {
  const operands = operandsOf(words, { values: 'Fv' });
  return Boolean(operands?.length && operands[0].known && awkReads(operands[0].text));
};

// Inside `[…]` a `/` ends nothing to some, so one that holds a `/`, a backslash or a `]` of its own is not read.
const SED_TEXT = '(?:[^/\\\\\\n[]|\\\\[^\\n]|\\[(?!\\^?\\])(?:\\[:[a-z]+:\\]|[^/\\\\\\n\\][])+\\])*';
const SED_PLACE = `(?:\\d+|\\$|/${SED_TEXT}/)`;
const SED_COMMAND = `(?:${SED_PLACE}(?:,${SED_PLACE})?!?)?(?:[pdq=]|s/${SED_TEXT}/${SED_TEXT}/[gpiI0-9]*)`;
/** Prints, deletes, quits and replaces. `w`, `r`, `e` and every other command of sed is left out. */
const SED_READS = new RegExp(`^${SED_COMMAND}(?:; ?${SED_COMMAND})*$`);
/** macOS stops reading options at the first word that is none: `sed 'w out' -e p` writes `out` there. @type {Rule} */
const sed = words => {
  /** @type {Word[]} */
  const scripts = [];
  /** @type {Word[]} */
  const rest = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i].text.startsWith('-') && rest.some(({ text }) => !text.startsWith('-') || text === '-' || text === '--')) return false;
    if (words[i].known && /^-[nEr]*e$/.test(words[i].text)) {
      if (!words[++i]) return false;
      scripts.push(words[i]);
    } else {
      rest.push(words[i]);
    }
  }
  const operands = operandsOf(rest, { flags: 'nEr', long: 'quiet silent regexp-extended' });
  if (!operands) return false;
  if (!scripts.length) scripts.push(...operands.splice(0, 1));
  return scripts.length > 0 && scripts.every(({ text, known }) => known && SED_READS.test(text));
};

/** `sh -c 'df -h; free'`: the script is a line of its own. @type {Rule} */
const shell = (words, depth) => words.length === 2 && words.every(word => word.known) && /^-l?c$/.test(words[0].text)
  && depth < DEPTH && lineReads(words[1].text, depth + 1);

/** Operands are compared as text or numbers. ksh and zsh compute what `-eq` is given, and `-v` looks inside `[…]`. @type {Rule} */
const test = words => words.every(({ text, known }) => known && /^[\w./:=!@%+, -]*$/.test(text) && !/^-[vR]$/.test(text));
/** @type {Rule} */
const bracket = (words, depth) => words.length > 0 && words[words.length - 1].text === ']' && follows(test, words.slice(0, -1), depth);

/**
 * `%n` sets a variable, and so does `-v`. ksh computes the word of a number, and looks inside `[…]` for it.
 * @type {Rule}
 */
const printf = ([format, ...rest]) => {
  if (!format?.known || format.text.startsWith('-')) return false;
  const conversions = format.text.match(/%[-+ #0]*\d*(?:\.\d+)?[A-Za-z%]?/g) ?? [];
  if (!conversions.every(each => /[sbcqdiouxXeEfFgG%]$/.test(each) && each !== '%')) return false;
  return conversions.every(each => /[sbcq%]$/.test(each)) || rest.every(({ text, known }) => known && /^[\w./:+, -]*$/.test(text));
};

/** `command rm -v x` removes: the option is that of `rm`. @type {Rule} */
const command = ([option, ...names]) => option?.known === true && /^-[vV]$/.test(option.text) && names.length > 0
  && names.every(({ text, operand }) => operand && !text.startsWith('-'));

/** What a number behind `-d` sets on older systems is the kernel's daylight saving time. @type {Rule} */
const date = (words, depth) => !words.some(({ text }, at) => /^-[A-Za-z]*d\d+$/.test(text) || (/^\d+$/.test(text) && /^-[A-Za-z]*d$/.test(words[at - 1]?.text ?? '')))
  // `-I` takes a value only when it is written with it: `date -uI 0101…` sets the clock.
  && follows({ flags: 'uR', values: 'dr', long: 'utc iso-8601 rfc-3339 rfc-email universal', longValues: 'date reference', words: '-I -Idate -Ihours -Iminutes -Iseconds -Ins', operands: /^\+/ }, words, depth);

/** The value of `-P` is the next word, and what is written behind the letter is more options: `-Po x f` writes `f`. @type {Rule} */
const tree = (words, depth) => !words.some(({ text }) => /^-[A-Za-z]*(?:[IP].|L(?!\d*$))/.test(text))
  && follows({ flags: 'adfhpsugDCJXnitr', values: 'LIP', long: 'du si dirsfirst noreport prune' }, words, depth);

/** `-lgc=` and `-dm` set clocks and drivers: only `-l 5` and `-d TEMPERATURE` are read. @type {Rule} */
const nvidia = (words, depth) => words.every(({ text }) => !/^-[A-Za-z]/.test(text) || /^-(?:L|q|d|l\d*)$/.test(text)) && !words.some(({ text }, at) => words[at - 1]?.text === '-d' && !/^[A-Z_,]+$/.test(text))
  && follows({ flags: 'Lq', values: 'ld', long: 'query-gpu query-compute-apps format query list-gpus', max: 0 }, words, depth);

/** `tar tzf a.tgz` lists. `host:a.tgz` is reached through another program. @type {Rule} */
const tar = words => {
  const [letters, ...rest] = words;
  return letters?.known === true && /^-?[tvzjJ]*t[vzjJ]*f$/.test(letters.text) && rest.length > 0 && rest.every(word => word.operand && !/^-|:/.test(word.text));
};

/** `ifconfig -a down` acts on all of them. @type {Rule} */
const ifconfig = words => words.length === 0 || (words.length === 1 && words[0].known && /^(?:-[asl]|[a-z][\w.:@-]*)$/.test(words[0].text));

/** @type {Rule} */
const lsof = words => words.every(({ text, known, operand }) => operand
  && (!/^[-+]/.test(text) || (known && (/^-(?:[nPltUNRwVba]*|[nPt]*[ipucdsgT][\w:.@,^-]*)$/.test(text) && (!text.includes('D') || /^-sTCP:/.test(text)))) || /^\+[dD]$/.test(text)));

/** @param {Word[]} words @param {Options} options @param {boolean} dashes @param {number} depth */
function inContainer(words, options, dashes, depth) {
  const rest = operandsOf(words, options, true);
  if (!rest || rest.length < 2 || !rest[0].operand) return false;
  let inner = rest.slice(1);
  if (dashes) {
    // kubectl takes its options after the pod as well, up to the `--` that starts the command.
    const at = inner.findIndex(word => word.text === '--');
    if (at < 0 || operandsOf(inner.slice(0, at), options)?.length !== 0) return false;
    inner = inner.slice(at + 1);
  }
  return startsRead(inner, depth);
}

// ── What each program may be asked ────────────────────────────────────────────────

const SYSTEMCTL = { flags: 'alqr', values: 'tpnoP', long: 'no-pager full all failed user system plain no-legend quiet value recursive', longValues: 'type state property lines output' };
const JOURNALCTL = {
  flags: 'frxeaqkmb', values: 'utpnogSU', number: true,
  long: 'no-pager follow reverse no-hostname dmesg utc all quiet catalog pager-end disk-usage list-boots no-tail system user boot merge',
  longValues: 'unit user-unit identifier since until lines output priority grep'
};
const LISTS = { long: 'no-pager no-legend all full', flags: 'al' };
const GIT_READS = {
  flags: 'psbzavru', values: 'nSGUL', number: true,
  long: `oneline stat shortstat numstat graph all decorate name-only name-status patch no-patch cached staged porcelain short branch branches tags remotes ignored untracked-files abbrev-commit
    abbrev abbrev-ref pretty format date since until after before author committer grep no-merges merges first-parent reverse follow no-color color word-diff ignore-all-space summary raw
    verify show-toplevel git-dir is-inside-work-tree symbolic-full-name always dirty exact-match long others modified deleted`,
  longValues: 'max-count skip'
};
const KUBECTL = {
  flags: 'Awfp', values: 'nolc', long: 'all-namespaces watch show-labels no-headers timestamps previous follow all-containers prefix containers client short',
  longValues: 'namespace output selector sort-by field-selector tail since since-time container context label-columns limit-bytes'
};
// podman takes its global options behind the verb as well, `--runtime ./x` among them, so each verb has its own list.
const CONTAINERS = { flags: 'aqls', values: 'nf', long: 'all quiet latest size no-trunc no-stream', longValues: 'filter format last' };
const CONTAINER_LOGS = { flags: 'ft', values: 'n', long: 'follow timestamps details no-color no-log-prefix', longValues: 'tail since until' };
const INSPECT = { flags: 's', values: 'f', long: 'size', longValues: 'format type' };
const CONTAINER_TOP = { flags: 'aefxuwl', values: 'o' };
const COMPOSE_LISTS = { flags: 'aq', long: 'all quiet services no-trunc orphans json', longValues: 'filter format status' };
/** @type {Options} */
const COMPOSE_CALLS = {
  values: 'fp', longValues: 'file project-name profile env-file project-directory',
  verbs: {
    ...each('ps images version ls', COMPOSE_LISTS), top: {}, port: {}, logs: CONTAINER_LOGS,
    config: { flags: 'q', long: 'quiet services volumes images profiles networks', longValues: 'format' },
    exec: (words, depth) => inContainer(words, { flags: 'iTt', values: 'u', longValues: 'user index' }, false, depth)
  }
};
/** A project file can be an address, which is fetched with git or from a registry. @type {Rule} */
const compose = (words, depth) => !words.some(({ text }) => /:\/\/|@[\w.-]+:|github\.com\/|\.git(?:$|#)/.test(text)) && follows(COMPOSE_CALLS, words, depth);
/** @type {Options} */
const DOCKER = {
  verbs: {
    ...each('ps images stats', CONTAINERS), logs: CONTAINER_LOGS, inspect: INSPECT, top: CONTAINER_TOP, port: {}, diff: {},
    ...each('version info', { values: 'f', longValues: 'format' }),
    history: { flags: 'Hq', long: 'human quiet no-trunc', longValues: 'format' },
    events: { values: 'f', longValues: 'filter since until format' },
    container: { verbs: { ...each('ls list ps stats', CONTAINERS), logs: CONTAINER_LOGS, inspect: INSPECT, top: CONTAINER_TOP, port: {}, diff: {} } },
    image: { verbs: { ...each('ls list', CONTAINERS), inspect: INSPECT } },
    volume: { verbs: { ...each('ls list', CONTAINERS), inspect: INSPECT } },
    network: { verbs: { ...each('ls list', CONTAINERS), inspect: INSPECT } },
    service: { verbs: { ...each('ls list ps', CONTAINERS), logs: CONTAINER_LOGS } },
    node: { verbs: each('ls list ps', CONTAINERS) },
    stack: { verbs: each('ls list ps services', CONTAINERS) },
    compose,
    exec: (words, depth) => inContainer(words, { flags: 'it', values: 'uw', longValues: 'user workdir', long: 'interactive tty' }, false, depth)
  }
};
const IP_SHOWS = /** @type {Options} */ ({ bare: true, verbs: each('show list ls get', ANY) });
const APT = { flags: 'a', long: 'installed upgradable upgradeable all-versions names-only full' };
const PACKAGE_LISTS = { flags: 'q', long: 'installed all available updates quiet' };
const PIP = { flags: 'ov', long: 'outdated uptodate user local verbose', longValues: 'format' };
const VERSION = only('--version');

/** @type {Map<string, Rule>} */
const RULES = new Map(Object.entries({
  // Whatever they are given, these print and do nothing else.
  ...each(`ls cat head tail wc nl tac rev cut paste tr comm join fold expand unexpand column od hexdump stat readlink realpath basename dirname pwd echo true false seq sleep expr
    cksum sum md5sum sha1sum sha224sum sha256sum sha384sum sha512sum b2sum shasum diff cmp grep egrep fgrep zgrep df du free uptime uname nproc whoami id groups who users w last lastb logname tty
    ps pgrep pstree vmstat iostat mpstat lscpu lsblk lsmod lsns lsipc lslocks lsmem lsattr findmnt locale getent printenv which whereis getfacl getcap namei runlevel getenforce sestatus sw_vers vm_stat
    dig host nslookup traceroute tracepath traceroute6 dpkg-query cd`, ANY),
  type: { flags: 'atPpf' }, command, ulimit: only('-a'), umask: only(''), arch: only(''), env: only(''), mailq: only(''), atq: only(''), history: { max: 1, operands: /^\d+$/ },
  // `-k` kills, in one of them.
  pidof: { flags: 'scxqz', values: 'oS' },
  printf, test, '[': bracket, find, xargs, awk, gawk: awk, mawk: awk, sed, gsed: sed, sh: shell, bash: shell, dash: shell, tar, lsof,
  time: startsRead,
  timeout: (words, depth) => {
    const rest = operandsOf(words, { values: 'ks', long: 'preserve-status foreground' }, true);
    return Boolean(rest) && /^\d+(?:\.\d+)?[smhd]?$/.test(rest?.[0]?.text ?? '') && startsRead((rest ?? []).slice(1), depth);
  },
  nice: (words, depth) => { const rest = operandsOf(words, { values: 'n', number: true }, true); return Boolean(rest) && startsRead(rest ?? [], depth); },

  sort: { flags: 'bdfgiMhnRrVcCmsuz', values: 'ktS', long: 'numeric-sort reverse unique human-numeric-sort version-sort general-numeric-sort ignore-case check stable', longValues: 'key field-separator' },
  uniq: { flags: 'cduiDz', values: 'fsw', long: 'count repeated unique ignore-case', max: 1, ordered: true },
  base64: { flags: 'dD', values: 'w', long: 'decode wrap' },
  strings: { flags: 'afo', values: 'nte' },
  file: { flags: 'biLhkzsN0', long: 'mime-type mime brief dereference mime-encoding' },
  tree,
  jq: { flags: 'rcnsSejaMC', long: 'raw-output compact-output null-input slurp sort-keys exit-status tab raw-input join-output ascii-output arg argjson' },
  rg: { flags: 'nilcvwFSuoHNU', values: 'getTABCm', long: 'files hidden no-ignore count line-number ignore-case files-with-matches json', longValues: 'glob type max-count' },
  zcat: { flags: '' }, bzcat: { flags: '' }, xzcat: { flags: '' },
  unzip: { flags: 'lvZ1', needs: '-l -v -Z', max: 1, ordered: true },

  date,
  hostname: { flags: 'fiIsdAay', long: 'fqdn ip-address all-ip-addresses short domain', max: 0 },
  dmesg: { flags: 'THwkxePLrut', values: 'lf', long: 'human ctime nopager notime kernel follow userspace decode reltime', longValues: 'level facility since until', max: 0 },
  sysctl: { flags: 'aneNAX', long: 'all values names ignore', operands: /^[^=:]+$/ },
  mount: { flags: 'l', values: 't', max: 0 },
  blkid: { flags: '' }, lspci: { flags: 'vnktmD', values: 'sd' }, lsusb: { flags: 'vt', values: 'sd' },
  // Without `-b` it reads the keyboard; macOS prints a number of times with `-l`.
  top: { flags: 'bHci1S', values: 'nduopeUEl', needs: '-b -l', max: 0 },
  lvs: { flags: 'a', values: 'o', long: 'noheadings units' }, vgs: { flags: 'a', values: 'o', long: 'noheadings units' }, pvs: { flags: 'a', values: 'o', long: 'noheadings units' },
  zpool: { verbs: each('status list', { flags: 'vxHpPLg', values: 'o', long: 'json' }) }, zfs: { verbs: each('list get', { flags: 'rHp', values: 'otdsS' }) },
  'nvidia-smi': nvidia,
  timedatectl: { long: 'no-pager all', bare: true, verbs: each('status show list-timezones timesync-status', LISTS) },
  hostnamectl: { long: 'no-pager', bare: true, verbs: { status: { max: 0 } } },
  localectl: { long: 'no-pager', bare: true, verbs: each('status list-locales', LISTS) },

  systemctl: { ...SYSTEMCTL, bare: true, verbs: each('status show cat is-active is-enabled is-failed is-system-running list-units list-unit-files list-timers list-sockets list-dependencies list-jobs get-default show-environment', SYSTEMCTL) },
  journalctl: JOURNALCTL,
  loginctl: { ...LISTS, bare: true, verbs: each('list-sessions list-users show-session show-user session-status user-status', { ...LISTS, values: 'p' }) },
  networkctl: { ...LISTS, bare: true, verbs: each('status list', LISTS) },
  resolvectl: { ...LISTS, bare: true, verbs: each('status query statistics dns domain', { ...LISTS, max: 1 }) },
  'systemd-analyze': { long: 'no-pager system user', bare: true, verbs: each('time blame critical-chain', { long: 'no-pager system user' }) },
  coredumpctl: { ...LISTS, verbs: each('list info', LISTS) },
  service: words => words.length === 2 && words.every(word => word.known) && /^[\w@.-]+$/.test(words[0].text) && !words[0].text.startsWith('-') && words[1].text === 'status',
  supervisorctl: { verbs: { status: { flags: '' } } },
  launchctl: { verbs: { list: { max: 1 } } },
  'fail2ban-client': { verbs: { status: { max: 1 } } },
  crontab: { flags: 'l', values: 'u', needs: '-l', max: 0 },

  ss: { flags: 'tulnpaemoisrxw460HOZzb', long: 'tcp udp listening numeric processes all summary info extended options memory ipv4 ipv6 unix no-header' },
  netstat: { flags: 'tulnpaeorsivcgWxw46', max: 1 },
  ip: { words: '-br -brief -4 -6 -s -stats -d -details -o -oneline -j -json -p -pretty -c -color -color=never', verbs: each('a addr address l link r route n neigh neighbour neighbor ru rule maddr', IP_SHOWS) },
  ifconfig,
  route: only('-n', '', '-ne', '-n -e', '-e'), arp: only('-a', '-n', '-an', '-na', '-a -n', '-n -a', ''),
  ping: { flags: 'n46qDOv', values: 'ciWwstI' }, ping6: { flags: 'nqDOv', values: 'ciWwstI' },
  iptables: { flags: 'nvSxL', values: 't', long: 'line-numbers list list-rules verbose numeric', longValues: 'table', needs: '-L -S --list --list-rules', max: 2 },
  nft: only('list ruleset', 'list tables', '-n list ruleset'),
  ufw: only('status', 'status verbose', 'status numbered'),

  docker: DOCKER, podman: DOCKER, 'docker-compose': compose,
  kubectl: {
    values: 'n', longValues: 'namespace context',
    verbs: {
      ...each('get describe logs top version api-resources api-versions explain events', KUBECTL),
      'cluster-info': { max: 0 },
      config: { verbs: { ...each('current-context get-contexts get-clusters', { max: 1 }), view: { long: 'minify' } } },
      rollout: { verbs: each('status history', KUBECTL) },
      exec: /** @type {Rule} */ ((words, depth) => inContainer(words, { flags: 'it', values: 'nc', long: 'stdin tty', longValues: 'namespace container context' }, true, depth))
    }
  },

  git: {
    values: 'C', long: 'no-pager',
    verbs: {
      ...each('status log diff show rev-parse describe ls-files blame rev-list', GIT_READS),
      shortlog: { flags: 'sne' },
      branch: { flags: 'avr', long: 'all verbose remotes show-current list no-color', max: 0 },
      remote: { flags: 'v', long: 'verbose', bare: true, verbs: { 'get-url': { max: 1 } } },
      // Without `-l` or `-n`, a name is a tag to create.
      tag: words => follows({ longValues: 'sort', max: 0 }, words, 0) || follows({ flags: 'l', values: 'n', words: '-n', long: 'list', longValues: 'sort', needs: '-l -n --list', max: 1 }, words, 0),
      stash: { verbs: { list: { max: 0 }, show: GIT_READS } },
      config: { flags: 'l', long: 'list global local system get get-all get-regexp show-origin', needs: '-l --list --get --get-all --get-regexp', max: 1 },
      reflog: { bare: true, verbs: { show: GIT_READS } }
    }
  },

  dpkg: { flags: 'lLsSp', long: 'list listfiles status search get-selections print-architecture', needs: '-l -L -s -S -p --list --listfiles --status --search --get-selections --print-architecture' },
  // `-i` installs unless `-q` comes first, and older versions run what `%(…)` holds, in a name too.
  rpm: words => /^-q/.test(words[0]?.text ?? '') && follows({ flags: 'qailfcdRpsv', long: 'last changelog scripts provides requires', operands: /^[^%]+$/ }, words, 0),
  apt: { verbs: { ...each('list show search policy', APT) } },
  'apt-cache': { verbs: each('policy show search madison depends rdepends stats showpkg', APT) },
  'apt-mark': { verbs: each('showhold showmanual showauto', {}) },
  dnf: { ...PACKAGE_LISTS, verbs: each('list info search repolist provides check-update', PACKAGE_LISTS) },
  yum: { ...PACKAGE_LISTS, verbs: each('list info search repolist provides check-update', PACKAGE_LISTS) },
  apk: { verbs: each('info list version policy', { flags: 'vaIu', long: 'installed upgradable' }) },
  snap: { verbs: each('list info version services', { long: 'all' }) },
  // A file is loaded, and the name of someone else's collection is fetched.
  brew: { verbs: each('list info', { long: 'versions cask formula', operands: /^(?!.*\.rb$)[\w@.+-]+$/ }) },
  pip: { long: 'version', bare: true, verbs: each('list show freeze check', PIP) }, pip3: { long: 'version', bare: true, verbs: each('list show freeze check', PIP) },
  npm: { flags: 'g', long: 'global version', bare: true, verbs: each('ls list outdated view', { flags: 'gla', long: 'global json long all depth', longValues: 'depth' }) },

  // Not `go`, `yarn`, `pnpm` nor `composer`: they can start the version, or the plugin, that the folder names.
  ...each('python python2 python3 ruby gcc make psql mysql mariadb mysqld mariadbd postgres redis-server redis-cli helm curl wget openssl rsync terraform ansible', VERSION),
  node: only('--version', '-v'), php: only('--version', '-v', '-m', '-i'), java: only('--version', '-version'), perl: only('--version', '-v'), nginx: only('-v', '-V')
}));

// ── The line ──────────────────────────────────────────────────────────────────────

/** Folders whose programs only root can put there. */
const PROGRAM = /^(?:\/(?:usr\/(?:local\/)?)?s?bin\/)?([A-Za-z0-9_[][A-Za-z0-9_.+-]*|\[)$/;

/** @param {Word|undefined} word */
const nameOf = word => (word?.known ? PROGRAM.exec(word.text)?.[1] ?? null : null);

/** What a word is made of, where the shells read the same thing. `sticky`, tried in this order. */
const PART = {
  blank: /[ \t]+/y,
  // Where output goes nowhere, and where a file is read. As words of their own: `2>&1`, `2> /dev/null`, `< f`.
  nowhere: /(?:\d?>>?|&>>?)[ \t]*\/dev\/(?:null|stdout|stderr)(?=[ \t]|$)|\d?>&[012](?=[ \t]|$)/y,
  input: /<[ \t]*(?![./]*\/dev\/(?!(?:null|zero|u?random)(?:[ \t]|$)))[A-Za-z0-9_./~][A-Za-z0-9_./~-]*(?=[ \t]|$)/y,
  // In each of them a character can be read in one way only: two ways double the time with every one of them.
  // fish reads a backslash inside single quotes, before another one or the quote.
  single: /'((?:[^'\\]|\\(?![\\']))*)'/y,
  double: /"((?:[^"\\$`]|\\["\\$]|\\(?=[^"\\$`\n])|\$(?=["\s/.,:;|A-Za-z_])|\$\{[A-Za-z_]\w*\})*)"/y,
  // fish gives a meaning to a backslash before a letter or a digit.
  escaped: /\\([^\w\s\u0080-\uffff])|\\( )/y,
  variable: /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}|[?#!$@*0-9])/y,
  dollar: /\$(?=[ \t]|$)/y,
  // `{}` alone is no brace expansion: `find` and `xargs` put a name in its place.
  braces: /\{\}/y,
  glob: /[*?[\]]/y,
  // `^` means something at the start of a word, and `!` in front of a command. `#` is read nowhere: fish does not
  // end a word at the same place as the others when one follows an escaped character.
  inside: /\^/y,
  plain: /[A-Za-z0-9_.,:/+@%=~!-]+/y
};

/**
 * The words of one command, or null when it holds something that is not read here.
 * @param {string} segment
 * @returns {Word[]|null}
 */
function wordsOf(segment) {
  /** @type {Word[]} */
  const words = [];
  /** @type {Word|null} */
  let word = null;
  let at = 0;
  /** @param {RegExp} part */
  const take = part => {
    part.lastIndex = at;
    const found = part.exec(segment);
    if (found) at = part.lastIndex;
    return found;
  };
  /** @param {string} text @param {boolean} [known] @param {boolean} [operand] */
  const add = (text, known = true, operand = true) => {
    // The first character of a word says whether it can be an option: after it, a glob or a quoted variable cannot make one.
    if (!word) word = { text, known, operand };
    else word = { text: word.text + text, known: word.known && known, operand: word.operand && operand };
  };
  while (at < segment.length) {
    if (take(PART.blank)) {
      if (word) words.push(word);
      word = null;
      continue;
    }
    if (!word && (take(PART.nowhere) || (words.length > 0 && take(PART.input)))) continue;
    const started = word !== null && /** @type {Word} */ (word).text !== '';
    let found = take(PART.single);
    if (found) { add(found[1]); continue; }
    found = take(PART.double);
    if (found) {
      const holds = /(?<!\\)(?:\\\\)*\$[A-Za-z_{]/.test(found[1]);
      const text = found[1].replace(/\\(["\\$])/g, '$1');
      add(text, !holds, !holds || started || !/^\$[A-Za-z_{]/.test(found[1]));
      continue;
    }
    found = take(PART.escaped);
    if (found) { add(found[1] ?? ' '); continue; }
    found = take(PART.variable);
    // Without quotes, what a variable holds is split at its blanks: any word can come of it.
    if (found) { add(found[0], false, false); continue; }
    if (take(PART.dollar)) { add('$'); continue; }
    if (take(PART.braces)) { add('{}'); continue; }
    found = take(PART.glob);
    if (found) { add(found[0], false, started); continue; }
    found = (started && take(PART.inside)) || take(PART.plain);
    if (!found) return null;
    // `~` is a folder, and to zsh `=ls` is the file of a program. Both give a path, never an option.
    add(found[0], !/[=:]~/.test(found[0]) && (started ? !/^~/.test(found[0]) || !/[=:]$/.test(/** @type {Word} */ (/** @type {unknown} */ (word)).text) : !/^[~=]/.test(found[0])));
  }
  if (word) words.push(word);
  // `[` is a command of its own, written with the character of a glob.
  for (const each of words) if (each.text === '[' || each.text === ']') { each.known = true; each.operand = true; }
  return words;
}

/** What may be set in front of a command: how it writes dates, numbers and words. */
const HARMLESS_SETTING = /^(?:(?:LANG|LC_[A-Z]+)=[\w.@-]*|TZ=[\w/+:-]*|(?:COLUMNS|LINES)=\d*)$/;

/** Programs that look at a file without opening it, or that are given something else than files. */
const OPENS_NOTHING = setOf('ls stat lsblk lsof df du blkid findmnt readlink realpath basename dirname namei getfacl lsattr echo printf test [ find file mount');
/** Those of `/dev` that answer the same whoever opens them. A watchdog restarts the machine once it was opened. */
const QUIET_DEVICE = /^\/dev\/(?:null|zero|full|u?random|stdin|fd\/\d+)$/;
/** @param {string} text */
const isDevice = text => /^\/.*dev/.test(text) && /^\/dev(?:\/|$)/.test(path.posix.normalize(text)) && !QUIET_DEVICE.test(path.posix.normalize(text));

/**
 * Whether one command only reads.
 * @param {Word[]} words
 * @param {number} depth
 */
function readsOnly(words, depth) {
  const name = nameOf(words[0]);
  const rule = name === null ? undefined : RULES.get(name);
  if (rule === undefined || name === null) return false;
  return (OPENS_NOTHING.has(name) || !words.some(({ text }) => isDevice(text))) && follows(rule, words.slice(1), depth);
}

/**
 * The commands of a line, each as its words, or null when the line is not one this reader follows.
 * @param {string} command
 * @returns {Word[][]|null}
 */
export function readCommands(command) {
  if (command.length > LONGEST || CONTROL.test(command)) return null;
  const { segments, substitutions, writes, problem } = splitShellCommand(command);
  if (problem || substitutions.length || writes.length) return null;
  const commands = [];
  for (const segment of segments) {
    const words = wordsOf(segment);
    // A redirection on its own is a command too: zsh starts `cat` for it.
    if (!words?.length) return null;
    while (words.length > 1 && words[0].known && HARMLESS_SETTING.test(words[0].text)) words.shift();
    commands.push(words);
  }
  return commands.length ? commands : null;
}

/** How much of a name is repeated in a refusal. */
const SHOWN = 60;

/**
 * Why a line is not known to read, in words for the one who sent it, or null when it is.
 * @param {string} command
 * @param {boolean} windows
 * @returns {string|null}
 */
export function whyNotARead(command, windows) {
  if (windows ? onlyReadsOnWindows(command) : onlyReads(command)) return null;
  const unknown = windows ? undefined : readCommands(command)?.find(words => !readsOnly(words, 0));
  if (unknown) {
    const [{ text }] = unknown;
    return `"${text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text}" is not known to only read, as it is used here`;
  }
  return windows ? 'it is not made only of commands that are known to read'
    : 'it is more than commands that are known to read, joined by |, &&, || or ; (no $(…), backtick, redirection to a file, here-document, group, loop nor variable that is set)';
}

/** @param {string} line @param {number} depth @returns {boolean} */
function lineReads(line, depth) {
  const commands = readCommands(line);
  return commands !== null && commands.every(words => readsOnly(words, depth));
}

/**
 * Whether a line for a Linux or macOS server only reads, as far as this list knows.
 * @param {string} command
 * @returns {boolean}
 */
export function onlyReads(command) {
  if (!lineReads(command, 0)) return false;
  // The reader of the other modes has to have followed the line to its end as well.
  const { unreadable, guessed, overflow } = commandReadings(command);
  return !unreadable && !guessed && !overflow;
}

// ── A windows server ──────────────────────────────────────────────────────────────

/** Named one by one: a module can bring a `Get-` that changes something (`Get-WindowsUpdate -Install`). */
const CMDLETS = setOf(`get-service get-process get-childitem get-content get-item get-itemproperty get-date get-location get-eventlog get-winevent get-computerinfo get-ciminstance get-wmiobject
  get-volume get-disk get-partition get-physicaldisk get-psdrive get-netipaddress get-netipconfiguration get-nettcpconnection get-netudpendpoint get-netadapter get-netroute get-netfirewallrule
  get-dnsclientserveraddress get-hotfix get-localuser get-localgroup get-localgroupmember get-scheduledtask get-scheduledtaskinfo get-acl get-filehash get-command get-module get-host get-uptime
  get-timezone test-path test-connection test-netconnection resolve-dnsname select-object sort-object measure-object group-object where-object format-table format-list format-wide out-string select-string
  convertto-json convertto-csv write-output whoami systeminfo tasklist netstat findstr dir type`);
/** Named one by one too: to list `Win32_Product`, Windows checks every program installed with its installer, and repairs it. */
const CLASSES = setOf(`win32_operatingsystem win32_computersystem win32_processor win32_logicaldisk win32_diskdrive win32_diskpartition win32_volume win32_physicalmemory win32_bios win32_baseboard
  win32_service win32_process win32_startupcommand win32_networkadapter win32_networkadapterconfiguration win32_quickfixengineering win32_useraccount win32_group win32_share win32_printer
  win32_timezone win32_videocontroller win32_environment win32_pagefileusage win32_battery win32_systemenclosure win32_pnpentity win32_systemdriver`);
/** Words that mean the same to every shell there: no variable, no block, and nothing else between two quotes. */
const WINDOWS_WORDS = /^[A-Za-z0-9_.,:/\\*?+=~ \t'"-]+$/;

/**
 * Whether a line for a windows server only reads. The grammar is smaller still: PowerShell runs code from `{…}`, `(…)` and `$(…)`.
 * @param {string} command
 * @returns {boolean}
 */
export function onlyReadsOnWindows(command) {
  if (command.length > LONGEST || command.includes('&') && /&(?!1(?:\s|$))/.test(command) || readApartByPowerShell(command) !== null) return false;
  const { segments, substitutions, writes, problem } = splitShellCommand(command);
  if (problem || substitutions.length || writes.length || !segments.length) return false;
  return segments.every(segment => {
    const line = segment.replace(/[ \t]+2>&1$/, '');
    const [name, ...rest] = line.split(/[ \t]+/);
    if (!WINDOWS_WORDS.test(line)) return false;
    if (name.toLowerCase() === 'ipconfig') return rest.length === 0 || /^\/all$/i.test(rest.join(' '));
    if (name.toLowerCase() === 'hostname') return rest.length === 0;
    if (/^get-(?:ciminstance|wmiobject)$/i.test(name)) {
      const classes = line.toLowerCase().match(/[\w*?]*_[\w*?]*/g) ?? [];
      return classes.length > 0 && classes.every(each => CLASSES.has(each));
    }
    // `-Refresh`, or as short as PowerShell takes it, writes what it found down.
    if (/^get-module$/i.test(name) && /[ \t]-ref/i.test(line)) return false;
    return CMDLETS.has(name.toLowerCase());
  });
}
