/**
 * The files SSH Manager itself obeys. A transfer never writes them.
 *
 * `unrestricted` means the local side of a transfer is not filtered, and that
 * stays true everywhere but here. These files decide what an agent may do and
 * what runs on this machine: the vault (it holds the approval setting), the .env
 * and TOML (a PROXYCOMMAND runs locally), the hooks (local commands), the other
 * settings, and the code the engine runs. Written by `ssh_download`, they let an
 * agent switch off the gate that holds it, without being asked.
 *
 * Refused in every mode and under any transfer root. Open inside the manager
 * folder: `transfers`, and a transferRoot the operator put strictly inside it.
 *
 * Two names are the same place when the system says so (device and inode of what
 * exists, links followed the way the system follows them), so a link, another
 * case or another mount of one folder changes nothing. What does not exist yet
 * has no inode: those names are compared as the most lenient disk would.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { managerHome } from './config-paths.js';

// In the installed package: the code, and the pre-4.0 settings still read there.
const PROGRAM = ['src', 'cli', 'dist', 'scripts', 'profiles', 'node_modules', 'package.json', '.env',
  '.hooks-config.json', '.command-aliases.json', '.server-aliases.json', '.ssh-manager-profile', '.server-groups.json'];

// What npm writes beside a global install on Windows to start the two commands
// of this package. Elsewhere they are links, which the checks follow.
const SHIMS = ['mcp-ssh-manager.cmd', 'mcp-ssh-manager.ps1', 'ssh-manager.cmd', 'ssh-manager.ps1'];

// macOS also reaches any file by its inode number, which no check below can follow.
const BY_NUMBER = /^(\/System\/Volumes\/Data)?\/\.vol(\/|$)/i;

// Characters HFS+ leaves out when it compares two names.
const IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * One place on the disk: the nearest existing folder or file, and the names
 * from it down to the place.
 * @typedef {{id: string, below: string[]}} Anchor
 */

/**
 * A protected path, ready to be compared: where it is, and how it is seen from
 * every folder above it.
 * @typedef {{anchor: Anchor|undefined, places: Anchor[]}} Entry
 */

/**
 * @typedef {object} OwnFiles
 * @property {Entry[]} homes - Manager folders: everything in them, `transfers` apart
 * @property {Entry[]} files - Single files the engine obeys, wherever they are
 * @property {Entry[]} code - What the engine runs: folders and files, contents included
 * @property {string} transfers - The one folder of the manager home a transfer may use
 */

/**
 * Where a write to `target` would land: every link followed as the system follows
 * it, the last one too and even when it leads nowhere yet. What does not exist is
 * kept as written.
 * @param {string} target
 * @returns {string}
 */
function landing(target) {
  // Windows settles `..` on the text before it looks at the disk. The others
  // follow the link in front of it first, so `..` is applied during the walk.
  let text = target;
  if (process.platform === 'win32') text = path.resolve(target);
  else if (!path.isAbsolute(target)) text = `${process.cwd()}${path.sep}${target}`;
  let current = path.parse(text).root;
  const rest = text.slice(current.length).split(path.sep);
  let links = 0;
  while (rest.length) {
    const name = /** @type {string} */ (rest.shift());
    if (name === '' || name === '.') continue;
    if (name === '..') { current = path.dirname(current); continue; }
    const next = path.join(current, name);
    let aimed = null;
    try {
      if (fs.lstatSync(next).isSymbolicLink()) aimed = fs.readlinkSync(next);
    } catch { /* not there yet */ }
    if (aimed === null || ++links > 40) { current = next; continue; }
    const from = path.isAbsolute(aimed) ? path.parse(aimed).root : '';
    if (from) current = from;
    rest.unshift(...aimed.slice(from.length).split(path.sep));
  }
  return current;
}

/** @param {string} name - One path segment */
function fold(name) {
  // Windows ignores a stream suffix and trailing dots and spaces.
  const plain = process.platform === 'win32' ? name.split(':')[0].replace(/[. ]+$/, '') : name;
  // Lower, upper, lower: a long s, a capital sharp s or a ligature meets its plain letters.
  return plain.replace(IGNORED, '').normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFD');
}

/** @param {string} file */
function identity(file) {
  try {
    const { dev, ino } = fs.statSync(file, { bigint: true });
    return ino ? `${dev}:${ino}` : `path:${file}`;
  } catch { return null; }
}

/**
 * `file` seen from itself and from each folder above it, wherever that exists,
 * nearest first.
 * @param {string} file
 * @returns {Anchor[]}
 */
