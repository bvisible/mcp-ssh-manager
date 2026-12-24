#!/usr/bin/env node
/**
 * ssh_db_query refuses some functions by name, and the database reads names its own way.
 *
 * (GHSA-f7v3-cqp6-jrxw)
 *
 * The check compares the text of the query with a list of words. Four things reached a function on the list,
 * or one that should have been on it, without the check seeing it:
 *
 *   - U&"pg_read\005ffile": PostgreSQL decodes the identifier after the check has read it;
 *   - query_to_xml('SELECT pg_read' || '_file(…)'): a function that runs the text it is given;
 *   - load_fıle (dotless i) in MariaDB, pg_read_fİle in a Turkish single-byte PostgreSQL database: letters
 *     the database takes for ASCII ones;
 *   - functions whose effect a read-only transaction does not stop, and that were not listed (dblink_connect,
 *     pg_drop_replication_slot, heap_force_kill).
 *
 * The first part reads the check alone. The second starts a throwaway PostgreSQL and MariaDB where their
 * binaries are installed, shows that each query does act when it is sent without the check, and that none
 * does through it.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildMySQLQueryCommand, buildPostgreSQLQueryCommand, isSafeQuery,
} from '../src/database-manager.js';

let checks = 0;
const ok = (name) => { checks++; console.log(`\x1b[32m✓\x1b[0m ${checks}. ${name}`); };
const build = (query, extra = {}) => buildPostgreSQLQueryCommand({ database: 'postgres', query, ...extra });
const refusal = (query) => { try { build(query); return null; } catch (error) { return error.message; } };
const refused = (query, pattern = /./) => assert.match(refusal(query) ?? '', pattern, `must be refused: ${query}`);
const accepted = (query) => assert.equal(refusal(query), null, `must be accepted: ${query}`);

// ── the check alone ─────────────────────────────────────────────────────────

for (const query of [
  'SELECT U&"pg_read\\005ffile"(\'/etc/passwd\')',
  'SELECT u&"pg_read!005ffile" UESCAPE \'!\' (\'/etc/passwd\')',
  'SELECT pg_catalog.U&"lo\\005fexport"(1, \'/tmp/x\')',
  'SELECT a FROM t WHERE b = 1 AND U&"pg_terminate\\005fbackend"(2)',
]) refused(query, /U&/);
ok('an identifier written with Unicode escapes is refused, and the message names U&');

// The ways to write a text PostgreSQL puts together, or decodes, after the check has read it.
const cut = {
  concatenation: '\'SELECT pg_read\'||\'_file(1)\'',
  continuation: '\'SELECT pg_read\'\n\'_file(1)\'',
  escapeString: 'E\'SELECT pg_read\\x5ffile(1)\'',
  unicodeString: 'U&\'SELECT pg_read\\005ffile(1)\'',
  backslash: '\'SELECT pg_read\\x5ffile(1)\'',
  chr: '\'SELECT pg_read\'||chr(95)||\'file(1)\'',
  format: 'format(\'SELECT %s%s(1)\', \'pg_read\', \'_file\')',
  column: 'name',
  subquery: '(SELECT string_agg(x, \'\') FROM parts)',
  dollar: '$$SELECT pg_read$$||$$_file(1)$$',
  tag: '$a$SELECT pg_read$a$||$b$_file(1)$b$',
  cast: 'cast(\'SELECT pg_read\'||\'_file(1)\' AS text)',
  comment: '/* */ \'SELECT pg_read\' /* */ || \'_file(1)\'',
};
const RUNS_TEXT = {
  query_to_xml: a => `SELECT query_to_xml(${a}, true, true, '')`,
  query_to_xmlschema: a => `SELECT query_to_xmlschema(${a}, true, true, '')`,
  query_to_xml_and_xmlschema: a => `SELECT query_to_xml_and_xmlschema(${a}, true, true, '')`,
  ts_stat: a => `SELECT * FROM ts_stat(${a})`,
  ts_rewrite: a => `SELECT ts_rewrite('a'::tsquery, ${a})`,
  crosstab: a => `SELECT * FROM crosstab(${a}) AS x(a text, b text)`,
  crosstab_second: a => `SELECT * FROM crosstab('SELECT 1', ${a}) AS x(a text, b text)`,
  crosstab3: a => `SELECT * FROM crosstab3(${a})`,
  connectby: a => `SELECT * FROM connectby(${a}, 'a', 'b', 'x', 0) AS x(a text, b text, c int)`,
  xpath_table: a => `SELECT * FROM xpath_table('a', 'b', ${a}, '/x', 'true') AS x(a int)`,
};
let forms = 0;
for (const make of Object.values(RUNS_TEXT)) {
  for (const text of Object.values(cut)) { refused(make(text)); forms++; }
}
ok(`a function that runs the text it is given is refused when that text is not one plain literal (${forms} forms)`);

