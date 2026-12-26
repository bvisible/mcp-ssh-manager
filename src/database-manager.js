/**
 * Database Manager for MCP SSH Manager
 * Provides database operations for MySQL, PostgreSQL, and MongoDB
 */

// Supported database types
export const DB_TYPES = {
  MYSQL: 'mysql',
  POSTGRESQL: 'postgresql',
  MONGODB: 'mongodb'
};

// A single quote character as a constant, so shellQuote()'s escaping stays
// readable under the repo's single-quote lint style.
import { shellQuote, positional, pathOperand, databaseName } from './shell-quote.js';
import { guardedDump, guardedFeed, mongoArchivePath } from './dump-guard.js';
export { shellQuote, mongoArchivePath };

/**
 * Build MySQL dump command
 */
export function buildMySQLDumpCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 3306,
    outputFile,
    compress = true,
    tables = null
  } = options;

  let command = 'mysqldump';

  if (user) command += ` -u${shellQuote(user)}`;
  if (password) command += ` -p${shellQuote(password)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -P ${shellQuote(port)}`;

  command += ' --single-transaction --routines --triggers';
  command += ` ${shellQuote(databaseName(database, 'database', 'mysql'))}`;

  if (tables && Array.isArray(tables)) {
    command += ` ${tables.map(table => shellQuote(positional(table, 'table'))).join(' ')}`;
  }

  // A producer that fails must fail the whole command and leave no file: see dump-guard.js.
  return guardedDump(command, outputFile, compress);
}

/**
 * Build PostgreSQL dump command
 */
export function buildPostgreSQLDumpCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 5432,
    outputFile,
    compress = true,
    tables = null
  } = options;

  let command = '';
  if (password) {
    command = `PGPASSWORD=${shellQuote(password)} `;
  }

  command += 'pg_dump';
  if (user) command += ` -U ${shellQuote(user)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -p ${shellQuote(port)}`;
  command += ' --format=custom --clean --if-exists';

  if (tables && Array.isArray(tables)) {
    for (const table of tables) {
      command += ` -t ${shellQuote(table)}`;
    }
  }

  command += ` ${shellQuote(databaseName(database, 'database', 'postgresql'))}`;

  // A producer that fails must fail the whole command and leave no file: see dump-guard.js.
  return guardedDump(command, outputFile, compress);
}

/**
 * Build MongoDB dump command
 */
export function buildMongoDBDumpCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 27017,
    outputDir,
    compress = true,
    collections = null
  } = options;

  let command = 'mongodump';
  if (host) command += ` --host ${shellQuote(host)}`;
  if (port) command += ` --port ${shellQuote(port)}`;
  if (user) command += ` --username ${shellQuote(user)}`;
  if (password) command += ` --password ${shellQuote(password)}`;
  if (database) command += ` --db ${shellQuote(database)}`;

  if (collections && Array.isArray(collections)) {
    for (const collection of collections) {
      command += ` --collection ${shellQuote(collection)}`;
    }
  }

  // Behind "./" the dump folder is a member of the archive for tar, never an option.
  const dumpDir = pathOperand(outputDir, 'outputFile');
  command += ` --out ${shellQuote(dumpDir)}`;

  if (compress) {
    command += ` && tar -czf ${shellQuote(mongoArchivePath(dumpDir))} -C "$(dirname ${shellQuote(dumpDir)})" "./$(basename ${shellQuote(dumpDir)})"`;
    command += ` && rm -rf ${shellQuote(dumpDir)}`;
  }

  return command;
}

/**
 * Build MySQL import command
 */
export function buildMySQLImportCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 3306,
    inputFile
  } = options;

  let command = 'mysql';
  if (user) command += ` -u${shellQuote(user)}`;
  if (password) command += ` -p${shellQuote(password)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -P ${shellQuote(port)}`;
  command += ` ${shellQuote(databaseName(database, 'database', 'mysql'))}`;

  // A gzip file is verified whole before mysql reads a byte of it (dump-guard.js).
  if (inputFile.endsWith('.gz')) return guardedFeed(inputFile, command);
  return `cat ${shellQuote(positional(inputFile, 'inputFile'))} | ${command}`;
}

/**
 * Build PostgreSQL import command
 */
export function buildPostgreSQLImportCommand(options) {
  const {
    database,
    user,
    password,
    host = 'localhost',
    port = 5432,
    inputFile
  } = options;

  let command = '';
  if (password) {
    command = `PGPASSWORD=${shellQuote(password)} `;
  }

  command += 'pg_restore';
  if (user) command += ` -U ${shellQuote(user)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -p ${shellQuote(port)}`;
  command += ' --clean --if-exists';
  command += ` -d ${shellQuote(databaseName(database, 'database', 'postgresql'))}`;

  if (inputFile.endsWith('.gz')) return guardedFeed(inputFile, command);
  command += ` ${shellQuote(positional(inputFile, 'inputFile'))}`;

  return command;
}

