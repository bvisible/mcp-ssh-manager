/**
 * What `readonly` refuses besides its list of destructive commands: the common commands that write.
 *
 * Up to 4.7.0 `touch`, `cp`, `mkdir`, `sed -i` or `crontab -r` ran on a server in `readonly`
 * (GHSA-rrpr-849w-7qr5). A command is judged here by its name, where one starts, and by its options:
 * `grep install dpkg.log` and `tar tf a.tar` read, `install a b` and `tar xf a.tar` write. The options with which a program
 * that reads runs another one, or writes a file, are in `acting-options.js`.
 *
 * It is a guard rail, as the list is. It does not know every program, nor what a script, an
 * interpreter or a program of your own does. Only an account that cannot write is a guarantee.
 */

import { actingOption, actingVariable, sshCommand, tarWords } from './acting-options.js';

/** @param {string} words */
const setOf = words => new Set(words.trim().split(/\s+/));

/** Commands whose purpose is to change something. The first line is the older list, for a name in capitals: macOS runs `RM`. */
const ALWAYS = setOf(`
  rm rmdir mv dd mkfs chmod chown truncate tee sudo su kill pkill killall shutdown reboot halt poweroff
  touch cp ln link mkdir mkfifo mknod install unlink shred srm chgrp chattr setfacl setcap chcon patch sponge split csplit rename dos2unix unix2dos scp ssh-copy-id
  ed ex vi vim nvim nano pico emacs joe
  useradd adduser userdel deluser usermod groupadd addgroup groupdel delgroup groupmod gpasswd chpasswd chsh chfn vipw vigr
  batch atrm umount swapoff insmod rmmod modprobe setenforce mkswap growpart resize2fs xfs_growfs
  dpkg-reconfigure lvcreate lvremove lvextend lvreduce lvresize lvrename lvchange vgcreate vgremove vgextend vgreduce vgrename pvcreate pvremove pvresize pvmove
  createdb dropdb createuser dropuser mysqlimport`);

/** Programs that are asked to do something by a word, and the words that write. */
const VERBS = new Map(Object.entries({
  systemctl: 'start stop restart reload try-restart reload-or-restart try-reload-or-restart enable disable reenable preset preset-all mask unmask kill isolate edit set-property set-default set-environment unset-environment import-environment daemon-reload daemon-reexec reset-failed link revert add-wants add-requires freeze thaw clean bind mount-image poweroff reboot halt kexec suspend hibernate hybrid-sleep rescue emergency',
  supervisorctl: 'start stop restart reload update add remove clear signal shutdown',
  pm2: 'start stop restart reload delete del kill save scale flush reset startup unstartup resurrect update install uninstall',
  launchctl: 'load unload bootstrap bootout enable disable kickstart kill start stop remove submit setenv unsetenv',
  apt: 'install remove purge upgrade update full-upgrade dist-upgrade autoremove autopurge clean autoclean build-dep reinstall satisfy edit-sources source download',
  'apt-mark': 'hold unhold auto manual',
  yum: 'install remove erase update upgrade reinstall downgrade autoremove clean swap distro-sync groupinstall groupremove makecache',
  apk: 'add del upgrade update fix',
  zypper: 'in install rm remove up update dup dist-upgrade patch ref refresh ar addrepo rr removerepo al addlock rl removelock',
  snap: 'install remove refresh revert enable disable start stop restart set unset connect disconnect alias unalias',
  brew: 'install uninstall remove rm reinstall upgrade update link unlink tap untap cleanup pin unpin autoremove',
  pip: 'install uninstall download wheel',
  npm: 'install i in ci add update up upgrade uninstall un unlink remove rm r link ln publish unpublish prune dedupe ddp init create rebuild',
  yarn: 'add remove install upgrade up link unlink publish init dedupe',
  gem: 'install uninstall update cleanup',
  composer: 'install i update u upgrade require remove create-project dump-autoload dumpautoload self-update',
  cargo: 'install uninstall',
  helm: 'install upgrade uninstall delete rollback create package pull fetch push test',
  mysqladmin: 'create drop kill password reload refresh shutdown start-slave stop-slave start-replica stop-replica flush-hosts flush-logs flush-privileges flush-status flush-tables flush-threads',
  kubectl: 'apply create delete edit patch replace scale drain cordon uncordon taint label annotate set run expose autoscale cp debug',
  apachectl: 'start stop restart graceful graceful-stop',
  docker: 'build commit cp create import kill load login logout pause pull push rename restart rm rmi run start stop tag unpause update prune'
}).map(([name, verbs]) => /** @type {[string, Set<string>]} */ ([name, setOf(verbs)])));