for (const query of [
  'SELECT (\'SELECT 1\'::text).ts_stat',
  'SELECT * FROM "crosstab"(\'SELECT a\'||\'b\') AS x(a text)',
  'SELECT * FROM public.CrossTab (\'SELECT a\'||\'b\') AS x(a text)',
  'SELECT * FROM crosstab/**/(\'SELECT a\'||\'b\') AS x(a text)',
  'SELECT * FROM crosstab($1$SELECT 1$1$) AS x(a text)',
  'SELECT * FROM crosstab($$SELECT * FROM crosstab(\'a\'||\'b\') AS y(a text)$$) AS x(a text)',
  'SELECT * FROM crosstab(\'SELECT * FROM crosstab(\'\'a\'\'||\'\'b\'\') AS y(a text)\') AS x(a text)',
  // PostgreSQL ends $A$ at the next $A$, not at $a$ or $\u0130$.
  'SELECT * FROM crosstab($A$SELECT 1 $a$) AS x(a text), (SELECT pg_read$A$||\'_file(1)\') AS y(a text)',
  'SELECT * FROM crosstab($i$SELECT 1 $\u0130$||$i$x$i$) AS x(a text)',
  'SELECT * FROM crosstab($\u0130$SELECT 1 $i$) AS x(a text), (SELECT pg_read$\u0130$||\'_file(1)\') AS y(a text)',
  'SELECT * FROM crosstab(\'SELECT 1',
  'SELECT * FROM crosstab($$SELECT 1',
  'SELECT * FROM crosstab(',
  'SELECT * FROM crosstab',
]) refused(query, /plain|crosstab|ts_stat/);
ok('… also in field notation, quoted, behind a schema or a comment, nested, or cut short');

refused('SELECT * FROM crosstab(\'SELECT pg_read_file(1)\') AS x(a text)');
refused('SELECT * FROM crosstab($$SELECT dblink_connect(1)$$) AS x(a text)', /dblink_connect/);
ok('the text of a plain literal is checked like the query itself');

for (const name of [
  'dblink_connect', 'dblink_connect_u', 'dblink_send_query', 'dblink_open',
  'pg_create_physical_replication_slot', 'pg_create_logical_replication_slot', 'pg_copy_physical_replication_slot',
  'pg_copy_logical_replication_slot', 'pg_drop_replication_slot', 'pg_replication_slot_advance', 'pg_sync_replication_slots',
  'pg_logical_slot_get_changes', 'pg_logical_slot_get_binary_changes', 'pg_replication_origin_advance',
  'pg_replication_origin_create', 'pg_replication_origin_drop',
  'pg_switch_wal', 'pg_switch_xlog', 'pg_create_restore_point', 'pg_backup_start', 'pg_backup_stop', 'pg_start_backup',
  'pg_stop_backup', 'pg_wal_replay_pause', 'pg_wal_replay_resume', 'pg_xlog_replay_pause', 'pg_xlog_replay_resume',
  'pg_logical_emit_message', 'pg_log_standby_snapshot',
  'pg_stat_reset', 'pg_stat_reset_shared', 'pg_stat_reset_single_table_counters', 'pg_stat_statements_reset',
  'heap_force_kill', 'heap_force_freeze', 'pg_truncate_visibility_map', 'brin_summarize_new_values',
  'brin_summarize_range', 'brin_desummarize_range', 'gin_clean_pending_list', 'pg_file_sync', 'pg_file_read',
]) {
  refused(`SELECT ${name}('x')`, new RegExp(name, 'i'));
  refused(`SELECT pg_catalog."${name}" ('x')`, new RegExp(name, 'i'));
  refused(`SELECT ('x'::text).${name.toUpperCase()}`, new RegExp(name, 'i'));
}
ok('functions that act whatever the transaction allows are refused by name, and the message names them');

for (const query of ['SELECT load_fıle(\'/etc/passwd\')', 'SELECT LOAD_FıLE(\'/etc/passwd\')', 'SELECT ſys_exec(\'id\')', 'SELECT pg_read_fİle(\'/x\')', 'SELECT pg_read_binary_fıle(\'/x\')']) {
  assert.equal(isSafeQuery(query), false, `must be refused: ${query}`);
}
refused('SELECT dblİnk_connect(1)', /acts on the server/);
refused('SELECT ts_rewrİte(a, b)', /runs the text/);
ok('a letter a database takes for an ASCII one (ı, İ, ſ) does not hide a name');

