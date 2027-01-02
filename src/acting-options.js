/**
 * The options with which a program that reads runs another one, or writes a file.
 *
 * `git status` reads, and `git -c core.fsmonitor=./x status` runs `./x`. So do `tar tf a.tar -I ./x`, `sort --compress-program`
 * and `rsync -n -e`; `git diff --output=f`, `sed -n 'w f'` and `curl --libcurl f` write `f`. Up to 4.10.1 `readonly` let them
 * all through (GHSA-jq5g-9j66-5q55).
 *
 * The value is judged by the rules of the line itself: what would be refused as a command is refused as the command of an
 * option, and `rsync -n -e 'ssh -p 2222'` or `tar -I zstd -tf a` go on. So is a program of the current folder or of `/tmp`,
 * which nothing on the line says it starts. A file is judged as the target of a redirection.
 *
 * What a file holds is not read: the script of `sed -f`, the settings in the folder of a repository.
 */

/**
 * @typedef {Object} Judge
 * @property {(file: string) => boolean} mayWrite - Whether a redirection could write there
 * @property {(line: string) => boolean} refuses - Whether the line would be refused as a command
 * @property {(line: string) => string[][]} commandsOf - The commands of a line, each as its words
 */
/** What an option does with its value, which is missing when none was given. @typedef {(value: string|undefined, judge: Judge) => boolean} Act */
/**
 * @typedef {Object} Spec
 * @property {string} [values] - The letters of the other short options that take a value: the rest of the word, or the next one
 * @property {string} [long] - The other long options that take the next word when they hold no `=`
 * @property {string} [others] - Long options that are another one, though the name of an acting one starts the same
 * @property {boolean} [first] - Whether another command follows its options: `time grep -o x f`
 * @property {[string, Act][]} acts - Letters and long names, each with what they do. `O?` takes the rest of its word only
 */

/** @param {string} [text] */
const wordsOf = text => (text ?? '').split(/\s+/).filter(Boolean);

/** Programs that run what they read, when they are given no file and no script. */
const READS_A_SCRIPT = /^(?:(?:ba|da|z|k|a|fi|c|tc|mk|ya)?sh|busybox|python[\d.]*|perl|ruby|node|php|lua|tclsh|osascript|sqlite3|psql|mysql|mariadb|parallel|at|batch|ed|ex)$/;
/** @param {string} line @param {Judge} judge */
const runsItsInput = (line, judge) => judge.commandsOf(line).some(([name, ...rest]) => READS_A_SCRIPT.test(name.replace(/^.*\//, ''))
  && rest.every(word => word.startsWith('-') && !/^-[A-Za-z]*[ce]/.test(word)));

/** A program of the current folder, or of one that anyone can write to. */
const OUT_OF_PLACE = /^(?:[^/~$][^/]*\/|\/(?:var\/)?tmp\/|\/dev\/shm\/)/;
/** The value is a command, run as it is. @type {Act} */
const runs = (value, judge) => Boolean(value?.trim()) && (judge.refuses(/** @type {string} */ (value)) || runsItsInput(/** @type {string} */ (value), judge)
  || judge.commandsOf(/** @type {string} */ (value)).some(([name]) => OUT_OF_PLACE.test(name)));
/**
 * The same, with words of its own behind it: `env` is then the start of `env touch x`. In `${GIT_SSH_COMMAND:-ssh} -q` the name
 * is one that is judged where it is set, so the value is read with `ssh`.
 * @type {Act}
 */
const starts = (value, judge) => runs(value, judge) || (Boolean(value?.trim())
  && judge.refuses(`${/** @type {string} */ (value).replace(/^\$\{(\w+):-([\w./-]+)\}/, (all, name, word) => (HOLDS_A_COMMAND.test(name) ? word : all))} touch x`));
/** The same for the `rsync` of the other end, which is given words only `rsync` takes. @type {Act} */
const startsRsync = (value, judge) => (/(?:^|[\s/])rsync\s*$/.test(value ?? '') ? judge.refuses(`${value} --version`) : starts(value, judge));
/** The value is a file that is written. @type {Act} */
const writes = (value, judge) => value !== undefined && !judge.mayWrite(value);
/** The same, where `-` is the output. @type {Act} */
const prints = (value, judge) => value !== '-' && writes(value, judge);
/** The same, where `|command` is a command. @type {Act} */
const pipes = (value, judge) => (/^\s*[|!]/.test(value ?? '') ? runs(/** @type {string} */ (value).replace(/^\s*[|!]/, ''), judge) : Boolean(value?.trim()) && writes(value, judge));
/** @type {Act} */
const always = () => true;

/**
 * The options of a command that `spec` knows, and its other words.
 * @param {string[]} words - What follows the name
 * @param {Spec} spec
 * @param {boolean} [first] - Stop at the first word that is neither an option nor a value
 */
function readOptions(words, spec, first = false) {
  /** @type {{name: string, act: Act, value: string|undefined}[]} */
  const given = [];
  /** @type {string[]} */
  const operands = [];
  /** @type {Map<string, [Act, boolean]>} */
  const acts = new Map(spec.acts.flatMap(([names, act]) => wordsOf(names).map(name => /** @type {[string, [Act, boolean]]} */ ([name.replace(/\?$/, ''), [act, name.endsWith('?')]]))));
  const names = [...acts.keys()].filter(name => name.startsWith('--'));
  const long = new Set(wordsOf(spec.long));
  const others = new Set(wordsOf(spec.others));
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i];
    if (word.startsWith('--') && word.length > 2) {
      const equals = word.indexOf('=');
      const typed = equals > 0 ? word.slice(0, equals) : word;
      // A long name can be cut short: `--outp=f`.
      const meant = acts.has(typed) ? [typed] : others.has(typed) ? [] : names.filter(name => name.startsWith(typed));
      for (const name of meant) {
        const [act, attached] = /** @type {[Act, boolean]} */ (acts.get(name));
        given.push({ name, act, value: equals > 0 ? word.slice(equals + 1) : attached ? undefined : words[i + 1] });
      }
      if (!meant.length && equals < 0 && long.has(typed) && !words[i + 1]?.startsWith('-')) i++;
    } else if (/^-[^-]/.test(word)) {
      for (let at = 1; at < word.length; at++) {
        const letter = word[at];
        const [act, attached] = acts.get(letter) ?? [];
        if (!act && !spec.values?.includes(letter)) continue;
        const rest = word.slice(at + 1);
        if (act === always) { given.push({ name: `-${letter}`, act, value: undefined }); continue; }
        if (act) given.push({ name: `-${letter}`, act, value: rest || (attached ? undefined : words[i + 1]) });
        // A program that gives this letter no value reads the next word as the option it is.
        if (!rest && !attached && !words[i + 1]?.startsWith('-')) i++;
        break;
      }
    } else if (word !== '--') {
      if (first) break;
      operands.push(word);
    }
  }
  return { given, operands, rest: words.slice(i) };
}