/**
 * Build MongoDB restore command
 */
export function buildMongoDBRestoreCommand(options) {
  const {
    user,
    password,
    host = 'localhost',
    port = 27017,
    inputPath,
    drop = true
  } = options;

  let command = '';

  if (inputPath.endsWith('.tar.gz')) {
    const archive = pathOperand(inputPath, 'inputPath');
    const extractDir = archive.replace('.tar.gz', '');
    command = `tar -xzf ${shellQuote(archive)} -C "$(dirname ${shellQuote(archive)})" && `;
    command += 'mongorestore';
    if (drop) command += ' --drop';
    if (host) command += ` --host ${shellQuote(host)}`;
    if (port) command += ` --port ${shellQuote(port)}`;
    if (user) command += ` --username ${shellQuote(user)}`;
    if (password) command += ` --password ${shellQuote(password)}`;
    command += ` ${shellQuote(positional(extractDir, 'inputPath'))}`;
    command += ` && rm -rf ${shellQuote(extractDir)}`;
  } else {
    command = 'mongorestore';
    if (drop) command += ' --drop';
    if (host) command += ` --host ${shellQuote(host)}`;
    if (port) command += ` --port ${shellQuote(port)}`;
    if (user) command += ` --username ${shellQuote(user)}`;
    if (password) command += ` --password ${shellQuote(password)}`;
    command += ` ${shellQuote(positional(inputPath, 'inputPath'))}`;
  }

  return command;
}

/**
 * Build MySQL list databases command
 */
export function buildMySQLListDatabasesCommand(options) {
  const { user, password, host = 'localhost', port = 3306 } = options;

  let command = 'mysql';
  if (user) command += ` -u${shellQuote(user)}`;
  if (password) command += ` -p${shellQuote(password)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -P ${shellQuote(port)}`;
  command += ' -e "SHOW DATABASES;" | tail -n +2';

  return command;
}

/**
 * Build MySQL list tables command
 */
export function buildMySQLListTablesCommand(options) {
  const { database, user, password, host = 'localhost', port = 3306 } = options;

  let command = 'mysql';
  if (user) command += ` -u${shellQuote(user)}`;
  if (password) command += ` -p${shellQuote(password)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -P ${shellQuote(port)}`;
  // Pass the database as a shell-quoted positional argument instead of
  // interpolating it into the -e SQL, so the name can inject neither the
  // shell nor the SQL (a crafted USE clause).
  command += ` ${shellQuote(databaseName(database, 'database', 'mysql'))} -e "SHOW TABLES;" | tail -n +2`;

  return command;
}

/**
 * Build PostgreSQL list databases command
 */
export function buildPostgreSQLListDatabasesCommand(options) {
  const { user, password, host = 'localhost', port = 5432 } = options;

  let command = '';
  if (password) {
    command = `PGPASSWORD=${shellQuote(password)} `;
  }

  command += 'psql';
  if (user) command += ` -U ${shellQuote(user)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -p ${shellQuote(port)}`;
  command += ' -t -c "SELECT datname FROM pg_database WHERE datistemplate = false;" | sed \'/^$/d\' | sed \'s/^[ \\t]*//\'';

  return command;
}

/**
 * Build PostgreSQL list tables command
 */
export function buildPostgreSQLListTablesCommand(options) {
  const { database, user, password, host = 'localhost', port = 5432 } = options;

  let command = '';
  if (password) {
    command = `PGPASSWORD=${shellQuote(password)} `;
  }

  command += 'psql';
  if (user) command += ` -U ${shellQuote(user)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -p ${shellQuote(port)}`;
  command += ` -d ${shellQuote(databaseName(database, 'database', 'postgresql'))}`;
  command += ' -t -c "SELECT tablename FROM pg_tables WHERE schemaname = \'public\';" | sed \'/^$/d\' | sed \'s/^[ \\t]*//\'';

  return command;
}

/**
 * Build MongoDB list databases command
 */
export function buildMongoDBListDatabasesCommand(options) {
  const { user, password, host = 'localhost', port = 27017 } = options;

  let command = 'mongo';
  if (host) command += ` --host ${shellQuote(host)}`;
  if (port) command += ` --port ${shellQuote(port)}`;
  if (user) command += ` --username ${shellQuote(user)}`;
  if (password) command += ` --password ${shellQuote(password)}`;
  command += ' --quiet --eval "db.adminCommand(\'listDatabases\').databases.forEach(function(d){print(d.name)})"';

  return command;
}

/**
 * Build MongoDB list collections command
 */