for (const query of [
  'SELECT 1', 'select count(*) from users;', 'SELECT * FROM t WHERE note = \'U&A\'', 'SELECT u & 1 FROM t',
  'SELECT * FROM t WHERE label LIKE \'%exécuté%\' OR city = \'İzmir\' OR name = \'Işık\'',
  'SELECT * FROM dblink_log', 'SELECT crosstab_id, connectby_x FROM crosstab_report',
  'SELECT slot_name, active FROM pg_replication_slots', 'SELECT * FROM pg_stat_replication', 'SELECT stats_reset FROM pg_stat_database',
  'SELECT pg_current_wal_lsn(), pg_is_in_recovery()', 'SELECT count(*) FROM pg_ls_waldir()', 'SELECT pg_size_pretty(pg_database_size(\'postgres\'))',
  'SELECT table_to_xml(\'t\'::regclass, true, false, \'\')', 'SELECT E\'a\\tb\', $$x$$', 'SELECT string_agg(a || b, \',\') FROM t',
  'SELECT * FROM crosstab(\'SELECT a, b, c FROM t ORDER BY 1,2\') AS ct(a text, x int, y int)',
  'SELECT * FROM crosstab(\'SELECT a, b, c FROM t WHERE b = \'\'x\'\' ORDER BY 1\', \'SELECT DISTINCT b FROM t\') AS ct(a text, x int)',
  'SELECT * FROM crosstab($$SELECT a, b, c FROM t WHERE b = \'x\'$$, $q$VALUES (\'x\'), (\'y\')$q$) AS ct(a text, x int)',
  'SELECT * FROM public.crosstab ( \'SELECT 1,2,3\' :: text , 2 ) AS ct(a text, x int)',
  'SELECT * FROM connectby(\'tree\', \'id\', \'parent\', \'row2\', 0, \'~\') AS t(id text, parent text, level int, branch text)',
  'SELECT query_to_xml(\'SELECT a FROM t\', true, false, \'\')', 'SELECT word, ndoc FROM ts_stat(\'SELECT v FROM docs\') ORDER BY 2',
]) accepted(query);
ok('ordinary queries pass, with their pivots, trees, monitoring functions and accented words');

// Texts of a megabyte are read in one pass.
for (const query of [`SELECT * FROM crosstab('${'\'\''.repeat(5e5)}x`, `SELECT ${'crosstab($a$ '.repeat(8e4)}`, `SELECT ${'crosstab(1,'.repeat(9e4)}`]) {
  const start = Date.now();
  refused(query);
  assert.ok(Date.now() - start < 3000, `took ${Date.now() - start} ms`);
}
ok('a long, hostile query is refused quickly');

// ── the real thing ──────────────────────────────────────────────────────────

const done = () => console.log(`\n✅ ${checks} checks passed`);
if (process.platform === 'win32') {
  console.log('(no POSIX shell to run the commands on Windows: the part with real databases is skipped)');
  done();
  process.exit(0);
}