function placesOf(file) {
  const found = [];
  const below = [];
  for (let current = file; ; current = path.dirname(current)) {
    const id = identity(current);
    if (id) found.push({ id, below: [...below] });
    if (path.dirname(current) === current) return found;
    below.unshift(path.basename(current));
  }
}

/**
 * The names leading from a folder down to a file: [] when they are one place,
 * null when the file is neither the folder nor inside it.
 * @param {Anchor|undefined} folder
 * @param {Anchor[]} file - placesOf() the file
 * @returns {string[]|null}
 */
function within(folder, file) {
  if (!folder) return null;
  for (const place of file) {
    if (place.id !== folder.id || place.below.length < folder.below.length) continue;
    if (folder.below.every((name, index) => fold(place.below[index]) === fold(name))) {
      return place.below.slice(folder.below.length);
    }
  }
  return null;
}

/** @param {string} file - A landing() result @returns {Entry} */
function entry(file) {
  const places = placesOf(file);
  return { anchor: places[0], places };
}

/** Each path as written and as the disk resolves it. @param {(string|undefined)[]} list */
function entries(list) {
  const paths = list.filter(file => file !== undefined && file !== '')
    .flatMap(file => [path.resolve(/** @type {string} */ (file)), landing(/** @type {string} */ (file))]);
  return [...new Set(paths)].map(entry);
}

/** The links of a manager folder: a state file kept in a dotfiles repository. @param {string} home */
function linksIn(home) {
  try {
    return fs.readdirSync(home, { withFileTypes: true })
      .filter(item => item.isSymbolicLink() && item.name !== 'transfers')
      .map(item => path.join(home, item.name));
  } catch { return []; }
}

/**
 * Every folder Node looks in when the engine asks for a module: node_modules
 * beside it and above it, then the global ones. An optional dependency that is
 * absent is looked for in all of them.
 * @param {string} installRoot
 */
function moduleFolders(installRoot) {
  const folders = [];
  for (let current = installRoot; ; current = path.dirname(current)) {
    folders.push(path.basename(current) === 'node_modules' ? current : path.join(current, 'node_modules'));
    if (path.dirname(current) === current) break;
  }
  const prefix = path.dirname(process.execPath);
  return [
    ...folders,
    path.join(os.homedir(), '.node_modules'),
    path.join(os.homedir(), '.node_libraries'),
    path.join(process.platform === 'win32' ? prefix : path.dirname(prefix), 'lib', 'node'),
    ...(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean),
  ];
}

/** The desktop application that carries the engine, if this is one. @param {string} installRoot */
function application(installRoot) {
  const resources = path.dirname(installRoot);
  if (path.basename(installRoot) !== 'engine' || path.basename(resources).toLowerCase() !== 'resources') return [];
  const folder = path.dirname(resources);
  return [path.basename(folder) === 'Contents' ? path.dirname(folder) : folder];
}

/** @param {string} installRoot */
function shims(installRoot) {
  const modules = path.dirname(installRoot);
  if (path.basename(modules) !== 'node_modules') return [];
  return SHIMS.map(name => path.join(path.dirname(modules), name));
}

/**
 * What a transfer may not write, as the disk is now. Call it for each transfer.
 * @param {object} sources - Where this engine reads its settings and code from
 * @param {string} [sources.vaultPath]
 * @param {string} [sources.tomlPath]
 * @param {string[]} [sources.envFiles]
 * @param {string[]} [sources.sockets]
 * @param {string} sources.installRoot - The folder of the installed package
 * @returns {OwnFiles}
 */
export function ownFiles({ vaultPath, tomlPath, envFiles = [], sockets = [], installRoot }) {
  const homes = [...new Set([managerHome(), path.join(os.homedir(), '.ssh-manager')])];
  const besideVault = vaultPath
    ? ['vault.key', 'preferences.json', 'thresholds.json'].map(name => path.join(path.dirname(vaultPath), name))
    : [];
  return {
    homes: entries(homes),
    files: entries([
      ...homes.flatMap(linksIn), vaultPath, ...besideVault, tomlPath, ...envFiles, ...sockets,
      process.env.SSH_GROUPS_FILE, process.env.SSH_MANAGER_KNOWN_HOSTS,
    ]),
    code: entries([
      ...PROGRAM.map(name => path.join(installRoot, name)),
      ...moduleFolders(installRoot), ...application(installRoot), ...shims(installRoot), process.execPath,
    ]),
    transfers: path.join(managerHome(), 'transfers'),
  };
}

