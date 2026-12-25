// The engine's own log used to grow for ever (107 MB in eleven weeks on one
// machine). It now starts again past a limit, with the part before it kept
// beside it as `.1`. Several engines write the same file at once, one per
// client, so nothing here may depend on being the only writer.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-log-size-')));
const MB = 1024 * 1024;
let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

/** A folder of its own for one case. */
const place = name => { const dir = path.join(scratch, name); fs.mkdirSync(dir); return dir; };
const size = file => (fs.existsSync(file) ? fs.statSync(file).size : 0);
const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

const WRITER = `
const { logger } = await import(${JSON.stringify(pathToFileURL(path.join(repo, 'src/logger.js')).href)});
console.error = () => {};
const [name, count, width] = process.argv.slice(1);
for (let i = 0; i < Number(count); i++) logger.info(name + '-' + i + '.' + 'x'.repeat(Number(width)));
if (name === 'clear') logger.clear();
`;

function environment(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SSH_') && !key.startsWith('MCP_SSH_')));
  return { ...env, HOME: scratch, USERPROFILE: scratch, SSH_HISTORY_FILE: path.join(scratch, 'history.json'), ...extra };
}
const args = (name, count, width) => ['--input-type=module', '-e', WRITER, name, String(count), String(width)];

/** Log `count` lines from one engine process and wait for it. */
function write(extra, name, count, width = 100) {
  const run = spawnSync(process.execPath, args(name, count, width), { env: environment(extra), encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stderr);
}
/** The same from several processes at once. */
function writeTogether(extra, names, count, width) {
  return Promise.all(names.map(name => new Promise((resolve, reject) => {
    spawn(process.execPath, args(name, count, width), { env: environment(extra), stdio: 'ignore' })
      .on('error', reject).on('exit', code => (code === 0 ? resolve(undefined) : reject(new Error(`writer ${name}: ${code}`))));
  })));
}
/** Every line written is there once: none lost, none doubled. */
function assertComplete(text, names, count) {
  const seen = new Map();
  for (const [, id] of text.matchAll(/\[INFO\] (\w+-\d+)\./g)) seen.set(id, (seen.get(id) || 0) + 1);
  const wanted = names.flatMap(name => Array.from({ length: count }, (_, i) => `${name}-${i}`));
  const lost = wanted.filter(id => !seen.has(id));
  const doubled = wanted.filter(id => seen.get(id) > 1);
  assert.deepEqual({ lost: lost.length, doubled: doubled.length }, { lost: 0, doubled: 0 }, `lost ${lost.slice(0, 5)} doubled ${doubled.slice(0, 5)}`);
}
/** An earlier version's log: whole lines, `bytes` long or a little more. */
function oldLog(file, bytes) {
  const line = i => `[2026-01-01T00:00:00.000Z] [INFO] old-${i}.${'y'.repeat(100)}\n`;
  const lines = [];
  for (let total = 0, i = 0; total < bytes; i++) { lines.push(line(i)); total += line(i).length; }
  fs.writeFileSync(file, lines.join(''), { mode: 0o600 });
  return lines;
}

try {
  {
    const file = path.join(place('restart'), 'engine.log');
    write({ SSH_LOG_FILE: file, SSH_LOG_MAX_MB: '0.1' }, 'a', 1000);
    assert.ok(size(`${file}.1`) > 0, 'the part before the limit is kept beside the log');
    assert.ok(size(file) < 0.1 * MB + 200, `the log is ${size(file)} bytes`);
    assertComplete(read(`${file}.1`) + read(file), ['a'], 1000);
    if (process.platform !== 'win32') {
      for (const one of [file, `${file}.1`]) assert.equal(fs.statSync(one).mode & 0o777, 0o600);
    }
    ok('past the limit the log starts again, and the part before it is kept');

    write({ SSH_LOG_FILE: file, SSH_LOG_MAX_MB: '0.1' }, 'b', 8000);
    assert.ok(size(file) + size(`${file}.1`) < 0.2 * MB + 400, `${size(file)} + ${size(`${file}.1`)} bytes`);
    assert.match(read(file) + read(`${file}.1`), /b-7999\./);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['engine.log', 'engine.log.1']);
    ok('however much is written, two files of the limit are all there is, with the newest lines');
  }

  {
    const home = place('home');
    const file = path.join(home, 'ssh-manager.log');
    const lines = oldLog(file, 25 * MB);
    write({ SSH_MANAGER_HOME: home }, 'a', 1);
    const kept = read(`${file}.1`);
    assert.ok(kept.length <= 10 * MB && kept.length > 9.9 * MB, `${kept.length} bytes kept`);
    assert.ok(kept.startsWith('[2026-01-01T'), 'it starts on a whole line');
    assert.ok(lines.join('').endsWith(kept), 'the newest lines are the ones kept');
    assert.match(read(file), /^\[[^\]]+\] \[INFO\] a-0\./);
    assert.deepEqual(fs.readdirSync(home).sort(), ['ssh-manager.log', 'ssh-manager.log.1']);
    ok('a log already far past 10 MB, from an earlier version, is brought back to its newest 10 MB');
  }

  {
    const home = place('under');
    const file = path.join(home, 'ssh-manager.log');
    oldLog(file, 9.9 * MB);
    const before = read(file);
    write({ SSH_MANAGER_HOME: home }, 'a', 1);
    assert.ok(read(file).startsWith(before));
    assert.deepEqual(fs.readdirSync(home), ['ssh-manager.log']);
    ok('under 10 MB nothing changes, and no second file appears');
  }

  for (const [name, extra] of [['named', {}], ['zero', { SSH_LOG_MAX_MB: '0' }]]) {
    const dir = place(name);
    const file = path.join(dir, 'ssh-manager.log');
    oldLog(file, 11 * MB);
    const before = size(file);
    write(name === 'named' ? { SSH_LOG_FILE: file } : { SSH_MANAGER_HOME: dir, ...extra }, 'a', 5);
    assert.ok(size(file) > before);
    assert.deepEqual(fs.readdirSync(dir), ['ssh-manager.log']);
  }
  ok('a file named with SSH_LOG_FILE is left alone unless a limit is set, and SSH_LOG_MAX_MB=0 means no limit');

  for (const value of ['ten', '-5', '', 'NaN', 'Infinity']) {
    const home = place(`invalid-${value}`);
    oldLog(path.join(home, 'ssh-manager.log'), 11 * MB);
    write({ SSH_MANAGER_HOME: home, SSH_LOG_MAX_MB: value }, 'a', 1);
    assert.ok(size(path.join(home, 'ssh-manager.log')) < 1000, `SSH_LOG_MAX_MB=${JSON.stringify(value)}`);
  }
  ok('a limit that is not a size is ignored, and the default one applies');

  if (process.platform !== 'win32') {
    const dir = place('link');
    const elsewhere = path.join(place('elsewhere'), 'real.log');
    fs.writeFileSync(elsewhere, '');
    const file = path.join(dir, 'engine.log');
    fs.symlinkSync(elsewhere, file);
    write({ SSH_LOG_FILE: file, SSH_LOG_MAX_MB: '0.1' }, 'a', 1000);
    assert.ok(fs.lstatSync(file).isSymbolicLink(), 'the link is still a link');
    assertComplete(read(`${elsewhere}.1`) + read(elsewhere), ['a'], 1000);
    assert.deepEqual(fs.readdirSync(dir), ['engine.log']);
    ok('a log reached through a link keeps its link: the file it leads to is the one that starts again');

    if (process.getuid?.() !== 0) {
      const closed = place('closed');
      const kept = path.join(closed, 'engine.log');
      oldLog(kept, 0.2 * MB);
      fs.chmodSync(closed, 0o500);
      try { write({ SSH_LOG_FILE: kept, SSH_LOG_MAX_MB: '0.1' }, 'a', 5); } finally { fs.chmodSync(closed, 0o700); }
      assertComplete(read(kept), ['a'], 5);
      ok('where no second file can be made, the log goes on as before and loses nothing');
    }
  }

  {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (let round = 0; round < 6; round++) {
      const file = path.join(place(`together-${round}`), 'engine.log');
      // About 1.6 limits in all: the log starts again once, in the middle.
      await writeTogether({ SSH_LOG_FILE: file, SSH_LOG_MAX_MB: '0.5' }, names, 1000, 100);
      assertComplete(read(`${file}.1`) + read(file), names, 1000);
      assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['engine.log', 'engine.log.1']);
    }
    ok('six engines passing the limit at the same moment lose no line and leave nothing behind');
  }

  {
    const file = path.join(place('killed'), 'engine.log');
    const lock = `${file}.lock`;
    oldLog(file, 0.15 * MB);
    fs.writeFileSync(lock, '');
    write({ SSH_LOG_FILE: file, SSH_LOG_MAX_MB: '0.1' }, 'a', 5);
    assert.ok(fs.existsSync(lock) && !fs.existsSync(`${file}.1`), 'a fresh lock belongs to an engine at work');
    fs.utimesSync(lock, new Date(Date.now() - 120000), new Date(Date.now() - 120000));
    write({ SSH_LOG_FILE: file, SSH_LOG_MAX_MB: '0.1' }, 'b', 5);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['engine.log', 'engine.log.1']);
    assertComplete(read(`${file}.1`) + read(file), ['a'], 5);
    assertComplete(read(`${file}.1`) + read(file), ['b'], 5);
    ok('an engine killed at the wrong moment does not leave the log without a limit');
  }

  {
    const file = path.join(place('clear'), 'engine.log');
    write({ SSH_LOG_FILE: file, SSH_LOG_MAX_MB: '0.1' }, 'clear', 1000);
    assert.doesNotMatch(read(file) + read(`${file}.1`), /clear-\d/);
    ok('clearing the log clears the part kept beside it too');
  }

  console.log(`\n${passed} log size checks passed`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