const dirs = (parent, prefix, rest) => {
  try {
    return fs.readdirSync(parent).filter(n => n.startsWith(prefix)).map(n => path.join(parent, n, rest))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch { return []; }
};
const which = (name, extra) => [...extra, ...String(process.env.PATH).split(':')].map(d => path.join(d, name)).find(f => fs.existsSync(f)) ?? null;
const pgDirs = [...dirs('/opt/homebrew/opt', 'postgresql@', 'bin'), ...dirs('/usr/local/opt', 'postgresql@', 'bin'), ...dirs('/usr/lib/postgresql', '', 'bin')];
const myDirs = ['/opt/homebrew/opt/mariadb/bin', '/usr/local/opt/mariadb/bin', '/usr/sbin'];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (test, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await test()) return true; await pause(100); } return false; };

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hsf-'));
const stops = [];
try {
  const secret = `SECRET${randomBytes(8).toString('hex')}`;
  const secretFile = path.join(scratch, 'outside');
  fs.writeFileSync(secretFile, secret, { mode: 0o644 });

  const initdb = which('initdb', pgDirs);
  const bin = initdb && path.dirname(initdb);
  const data = path.join(scratch, 'pg');
  const env = { ...process.env, LC_ALL: 'C', PATH: `${bin}:${process.env.PATH}` };
  const started = initdb && process.getuid?.() !== 0
    && spawnSync(initdb, ['-D', data, '-U', 'fixture', '-A', 'trust'], { env }).status === 0
    && spawnSync(path.join(bin, 'pg_ctl'), ['-D', data, '-o', `-k ${scratch} -c listen_addresses='' -c wal_level=logical`, '-l', path.join(scratch, 'log'), '-w', 'start'], { env, stdio: 'ignore' }).status === 0;
  if (started) {
    stops.push(() => spawnSync(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], { env }));
    const psql = (...statements) => {
      const r = spawnSync('psql', ['-q', '-h', scratch, '-U', 'fixture', '-d', 'postgres', '-At', ...statements.flatMap(s => ['-c', s])], { env, encoding: 'utf8' });
      return `${r.stdout}${r.stderr}`.trim();
    };
    // The same three statements the tool sends, without the check.
    const unchecked = query => psql('BEGIN TRANSACTION READ ONLY', query, 'ROLLBACK');
    const throughTool = (query) => {
      let command;
      try { command = build(query, { host: scratch, user: 'fixture' }); } catch { return null; }
      const r = spawnSync('/bin/sh', ['-c', command], { env, encoding: 'utf8' });
      return `${r.stdout}${r.stderr}`;
    };
    assert.match(throughTool('SELECT 41 + 1 AS n'), /42/);

    psql('CREATE TABLE t(a text, b text, c int)', 'INSERT INTO t VALUES (\'r\',\'x\',1),(\'r\',\'y\',2)', 'CREATE ROLE plain LOGIN');
    const has = Object.fromEntries(['dblink', 'tablefunc', 'pg_surgery'].map(name => [name, !/ERROR/.test(psql(`CREATE EXTENSION ${name}`))]));
    const read = `'SELECT pg_read'||'_file(''${secretFile}'')'`;
    const reads = {
      'U&"…"': `SELECT U&"pg_read\\005ffile"('${secretFile}')`,
      'U&"…" UESCAPE': `SELECT U&"pg_read!005ffile" UESCAPE '!' ('${secretFile}')`,
      query_to_xml: `SELECT query_to_xml(${read}, true, true, '')`,
      query_to_xml_and_xmlschema: `SELECT query_to_xml_and_xmlschema(${read}, true, true, '')`,
      ts_stat: `SELECT word FROM ts_stat('SELECT to_tsvector(''simple'', pg_read'||'_file(''${secretFile}''))')`,
      ts_rewrite: `SELECT ts_rewrite('a'::tsquery, 'SELECT ''a''::tsquery, plainto_tsquery(''simple'', pg_read'||'_file(''${secretFile}''))')`,
      ...(has.tablefunc && {
        crosstab: `SELECT * FROM crosstab('SELECT ''a''::text, ''b''::text, pg_read'||'_file(''${secretFile}'')') AS x(a text, b text)`,
        'crosstab, tags that differ in case': `SELECT * FROM crosstab($A$SELECT '$a$)'::text, ''::text, pg_read$A$||'_file(''${secretFile}'')') AS x(a text, b text)`,
        connectby: `SELECT * FROM connectby('(SELECT pg_read'||'_file(''${secretFile}'') a, ''x''::text b) q', 'a', 'b', 'x', 0) AS x(a text, b text, c int)`,
      }),
    };
    for (const [name, query] of Object.entries(reads)) {
      assert.ok(unchecked(query).toLowerCase().includes(secret.toLowerCase()), `the query with ${name} does nothing here, so it proves nothing: ${unchecked(query)}`);
      assert.equal(throughTool(query), null, `${name} went through`);
    }
    ok(`PostgreSQL: ${Object.keys(reads).length} ways to read a file of the server work without the check, none with it`);

    const acts = {
      'exports a large object': {
        query: () => `SELECT U&"lo\\005fexport"(${psql('SELECT lo_from_bytea(0, \'x\')')}, '${scratch}/written')`,
        happened: () => fs.existsSync(`${scratch}/written`), reset: () => fs.rmSync(`${scratch}/written`, { force: true }),
      },
      'drops a replication slot': {
        reset: () => psql('SELECT pg_create_physical_replication_slot(\'s\') WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots)'),
        query: () => 'SELECT pg_drop_replication_slot(\'s\')', happened: () => psql('SELECT count(*) FROM pg_replication_slots') === '0',
      },
      ...(has.pg_surgery && {
        'destroys a row': {
          reset: () => psql('DROP TABLE IF EXISTS s', 'CREATE TABLE s(id int)', 'INSERT INTO s VALUES (1), (2)'),
          query: () => 'SELECT heap_force_kill(\'s\'::regclass, ARRAY[\'(0,1)\']::tid[])', happened: () => psql('SELECT count(*) FROM s') === '1',
        },
      }),
      ...(has.dblink && {
        'writes over a second connection': {
          reset: () => psql('DROP TABLE IF EXISTS owned'),
          query: () => `SELECT dblink_connect('c', 'host=${scratch} user=fixture dbname=postgres'), dblink_send_query('c', 'CREA'||'TE TABLE owned(x int)'), pg_sleep(1)`,
          happened: () => psql('SELECT count(*) FROM pg_class WHERE relname = \'owned\'') === '1',
        },
      }),
    };
    for (const [name, act] of Object.entries(acts)) {
      act.reset();
      const query = act.query();
      const output = unchecked(query);
      assert.ok(act.happened(), `the query that ${name} does nothing here, so it proves nothing: ${output}`);
      act.reset();
      assert.equal(throughTool(query), null, `the query that ${name} went through`);
      assert.equal(act.happened(), false, name);
    }
    ok(`PostgreSQL: ${Object.keys(acts).join(', ')}: despite a read-only transaction without the check, not with it`);

    const session = spawn('psql', ['-h', scratch, '-U', 'plain', '-d', 'postgres', '-c', 'SELECT pg_sleep(60)'], { env, stdio: 'ignore' });
    let ended = false;
    session.on('exit', () => { ended = true; });
    let pid = '';
    await until(() => { pid = psql('SELECT pid FROM pg_stat_activity WHERE usename = \'plain\''); return pid !== ''; });
    const kill = `SELECT U&"pg_terminate\\005fbackend"(${pid})`;
    assert.equal(throughTool(kill), null);
    await pause(300);
    assert.equal(ended, false, 'the session was ended');
    unchecked(kill);
    assert.ok(await until(() => ended), 'the query that ends a session does nothing here, so it proves nothing');
    ok('PostgreSQL: another session is ended without the check, not with it');

    if (has.tablefunc) {
      const pivot = throughTool('SELECT * FROM crosstab(\'SELECT a, b, c FROM t ORDER BY 1, 2\', $$VALUES (\'x\'), (\'y\')$$) AS ct(a text, x int, y int)');
      assert.match(pivot ?? 'refused', /r\s*\|\s*1\s*\|\s*2/);
      ok('PostgreSQL: a pivot written in plain still answers');
    }
  } else {
    console.log('(no PostgreSQL binaries to start a throwaway server: that part is skipped)');
  }

  const mariadbd = which('mariadbd', myDirs);
  const installDb = which('mariadb-install-db', [...myDirs, '/usr/bin']);
  const client = which('mysql', [...myDirs, '/opt/homebrew/bin']) ?? which('mariadb', myDirs);
  const myData = path.join(scratch, 'my');
  if (mariadbd && installDb && client && process.getuid?.() !== 0
    && spawnSync(installDb, [`--datadir=${myData}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { stdio: 'ignore' }).status === 0) {
    const socket = path.join(scratch, 'm');
    const server = spawn(mariadbd, ['--no-defaults', `--datadir=${myData}`, `--socket=${socket}`, '--skip-networking', `--pid-file=${scratch}/mpid`, '--secure-file-priv='], { stdio: 'ignore' });
    stops.push(() => server.kill('SIGKILL'));
    const my = query => { const r = spawnSync(client, ['--no-defaults', '--default-character-set=utf8mb4', '-uroot', `--socket=${socket}`, '--batch', '-N', '-e', query], { encoding: 'utf8' }); return `${r.stdout}${r.stderr}`; };
    assert.ok(await until(() => my('SELECT 41 + 1').includes('42'), 40000), 'MariaDB did not start');
    const query = `SELECT load_fıle('${secretFile}')`;
    assert.ok(my(query).includes(secret), `the dotless i does nothing here, so it proves nothing: ${my(query)}`);
    assert.throws(() => buildMySQLQueryCommand({ database: 'mysql', query }), /Only SELECT/);
    ok('MariaDB: load_fıle reads a file of the server without the check, and is refused with it');
  } else {
    console.log('(no MariaDB binaries to start a throwaway server: that part is skipped)');
  }
} finally {
  for (const stop of stops) stop();
  await pause(200);
  fs.rmSync(scratch, { recursive: true, force: true });
}
done();
process.exit(0);
