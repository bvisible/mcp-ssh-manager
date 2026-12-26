#!/usr/bin/env node
/**
 * What the mongo shell runs for ssh_db_query is written by us, from the values read in the caller's filter.
 *
 * Up to 4.6.0 the checked text itself was sent, so every difference between our reader and the shell's was a
 * way to run code on a read-only server: a "/" inside a class ends a regular expression for one and not for
 * the other, "/*" opens a comment (GHSA-h8m2-qh43-84r8). What we send is also kept to one line, with no
 * quote inside a string, so that it does not depend on how a shell cuts its input into statements.
 *
 * The tests run what we send in a JavaScript engine where every name the shell knows is watched, and compare
 * the filter find() gets with the one the caller wrote.
 */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fc from 'fast-check';
import { buildMongoDBQueryCommand, checkMongoFilter, buildMongoDBListCollectionsCommand } from '../src/database-manager.js';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };

const CONSTRUCTORS = ['ObjectId', 'ISODate', 'NumberLong', 'NumberInt', 'NumberDecimal', 'Timestamp', 'UUID', 'BinData', 'MinKey', 'MaxKey'];
/** Run a script as the shell would; what find() got, and whatever else was called. */
function run(script) {
  const calls = [];
  const found = [];
  const watched = name => new Proxy(function() {}, {
    get: (_t, property) => (typeof property === 'string' ? watched(`${name}.${property}`) : undefined),
    apply: () => { calls.push(name); return watched(name); },
    construct: () => { calls.push(`new ${name}`); return {}; },
  });
  const world = { found, printjson: () => {}, db: new Proxy({}, { get: (_t, property) => (property === 'getCollection'
    ? name => ({ find: filter => { found.push([name, filter]); return { forEach: () => {} }; } }) : watched(`db.${String(property)}`)) }) };
  for (const name of ['run', 'load', 'print', 'quit', 'runProgram', 'evil', 'cat', 'removeFile']) world[name] = watched(name);
  for (const name of CONSTRUCTORS) world[name] = function(...args) { return { [name]: args }; };
  vm.runInNewContext(script, world, { timeout: 2000 });
  return { calls, found };
}
/** The script inside the command, without the shell around it. */
function scriptOf(query, collection = 'c') {
  const lines = buildMongoDBQueryCommand({ database: 'app', collection, query }).split('\n');
  return lines.slice(1, -1).join('\n');
}
/** The same value, whichever engine made it. */
const plain = value => JSON.stringify(value, (_key, v) => (Object.prototype.toString.call(v) === '[object RegExp]' ? { re: v.source, flags: v.flags } : v));
const direct = query => vm.runInNewContext(`(${query})`, Object.fromEntries(CONSTRUCTORS.map(name => [name, function(...args) { return { [name]: args }; }])));

// ── a filter that is code for the shell ─────────────────────────────────────
const HIDDEN = [
  '{a: /[/, b: "]/, c: evil(), d: \'", e: "\', f: /[", g: /]/}', '{a: /[^/, b: "]/, c: evil(), d: \'", e: "\', f: /[", g: /]/}',
  '{a: /x[\\]/, b: "]/, c: evil(), d: \'", e: "\', f: /[", g: /]/}', '{a: /*/, b: "*/ evil(), c: \'", d: "\' /*", e: /*/}', '{a: /*x/, b: "*/ evil(), c: \'", d: "\', f: /[", g: /]/}',
];
for (const query of HIDDEN) {
  assert.deepEqual(run(`db.getCollection("c").find(${query})`).calls, ['evil'], `control: the engine runs what ${query} hides`);
  let script = null;
  try { script = scriptOf(query); } catch { continue; }
  assert.deepEqual(run(script).calls, [], `the shell runs code for ${JSON.stringify(query)}: ${script}`);
}
for (const query of ['{a: /*/ 1 /*/}', '{a: /x\u2028/}', '{a: /x\u2029y/}', '{a: /x\\\u2028y/}', '{a: /x\\\ny/}', '{a: /x\ry/}', '{a: //}']) {
  assert.throws(() => checkMongoFilter(query), undefined, `two readings of ${JSON.stringify(query)}: refused`);
}
ok('a "/" in a class, a comment and a line separator no longer hide code in a regular expression');