export function buildMongoDBListCollectionsCommand(options) {
  const { database, user, password, host = 'localhost', port = 27017 } = options;

  let command = 'mongo';
  if (host) command += ` --host ${shellQuote(host)}`;
  if (port) command += ` --port ${shellQuote(port)}`;
  if (user) command += ` --username ${shellQuote(user)}`;
  if (password) command += ` --password ${shellQuote(password)}`;
  command += ` ${shellQuote(databaseName(database, 'database', 'mongodb'))}`;
  command += ' --quiet --eval "db.getCollectionNames().forEach(function(c){print(c)})"';

  return command;
}

/**
 * Build a single-quoted shell heredoc that carries `body` to a command's stdin.
 *
 * The delimiter is single-quoted (`<<'DELIM'`) so the remote shell takes the body
 * literally — backticks, `$VAR`, and `$(...)` inside `body` are never expanded by the
 * shell. This is how SQL/JS query text is delivered to mysql/psql/mongo without the
 * shell parsing it first (the cause of issue #44: corruption of backtick-quoted
 * identifiers and remote command injection).
 *
 * When the command pipes its stdout onward (e.g. `mysql ... | awk ...`), the pipe must
 * stay on the heredoc's opening line — the terminator has to be alone on its own line —
 * so the pipeline is passed via `options.pipeline` and emitted as `<<'DELIM' | awk ...`.
 *
 * @param body Text fed to the command's stdin (e.g. a SQL statement). Passed verbatim.
 * @param {object} [options]
 * @param {string} [options.delimiter] Heredoc terminator. Must not appear as a standalone
 *   line in `body`, otherwise the heredoc would end early; this is rejected defensively.
 * @param {string} [options.pipeline] Shell pipeline appended after the heredoc marker on
 *   the opening line (e.g. `"| awk '...'"`). Omit for a plain stdin redirect.
 * @returns The redirection fragment to append after a command, ending with the
 *   terminator on its own line.
 * @throws {Error} If a line of `body` equals `delimiter`.
 * @example
 *   `mysql app${buildHeredoc('SELECT 1')}`
 *   // mysql app <<'__MCP_SQL_EOF__'\nSELECT 1\n__MCP_SQL_EOF__
 * @see buildMySQLQueryCommand
 */
export function buildHeredoc(body, { delimiter = '__MCP_SQL_EOF__', pipeline = '' } = {}) {
  const text = body == null ? '' : String(body);
  if (text.split('\n').some(line => line === delimiter)) {
    throw new Error(`Query contains the heredoc delimiter "${delimiter}" on its own line`);
  }
  const suffix = pipeline ? ` ${pipeline}` : '';
  return ` <<'${delimiter}'${suffix}\n${text}\n${delimiter}`;
}

/**
 * Build MySQL query command (SELECT only)
 */
export function buildMySQLQueryCommand(options) {
  const { database, query, user, password, host = 'localhost', port = 3306, format = 'json' } = options;

  // Validate query is SELECT only
  if (!isSafeQuery(query)) {
    throw new Error('Only SELECT queries are allowed');
  }
  assertNoMySQLClientCommands(query);
  const script = readOnlyScript(query);

  let command = 'mysql';
  if (user) command += ` -u${shellQuote(user)}`;
  if (password) command += ` -p${shellQuote(password)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -P ${shellQuote(port)}`;
  command += ` ${shellQuote(databaseName(database, 'database', 'mysql'))}`;

  // Feed the SQL via stdin (quoted heredoc) so the remote shell never parses it —
  // backtick-quoted identifiers and `$` survive intact, and query text cannot inject
  // shell commands. See buildHeredoc and issue #44.
  if (format === 'json') {
    // Use JSON output if MySQL 5.7.8+. The awk pipe stays on the heredoc opening line so
    // the terminator remains alone on its own line.
    const awk = 'awk \'BEGIN{print "["} {if(NR>1)print ","; printf "{\\"row\\":%d,\\"data\\":\\"%s\\"}", NR, $0} END{print "]"}\'';
    command += ` --batch --skip-column-names${buildHeredoc(script, { pipeline: `| ${awk}` })}`;
  } else {
    command += buildHeredoc(script);
  }

  return command;
}

/**
 * Build PostgreSQL query command (SELECT only)
 */