/** The first option that acts, or null. @param {ReturnType<typeof readOptions>['given']} given @param {Judge} judge */
const firstActing = (given, judge) => given.find(({ act, value }) => act(value, judge))?.name ?? null;

// ── sed ───────────────────────────────────────────────────────────────────────────

/** What the shell puts in a script: `$(…)`, `${n}` and `$n`. */
const FROM_THE_SHELL = /\$\(\([^()\n]*\)\)|\$\([^()\n]*\)|\$\{([!#]?\w+(?:\[[^\]{}\n]*\])?)([:#%/^,@+=?-][^{}\n]*)?\}([ \t]*(?:[;}\n]|$))?|\$([A-Za-z_]\w*)/g;
/**
 * Whether a sed script runs a command (`e`, `s/a/b/e`) or writes a file (`w f`, `s/a/b/w f`).
 * @param {string} script
 * @param {Judge} judge
 */
function sedActs(script, judge) {
  // `"${n}p"` came from the shell and stands for a number, `'${p}'` is a group for the last line, and `'$w f'` and `"$w"` look
  // the same here. What can be both is read both ways.
  const read = (/** @type {boolean} */ shell) => script.replace(FROM_THE_SHELL, (all, name, operator, end, plain) => {
    if (plain !== undefined) return shell ? '1' : all;
    if (name === undefined) return '1';
    if (/^[dDgGhHnNpPxzlF]$/.test(name) && !operator && end !== undefined) return all;
    return !shell && operator && name.length === 1 ? all : `1${end ?? ''}`;
  });
  // Inside `[…]` the mark between the parts ends nothing for some, and ends them for others.
  return [...new Set([read(true), read(false)])].some(text => readSed(text, true, judge) || (text.includes('[') && readSed(text, false, judge)));
}

/**
 * Where sed would stop on an error, the next line is read all the same: a label goes on to the end of the line on macOS and to
 * the next `;` elsewhere, and what one refuses the other runs.
 * @param {string} text @param {boolean} brackets @param {Judge} judge
 */
function readSed(text, brackets, judge) {
  let at = 0;
  const skip = (/** @type {RegExp} */ chars) => { while (at < text.length && chars.test(text[at])) at++; };
  const restOfLine = () => {
    const end = text.indexOf('\n', at);
    const rest = text.slice(at, end < 0 ? text.length : end);
    at = end < 0 ? text.length : end;
    return rest;
  };
  /** Past the next `mark` of the line, or false when there is none. @param {string} mark @param {boolean} regex */
  const past = (mark, regex) => {
    while (at < text.length && text[at] !== '\n') {
      const char = text[at++];
      if (char === mark) return true;
      if (char === '\\') {
        at++;
      } else if (char === '[' && regex && brackets) {
        if (text[at] === '^') at++;
        if (text[at] === ']') at++;
        while (at < text.length && text[at] !== ']' && text[at] !== '\n') {
          const kind = text[at] === '[' ? text[at + 1] : '';
          const end = /^[:.=]$/.test(kind) ? text.slice(at + 2, at + 34).indexOf(`${kind}]`) : -1;
          at += end < 0 ? 1 : end + 4;
        }
        if (text[at] !== ']') return false;
        at++;
      }
    }
    return false;
  };
  /** A line number, `$` or `/regex/`. */
  const address = () => {
    if (/[0-9$+~]/.test(text[at] ?? '')) { at++; skip(/[0-9~]/); return true; }
    if (text[at] !== '/' && text[at] !== '\\') return true;
    if (text[at] === '\\') at++;
    const mark = text[at];
    if (!mark || mark === '\n') return false;
    at++;
    if (!past(mark, true)) return false;
    skip(/[IM]/);
    return true;
  };
  const writesIt = () => { const file = restOfLine().trimStart(); return file !== '' && !judge.mayWrite(file); };
  while (at < text.length) {
    skip(/[\s;{}]/);
    let known = address();
    skip(/[ \t]/);
    if (known && text[at] === ',') { at++; skip(/[ \t]/); known = address(); }
    skip(/[ \t!]/);
    if (!known) { restOfLine(); continue; }
    // A variable can hold the whole command, and is then followed by the next one.
    if (at >= text.length || /[\n;}]/.test(text[at])) continue;
    const command = text[at++];
    switch (command) {
    case '{': case '=': case 'd': case 'D': case 'g': case 'G': case 'h': case 'H': case 'n': case 'N': case 'p': case 'P': case 'x': case 'z': case 'F': break;
    case '#': restOfLine(); break;
    case 'a': case 'i': case 'c':
      while (/(?:^|[^\\])(?:\\\\)*\\$/.test(restOfLine()) && at < text.length) at++;
      break;
    case ':': case 'b': case 't': case 'T': case 'v': skip(/[ \t]/); skip(/[^\s;}]/); break;
    case 'l': case 'L': case 'q': case 'Q': skip(/[ \t0-9]/); break;
    case 'r': case 'R': restOfLine(); break;
    case 'w': case 'W': if (writesIt()) return true; break;
    case 'e': { const line = restOfLine().trim(); if (!line || judge.refuses(line)) return true; break; }
    case 's': case 'y': {
      const mark = text[at];
      if (!mark || /[\\\n]/.test(mark)) { restOfLine(); break; }
      at++;
      if (!past(mark, command === 's') || !past(mark, false)) { restOfLine(); break; }
      if (command === 'y') break;
      skip(/[gpiImM0-9]/);
      if (text[at] === 'e') return true;
      if (text[at] === 'w') { at++; if (writesIt()) return true; }
      break;
    }
    default: restOfLine();
    }
  }
  return false;
}

/** @param {string[]} words @param {Judge} judge */
function sed(words, judge) {
  /** @type {string[]} */
  const scripts = [];
  const spec = /** @type {Spec} */ ({ values: 'fl', long: '--file --line-length', acts: [['e --expression', value => { scripts.push(value ?? ''); return false; }]] });
  // The first word is the script unless `-e` or `-f` comes before it. macOS gives `-l` no value, and GNU gives it one.
  const before = readOptions(words, spec, true);
  const scripted = words.slice(0, words.length - before.rest.length).some(word => /^-[A-Za-z]*[ef]|^--(?:e|fi)/.test(word));
  firstActing(readOptions(words, spec).given, judge);
  const lengths = words.findIndex(word => /^-[A-Za-z]*l$/.test(word));
  return sedActs(scripts.join('\n'), judge) || (!scripted && sedActs(before.rest[0] ?? '', judge)) || (lengths >= 0 && !scripted && sedActs(words[lengths + 1] ?? '', judge)) ? 'script' : null;
}

// ── git ───────────────────────────────────────────────────────────────────────────

/** Settings whose value git runs. */
const GIT_RUNS = /^(?:core\.(?:pager|sshcommand|fsmonitor|gitproxy|askpass|alternaterefscommand)|pager\..+|diff\.(?:external|.+\.(?:textconv|command))|filter\..+\.(?:clean|smudge|process)|gpg\.(?:.+\.)?program|gpg\.ssh\.defaultkeycommand|tar\..+\.command|remote\..+\.uploadpack|merge\..+\.driver)$/;
/**
 * Settings that only change how git reads, compares or prints, each by its whole name: `*` is the part that the user names, as in
 * `diff.po.xfuncname`. A setting that is not here is refused. Up to 4.10.2 whole families were let through, `gc.` among them, and
 * `gc.recentObjectsHook` is a command (GHSA-q78v-fwgg-5h9v): a new name has to be read in git's documentation before it is added.
 */
const GIT_READS = new Set(Object.entries({
  author: 'name email', committer: 'name email', user: 'name email signingkey useconfigonly', safe: 'directory barerepository',
  core: `abbrev attributesfile autocrlf bare bigfilethreshold checkstat commentchar commentstring commitgraph compression deltabasecachelimit eol excludesfile filemode fscache ignorecase
    logallrefupdates longpaths loosecompression multipackindex notesref packedgitlimit packedgitwindowsize precomposeunicode preloadindex protecthfs protectntfs quotepath safecrlf sparsecheckout
    sparsecheckoutcone splitindex symlinks trustctime untrackedcache usereplacerefs warnambiguousrefs whitespace worktree`,
  log: 'abbrevcommit date decorate diffmerges excludedecoration follow graphcolors initialdecorationset mailmap showroot showsignature',
  diff: `algorithm autorefreshindex colormoved colormovedws context dirstat dstprefix ignoresubmodules indentheuristic interhunkcontext mnemonicprefix noprefix orderfile relative renamelimit
    renames srcprefix statgraphwidth statnamewidth submodule suppressblankempty wordregex wserrorhighlight *.binary *.cachetextconv *.wordregex *.xfuncname`,
  status: 'aheadbehind branch displaycommentprefix relativepaths renamelimit renames short showstash showuntrackedfiles submodulesummary',
  blame: 'blankboundary coloring date ignorerevsfile markignoredlines markunblamablelines showemail showroot',
  grep: 'column extendedregexp fallbacktonoindex fullname linenumber patterntype threads',
  branch: 'autosetupmerge autosetuprebase sort *.merge *.rebase *.remote', tag: 'gpgsign sort', versionsort: 'prereleasesuffix suffix', column: 'branch status tag ui',
  format: 'attach coverletter encodeemailheaders from notes numbered pretty signature signoff subjectprefix suffix thread useautobase',
  i18n: 'commitencoding logoutputencoding', mailmap: 'blob file', notes: 'displayref', showbranch: 'default', stash: 'showincludeuntracked showpatch showstat',
  fetch: 'fsckobjects negotiationalgorithm output parallel prune prunetags recursesubmodules showforcedupdates unpacklimit writecommitgraph',
  pull: 'ff rebase', push: 'autosetupremote default followtags recursesubmodules', merge: 'conflictstyle directoryrenames renamelimit renames renormalize stat verbosity', rerere: 'autoupdate enabled',
  commit: 'cleanup gpgsign verbose', init: 'defaultbranch', feature: 'experimental manyfiles', index: 'skiphash threads version',
  pack: 'compression deltacachelimit deltacachesize depth packsizelimit threads window windowmemory', transfer: 'advertisesid credentialsinurl fsckobjects hiderefs unpacklimit',
  submodule: 'fetchjobs recurse *.active *.branch *.fetchrecursesubmodules *.ignore *.shallow *.url',
  http: ['cookiefile', 'delegation', 'emptyauth', 'extraheader', 'followredirects', 'lowspeedlimit', 'lowspeedtime', 'maxrequests', 'minsessions', 'postbuffer', 'proactiveauth', 'proxy', 'proxyauthmethod', 'sslbackend',
    'sslcainfo', 'sslcapath', 'sslcert', 'sslcipherlist', 'sslkey', 'sslverify', 'sslversion', 'useragent', 'version'].flatMap(name => [name, `*.${name}`]).join(' '),
  credential: 'interactive usehttppath username *.usehttppath *.username', url: '*.insteadof *.pushinsteadof', protocol: 'version file.allow git.allow ssh.allow http.allow https.allow',
  remote: '*.fetch *.mirror *.partialclonefilter *.promisor *.proxy *.prune *.prunetags *.tagopt *.url',
  filter: '*.required', gpg: 'format mintrustlevel ssh.allowedsignersfile ssh.revocationfile', ssh: 'variant', tar: 'umask'
}).flatMap(([section, names]) => names.split(/\s+/).map(name => `${section}.${name}`)));
/** Settings that are harmless when they switch something off, and start a cleaning of the repository when they do not. */
const GIT_OFF = /^(?:gc\.(?:auto|autopacklimit|autodetach)|maintenance\.(?:auto|autodetach))$/;
/** A colour as git takes it: names and attributes, a number or `#rrggbb`. */
const GIT_COLOR = /^(?:(?:(?:bright)?(?:black|red|green|yellow|blue|magenta|cyan|white)|normal|default|reset|(?:no-?)?(?:bold|dim|ul|blink|reverse|italic|strike)|-1|\d{1,3}|#[0-9a-f]{3,6})(?: |$))*$/i;
const SWITCH = /^(?:|true|false|yes|no|on|off|never|auto|always|\d+)$/i;

/** Whether a setting given on the command line acts. @param {string} setting - `name=value`, or the name alone @param {Judge} judge */
function gitSetting(setting, judge) {
  const equals = setting.indexOf('=');
  // The part between the first and the last dot keeps its case, and decides nothing here.
  const name = (equals < 0 ? setting : setting.slice(0, equals)).toLowerCase();
  const value = equals < 0 ? '' : setting.slice(equals + 1);
  // Git stops at a name without a section.
  if (!name.includes('.') && !name.includes('$')) return false;
  if (GIT_RUNS.test(name)) return !SWITCH.test(value) && (/^(?:core\.)?pager\b/.test(name) ? runs : starts)(value, judge);
  if (/^credential\.(?:.+\.)?helper$/.test(name)) return value !== '' && !(value.startsWith('!') && !runs(value.slice(1), judge));
  if (name === 'core.hookspath') return value !== '' && value !== '/dev/null';
  if (name === 'help.autocorrect') return !/^(?:0|false|off|no|never|show|prompt)$/i.test(value);
  if (/^protocol\.(?:.+\.)?allow$/.test(name) && value.toLowerCase() === 'never') return false;
  if (GIT_OFF.test(name)) return !/^(?:0|false|off|no)$/i.test(value);
  if (name.startsWith('advice.')) return !SWITCH.test(value);
  if (name.startsWith('color.')) return !SWITCH.test(value) && !GIT_COLOR.test(value);
  // The name of a format is the user's: `pretty.short='%h %s'`. Its value is only printed.
  if (/^pretty\.[^.]+$/.test(name)) return false;
  return !GIT_READS.has(name) && !GIT_READS.has(name.replace(/^([^.]*)\.[\s\S]*\.([^.]*)$/, '$1.*.$2'));
}

/** @type {Spec} */
const GIT_ANY = { acts: [['--output --output-directory', writes], ['--upload-pack --exec', starts]] };
/** @type {Map<string, Spec>} */
const GIT_VERBS = new Map(Object.entries({
  grep: { values: 'efmABC', acts: [...GIT_ANY.acts, ['O? --open-files-in-pager?', starts]] },
  archive: { acts: [...GIT_ANY.acts, ['o', writes]] },
  'interpret-trailers': { acts: [['--in-place', always]] },
  'hash-object': { values: 't', acts: [['w', always]] },
  'fast-export': { acts: [['--export-marks', writes]] },
  'symbolic-ref': { values: 'm', acts: [['d --delete', always]] }
}));

/** @param {string[]} words @param {Judge} judge */
function git(words, judge) {
  let i = 0;
  for (; i < words.length && words[i].startsWith('-'); i++) {
    const word = words[i];
    if (word.startsWith('--exec-path=')) return '--exec-path';
    const [, held] = /^--config-env(?:=(.*))?$/s.exec(word) ?? [];
    // The value is in a variable, so only a setting that runs nothing whatever it holds can pass.
    if (word.startsWith('--config-env') && gitSetting(`${(held ?? words[i + 1] ?? '').replace(/=[^=]*$/, '')}=touch x`, judge)) return '--config-env';
    if (word === '-c' && words[i + 1] !== undefined && gitSetting(words[i + 1], judge)) return `-c ${words[i + 1].split('=', 1)[0]}`;
    if (/^(?:-[Cc]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source|shallow-file))$/.test(word)) i++;
  }
  const [verb = '', ...rest] = words.slice(i);
  if (rest.some(word => /^(?:ext|fd)::/.test(word))) return 'ext::';
  return firstActing(readOptions(rest, GIT_VERBS.get(verb) ?? GIT_ANY).given, judge);
}

// ── Programs with a language of their own ─────────────────────────────────────────

/** `.tables`, `.schema` and the other commands of sqlite3 that only print. */
const SQLITE_READS = /^\.(?:auth|bail|bi\w*|ch\w*|conn\w*|databases?|dbconfig|dbinfo|dbtotxt|dump|echo|eqp|exit|expert|explain|fullschema|head\w*|help|ind\w*|intck|limit|lint|mode|nullvalue|parameter|print|progress|prompt|quit|recover|scanstats|sch\w*|separator|sha3sum|show|stats|tab\w*|timeout|timer|version|vfs\w+|width)(?![\w-])/;
const SQLITE_ACTS = /\b(?:writefile|edit|load_extension|fts3_tokenizer)\s*\(|\bpragma\s+(?:\w+\s*\.\s*)?(?:(?:journal_mode|user_version|application_id|schema_version|auto_vacuum|page_size|encoding)\s*[=(]|wal_checkpoint|incremental_vacuum|optimize)/i;
/** @param {string} text */
const sqliteActs = text => (text.startsWith('.') ? !SQLITE_READS.test(text) && !/^\.(?:output|once)(?:\s+stdout)?\s*$/.test(text) : SQLITE_ACTS.test(text));
/** @param {string[]} words */
function sqlite3(words) {
  let database = false;
  for (let i = 0; i < words.length; i++) {
    const name = words[i].replace(/^--?/, '');
    if (!words[i].startsWith('-')) {
      if (database && sqliteActs(words[i])) return words[i].startsWith('.') ? words[i].split(/\s/, 1)[0] : 'SQL';
      database = true;
    } else if (/^A/.test(name)) {
      return /^A[a-z]*[cxuird]/.test(name) || !/t/.test(name) ? '-A' : null;
    } else if (name === 'cmd') {
      if (sqliteActs(words[++i] ?? '')) return '-cmd';
    } else if (/^(?:init|separator|newline|nullvalue|key|hexkey|textkey|mmap|maxsize|vfs|nonce|heap|escape)$/.test(name)) {
      i++;
    } else if (/^(?:lookaside|pagecache)$/.test(name)) {
      i += 2;
    }
  }
  return null;
}

const QUOTED = /'(?:[^'\\]|\\(?:[\s\S]|$)|'')*(?:'|$)|"(?:[^"\\]|\\(?:[\s\S]|$)|"")*(?:"|$)/g;
/** The text without what it quotes, which holds no command of the client. A comment can hold a quote that opens nothing. @param {string} text */
const unquoted = text => (/--|#|\/\*/.test(text) ? text : text.replace(QUOTED, ' ? '));
/** The commands of psql that only print, or set how it prints. */
const PSQL_READS = /^(?:[lzxtaCfHTpqr?;:]|l[+x]+|list|lo_list|d\S*|z\S+|s[fv]\+?|h(?:elp)?|conninfo|encoding|q?echo|warn|errverbose|pset|timing|(?:un)?set|getenv|if|elif|else|endif|c(?:onnect)?|gx?|gdesc|gset|crosstabview|watch|quit|password|copyright|prompt)$/;
/** @param {string} text */
const psqlActs = text => [...unquoted(text).matchAll(/\\([^\s\\|]*)([^\\\n]*)/g)].some(([, name, after]) => (name === 'copy' ? !/\bto\s+p?stdout\b/i.test(after) : !PSQL_READS.test(name))
  || after.includes('`') || (/^gx?$/.test(name) && /^\s*[^\s;(]/.test(after)));
/** @param {string} text */
const mysqlActs = text => { const plain = unquoted(text); return /(?:^|[;\n])[^\S\n]*(?:system|tee|pager|edit|source)(?![\w=(])/i.test(plain) || /\\[!TPe.]/.test(plain); };
/** @type {Act} */
const psqlText = value => psqlActs(value ?? '');
/** @type {Act} */
const mysqlText = value => mysqlActs(value ?? '');

/** @param {string} file */
const isKnownHosts = file => {
  const at = file.lastIndexOf('known_hosts');
  return at >= 0 && /^[\w.-]*"?$/.test(file.slice(at));
};
/** What `ssh -o` sets that runs something, here or at the other end. @type {Act} */
const sshSetting = (setting, judge) => {
  // ssh takes `=` for a blank, and a name between quotes.
  const [, key = '', value = ''] = /^[^A-Za-z]*([A-Za-z0-9]+)[\s"=]*([\s\S]*)$/.exec(setting ?? '') ?? [];
  if (/^(?:proxy|local|knownhosts|remote)command$/i.test(key)) return value.toLowerCase() !== 'none' && runs(value, judge);
  return /^userknownhostsfile$/i.test(key) && value.split(/\s+/).some(file => !/^"?none"?$/.test(file) && !isKnownHosts(file) && !judge.mayWrite(file));
};
/** @type {Spec} */
const SSH = { values: 'BbcDeFIiJLlmOPpQRSWw', acts: [['o', sshSetting], ['E', writes]] };
/**
 * What `ssh` is asked to run at the other end. Its options can stand on both sides of the host.
 * @param {string[]} words
 */
export const sshCommand = words => readOptions(readOptions(words, SSH, true).rest.slice(1), SSH, true).rest;

/** @param {string[]} words @param {Judge} judge */
function script(words, judge) {
  /** @type {Spec} */
  const spec = { values: 'cmEo', long: '--command --echo --output-limit --logging-format', acts: [['I O B T t? --log-in --log-out --log-io --log-timing --timing?', writes]] };
  const { given, rest } = readOptions(words, spec, true);
  const acting = firstActing(given, judge);
  if (acting) return acting;
  if (words.some(word => /^(?:-[Vh]|--help|--version)$/.test(word)) || /^-[A-Za-z]*p/.test(words[0] ?? '')) return null;
  // Without a file it writes `typescript`.
  return rest.length ? (writes(rest[0], judge) ? 'file' : null) : given.length ? null : 'typescript';
}

/** @param {string[]} words @param {Judge} judge */
function openssl(words, judge) {
  for (let i = 0; i < words.length; i++) {
    const [, name, held] = /^--?([A-Za-z_]+)(?:=(.*))?$/s.exec(words[i]) ?? [];
    if (!name) continue;
    if (/^(?:CAcreateserial)$/.test(name)) return `-${name}`;
    if (/^(?:out|keyout|CAserial|writerand|sess_out|keylogfile|[a-z]*certs?out|respout|reqout|rspout|tokenout|newkeyout|crlout|msgout)$/.test(name) && writes(held ?? words[i + 1], judge)) return `-${name}`;
  }
  // A new key goes to `privkey.pem` when nothing says where.
  return words[0] === 'req' && words.some(word => /^--?newkey\b/.test(word)) && !words.some(word => /^--?keyout\b/.test(word)) ? '-newkey' : null;
}

/** @param {string[]} words @param {Judge} judge */
function tar(words, judge) {
  /** @type {Act} */
  const checkpoint = (value, each) => /^exec=/.test(value ?? '') && runs(/** @type {string} */ (value).slice(5), each);
  return firstActing(readOptions(tarWords(words), {
    values: 'bCfHKLNTVX', long: '--file --directory --exclude-from --files-from --label --format --exclude --transform --blocking-factor', others: '--checkpoint',
    acts: [['I F --use-compress-program --info-script --new-volume-script --to-command --rsh-command --rmt-command', runs], ['--checkpoint-action', checkpoint],
      ['g --listed-incremental --index-file --volno-file', writes], ['--remove-files', always]]
  }).given, judge);
}
/**
 * The first word can hold the letters without a hyphen, and the values of all of them then follow it: `tar tIf zstd a.tar`.
 * @param {string[]} words
 */
export function tarWords(words) {
  if (!words.length || words[0].startsWith('-')) return words;
  const after = words.slice(1);
  return [...[...words[0]].flatMap(letter => ('IFgbCfHKLNTVX'.includes(letter) && after.length ? [`-${letter}`, /** @type {string} */ (after.shift())] : [`-${letter}`])), ...after];
}

/** @param {string[]} words @param {Judge} judge */
function curl(words, judge) {
  /** @type {Act} */
  const trace = (value, each) => value !== '%' && prints(value, each);
  /** @type {Act} */
  const format = (value, each) => [...(value ?? '').matchAll(/%output\{(?:>>)?([^}]*)\}?/g)].some(([, file]) => !each.mayWrite(file));
  const { given } = readOptions(words, {
    values: 'AbCdeEFhHmPQrtTuUxXyYz', long: '--header --data --user --user-agent --request --data-raw --data-binary --url --proxy --cookie --form --referer --upload-file',
    others: '--ssl --remote-time --remote-header-name',
    acts: [['O --remote-name --remote-name-all', always], ['K --config', value => value !== '/dev/null'], ['w --write-out', format], ['--trace --trace-ascii', trace],
      ['o D c --output --dump-header --cookie-jar --etag-save --stderr --libcurl --hsts --alt-svc --ssl-sessions --output-dir', prints]]
  });
  // `-T f file:///srv/x` copies `f` there.
  if (words.some(word => /^-[A-Za-z]*T|^--upl/.test(word)) && words.some(word => /^(?:--url=)?file:/i.test(word))) return '-T';
  return firstActing(given, judge);
}

/** @param {string[]} words @param {Judge} judge */
function zip(words, judge) {
  for (let i = 0; i < words.length; i++) {
    const [, name, held] = /^(-TT|--unzip-command|-lf|--logfile-path|-O|--output-file|--out)(?:=?(.+))?$/s.exec(words[i]) ?? [];
    if (!name) { if (/^-[a-z0-9]*m|^--move$/.test(words[i])) return '-m'; continue; }
    if ((/^-TT$|^--unz/.test(name) ? starts : writes)(held ?? words[i + 1], judge)) return name;
  }
  return null;
}

/** The second of two files is written: `uniq a b`. @param {Spec} spec @returns {(words: string[], judge: Judge) => string|null} */
const secondFile = spec => (words, judge) => { const { operands } = readOptions(words, spec); return operands.length > 1 && prints(operands[1], judge) ? 'output' : null; };

/** The history goes to its own file unless another one is named. @param {string} letters @returns {(words: string[], judge: Judge) => string|null} */
const savesTo = letters => (words, judge) => { const { given, operands } = readOptions(words, { values: 'e', acts: [[letters, () => false]] }); return given.length > 0 && operands.some(file => !judge.mayWrite(file)) ? given[0].name : null; };

/** `less +!command`, and a log of what it shows. @param {string[]} words @param {Judge} judge */
const less = (words, judge) => (words.some(word => /^\+{1,2}[^/?&]*[!|]/.test(word)) ? '+!' : firstActing(readOptions(words, { values: 'bhjkpPtTxyz', acts: [['o O --log-file --LOG-FILE', writes]] }).given, judge));

/** @param {string[]} words @param {Judge} judge */
const rpm = (words, judge) => (words.some(word => /%\(|%\{(?:lua|load|uncompress)\b/.test(word)) ? 'macro' : firstActing(readOptions(words, { acts: [['--pipe', runs]] }).given, judge));

/** @param {string[]} words @param {Judge} judge */
function nginx(words, judge) {
  // Without one of these it starts the server.
  if (!words.some(word => /^-[A-Za-z?]*[tTvVh?s]/.test(word))) return 'start';
  const at = words.findIndex(word => /^-[qtT]*g/.test(word));
  const directives = at < 0 ? '' : words[at].replace(/^-[qtT]*g/, '') || (words[at + 1] ?? '');
  if (!directives.split(';').every(each => /^(?:(?:daemon|master_process|worker_processes|user|env)\s[^{}]*)?$/.test(each.trim()))) return '-g';
  return firstActing(readOptions(words, { values: 'cgps', acts: [['e', writes]] }).given, judge);
}

/** @param {string[]} words @param {Judge} judge */
function docker(words, judge) {
  const at = words.findIndex(word => /^(?:save|export|config|sbom)$/.test(word));
  if (at < 0 || words.slice(0, at).includes('exec')) return null;
  if (words[at] === 'export' && words[at - 1] === 'context') return words[at + 2] === '-' ? null : 'context export';
  return firstActing(readOptions(words.slice(at + 1), { acts: [['o --output', prints]] }).given, judge);
}

/** @param {string[]} words @param {Judge} judge */
function kubectl(words, judge) {
  const own = words.includes('--') ? words.slice(0, words.indexOf('--')) : words;
  /** @type {[string, Act][]} */
  const acts = [['--output-directory --profile-output --log-file --log-dir', prints], ['--helm-command', starts]];
  if (own.includes('kustomize')) acts.push(['o --output', prints]);
  const { given, operands } = readOptions(own, { values: 'nlcfL', long: '--namespace --context --selector --output', others: '--output --profile', acts });
  return firstActing(given, judge) ?? (/^(?:certificate (?:approve|deny)|auth reconcile)\b/.test(operands.join(' ')) ? operands.slice(0, 2).join(' ') : null);
}

/** What each program does besides reading. The name is the one that `readonly-commands.js` has found. @type {Map<string, Spec|((words: string[], judge: Judge) => string|null)>} */
const PROGRAMS = new Map(Object.entries({
  sed, git, sqlite3, script, openssl, tar, curl, zip, less, more: less, rpm, nginx, docker, 'docker-compose': docker, kubectl,
  ssh: (words, judge) => firstActing([...readOptions(words, SSH, true).given, ...readOptions(readOptions(words, SSH, true).rest.slice(1), SSH, true).given], judge),
  uniq: secondFile({ values: 'fsw', acts: [] }), xxd: secondFile({ values: 'cglnosR', acts: [] }),
  sort: { values: 'kStT', long: '--key --field-separator --buffer-size --temporary-directory --files0-from', acts: [['o --output', writes], ['--compress-program', runs]] },
  wget: {
    values: 'iBtTwQPUlARDIX', long: '--header --user-agent --post-data --user --password --directory-prefix',
    acts: [['o a --output-file --append-output --save-cookies --hsts-file --warc-file --warc-tempdir --rejected-log', prints], ['--use-askpass', starts],
      ['e --execute', value => !/^\s*(?:robots|use_proxy|https?_proxy|no_proxy|check_certificate|timeout|tries)\s*=/i.test(value ?? '')], ['--config', value => value !== '/dev/null'], ['b --background', always]]
  },
  rsync: {
    values: 'BTf', long: '--exclude --include --filter --exclude-from --include-from --files-from --port --temp-dir --out-format --log-file-format', others: '--log-file-format',
    acts: [['e --rsh', starts], ['--rsync-path', startsRsync], ['--log-file --write-batch --only-write-batch', writes], ['--daemon', always],
      ['M --remote-option', (value, judge) => actingOption('rsync', [value ?? ''], judge) !== null]]
  },
  psql: { values: 'dhpUfFRPTv', long: '--dbname --host --port --username --file --set --variable --pset', acts: [['c --command', psqlText], ['o --output', pipes], ['L --log-file', writes]] },
  mysql: {
    values: 'hPSDup', long: '--host --port --user --socket --database',
    acts: [['e --execute', mysqlText], ['--tee', writes], ['--pager?', runs], ['--init-command --init-command-add', (value, judge) => mysqlActs(value ?? '') || judge.refuses(`mysql -e '${(value ?? '').replace(/'/g, '\'\\\'\'')}'`)]]
  },
  mysqldump: { values: 'hPSuwp', long: '--host --port --user --where', acts: [['r --result-file', prints], ['T --tab', writes], ['F --flush-logs --flush-privileges --delete-master-logs --delete-source-logs', always]] },
  pg_dump: { values: 'hpUdntTNFjZES', long: '--host --port --username --dbname --table --schema --format', acts: [['f --file', writes]] },
  mongoexport: { values: 'hpucdfq', acts: [['o --out', writes]] },
  dpkg: {
    values: 'fD', others: '--list --listfiles --info --contents --field --fsys-tarfile --status --search --print-avail',
    acts: [['x X e R b A --extract --vextract --control --raw-extract --build --record-avail --update-avail --merge-avail --clear-avail --forget-old-unavail', always],
      ['--log', writes], ['--pre-invoke --post-invoke --status-logger', starts]]
  },
  iptables: { values: 'tjspdiomc', acts: [['M --modprobe', starts]] },
  helm: { values: 'nf', long: '--namespace --values --set --kube-context', acts: [['--post-renderer', runs], ['--output-dir', writes]] },
  journalctl: {
    values: 'utpnogSUcDM', long: '--unit --since --until --output --grep --lines --priority --identifier --directory --machine', others: '--reverse --root --file --follow --full --facility --utc --user --user-unit --unit --since --system --show-cursor --no-full',
    acts: [['--cursor-file', writes], ['--vacuum-size --vacuum-files --vacuum-time --rotate --flush --relinquish-var --smart-relinquish-var --setup-keys --update-catalog', always]]
  },
  logrotate: { values: 's', acts: [['m --mail', starts], ['l --log', writes]] },
  'redis-cli': { values: 'hpnauristdDX', acts: [['--rdb --functions-rdb', prints], ['--eval --pipe', always], ['--cluster', value => !/^(?:check|info|help)$/.test(value ?? '')]] },
  strace: { first: true, values: 'aeEIpPsSuUXbO', long: '--trace --attach --user', acts: [['o --output', pipes]] },
  ltrace: { first: true, values: 'aAeFlnpsuwx', acts: [['o --output', writes]] },
  time: { first: true, values: 'f', long: '--format', acts: [['o --output', writes]] },
  parallel: { first: true, values: 'jPaSnNLIdDCs', acts: [['--joblog --results', writes]] },
  man: { values: 'CLmMRsSe', acts: [['P --pager', runs], ['H? --html?', starts]] },
  tcpdump: { values: 'BcCEFGijmMQrsTVWyZ', acts: [['w', prints], ['z', starts]] },
  ss: { values: 'fAFN', long: '--family --query --filter --net', acts: [['D --diag', prints], ['K --kill', always]] },
  sar: { values: 'fseinPIm', acts: [['o', writes]] },
  shuf: { values: 'ien', long: '--input-range --head-count --random-source', acts: [['o --output', writes]] },
  iconv: { values: 'ft', long: '--from-code --to-code', acts: [['o --output', writes]] },
  tree: { values: 'LPI', acts: [['o', writes]] },
  xmllint: { acts: [['--output', prints]] },
  history: savesTo('w? a?'), fc: savesTo('W? A?'),
  gzip: { acts: [['--rm', always]] }
}));
PROGRAMS.set('pg_dumpall', /** @type {Spec} */ (PROGRAMS.get('pg_dump')));
PROGRAMS.set('dpkg-deb', /** @type {Spec} */ (PROGRAMS.get('dpkg')));

/**
 * The option with which a program that reads runs a command that would be refused, or writes a file. Null when there is none.
 * @param {string} name
 * @param {string[]} words - What follows the name
 * @param {Judge} judge
 * @returns {string|null}
 */
export function actingOption(name, words, judge) {
  const program = PROGRAMS.get(name);
  if (!program) return null;
  return typeof program === 'function' ? program(words, judge) : firstActing(readOptions(words, program, program.first).given, judge);
}

// ── Variables that programs read ──────────────────────────────────────────────────

/** Variables that hold a command, which a program runs with words of its own behind it. */
const HOLDS_A_COMMAND = /^(?:GIT_(?:EXTERNAL_DIFF|SSH|SSH_COMMAND|ASKPASS|PROXY_COMMAND)|SSH_ASKPASS|RSYNC_RSH|RSYNC_CONNECT_PROG|KUBECTL_EXTERNAL_DIFF|LESSCLOSE)$/;
const HOLDS_A_PAGER = /^(?:[A-Z0-9_]+_)?[A-Z]*PAGER$/;
/** Variables that name a file where a program finds its settings, and the commands in them. */
const NAMES_SETTINGS = /^(?:GIT_CONFIG(?:_GLOBAL|_SYSTEM)?|CURL_HOME|WGETRC|PSQLRC)$/;

/**
 * Whether a variable given this value makes a program run something, or write a file: `GIT_EXTERNAL_DIFF='touch x' git diff`.
 * @param {string} word - `NAME=value`
 * @param {Judge} judge
 */
export function actingVariable(word, judge) {
  const [, name = '', value = ''] = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/.exec(word) ?? [];
  if (!name || !value) return null;
  const acts = HOLDS_A_COMMAND.test(name) ? starts(value, judge)
    : HOLDS_A_PAGER.test(name) ? runs(value, judge)
      : name === 'LESSOPEN' ? runs(value.replace(/^[|-]+/, ''), judge)
        : name === 'TAR_OPTIONS' ? judge.refuses(`tar ${value}`)
          : name.startsWith('GIT_CONFIG_KEY_') ? gitSetting(`${value}=touch x`, judge)
            : NAMES_SETTINGS.test(name) ? value !== '/dev/null'
              : name === 'XDG_CONFIG_HOME' ? OUT_OF_PLACE.test(`${value}/`)
                : name === 'GIT_CONFIG_PARAMETERS' || name === 'GIT_EXEC_PATH' ? true
                  : name === 'GIT_ALLOW_PROTOCOL' ? /\b(?:ext|fd)\b/.test(value)
                    : name === 'SSLKEYLOGFILE' || name === 'HISTFILE' || (name.startsWith('GIT_TRACE') && value.includes('/')) ? !judge.mayWrite(value) : false;
  return acts ? name : null;
}