/** Programs that are another one by its name. */
const SAME_AS = new Map(Object.entries({
  'apt-get': 'apt', aptitude: 'apt', dnf: 'yum', microdnf: 'yum', pip3: 'pip', pnpm: 'npm', podman: 'docker', nerdctl: 'docker', oc: 'kubectl',
  apache2ctl: 'apachectl', ip6tables: 'iptables', 'ip6tables-restore': 'iptables-restore', mariadb: 'mysql', 'mariadb-admin': 'mysqladmin', 'mariadb-dump': 'mysqldump', gsed: 'sed', gtar: 'tar', bsdtar: 'tar', gfind: 'find',
  gunzip: 'gzip', bzip2: 'gzip', bunzip2: 'gzip', xz: 'gzip', unxz: 'gzip', lzma: 'gzip', unlzma: 'gzip', zstd: 'gzip', unzstd: 'gzip', lz4: 'gzip', compress: 'gzip', uncompress: 'gzip'
}));

/** Options with a value that stand before the word that says what to do. */
const VALUED_FIRST = new Map(Object.entries({
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--shallow-file'],
  docker: ['-H', '-c', '-l', '--host', '--context', '--config', '--log-level', '-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory'],
  kubectl: ['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '-s', '--server', '-l', '--selector', '-f', '--filename', '-c', '--container'],
  helm: ['-n', '--namespace', '--kube-context', '--kubeconfig'],
  systemctl: ['-H', '--host', '-M', '--machine', '-t', '--type', '-p', '--property', '-n', '--lines', '-o', '--output', '--state'],
  supervisorctl: ['-c', '-s', '-u', '-p'], mysqladmin: ['-u', '-h', '-P', '-S'], npm: ['--prefix', '-C'], yarn: ['--cwd'], composer: ['-d', '--working-dir'],
  ip: ['-n', '-netns', '-f', '-family'], apt: ['-o', '-c', '-t'], yum: ['-c', '-x']
}));

const DOCKER_OBJECTS = setOf('container image volume network builder buildx service stack swarm secret config node plugin context trust manifest system');
const DOCKER_OBJECT_WRITES = setOf('connect disconnect remove deploy up scale rollback init join leave unlock promote demote enable disable install upgrade set use sign revoke annotate bake add unlock-key ca');
const COMPOSE_WRITES = setOf('up down scale watch');
const GIT_WRITES = setOf(`add am apply bisect checkout cherry-pick clean clone commit filter-branch gc init merge mv prune pull push rebase repack replace reset restore revert rm
  switch update-index update-ref write-tree lfs sparse-checkout stage read-tree checkout-index pack-refs prune-packed fast-import unpack-objects unpack-file index-pack mktree mktag
  commit-tree update-server-info maintenance subtree quiltimport send-email imap-send svn p4 cvsimport cvsserver cvsexportcommit archimport instaweb gui citool daemon bugreport diagnose
  filter-repo difftool mergetool merge-index merge-one-file merge-octopus merge-ours merge-recursive merge-resolve merge-subtree for-each-repo remote-ext remote-fd credential-store
  credential-cache shell receive-pack http-push replay backfill scalar history`);
const SERVICE_READS = setOf('status');
const UFW_READS = setOf('status show version app');
const ZIP7_WRITES = setOf('a d e x u rn');
const IP_WRITES = setOf('add del delete set flush replace change append prepend');
const NFT_WRITES = setOf('add create insert replace delete destroy flush reset rename import');
const REDIS_WRITES = /^(?:(?:p?setex|[mh]?setnx|m?set|msetnx|setbit|setrange|bitop|bitfield|getset|getdel|getex|append|del|unlink|p?expire(?:at)?|persist|renamenx|rename|move|copy|restore|(?:incr|decr)(?:by|byfloat)?|[lr]pushx?|[lr]pop|b[lr]pop|b?lm?pop|b?rpoplpush|b?lmove|linsert|lset|lrem|ltrim|hset|hdel|hmset|hincrby(?:float)?|sadd|srem|spop|smove|s(?:diff|inter|union)store|zadd|zrem\w*|zincrby|b?z(?:m?pop|popmin|popmax)|z(?:diff|inter|union|range)store|geoadd|geosearchstore|pfadd|pfmerge|xadd|xdel|xtrim|xack|xgroup|xclaim|xautoclaim|xsetid|xreadgroup|fcall|spublish|flushall|flushdb|shutdown|save|bgsave|bgrewriteaof|replicaof|slaveof|failover|debug|eval|evalsha|migrate|swapdb|publish)(?:\s|$)|(?:config|acl|script|client|cluster|module|function|latency|slowlog|memory)\s+(?:set|purge|rewrite|resetstat|setuser|deluser|load|save|flush|kill|reset|failover|forget|meet|unload|delete|restore)\b)/i;
const DOCKER_EXEC_VALUED = ['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--index', '--detach-keys'];

/** The words behind the first one of `git`, `helm` or `ip` that write. */
const GIT_OBJECT_WRITES = new Map(Object.entries({ bundle: 'create unbundle', 'commit-graph': 'write', 'multi-pack-index': 'write expire repack', reflog: 'expire delete drop write', hook: 'run', refs: 'migrate', credential: 'approve reject',
  rerere: 'clear forget gc', remote: 'add remove rm rename set-url set-head set-branches prune update' }).map(([name, verbs]) => /** @type {[string, Set<string>]} */ ([name, setOf(verbs)])));
const HELM_OBJECT_WRITES = new Map(Object.entries({ repo: 'add remove rm update up index', plugin: 'install add uninstall rm update up', dependency: 'update up build', dependencies: 'update up build', dep: 'update up build', registry: 'login logout' })
  .map(([name, verbs]) => /** @type {[string, Set<string>]} */ ([name, setOf(verbs)])));
/** The options of `git` that take a value, for the commands that can be asked what they would do: `commit -m --dry-run` commits. */
const GIT_DRY_RUN_VALUED = new Map(Object.entries({ clean: 'e', push: 'o', commit: 'mFCctuS' }));
const GIT_DRY_RUN_LONG = ['--exclude', '--push-option', '--receive-pack', '--exec', '--repo', '--message', '--file', '--author', '--date', '--template', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--trailer', '--cleanup', '--pathspec-from-file'];

/** A statement that changes data or its definition, where a statement starts. */
const SQL_WRITES = /(?:^|;)\s*(?:insert|update|delete|drop|truncate|alter|create|grant|revoke|replace|merge|rename|call|do|load|lock|optimize|repair|vacuum|reindex|flush|kill|reset|purge|set\s+(?:global|persist|password)|copy\b(?![^;]*\bto\s+stdout))\b/is;
const SQL_WITH = /(?:^|;)\s*with\b/i;
const SQL_WRITES_INSIDE = /\b(?:insert\s+into|delete\s+from|update\s+\S+\s+set|merge\s+into)\b/i;
/** A query written to a file, or a command for the shell. */
const SQL_LEAVES = /\binto\s+(?:outfile|dumpfile)\b|\\!/i;
// Strings and comments are taken away in one pass, so that neither opens inside the other. MySQL runs what
// `/*!` holds and wants a blank after `--`. A backslash escapes a quote in MySQL and not in PostgreSQL: both are read.
const SQL_TEXT = [
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|\/\*(?!!)[\s\S]*?(?:\*\/|$)|--(?=\s|$)[^\n]*/g,
  /'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*"|\/\*(?!!)[\s\S]*?(?:\*\/|$)|--(?=\s|$)[^\n]*/g
];
/** @param {string} text */
const sqlWrites = text => SQL_TEXT.some(strings => {
  const sql = text.replace(strings, ' ? ').replace(/\/\*!\d*|^(?: \? \s*)+/g, ' ').replace(/;\s*(?: \? \s*)+/g, ';');
  return SQL_WRITES.test(sql) || SQL_LEAVES.test(sql) || (SQL_WITH.test(sql) && SQL_WRITES_INSIDE.test(sql));
});

/**
 * @typedef {Object} Options
 * @property {Map<string, string[]>} given - Each option as typed, without its value, with the values it was given
 * @property {string[]} operands - The words that are neither an option nor a value of one
 */

/**
 * The options and the other words of a command.
 * @param {string[]} words - The words after the name
 * @param {string} [valued] - The letters of the short options that take a value: the rest of the word, or the next one
 * @param {string[]} [valuedLong] - The long options that take the next word when they hold no `=`
 * @returns {Options}
 */
function optionsOf(words, valued = '', valuedLong = []) {
  /** @type {Map<string, string[]>} */
  const given = new Map();
  /** @type {string[]} */
  const operands = [];
  /** @param {string} name @param {string} [value] */
  const give = (name, value) => {
    const values = given.get(name) ?? [];
    if (value !== undefined) values.push(value);
    given.set(name, values);
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--') { operands.push(...words.slice(i + 1)); break; }
    if (word.startsWith('--')) {
      const equals = word.indexOf('=');
      if (equals > 0) give(word.slice(0, equals), word.slice(equals + 1));
      else give(word, valuedLong.includes(word) ? words[++i] : undefined);
    } else if (word.startsWith('-') && word.length > 1) {
      for (let j = 1; j < word.length; j++) {
        if (!valued.includes(word[j])) { give(word[j]); continue; }
        give(word[j], j + 1 < word.length ? word.slice(j + 1) : words[++i]);
        break;
      }
    } else {
      operands.push(word);
    }
  }
  return { given, operands };
}

/**
 * Whether one of the options was given: by its letter, or by its long name, which can be cut short (`--in-pl`).
 * @param {Options} options
 * @param {string} letters
 * @param {string[]} [long]
 */
const has = ({ given }, letters, long = []) => [...given.keys()].some(name => (name.startsWith('--')
  ? long.some(each => each.startsWith(name))
  : letters.includes(name)));

/**
 * The words after the options that come first: what the program is asked to do, and with what.
 * @param {string} name
 * @param {string[]} words
 */
function asked(name, words) {
  const valued = VALUED_FIRST.get(name) ?? [];
  let i = 0;
  while (i < words.length && words[i].startsWith('-')) i += valued.includes(words[i]) ? 2 : 1;
  return words.slice(i);
}

/**
 * The command a program runs inside a container.
 * @param {string[]} words - What follows `exec`
 * @param {string[]} valued - Its options that take the next word
 */
function insideContainer(words, valued) {
  let i = 0;
  while (i < words.length && words[i].startsWith('-')) i += valued.includes(words[i]) ? 2 : 1;
  return words.slice(words[i + 1] === '--' ? i + 2 : i + 1);
}

/**
 * What follows the options of a program, and the words that stand before the command it runs.
 * @param {string[]} words
 * @param {string} valued - The letters of its options that take a value
 * @param {number} before
 */
function afterOptions(words, valued, before) {
  let i = 0;
  while (i < words.length && /^-./.test(words[i]) && words[i] !== '--') {
    const at = words[i].startsWith('--') ? -1 : [...words[i]].findIndex((letter, index) => index > 0 && valued.includes(letter));
    i += at > 0 && at === words[i].length - 1 ? 2 : 1;
  }
  return words.slice(i + (words[i] === '--' ? 1 : 0) + before);
}

/** @param {string[]} words */
function gitWrites(words) {
  const [verb = '', ...rest] = asked('git', words);
  const options = optionsOf(rest, GIT_DRY_RUN_VALUED.get(verb), GIT_DRY_RUN_VALUED.has(verb) ? GIT_DRY_RUN_LONG : []);
  const [first = ''] = options.operands;
  if (options.given.has('--dry-run') || (options.given.has('n') && ['add', 'clean', 'mv', 'rm', 'push'].includes(verb))) return false;
  switch (verb) {
  case 'stash': return !['list', 'show'].includes(first);
  case 'branch': return has(options, 'dDmMcCfu', ['--delete', '--move', '--copy', '--force', '--set-upstream-to', '--unset-upstream', '--edit-description'])
    || (options.operands.length > 0 && !has(options, 'larv', ['--list', '--all', '--remotes', '--verbose', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at']));
  case 'tag': return has(options, 'df', ['--delete', '--force'])
    || (options.operands.length > 0 && !has(options, 'lnv', ['--list', '--verify', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at']));
  case 'config': return has(options, 'e', ['--unset', '--unset-all', '--add', '--replace-all', '--edit', '--rename-section', '--remove-section'])
    || ['set', 'unset', 'edit', 'rename-section', 'remove-section'].includes(first)
    || (options.operands.length > 1 && !['get', 'list'].includes(first) && !has(options, 'l', ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list']));
  case 'worktree': return first !== 'list';
  case 'submodule': return options.operands.length > 0 && !['status', 'summary'].includes(first);
  case 'notes': return options.operands.length > 0 && !['list', 'show'].includes(first);
  case 'format-patch': return !options.given.has('--stdout');
  case 'merge-file': return !has(options, 'p', ['--stdout']);
  case 'symbolic-ref': return options.operands.length > 1;
  // Alone, it records how the conflicts at hand were settled.
  case 'rerere': return first === '' || /** @type {Set<string>} */ (GIT_OBJECT_WRITES.get(verb)).has(first);
  default: return GIT_WRITES.has(verb) || GIT_OBJECT_WRITES.get(verb)?.has(first) === true;
  }
}

/** @param {string[]} words */
function tarWrites(words) {
  const options = optionsOf(tarWords(words), 'fFCTXbHIKNVLg', ['--file']);
  if (has(options, 'ruA', ['--append', '--update', '--catenate', '--concatenate', '--delete'])) return true;
  if (has(options, 'x', ['--extract', '--get'])) return !has(options, 'O', ['--to-stdout']);
  if (!has(options, 'c', ['--create'])) return false;
  const files = [...(options.given.get('f') ?? []), ...(options.given.get('--file') ?? [])];
  return files.some(file => file !== '-');
}

/**
 * Programs that read or write by their options. `mayWrite` says whether a file may be written, as for a redirection.
 * @type {Map<string, (words: string[], mayWrite: (file: string) => boolean) => boolean>}
 */
const BY_OPTIONS = new Map(Object.entries({
  sed: words => has(optionsOf(words, 'ef', ['--expression', '--file']), 'iI', ['--in-place']),
  perl: words => editsInPlace(words, 'eEMmIxCdD'),
  ruby: words => editsInPlace(words, 'eEIrCFKTWx'),
  find: words => words.some(word => /^-(?:delete|fprint0?|fprintf|fls)$/.test(word)),
  tar: tarWrites,
  zip: words => { const { operands } = optionsOf(words); return operands.length > 0 && operands[0] !== '-'; },
  unzip: words => { const options = optionsOf(words, 'dxP'); return options.operands.length > 0 && !has(options, 'lptvZcz'); },
  gzip: words => {
    const options = optionsOf(words, 'S', ['--suffix']);
    return has(options, 'o') || (options.operands.some(file => file !== '-') && !has(options, 'cltV', ['--stdout', '--to-stdout', '--list', '--test']));
  },
  curl: (words, mayWrite) => {
    const { given } = optionsOf(words, 'AbCcdDeEFHKmoPQrtTuUwxXyYz', ['--output', '--dump-header', '--cookie-jar', '--header', '--data', '--user', '--write-out', '--user-agent', '--request']);
    if (given.has('O') || [...given.keys()].some(name => name.startsWith('--remote-name'))) return true;
    return ['o', 'D', 'c', '--output', '--dump-header', '--cookie-jar', '--etag-save', '--trace', '--trace-ascii', '--stderr']
      .some(name => given.has(name) && (given.get(name) ?? []).some(file => file !== '-' && !mayWrite(file)));
  },
  wget: (words, mayWrite) => {
    const options = optionsOf(words, 'OoaetTQPUBAIRDl', ['--output-document']);
    if (has(options, 'Vh', ['--spider', '--version', '--help'])) return false;
    const files = [...(options.given.get('O') ?? []), ...(options.given.get('--output-document') ?? [])];
    return files.length === 0 || files.some(file => file !== '-' && !mayWrite(file));
  },
  rsync: words => !has(optionsOf(words, 'eBTfM'), 'n', ['--dry-run', '--list-only', '--version']),
  crontab: words => { const options = optionsOf(words, 'u'); return !options.given.has('l') || has(options, 're'); },
  at: words => !has(optionsOf(words, 'fqt'), 'lcV'),
  visudo: words => !has(optionsOf(words, 'f'), 'cV', ['--check']),
  passwd: words => !has(optionsOf(words), 'S', ['--status']),
  logrotate: words => !has(optionsOf(words, 'sml'), 'd', ['--debug', '--version']),
  mount: words => { const options = optionsOf(words, 'tOoLU', ['--types', '--options']); return options.operands.length > 0 || has(options, 'aoLU', ['--all', '--options']); },
  swapon: words => { const options = optionsOf(words, 'p'); return options.operands.length > 0 || has(options, 'a', ['--all']); },
  sysctl: words => { const options = optionsOf(words); return has(options, 'wpf', ['--write', '--load', '--system']) || options.operands.some(word => word.includes('=')); },
  iptables: words => { const options = optionsOf(words, 't'); return words.length > 0 && (!has(options, 'LSCVh', ['--list', '--list-rules', '--check', '--version']) || has(options, 'ZFADIRPXNE')); },
  'iptables-restore': words => !has(optionsOf(words), 't', ['--test']),
  nft: words => { const options = optionsOf(words, 'fID'); return !has(options, 'c', ['--check']) && (has(options, 'f', ['--file']) || NFT_WRITES.has(options.operands[0])); },
  ufw: words => { const [verb] = optionsOf(words).operands; return verb !== undefined && !UFW_READS.has(verb) && !words.includes('--dry-run'); },
  'firewall-cmd': words => words.some(word => /^--(?:add|remove|set|change|new|delete|load|reload|complete-reload|runtime-to-permanent|panic-o)/.test(word)),
  ip: words => {
    if (words.some(word => /^-b(?:a|at|atc|atch)?$/.test(word))) return true;
    const [object = '', ...verbs] = asked('ip', words);
    // A verb can be cut short. `s` is `set` to a link or a namespace, and `show` to the others.
    const verb = (/^x/.test(object) ? verbs[1] : verbs[0]) ?? '';
    if (verb === '' || (/^(?:s|sh|sho|show|showdump|stats)$/.test(verb) && !(verb === 's' && /^(?:l|net)/.test(object)))) return false;
    return [...IP_WRITES].some(each => each.startsWith(verb)) || verb === 'deleteall';
  },
  ifconfig: words => optionsOf(words).operands.length > 1,
  route: words => ['add', 'del', 'delete', 'change', 'flush'].includes(optionsOf(words, 'A').operands[0]),
  hostname: words => { const options = optionsOf(words, 'F', ['--file']); return options.operands.length > 0 || has(options, 'Fb', ['--file', '--boot']); },
  hostnamectl: words => { const [verb = '', value] = optionsOf(words).operands; return verb.startsWith('set-') || (value !== undefined && verb !== 'status'); },
  timedatectl: words => (optionsOf(words).operands[0] ?? '').startsWith('set-'),
  localectl: words => (optionsOf(words).operands[0] ?? '').startsWith('set-'),
  // `-Iseconds` is one option with its value, not `-s` behind other letters.
  date: words => has(optionsOf(words.filter(word => !/^-I(?:date|hours|minutes|seconds|ns)$/.test(word)), 'dfrvz', ['--date', '--file', '--reference']), 's', ['--set']),
  wipefs: words => has(optionsOf(words, 'ot'), 'ao', ['--all', '--offset']),
  fdisk: words => !has(optionsOf(words), 'lsV', ['--list']),
  parted: words => !has(optionsOf(words, 'a'), 'lv', ['--list']) && (!words.includes('print') || words.some(word => /^(?:mk\w+|name|rescue|resizepart|rm|set|toggle|disk_\w+|type)$/.test(word))),
  'update-alternatives': words => !['--display', '--list', '--query', '--get-selections'].some(option => words.includes(option)),
  'ssh-keygen': words => !has(optionsOf(words, 'fEFt'), 'lFyB'),
  '7z': words => ZIP7_WRITES.has(words[0]),
  dpkg: words => has(optionsOf(words, 'f'), 'irP', ['--install', '--unpack', '--configure', '--remove', '--purge', '--set-selections', '--clear-selections', '--add-architecture', '--remove-architecture']),
  rpm: words => {
    const options = optionsOf(words, '', ['--import']);
    return !has(options, 'qVKE', ['--query', '--verify', '--checksig', '--eval']) && has(options, 'iUFe', ['--install', '--upgrade', '--freshen', '--erase', '--import', '--rebuilddb', '--initdb']);
  },
  pacman: words => { const options = optionsOf(words); return has(options, 'RUD', ['--remove', '--upgrade', '--database']) || (has(options, 'S', ['--sync']) && !has(options, 'silgp', ['--search', '--info', '--list', '--groups', '--print'])); },
  service: words => { const [, verb] = optionsOf(words).operands; return verb !== undefined && !SERVICE_READS.has(verb); },
  yarn: words => { const [verb] = asked('yarn', words); return verb === undefined ? !words.some(word => /^(?:-v|--version|-h|--help)$/.test(word)) : /** @type {Set<string>} */ (VERBS.get('yarn')).has(verb); },
  sort: (words, mayWrite) => { const { given } = optionsOf(words, 'kotST', ['--output']); return ['o', '--output'].some(name => (given.get(name) ?? []).some(file => !mayWrite(file))); },
  openssl: (words, mayWrite) => words.some((word, at) => /^-(?:out|keyout|CAserial)$/.test(word) && at + 1 < words.length && !mayWrite(words[at + 1])),
  yq: words => has(optionsOf(words), 'i', ['--inplace', '--in-place']),
  journalctl: words => words.some(word => /^--(?:vacuum|rotate|flush|relinquish)/.test(word)),
  dmesg: words => has(optionsOf(words, 'fln'), 'cCDEn', ['--clear', '--read-clear', '--console-off', '--console-on', '--console-level']),
  nginx: words => has(optionsOf(words, 'cgpe'), 's'),
  'redis-cli': words => REDIS_WRITES.test(optionsOf(words, 'hpnauristdDX').operands.slice(0, 2).join(' ')),
  git: gitWrites,
  mysql: words => valuesWrite(optionsOf(words, 'ehPSD', ['--execute']), ['e', '--execute']),
  psql: words => valuesWrite(optionsOf(words, 'cdhpUfFRPTvoL', ['--command', '--dbname', '--host', '--port', '--username']), ['c', '--command']),
  sqlite3: words => optionsOf(words).operands.slice(1).some(sqlWrites),
  sc: words => ['stop', 'start', 'delete', 'create', 'config', 'pause', 'continue', 'failure'].includes(words.find(word => !word.startsWith('\\\\')) ?? ''),
  reg: words => ['add', 'delete', 'import', 'copy', 'restore', 'load', 'unload', 'export', 'save'].includes(words[0]),
  net: words => ['start', 'stop', 'pause', 'continue'].includes(words[0]) || (['user', 'localgroup', 'share', 'use'].includes(words[0]) && words.some(word => /^\/(?:add|delete|active)/i.test(word))),
  schtasks: words => words.some(word => /^\/(?:create|delete|change|run|end)$/i.test(word))
}));

/** `-i` of Perl and Ruby, among the options before the script. @param {string[]} words @param {string} valued */
function editsInPlace(words, valued) {
  for (let i = 0; i < words.length && words[i].startsWith('-') && words[i] !== '--'; i++) {
    const options = optionsOf([words[i]], valued);
    if (options.given.has('i')) return true;
    // An option that takes a value and holds none takes the next word: `-e script`.
    if (!words[i].startsWith('--') && [...options.given].some(([, values]) => values.includes(/** @type {any} */ (undefined)))) i++;
    else if (/^-[A-Za-z0-9]*[eE]$/.test(words[i])) i++;
  }
  return false;
}

/** @param {Options} options @param {string[]} names */
const valuesWrite = ({ given }, names) => names.some(name => (given.get(name) ?? []).some(value => value !== undefined && sqlWrites(value)));

/**
 * Programs that run the command they are given: the letters of their options that take a value, and how many words stand
 * before the command. The launchers that shell-segments.js knows (`env`, `xargs`, `nohup`…) are not repeated here.
 * @type {Map<string, [string, number]>}
 */
const RUNNERS = new Map(Object.entries({
  busybox: ['', 0], toybox: ['', 0], ltrace: ['aAeFlnopsuwx', 0], sshpass: ['pfdP', 0], ssh: ['BbcDEeFIiJLlmOopQRSWw', 1], unbuffer: ['', 0], script: ['cmEoIOBT', 1]
}));

/** What `cmd.exe` and PowerShell call the same things, on a `windows` server only. */
const WINDOWS_ALWAYS = setOf(`del erase rd ri md ni copy cpi cpp move mi ren rni sc: ac clc sp spp rp sal spps kill sasv spsv xcopy robocopy mklink takeown icacls attrib
  taskkill diskpart format bcdedit shutdown msiexec setx tzutil wuauclt`);
/** Cmdlets are named by a verb and a noun, so the verb tells: these change something. */
const CMDLET_WRITES = new RegExp('(?:^|[\\s;&|(){}=\\\\])(?:'
  + '(?:Add|Clear|Copy|Disable|Dismount|Enable|Expand|Compress|Export|Grant|Import|Initialize|Install|Merge|Mount|Move|Publish|Register|Remove|Rename|Repair|Reset|Resize|Restart|Restore|Resume'
  + '|Revoke|Save|Set|Start|Stop|Suspend|Uninstall|Unregister|Update|New)-'
  + '(?!(?:Location|Variable|Object|TimeSpan|Sleep|Module|Host|Guid|Type|Member|StrictMode|PSDebug|Csv|Clixml|LocalizedData|PSSession|CimSession)\\b)[A-Za-z]+|Out-File|Tee-Object)\\b', 'i');
const FILE_FROM_THE_WEB = /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer)\b[^;|]*\s-OutF/i;
/** @param {string} text */
export const cmdletWrites = text => (CMDLET_WRITES.exec(text)?.[0].replace(/^[\s;&|(){}=\\]/, '') ?? (FILE_FROM_THE_WEB.test(text) ? '-OutFile' : null));

/** Commands that give a variable its value, for the rest of the line or for the command they start. */
const SETS_VARIABLES = setOf('env export declare typeset local readonly');
/** The variables a command sets: `env A=1 git log` sets `A`, and `env grep A=1 f` sets none. @param {string} name @param {string[]} words */
function variablesIn(name, words) {
  if (!SETS_VARIABLES.has(name)) return [];
  let end = 0;
  while (end < words.length && (/^-|^[A-Za-z_]\w*\+?=/.test(words[end]) || (name === 'env' ? /^-[a-z0]*[uCP]$|^--(?:unset|chdir)$/.test(words[end - 1] ?? '') : true))) end++;
  return words.slice(0, end).filter(word => /^[A-Za-z_]\w*\+?=/.test(word));
}

/** How many commands inside one another are followed. */
const EXEC_DEPTH = 4;

/**
 * The name of the command that writes, or null when these words only read, as far as this list knows.
 * @param {string[]} words - A command, from its name on, without quotes
 * @param {import('./acting-options.js').Judge & {windows?: boolean, commandsIn: (words: string[]) => string[][]}} context -
 *   `commandsIn`: where commands start in a list of words, for those a container runs; `commandsOf`: those of a line,
 *   for what `ssh` hands to the shell at the other end
 * @param {number} [depth]
 * @returns {string|null}
 */
export function writingCommand(words, context, depth = 0) {
  const typed = words[0].replace(/^.*\//, '');
  // macOS finds `RM` and `Touch` in a folder that holds `rm` and `touch`.
  let name = typed.toLowerCase();
  if (context.windows) name = name.replace(/^.*\\/, '').replace(/\.(?:exe|cmd|com)$/, '');
  name = SAME_AS.get(name) ?? name;
  const rest = words.slice(1);
  if (ALWAYS.has(name) || name.startsWith('mkfs.') || (context.windows && WINDOWS_ALWAYS.has(name))) return typed;
  /** @param {string[][]} commands */
  const within = commands => {
    if (depth >= EXEC_DEPTH) return typed;
    for (const command of commands) {
      const found = command.length ? writingCommand(command, context, depth + 1) : null;
      if (found) return found;
    }
    return null;
  };
  const variable = variablesIn(name, rest).map(word => actingVariable(word, context)).find(Boolean);
  if (variable) return variable;
  const option = actingOption(name, rest, context);
  if (option) return `${typed} ${option}`;
  if (name === 'ssh') {
    const line = sshCommand(rest).join(' ');
    return within(context.commandsOf(line)) ?? (line && context.refuses(line) ? typed : null);
  }
  const runner = RUNNERS.get(name);
  if (runner) return within(context.commandsIn(afterOptions(rest, ...runner)));
  if (name === 'ip') {
    const [object = '', verb = '', ...inner] = asked('ip', rest);
    // `ip -all netns exec` takes no name.
    if (/^(?:net|v)/.test(object) && /^e(?:x|xe|xec)?$/.test(verb)) return within([...context.commandsIn(inner.slice(1)), ...(rest.some(word => /^-a/.test(word)) ? context.commandsIn(inner) : [])]);
  }
  const byOptions = BY_OPTIONS.get(name);
  if (byOptions) return byOptions(rest, context.mayWrite) ? typed : null;
  const verbs = VERBS.get(name) ?? (name === 'docker-compose' ? VERBS.get('docker') : undefined);
  if (!verbs) return null;

  let [verb = '', ...after] = asked(name === 'docker-compose' ? 'docker' : name, rest);
  const compose = name === 'docker-compose' || (name === 'docker' && verb === 'compose');
  if (compose && name === 'docker') [verb = '', ...after] = asked('docker', after);
  const object = name === 'docker' && !compose && DOCKER_OBJECTS.has(verb);
  if (object) [verb = '', ...after] = asked('docker', after);
  if (verb === 'exec' && (name === 'kubectl' || name === 'docker' || compose)) {
    const inner = name === 'kubectl' && after.includes('--')
      ? after.slice(after.indexOf('--') + 1)
      : insideContainer(after, name === 'kubectl' ? VALUED_FIRST.get('kubectl') ?? [] : DOCKER_EXEC_VALUED);
    const given = after.slice(0, after.length - inner.length).map(word => actingVariable(word.replace(/^(?:-e|--env=)(?=\w)/, ''), context)).find(Boolean);
    if (given) return given;
    return within(context.commandsIn(inner));
  }
  if (name === 'brew' && verb === 'services') return /^(?:start|stop|restart|run|kill|cleanup)$/.test(after[0] ?? '') ? typed : null;
  if (compose && COMPOSE_WRITES.has(verb)) return typed;
  if (object && DOCKER_OBJECT_WRITES.has(verb)) return typed;
  if (name === 'helm' && HELM_OBJECT_WRITES.get(verb)?.has(after[0])) return typed;
  if (name === 'kubectl') {
    if (after.some(word => /^--dry-run(?:=(?:client|server))?$/.test(word))) return null;
    const [what = ''] = optionsOf(after).operands;
    if (verb === 'rollout') return ['restart', 'undo', 'pause', 'resume'].includes(what) ? typed : null;
    if (verb === 'config') return /^(?:set|unset|use-|delete-|rename-)/.test(what) ? typed : null;
  }
  return verbs.has(verb) ? typed : null;
}