export function buildPostgreSQLQueryCommand(options) {
  const { database, query, user, password, host = 'localhost', port = 5432 } = options;

  if (!isSafeQuery(query)) {
    throw new Error('Only SELECT queries are allowed');
  }
  assertReadablePostgreSQLQuery(query);

  let command = '';
  if (password) {
    command = `PGPASSWORD=${shellQuote(password)} `;
  }

  // -q keeps the BEGIN/ROLLBACK of the read-only wrapper out of the output, and
  // ON_ERROR_STOP keeps the query from running if the wrapper itself fails.
  command += 'psql -q -v ON_ERROR_STOP=1';
  if (user) command += ` -U ${shellQuote(user)}`;
  if (host) command += ` -h ${shellQuote(host)}`;
  if (port) command += ` -p ${shellQuote(port)}`;
  command += ` -d ${shellQuote(databaseName(database, 'database', 'postgresql'))}`;
  // Each statement is a single-quoted `-c` argument, never psql's input. psql runs
  // the backslash commands of a script it reads (`\!` runs a shell command, `\o |cmd`
  // pipes to one) wherever they appear, so a query fed on stdin could leave the
  // database for the shell (GHSA-qmf5-hrhv-5hjm). A `-c` that does not start with a
  // backslash goes to the server as it is. Three of them, not one: psql before 15
  // prints only the last result of a multi-statement `-c`, here the ROLLBACK.
  // shellQuote, not double quotes, so the remote shell parses nothing (issue #44).
  const statement = query.trim().replace(/;\s*$/, '');
  command += ` -c ${shellQuote('BEGIN TRANSACTION READ ONLY')}`;
  command += ` -c ${shellQuote(statement)}`;
  command += ` -c ${shellQuote('ROLLBACK')}`;

  return command;
}

/**
 * Build MongoDB query command
 */
export function buildMongoDBQueryCommand(options) {
  const { database, collection, query, user, password, host = 'localhost', port = 27017 } = options;

  let command = 'mongo';
  if (host) command += ` --host ${shellQuote(host)}`;
  if (port) command += ` --port ${shellQuote(port)}`;
  if (user) command += ` --username ${shellQuote(user)}`;
  if (password) command += ` --password ${shellQuote(password)}`;
  command += ` ${shellQuote(databaseName(database, 'database', 'mongodb'))}`;
  // Feed the JS script via stdin (quoted heredoc) instead of `--eval "..."` so the
  // remote shell never expands backticks/`$` in the query. See buildHeredoc and issue #44.
  //
  // The heredoc only keeps the shell out: mongo evaluates the script as
  // JavaScript. Up to 3.8.5 the collection and the query were spliced into it
  // raw, so `{}).forEach(printjson); db.dropDatabase(); db.x.find({` ran on a
  // tool documented as read-only (GHSA-q37w-vhpx-q5q9). The collection now
  // travels as a string literal, and the query must parse as a plain filter
  // document: literals and a few type constructors, never code. What is sent is
  // written from the values read there, never the caller's text.
  const filter = query && query.trim() ? readMongoFilter(query) : '{}';
  const script = `db.getCollection(${collectionName(collection)}).find(${filter}).forEach(printjson)`;
  command += ` --quiet${buildHeredoc(script)}`;

  return command;
}

/**
 * A string of the script sent to the mongo shell. A quote, a line separator or a
 * control character inside it is always written as an escape, so that where the
 * string ends does not depend on which shell or JavaScript engine reads it.
 * @param {string} body - Characters and escapes, as between the quotes of a literal
 */
const scriptString = body => `"${body.replace(/["'\u0000-\u001f\u007f\u2028\u2029]/g, unicodeEscape)}"`; // eslint-disable-line no-control-regex
/** @param {string} character */
const unicodeEscape = character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
/** The same for a plain text, where a backslash is a character like another. @param {string} text */
const scriptText = text => scriptString(text.replace(/\\/g, '\\u005c'));

/** @param {any} value */
function collectionName(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    throw new Error('A MongoDB collection name must be a non-empty string');
  }
  return scriptText(value);
}

// Constructors a filter document may call, as the mongo shell spells them.
const MONGO_CONSTRUCTORS = new Set([
  'ObjectId', 'ISODate', 'Date', 'NumberLong', 'NumberInt', 'NumberDecimal',
  'Timestamp', 'UUID', 'BinData', 'MinKey', 'MaxKey', 'RegExp',
]);
// Operators that run JavaScript on the database server.
const MONGO_CODE_OPERATORS = new Set(['$where', '$function', '$accumulator']);

/**
 * Check that a MongoDB query is a filter document and nothing else, and return it
 * unchanged. See readMongoFilter() for what is accepted.
 * @param {string} query
 * @returns {string}
 */
export function checkMongoFilter(query) {
  readMongoFilter(query);
  return String(query).trim();
}

