// Security regression test for four advisories, all the same class of bug:
//
//   GHSA-qwwm-vrm9-4mw8 (high)     — every builder in backup-manager.js
//   GHSA-796j-h5q5-jx6p (critical) — ssh_db_dump's follow-up stat, MongoDB dump
//   GHSA-m793-whw6-f537 (critical) — buildServiceStatusCommand and ssh_tail,
//                                    which bypassed readonly/restricted mode
//   GHSA-2wjh-xm9c-7qf9 (high)     — ssh_backup_restore's backupId and
//                                    ssh_backup_create's mkdir, two inline
//                                    commands in index.js the first fix missed
//
// The v3.6.7 fix (CVE-2026-77383) introduced shellQuote() but applied it to
// database-manager.js only. The parallel builders for backups and monitoring
// kept interpolating caller-controlled values raw, so the same RCE stayed open
// in three other places for months.
//
// This drives the real shipped builders through a real /bin/sh with the backup
// binaries faked as no-ops, and asserts the payload NEVER executes: the canary
// file must not appear. The shell utilities the builders pipe through (cat,
// gzip, tar, find, grep, echo, dirname, basename) are the real ones, so an
// unquoted payload would genuinely run.
import assert from 'assert';
import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {
  buildMySQLDumpCommand,
  buildPostgreSQLDumpCommand,
  buildMongoDBDumpCommand,
  buildFilesBackupCommand,
  buildRestoreCommand,
  buildSaveMetadataCommand,
  buildListBackupsCommand,
  buildCleanupCommand,
  buildCronScheduleCommand,
  isCronSchedule,
  assertSafeBackupId,
  buildReadMetadataCommand,
  buildEnsureBackupDirCommand,
  generateBackupId
} from '../src/backup-manager.js';
import { buildDeploymentStrategy, getTempFilename } from '../src/deploy-helper.js';
import {
  buildServiceStatusCommand,
  buildProcessListCommand,
  buildProcessInfoCommand,
  buildSaveAlertConfigCommand,
  buildLoadAlertConfigCommand
} from '../src/health-monitor.js';
import { shellQuote, safeInteger } from '../src/shell-quote.js';

let passed = 0;
function ok(label) { console.log(`\x1b[32m✓\x1b[0m ${passed + 1}. ${label}`); passed++; }

// Binaries faked as no-ops so the builders can run without a database or a real
// backup target. Deliberately NOT faked: the shell utilities the commands pipe
// through, so an escape would really execute.
const FAKE_BINARIES = [
  'mysqldump', 'mysql', 'pg_dump', 'pg_restore', 'mongodump', 'mongorestore',
  'crontab', 'systemctl', 'service', 'pgrep', 'ps', 'sudo'
];