// ── one line, whatever the filter looks like ────────────────────────────────
const SEVERAL_LINES = ['{\n  "a": 1,\n  "b": {"$in": [1,\n 2]}\n}', '{a: /})/,\nuse : "); evil(); ("}', '{a: "x\\\ny"}', '{a:\u20281}', '{\r\n a: 1 }'];
for (const query of SEVERAL_LINES) {
  const script = scriptOf(query);
  assert.ok(!/[\n\r\u2028\u2029]/.test(script), `more than one line for ${JSON.stringify(query)}: ${JSON.stringify(script)}`);
}
{
  // Outside the strings only values and punctuation are left, and no string holds a quote.
  const odd = scriptOf('{a: /\\}\\)["\']/i, "k\\"\\\\": "}) \\" \' \\\\", \'q"\': 1}', 'c"})\'');
  const bare = odd.replace(/"[^"]*"/g, '""');
  assert.match(bare, /^db\.getCollection\(""\)\.find\(\{[\w":,()\s-]*\}\)\.forEach\(printjson\)$/, odd);
  assert.deepEqual(run(odd).found.map(([name, filter]) => [name, plain(filter)]), [['c"})\'', plain(direct('{a: /\\}\\)["\']/i, "k\\"\\\\": "}) \\" \' \\\\", \'q"\': 1}'))]]);
}
ok('the script is one line, and no string holds a quote, so only the script has brackets outside one');

// ── the filter means what the caller wrote ──────────────────────────────────
const SAME = [
  '{}', '{"a": 1}', '{name: "x", age: {$gte: 18}}', '{_id: ObjectId("507f1f77bcf86cd799439011")}', '{d: {$lt: ISODate("2026-01-01")}}', '{n: /^a.*/i}',
  "{'k': 'v', list: [1, 2.5, -3e2, .5, 7., null, true, false, undefined]}", '{"a.b": 1, "c d": {"$in": [1, 2,],},}', '{"a\\"b": 1}', '{\'a\\\'b\': 1}',
  '{"a\\\\b": 1}', '{"s": "line\\nbreak \\u00e9 \\x41 \\u{1F600} \\q \\0 é 😀 \t"}', '{"re": {"$regex": "^a\\\\d+$", "$options": "i"}}', '{a: /a\\/b[^\\]\\/]+\\\\/gi, b: /=x/, c: /[]|[^]/}',
  '{a: BinData(0, "AA=="), t: Timestamp(1, 2), m: MinKey(), l: NumberLong("5"), r: RegExp("^x\\\\/", "i"), n: new RegExp("a\\"b")}', '{1: "one", 2.5: "x", a: "\\\ncontinued"}',
  '{a: "`$(id)` $HOME", b: {c: {d: []}}, e: {}}', '{__proto__: {a: 1}, constructor: 1}', '{a: /[/]etc/, b: /[^/"]+[/]/g}', '{"a": "x\u2028y"}', '{a:\n\t"x" ,\n b\n:\n2}',
];
for (const query of SAME) {
  const { calls, found } = run(scriptOf(query));
  assert.deepEqual(calls, [], query);
  assert.equal(found.length, 1, query);
  assert.equal(plain(found[0][1]), plain(direct(query)), query);
}
assert.ok(run(scriptOf('{d: new Date("2026-01-01")}')).found[0][1].d.toISOString().startsWith('2026-01-01'), 'new Date stays a date');
assert.equal(typeof run(scriptOf('{d: Date("2026-01-01")}')).found[0][1].d, 'string', 'and Date without new stays what the shell makes of it');
ok(`${SAME.length + 2} ordinary filters reach find() with the value they had`);

// ── the invariant, on random filters ────────────────────────────────────────
const pieces = fc.constantFrom('{', '}', '[', ']', '(', ')', '/', '/', '\\', '*', '"', '\'', ':', ',', 'a', 'a: ', ', b: ', 'evil()', ';', '\n', '\u2028', ' ', '1', '-', '^', 'i', '//', '/*', '*/',
  '/[/', ']/', 'use ', 'new ', 'RegExp(', '"x"', '$where', '\\u0024', '=', '+', '.');
let accepted = 0;
fc.assert(fc.property(fc.array(pieces, { maxLength: 14 }), fc.constantFrom(['{a: ', '}'], ['{a: /', '/}'], ['{a: "', '"}'], ['{', ': 1}'], ['{a: /[', ']/}']), (middle, [before, after]) => {
  const query = `${before}${middle.join('')}${after}`;
  let script;
  try { script = scriptOf(query); } catch { return; }
  accepted++;
  assert.ok(!/[\n\r\u2028\u2029]/.test(script), JSON.stringify(query));
  let outcome;
  try { outcome = run(script); } catch (error) {
    // The engine may still refuse a value (a bad regular expression, a bad escape): then nothing ran.
    if (/^(SyntaxError)$/.test(error.name)) return;
    throw error;
  }
  assert.deepEqual(outcome.calls, [], JSON.stringify(query));
  assert.equal(plain(outcome.found[0][1]), plain(direct(query)), JSON.stringify(query));
}), { numRuns: 20000 });
assert.ok(accepted > 300, `only ${accepted} random filters were accepted: the property proves too little`);
ok(`${accepted} random filters that pass call nothing and mean what the caller wrote`);

// ── a database name is not a script ─────────────────────────────────────────
// The shell runs its first word as a file when it ends in .js, or holds a dot and names a file that exists.
for (const database of ['notes.js', 'x.JS', 'backup.2026', 'a.b', '.js']) {
  assert.throws(() => buildMongoDBQueryCommand({ database, collection: 'c', query: '{}' }), /must be a database name/, database);
  assert.throws(() => buildMongoDBListCollectionsCommand({ database }), /must be a database name/, database);
}
for (const database of ['app', 'my-db', 'db_1', 'js', 'été']) assert.doesNotThrow(() => buildMongoDBListCollectionsCommand({ database }), database);
ok('a MongoDB database name with a dot, which the shell may run as a script, is refused');

console.log(`\n✅ Mongo filter reading tests passed (${passed})`);