/**
 * Read a MongoDB query as a filter document and nothing else, and write it again
 * from the values that were read. Accepted: JSON, or the mongo shell's relaxed form
 * (unquoted keys, single-quoted strings, regex literals, ObjectId("…") and
 * the other constructors above). Refused: anything that is code — function
 * calls outside that list, property access, operators, statements — and the
 * operators that evaluate JavaScript on the server ($where, $function,
 * $accumulator), which a read-only tool has no use for.
 *
 * Up to 4.6.0 the caller's text itself was sent, so wherever this reader and the
 * shell's JavaScript engine disagreed, the shell ran what was read here as data: a
 * "/" inside the [...] of a regular expression, or one that starts with "/*"
 * (GHSA-h8m2-qh43-84r8). What is written here has one reading: a single line of
 * names, numbers, punctuation and double-quoted strings, a regular expression
 * being RegExp("…").
 * @param {string} query
 * @returns {string} The same filter, on one line
 */
export function readMongoFilter(query) {
  const text = String(query);
  let i = 0;
  const fail = (what) => {
    throw new Error(`MongoDB query must be a filter document such as {"status": "active"}: ${what} at offset ${i}`);
  };
  const skip = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const identifier = () => {
    const m = /^[$A-Za-z_][\w$]*/.exec(text.slice(i));
    if (!m) return null;
    i += m[0].length;
    return m[0];
  };
  // A key is the name the checker compares against the operators, and the mongo shell reads the same text
  // as JavaScript, which decodes \u0024, \x24, \u{24}, \44 and a backslash before a line break into other
  // characters ("\u0024where" is `$where`; GHSA-mpp8-4j3q-mc28). A key therefore may not carry an escape
  // other than the three that stand for themselves: a quote and the backslash. A value is data, whichever
  // way it is spelled: its escapes are kept, except those of a quote, of the backslash and of a line break.
  const string = (isKey = false) => {
    const quote = text[i];
    let name = '';
    let body = '';
    i++;
    while (i < text.length && text[i] !== quote) {
      if (text[i] === '\n' || text[i] === '\r') fail('a line break inside a string');
      if (text[i] === '\\') {
        const next = text[i + 1] ?? '';
        if (isKey && !/^["'\\]$/.test(next)) fail('an escape sequence in a key (only \\\\, \\" and \\\' are accepted there)');
        if (/^["']$/.test(next)) body += next;
        else if (next === '\\') body += '\\u005c';
        else if (!/^[\n\r\u2028\u2029]$/.test(next)) body += `\\${next}`;
        name += next;
        i += 2;
        continue;
      }
      name += text[i];
      body += text[i++];
    }
    if (i >= text.length) fail('an unterminated string');
    i++;
    return { name, code: scriptString(body) };
  };
  const number = () => {
    const m = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) return null;
    i += m[0].length;
    return m[0];
  };
  // Read as JavaScript does: "/*" opens a comment, a line separator ends the line, and a "/" inside [...] is
  // a character like another.
  const regex = () => {
    const m = /^\/(?!\*)((?:\\[^\n\r\u2028\u2029]|\[(?:\\[^\n\r\u2028\u2029]|[^\]\\\n\r\u2028\u2029])*\]|[^/\\[\n\r\u2028\u2029])+)\/([gimsuy]*)/.exec(text.slice(i));
    if (!m) return fail('an invalid regular expression');
    i += m[0].length;
    return `RegExp(${scriptText(m[1])}${m[2] ? `, "${m[2]}"` : ''})`;
  };
  /** @returns {string} */
  const value = () => {
    skip();
    const ch = text[i];
    if (ch === '{') return object();
    if (ch === '[') return array();
    if (ch === '"' || ch === '\'') return string().code;
    if (ch === '/') return regex();
    const digits = number();
    if (digits !== null) return digits;
    const start = i;
    let name = identifier();
    const isNew = name === 'new';
    if (isNew) { skip(); name = identifier(); }
    if (!isNew && (name === 'true' || name === 'false' || name === 'null' || name === 'undefined')) return name;
    if (name && MONGO_CONSTRUCTORS.has(name)) {
      const args = [];
      skip();
      if (text[i] !== '(') fail(`${name} without arguments`);
      i++;
      skip();
      while (text[i] !== ')') {
        skip();
        const arg = text[i] === '"' || text[i] === '\'' ? string().code : number();
        if (arg === null) fail(`an argument to ${name} that is not a string or a number`);
        args.push(arg);
        skip();
        if (text[i] === ',') { i++; skip(); continue; }
        if (text[i] !== ')') fail(`an unterminated ${name}(`);
      }
      i++;
      return `${isNew ? 'new ' : ''}${name}(${args.join(', ')})`;
    }
    i = start;
    return fail(name ? `"${name}", which is not a value` : 'something that is not a value');
  };
  const key = () => {
    skip();
    const ch = text[i];
    const quoted = ch === '"' || ch === '\'' ? string(true) : null;
    const name = quoted ? quoted.name : identifier();
    if (name === null) return number() ?? fail('a key that is not a name');
    if (MONGO_CODE_OPERATORS.has(name)) fail(`${name}, which runs JavaScript on the server`);
    return quoted ? quoted.code : scriptText(name);
  };
  const object = () => {
    const members = [];
    i++;
    skip();
    while (text[i] !== '}') {
      const name = key();
      skip();
      if (text[i] !== ':') fail('a missing ":"');
      i++;
      members.push(`${name}: ${value()}`);
      skip();
      if (text[i] === ',') { i++; skip(); continue; }
      if (text[i] !== '}') fail('a missing "," or "}"');
    }
    i++;
    return `{${members.join(', ')}}`;
  };
  const array = () => {
    const items = [];
    i++;
    skip();
    while (text[i] !== ']') {
      items.push(value());
      skip();
      if (text[i] === ',') { i++; skip(); continue; }
      if (text[i] !== ']') fail('a missing "," or "]"');
    }
    i++;
    return `[${items.join(', ')}]`;
  };

  skip();
  if (text[i] !== '{') fail('no opening "{"');
  const filter = object();
  skip();
  if (i < text.length) fail('text after the filter');
  return filter;
}

// Words a read-only SELECT has no business containing. The statement verbs
// were always refused; INTO and the file functions were not, and a SELECT can
// write: `SELECT … INTO OUTFILE` writes a file on the database server
// (GHSA-9w6j-vg8f-hp8g), `SELECT … INTO new_table` creates a table in
// PostgreSQL, and the server-file functions read or write outside the
// database. Matched as whole words, case-insensitively.
const FORBIDDEN_SQL_WORDS = [
  'insert', 'update', 'delete', 'drop', 'create', 'alter',
  'truncate', 'grant', 'revoke', 'exec', 'execute',
  'into', 'outfile', 'dumpfile', 'load_file', 'sys_exec', 'sys_eval',
  'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file',
  'pg_file_write', 'pg_file_rename', 'pg_file_unlink',
  'lo_import', 'lo_export', 'lo_from_bytea', 'lo_put', 'lo_create', 'lo_unlink',
  'dblink', 'dblink_exec', 'pg_terminate_backend', 'pg_cancel_backend',
  'pg_reload_conf', 'pg_rotate_logfile', 'pg_promote', 'set_config',
];
const FORBIDDEN_SQL = new RegExp(`\\b(${FORBIDDEN_SQL_WORDS.join('|')})\\b`, 'i');

/**
 * The text with the letters a database takes for ASCII ones written as such. MariaDB looks a function up by
 * its upper-case name, where the dotless i and the long s become I and S: `load_f\u0131le` is LOAD_FILE.
 * PostgreSQL lowers `\u0130` to i in a Turkish single-byte database. Accented letters stay distinct in both.
 */
const asciiLetters = text => text.toUpperCase().toLowerCase().replace(/i\u0307/g, 'i');

// PostgreSQL functions whose effect a read-only transaction does not stop, and its ROLLBACK does not undo:
// they work over another connection, on a replication slot, in the write-ahead log, on the server's
// statistics, or on the pages of a table directly.
const ACTING_PG_FUNCTIONS = [
  'dblink_connect', 'dblink_connect_u', 'dblink_send_query', 'dblink_open',
  'pg_create_physical_replication_slot', 'pg_create_logical_replication_slot',
  'pg_copy_physical_replication_slot', 'pg_copy_logical_replication_slot',
  'pg_drop_replication_slot', 'pg_replication_slot_advance', 'pg_sync_replication_slots',
  'pg_logical_slot_get_changes', 'pg_logical_slot_get_binary_changes',
  'pg_replication_origin_advance', 'pg_replication_origin_create', 'pg_replication_origin_drop',
  'pg_switch_wal', 'pg_switch_xlog', 'pg_create_restore_point', 'pg_log_standby_snapshot',
  'pg_backup_start', 'pg_backup_stop', 'pg_start_backup', 'pg_stop_backup',
  'pg_wal_replay_pause', 'pg_wal_replay_resume', 'pg_xlog_replay_pause', 'pg_xlog_replay_resume',
  'pg_logical_emit_message', 'pg_stat_reset\\w*', 'pg_stat_statements_reset',
  'heap_force_kill', 'heap_force_freeze', 'pg_truncate_visibility_map',
  'brin_summarize_new_values', 'brin_summarize_range', 'brin_desummarize_range', 'gin_clean_pending_list',
  'pg_file_sync', 'pg_file_read',
];
const ACTING_PG = new RegExp(`\\b(${ACTING_PG_FUNCTIONS.join('|')})\\b`, 'i');

// PostgreSQL functions that run a query they are given as text, or put one together from their arguments.
const PG_RUNS_TEXT = /\b(query_to_xml|query_to_xmlschema|query_to_xml_and_xmlschema|ts_stat|ts_rewrite|crosstab[234]?|connectby|xpath_table)\b"?/gi;

/**
 * Whether the text goes on, from `start`, with an argument list made of plain literals only: `'…'` without a
 * backslash, `$tag$…$tag$`, a number, true, false or null, each with an optional `::type`. What such a call
 * runs is written in the query as it is, so the words above are found in it. Anything else (`||`, `E'…'`,
 * `U&'…'`, a literal continued on the next line, a column, a comment) can make a text the check has not read.
 */
function onlyPlainArguments(text, start) {
  let i = start;
  const blank = () => { while (/[ \t\r\n\f\v]/.test(text[i] ?? '')) i++; };
  const sticky = (pattern) => {
    pattern.lastIndex = i;
    const match = pattern.exec(text);
    if (match) i += match[0].length;
    return match;
  };
  const literal = () => {
    if (text[i] === '\'') {
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') return false;
        if (text[i] !== '\'') continue;
        if (text[i + 1] !== '\'') { i++; return true; }
        i++;
      }
      return false;
    }
    const tag = sticky(/\$(?:[A-Za-z_]\w*)?\$/y);
    if (tag) {
      const end = text.indexOf(tag[0], i);
      if (end === -1) return false;
      i = end + tag[0].length;
      return true;
    }
    return sticky(/(?:-?\d+(?:\.\d+)?|true|false|null)\b/iy) !== null;
  };

  blank();
  if (text[i++] !== '(') return false;
  for (;;) {
    blank();
    if (!literal()) return false;
    blank();
    if (text.startsWith('::', i)) {
      i += 2;
      blank();
      if (!sticky(/[A-Za-z_]\w*/y)) return false;
      blank();
    }
    if (text[i] === ')') return true;
    if (text[i++] !== ',') return false;
  }
}

/**
 * Refuse the PostgreSQL queries whose effect the word list cannot read, or that the read-only transaction
 * would let through. The list above is compared with the text of the query, so nothing here may let the
 * server read another name than the one written.
 *
 * A list cannot know the functions an administrator adds. What a query can reach is set by the rights of the
 * database account, and that is the boundary to rely on.
 *
 * @param {string} query - A query that passed isSafeQuery
 * @throws {Error} When the query names or can hide such a function
 */
function assertReadablePostgreSQLQuery(query) {
  // Names are looked for with that one letter replaced, a character for a character, so that a position in
  // `text` is the same in `query`: arguments are read in the query as it is ($A$ does not end at $a$).
  const text = query.replace(/\u0130/g, 'i');

  // PostgreSQL decodes U&"pg_read\005ffile" after this check has read it.
  if (/u&"/i.test(text)) {
    throw new Error('PostgreSQL queries may not contain an identifier written with Unicode escapes (U&"…"): write the name itself');
  }

  const acting = ACTING_PG.exec(text);
  if (acting) {
    throw new Error(`PostgreSQL function not allowed in a read-only query: ${acting[1]} acts on the server even in a read-only transaction`);
  }

  for (const call of text.matchAll(PG_RUNS_TEXT)) {
    if (!onlyPlainArguments(query, call.index + call[0].length)) {
      throw new Error(`PostgreSQL function ${call[1]} runs the text it is given: each of its arguments must be a plain literal ('…' without a backslash, $$…$$, a number), not one put together in the query`);
    }
  }
}

/**
 * Validate query is safe (SELECT only): one statement, beginning with SELECT,
 * containing none of the words above. The builders also run it inside a
 * read-only transaction, which catches what a word list cannot see, such as a
 * stored function that writes.
 */
export function isSafeQuery(query) {
  if (typeof query !== 'string') return false;
  const statement = query.trim().replace(/;\s*$/, '');

  // Must start with SELECT
  if (!/^select\b/i.test(statement)) {
    return false;
  }

  // One statement only: a second one would run after the check, unchecked.
  if (statement.includes(';')) {
    return false;
  }

  return !FORBIDDEN_SQL.test(statement) && !FORBIDDEN_SQL.test(asciiLetters(statement));
}

/**
 * Refuse what the mysql client would take for one of its own commands.
 *
 * The query reaches the remote `mysql` client as its input, and the client acts
 * on backslash commands anywhere in a line (`\!` runs a shell command) and on
 * named ones at the start of a line (`system`, `source`, `tee`), in batch mode and
 * with `-e` alike, before the database sees anything (GHSA-qmf5-hrhv-5hjm). There
 * is no option every client accepts to turn this off (MariaDB has `--sandbox`,
 * MySQL 8.0.40+ `--system-command=OFF`, older clients reject both), so the query
 * may contain neither a backslash nor a line break, nor any other control
 * character. A read-only SELECT needs none of them.
 *
 * @param {string} query - A query that passed isSafeQuery
 * @throws {Error} When the query contains a backslash or a control character
 */
export function assertNoMySQLClientCommands(query) {
  const statement = query.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\\\x00-\x08\x0a-\x1f\x7f]/.test(statement)) {
    throw new Error('MySQL queries must be one line without backslashes: the mysql client runs commands such as \\! (shell) found in its input');
  }
}