// Payloads that each break out of a different quoting mistake.
const PAYLOADS = [
  'x; touch CANARY',
  'x && touch CANARY',
  'x | touch CANARY',
  '$(touch CANARY)',
  '`touch CANARY`',
  'x" ; touch CANARY ; echo "',
  "x' ; touch CANARY ; echo '",
  'x\ntouch CANARY',
  'x$(touch CANARY)y',
  '"; touch CANARY; #'
];

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ssh-injection-'));
const binDir = path.join(workRoot, 'bin');
fs.mkdirSync(binDir);
for (const name of FAKE_BINARIES) {
  const p = path.join(binDir, name);
  fs.writeFileSync(p, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(p, 0o755);
}

/**
 * Run a built command in a throwaway directory with the fake binaries first on
 * PATH, and report whether the canary was created.
 */
function canaryFired(command) {
  const dir = fs.mkdtempSync(path.join(workRoot, 'run-'));
  const canary = path.join(dir, 'CANARY');
  const cmd = command.split('CANARY').join(canary);
  try {
    execSync(cmd, {
      cwd: dir,
      shell: '/bin/sh',
      stdio: 'ignore',
      timeout: 5000,
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` }
    });
  } catch {
    // A non-zero exit is fine and expected — only the canary matters.
  }
  const fired = fs.existsSync(canary);
  fs.rmSync(dir, { recursive: true, force: true });
  return fired;
}

// ssh_deploy's steps as the handler sends them, temp file substituted. Each has a shell of its own, as
// there, so that one that exits does not hide the next. The backup's second try runs without its sudo.
function deployCommands(remotePath, options = {}, localName = 'app.js') {
  const temp = getTempFilename(localName);
  return buildDeploymentStrategy(remotePath, { backup: true, ...options }).steps
    .flatMap(step => [step.command, ...(step.retry ? [step.retry.command.replace(/^sudo /, '')] : [])])
    .map(command => `sh -c ${shellQuote(command.replace('{{tempFile}}', () => shellQuote(temp)))}`)
    .join('\n');
}

// Each case names a builder and the argument the payload is injected into.
function buildCases(payload) {
  const out = path.join(workRoot, 'out.dump');
  const base = { database: 'app', user: 'u', password: 'p', host: 'h', port: 3306, outputFile: out };
  return [
    ['mysql dump / database', () => buildMySQLDumpCommand({ ...base, database: payload })],
    ['mysql dump / user', () => buildMySQLDumpCommand({ ...base, user: payload })],
    ['mysql dump / password', () => buildMySQLDumpCommand({ ...base, password: payload })],
    ['mysql dump / host', () => buildMySQLDumpCommand({ ...base, host: payload })],
    ['mysql dump / outputFile', () => buildMySQLDumpCommand({ ...base, outputFile: payload })],
    ['postgres dump / database', () => buildPostgreSQLDumpCommand({ ...base, database: payload })],
    ['postgres dump / password', () => buildPostgreSQLDumpCommand({ ...base, password: payload })],
    ['postgres dump / outputFile', () => buildPostgreSQLDumpCommand({ ...base, outputFile: payload })],
    ['mongo dump / database', () => buildMongoDBDumpCommand({ ...base, database: payload, outputDir: out })],
    ['mongo dump / outputDir', () => buildMongoDBDumpCommand({ ...base, outputDir: payload })],
    ['mongo dump / password', () => buildMongoDBDumpCommand({ ...base, password: payload, outputDir: out })],
    ['files backup / paths', () => buildFilesBackupCommand({ paths: [payload], outputFile: out })],
    ['files backup / exclude', () => buildFilesBackupCommand({ paths: ['/etc'], outputFile: out, exclude: [payload] })],
    ['files backup / outputFile', () => buildFilesBackupCommand({ paths: ['/etc'], outputFile: payload })],
    ['restore mysql / backupFile', () => buildRestoreCommand('mysql', payload, base)],
    ['restore mysql / database', () => buildRestoreCommand('mysql', out, { ...base, database: payload })],
    ['restore postgres / backupFile', () => buildRestoreCommand('postgresql', payload, base)],
    ['restore mongo / backupFile', () => buildRestoreCommand('mongodb', `${payload}.tar.gz`, base)],
    ['restore files / targetPath', () => buildRestoreCommand('files', out, { targetPath: payload })],
    ['save metadata / path', () => buildSaveMetadataCommand({ id: 'x' }, payload)],
    ['save metadata / payload', () => buildSaveMetadataCommand({ id: payload }, path.join(workRoot, 'm.json'))],
    ['list backups / dir', () => buildListBackupsCommand(payload)],
    ['list backups / type', () => buildListBackupsCommand(workRoot, payload)],
    ['cleanup / dir', () => buildCleanupCommand(payload, 7)],
    // GHSA-2wjh: ssh_backup_restore reading the metadata, ssh_backup_create
    // making the directory. A refused ID counts as a defence, like any builder
    // that throws; the directory has no such check and must be quoted.
    ['restore metadata / backupId', () => buildReadMetadataCommand(payload, workRoot)],
    ['restore metadata / backupDir', () => buildReadMetadataCommand('mysql_app_x', payload)],
    ['create / backupDir', () => buildEnsureBackupDirCommand(path.join(workRoot, payload))],
    ['cron schedule / schedule', () => buildCronScheduleCommand(payload, 'echo hi', 'c')],
    ['cron schedule / comment', () => buildCronScheduleCommand('0 2 * * *', 'echo hi', payload)],
    // ssh_deploy: the remote path sat in double quotes, owner and permissions
    // were bare, and the temp name carried the local file name unquoted.
    ['deploy / remotePath', () => deployCommands(path.join(workRoot, payload))],
    ['deploy / remotePath with sudo', () => deployCommands(path.join(workRoot, payload), { owner: 'nobody' })],
    ['deploy / owner', () => deployCommands(path.join(workRoot, 'f'), { owner: payload })],
    ['deploy / permissions', () => deployCommands(path.join(workRoot, 'f'), { permissions: payload })],
    ['deploy / local file name', () => deployCommands(path.join(workRoot, 'f'), {}, payload)],
    // GHSA-m793 sink A
    ['service status / name', () => buildServiceStatusCommand(payload)],
    ['process list / filter', () => buildProcessListCommand({ filter: payload })],
    ['alert config / path', () => buildSaveAlertConfigCommand({ a: 1 }, payload)],
    ['alert config / payload', () => buildSaveAlertConfigCommand({ a: payload }, path.join(workRoot, 'a.json'))],
    ['load alert config / path', () => buildLoadAlertConfigCommand(payload)],
    // GHSA-m793 sink B: ssh_tail's construction, mirrored from the handler.
    ['ssh_tail / file', () => `tail -n ${safeInteger(10, 10)} ${shellQuote(payload)}`],
    ['ssh_tail / grep', () => `tail -n 10 /dev/null | grep ${shellQuote(payload)}`],
    // GHSA-796j: the follow-up stat command in ssh_db_dump.
    ['ssh_db_dump / stat outputFile', () => `stat -f%z ${shellQuote(payload)} 2>/dev/null || stat -c%s ${shellQuote(payload)} 2>/dev/null`]
  ];
}

function testNoPayloadEverExecutes() {
  const failures = [];
  let checks = 0;

  for (const payload of PAYLOADS) {
    for (const [label, build] of buildCases(payload)) {
      let command;
      try {
        command = build();
      } catch {
        // A builder that refuses the input outright is a valid defence.
        continue;
      }
      checks++;
      if (canaryFired(command)) failures.push(`${label} — payload ${JSON.stringify(payload)}`);
    }
  }

  assert.deepStrictEqual(failures, [],
    `command injection reachable through:\n${failures.join('\n')}`);
  ok(`no payload executes through any builder (${checks} combinations)`);
}

function testNumericArgumentsCannotCarryCommands() {
  // Numeric arguments land inside command strings too. safeInteger() is what
  // stops a string arriving where a number is declared.
  for (const value of ['5; touch CANARY', '$(touch CANARY)', NaN, Infinity, -3, 2.7]) {
    const command = `tail -n ${safeInteger(value, 10)} /dev/null`;
    assert.ok(/^tail -n \d+ \/dev\/null$/.test(command),
      `numeric coercion leaked for ${JSON.stringify(value)}: ${command}`);
    assert.ok(!canaryFired(command), `numeric argument executed for ${JSON.stringify(value)}`);
  }
  ok('numeric arguments are coerced and cannot carry commands');
}

function testProcessInfoRejectsNonNumericPid() {
  // buildProcessInfoCommand had no guard at all, unlike buildKillProcessCommand.
  for (const bad of ['1; touch /tmp/x', '$(id)', '', null, undefined, 1.5, -1, 0]) {
    assert.throws(() => buildProcessInfoCommand(/** @type {any} */ (bad)),
      `buildProcessInfoCommand must reject ${JSON.stringify(bad)}`);
  }
  assert.ok(buildProcessInfoCommand(1234).includes('ps -p 1234'), 'a real PID must still work');
  ok('buildProcessInfoCommand rejects every non-PID input');
}

function testHostKeyRemovalIsNotAShellCommand() {
  // removeHostKey ran `ssh-keygen -R "<host>"` through a shell, and `host`
  // comes from a server config — which an operator, or the control plane's own
  // form, can set to anything. Same class as the builders above, found while
  // wiring the options screen.
  const source = fs.readFileSync(new URL('../src/ssh-key-manager.js', import.meta.url), 'utf8');
  assert.ok(!/execSync\(`[^`]*\$\{/.test(source),
    'ssh-key-manager must not interpolate values into a shell command string');
  assert.ok(source.includes('execFileSync(\'ssh-keygen\''),
    'host key removal must pass arguments to the process, not through a shell');
  ok('host key removal passes arguments directly, never through a shell');
}

function testCronLineCannotCarryAJob() {
  // Quoting the echo was not enough in 3.8.5: the canary above never fires for
  // a schedule, because the line is data for crontab. The job it installs is
  // the attack: cron runs everything after the fifth field, and a line break
  // starts another job.
  for (const schedule of ['* * * * * touch CANARY #', '0 2 * * *\n* * * * * touch CANARY', '@reboot touch CANARY', '0 2 * *', '']) {
    assert.equal(isCronSchedule(schedule), false, JSON.stringify(schedule));
    assert.throws(() => buildCronScheduleCommand(schedule, '/usr/local/bin/x.sh', 'c'), JSON.stringify(schedule));
  }
  for (const schedule of ['0 2 * * *', '*/15 * * * mon-fri', '0 0 1 jan *', '@daily', ' 30 4 * * 0 ']) {
    assert.equal(isCronSchedule(schedule), true, JSON.stringify(schedule));
  }
  const line = buildCronScheduleCommand('0 2 * * *', '/usr/local/bin/x.sh', 'a\n* * * * * touch CANARY');
  assert.ok(!line.includes('\n'), 'a comment cannot start a second crontab line');
  ok('a cron schedule must be a schedule: no command, no second job');
}

function testBackupIdIsAFileName() {
  // GHSA-2wjh-xm9c-7qf9. The report's own payload first: it has no separator,
  // so it passes the ID check — and must still not run, because it is quoted.
  const reported = 'x$(touch CANARY).meta';
  assert.equal(assertSafeBackupId(reported), reported);
  assert.ok(!canaryFired(buildReadMetadataCommand(reported, workRoot)), 'the reported payload executed');

  for (const bad of ['', '..', '.', '../../etc/passwd', 'a/b', 'a\\b', 'x\ntouch CANARY', 'x\u0000y', null, undefined]) {
    assert.throws(() => assertSafeBackupId(bad), `backupId ${JSON.stringify(bad)} must be refused`);
  }
  // What ssh_backup_create generates, and an ID made from an older backup name
  // with a space in it, still restore.
  for (const good of [generateBackupId('mysql', 'production'), 'files_my site_2026-10-25T13-00-00-000Z_ab12cd34']) {
    assert.equal(assertSafeBackupId(good), good);
  }

  // The class, not the instance: no remote command in index.js may splice a
  // value inside double quotes, where $(...) and backticks still run.
  const index = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const raw = index.split('\n').filter(line => /execCommand\(`[^`]*"\$\{/.test(line));
  assert.deepStrictEqual(raw, [], `raw double-quoted interpolation in a remote command:\n${raw.join('\n')}`);
  ok('a backup ID is a plain file name, and no remote command splices a value inside double quotes');
}

function testBenignValuesStillWork() {
  // Quoting must not break ordinary use — a fix nobody can use is not a fix.
  // The command is run for real, with a dump program that records what it was
  // given: the values must arrive whole (a password with a space, a path with
  // one), and the dump must land at the path asked for.
  const dir = fs.mkdtempSync(path.join(workRoot, 'benign-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const argvFile = path.join(dir, 'argv');
  fs.writeFileSync(path.join(bin, 'mysqldump'),
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${argvFile}"; done\necho 'CREATE TABLE t (id int);'\n`, { mode: 0o755 });
  const outputFile = path.join(dir, 'my backups', 'app.sql.gz');
  fs.mkdirSync(path.dirname(outputFile));
  const cmd = buildMySQLDumpCommand({
    database: 'my_app', user: 'backup', password: 'p@ss w0rd', host: 'db.internal',
    port: 3306, outputFile, compress: true
  });
  execSync(cmd, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'pipe' });
  const argv = fs.readFileSync(argvFile, 'utf8').split('\n');
  assert.ok(argv.includes('my_app'), 'the database name arrives whole');
  assert.ok(argv.includes('-pp@ss w0rd'), 'a password with a space must survive quoting');
  assert.ok(argv.includes('-ubackup') && argv.includes('db.internal'), 'user and host arrive');
  assert.equal(zlib.gunzipSync(fs.readFileSync(outputFile)).toString(), 'CREATE TABLE t (id int);\n', 'the dump is at the path asked for, with a space in it');

  const svc = buildServiceStatusCommand('nginx');
  assert.ok(svc.includes("systemctl is-active 'nginx'"), 'a plain service name must still work');
  ok('benign values still produce correct, working commands');
}

function main() {
  try {
    testNoPayloadEverExecutes();
    testNumericArgumentsCannotCarryCommands();
    testProcessInfoRejectsNonNumericPid();
    testHostKeyRemovalIsNotAShellCommand();
    testCronLineCannotCarryAJob();
    testBackupIdIsAFileName();
    testBenignValuesStillWork();
    console.log(`\n✅ backup/monitor injection tests passed (${passed} checks)`);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

main();