/**
 * True when writing this place would write one of the engine's files.
 * @param {OwnFiles} own
 * @param {string} landed - A landing() result
 * @param {Anchor[]} file - placesOf() the same
 * @param {string[]} open - The server's own transfer root, when it names one
 */
function isOwn(own, landed, file, open) {
  if (process.platform === 'darwin' && BY_NUMBER.test(landed)) return true;
  if (own.files.some(({ anchor }) => within(anchor, file)?.length === 0)) return true;
  if (own.code.some(({ anchor }) => within(anchor, file))) return true;
  if (!own.homes.some(({ anchor }) => within(anchor, file))) return false;
  const insideAHome = root => own.homes.some(({ anchor }) => (within(anchor, placesOf(root))?.length ?? 0) > 0);
  return ![landing(own.transfers), ...open.map(root => landing(root)).filter(insideAHome)]
    .some(root => within(entry(root).anchor, file));
}

/**
 * The name, from this folder, of an engine file held below it, or null.
 * @param {OwnFiles} own
 * @param {Anchor[]} folder - placesOf() a landing() result
 */
function held(own, folder) {
  const [anchor] = folder;
  for (const { places } of [...own.homes, ...own.files, ...own.code]) {
    const names = within(anchor, places);
    if (names?.length) return names.join('/');
  }
  return null;
}

/** @param {string} given @param {string} landed */
const asGiven = (given, landed) => (/[\\/]$/.test(given) && !landed.endsWith(path.sep) ? landed + path.sep : landed);

/**
 * The path a download must write, or a refusal.
 * @param {OwnFiles} own
 * @param {string} target - The local path as the tool would have used it
 * @param {{open?: string[]}} [options]
 * @returns {string} Where it lands: what is checked is what is written
 */
export function writeTarget(own, target, { open = [] } = {}) {
  const landed = landing(target);
  if (isOwn(own, landed, placesOf(landed), open)) {
    throw new Error(`Local path "${target}" is one of SSH Manager's own files (its settings, hooks, vault or program). `
      + 'A transfer never writes there: choose another folder.');
  }
  return asGiven(target, landed);
}

/** @param {string} folder */
function writable(folder) {
  try { fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK); return true; } catch { return false; }
}

/**
 * Walks everything a pull could write from a folder, through the links to other
 * folders too, and says what stands between it and an engine file, or null.
 * @param {OwnFiles} own
 * @param {string} folder
 * @param {string[]} open
 */
async function doorToOwn(own, folder, open) {
  const pending = [folder];
  const seen = new Set();
  let links = 0;
  while (pending.length) {
    const current = /** @type {string} */ (pending.pop());
    const id = identity(current);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    let items;
    try {
      items = await fs.promises.readdir(current, { withFileTypes: true });
    } catch (error) {
      // Not a folder, or closed to us and so to rsync, unless it may still write there.
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EACCES' && writable(current)) {
        return `a folder that cannot be listed (${current}), so cannot be checked for links to`;
      }
      continue;
    }
    for (const item of items) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) pending.push(full);
      if (!item.isSymbolicLink()) continue;
      // Each link costs a few synchronous calls: let other requests through.
      if (++links % 500 === 0) await new Promise(resolve => setImmediate(resolve));
      const aimed = landing(full);
      const places = placesOf(aimed);
      if (isOwn(own, aimed, places, open) || held(own, places)) return `a link (${full}) to`;
      pending.push(aimed);
    }
  }
  return null;
}

/**
 * Where a sync may be received, or a refusal.
 *
 * Nothing is filtered out: what rsync writes is chosen by the far side, which
 * need not honour an exclusion and writes through a link that is already there.
 * So the folder must hold none of the engine's files, and no link to them. The
 * caller must also ask rsync to create no link (no `-l`).
 *
 * @param {OwnFiles} own
 * @param {string} destination - The local folder of a pull
 * @param {{open?: string[]}} [options]
 * @returns {Promise<string>} The path to give rsync: what was checked
 */
export async function syncTarget(own, destination, { open = [] } = {}) {
  const landed = writeTarget(own, destination, { open });
  const folder = landing(destination);
  const inside = held(own, placesOf(folder));
  if (inside) {
    throw new Error(`Local path "${destination}" holds SSH Manager's own files (${inside}): sync into a subfolder instead.`);
  }
  const door = await doorToOwn(own, folder, open);
  if (door) {
    throw new Error(`Local path "${destination}" holds ${door} SSH Manager's own files: sync into another folder.`);
  }
  return landed;
}