/**
 * The SQL fed to the mysql client: the query inside a read-only transaction.
 * The database then refuses any write the query would make, including one
 * hidden in a function it calls (MySQL 5.6.5+, MariaDB 10.0+). PostgreSQL gets
 * the same transaction from separate `-c` arguments (buildPostgreSQLQueryCommand).
 * @param {string} query - A query that passed isSafeQuery
 */
function readOnlyScript(query) {
  const statement = query.trim().replace(/;\s*$/, '');
  return `SET SESSION TRANSACTION READ ONLY;\n${statement};`;
}

/**
 * Count the actual result rows in the raw output of an `ssh_db_query` command.
 *
 * The handler previously reported `output.split('\n').length`, which counts cosmetic
 * lines (the leading `[` of the MySQL JSON wrapper, psql headers/separators) rather than
 * data rows — so it was off by one for MySQL and over-counted for psql (issue #45). This
 * derives the count from the structure each engine actually produces.
 *
 * @param output Raw, already-trimmed stdout of the query command.
 * @param type One of {@link DB_TYPES} (`'mysql' | 'postgresql' | 'mongodb'`).
 * @param format Output format used to build the command; only `'json'` MySQL is wrapped
 *   by the `awk` JSON formatter, which is what this counts. Defaults to `'json'`.
 * @returns The number of result rows (documents for MongoDB). `0` for empty output.
 * @example
 *   countQueryRows('[\n{"row":1,"data":"a"},\n{"row":2,"data":"b"}]', 'mysql') // => 2
 *   countQueryRows(' id \n----\n  1\n(1 row)', 'postgresql')                   // => 1
 * @see buildMySQLQueryCommand
 */
export function countQueryRows(output, type, format = 'json') {
  if (!output || !output.trim()) {
    return 0;
  }
  const lines = output.split('\n');

  if (type === DB_TYPES.MYSQL) {
    if (format === 'json') {
      // The awk wrapper emits exactly one `{"row":N,...}` entry per result row, anchored
      // at the start of its own line, bracketed by cosmetic `[` / `]` lines.
      return lines.filter(line => /^\{"row":\d+,/.test(line)).length;
    }
    // Tabular `--batch` output: one row per non-empty line (column names are suppressed).
    return lines.filter(line => line.trim() !== '').length;
  }

  if (type === DB_TYPES.POSTGRESQL) {
    // psql prints an authoritative footer like `(13 rows)` — trust it when present.
    const footer = output.match(/\((\d+)\s+rows?\)/);
    if (footer) {
      return Number(footer[1]);
    }
    // Otherwise fall back to the data lines, dropping the column-header line, the
    // `---+---` separator, and any `(N rows)` footer line.
    const dataLines = lines.filter(line => {
      const trimmed = line.trim();
      return trimmed !== '' && !/^[-+\s]+$/.test(trimmed) && !/^\(\d+\s+rows?\)$/.test(trimmed);
    });
    return Math.max(0, dataLines.length - 1); // first remaining line is the header
  }

  if (type === DB_TYPES.MONGODB) {
    // `printjson` closes each document with a `}` at column 0 — one per document.
    return lines.filter(line => line === '}').length;
  }

  // Unknown type: best-effort non-empty line count.
  return lines.filter(line => line.trim() !== '').length;
}

/**
 * Parse database list output
 */
export function parseDatabaseList(output, type) {
  const lines = output.trim().split('\n').filter(l => l.trim());

  // Filter out system databases
  return lines.filter(db => {
    const dbLower = db.toLowerCase();
    if (type === DB_TYPES.MYSQL) {
      return !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(dbLower);
    } else if (type === DB_TYPES.POSTGRESQL) {
      return !['template0', 'template1', 'postgres'].includes(dbLower);
    } else if (type === DB_TYPES.MONGODB) {
      return !['admin', 'config', 'local'].includes(dbLower);
    }
    return true;
  });
}

/**
 * Parse table/collection list output
 */
export function parseTableList(output) {
  return output.trim().split('\n').filter(l => l.trim());
}

/**
 * Parse size output to bytes
 */
export function parseSize(output) {
  const size = parseInt(output.trim());
  return isNaN(size) ? 0 : size;
}

/**
 * Format bytes to human readable
 */
export function formatBytes(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}
