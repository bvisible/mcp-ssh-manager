#!/usr/bin/env node
/**
 * The filter of ssh_db_query (MongoDB) is checked by one reader and run by another.
 *
 * checkMongoFilter refuses the operators that run JavaScript on the server ($where, $function,
 * $accumulator) by the name of a key, and hands the text on unchanged; the mongo shell then reads that text
 * as JavaScript. A key written "\u0024where" was read by the checker as the name `u0024where`, and by the
 * shell as `$where`: the plain spelling was refused and the escaped one ran (GHSA-mpp8-4j3q-mc28).
 *
 * The test reads each filter twice, as the checker and as a JavaScript engine (a function body, which is how
 * the shell reads it), and requires that whatever the checker lets through names none of those operators to
 * the engine, whichever way a key is spelled. It also checks that the ordinary filters still pass.
 */
import assert from 'node:assert/strict';
import { checkMongoFilter } from '../src/database-manager.js';

let checks = 0;
const ok = (name) => { checks++; console.log(`\x1b[32m✓\x1b[0m ${checks}. ${name}`); };

const OPERATORS = ['$where', '$function', '$accumulator'];

/** The keys a JavaScript engine reads, at any depth. Throws when the text is not an expression. */
function engineKeys(text) {
  const value = new Function(`return (${text})`)(); // eslint-disable-line no-new-func
  const keys = [];
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object' && Object.getPrototypeOf(node) === Object.prototype) {
      for (const [k, v] of Object.entries(node)) { keys.push(k); walk(v); }
    }
  };
  walk(value);
  return keys;
}

/** Whether the checker lets the text through. */
const passes = (text) => { try { checkMongoFilter(text); return true; } catch { return false; } };

/** The invariant: a filter that passes must not carry an operator for the engine. */
function assertSafe(text, label) {
  if (!passes(text)) return false;
  let keys;
  try { keys = engineKeys(text); } catch { return true; } // not a JavaScript expression: the shell refuses it too
  const hit = keys.find(k => OPERATORS.includes(k));
  assert.equal(hit, undefined, `${label ?? 'filter'} passes the check but the shell reads the key ${hit}: ${JSON.stringify(text)}`);
  return true;
}

// 1. The plain spellings are refused (the control), and so are those written with a letter or two escaped.
for (const op of OPERATORS) {
  assert.equal(passes(`{"${op}": 1}`), false, `${op} plain`);
  assert.equal(passes(`{'${op}': 1}`), false, `${op} single-quoted`);
  assert.equal(passes(`{${op}: 1}`), false, `${op} unquoted`);
  assert.equal(passes(`{"a": {"$expr": {"${op}": {}}}}`), false, `${op} nested`);
}
ok('the plain spellings of the three operators are refused, quoted or not, at any depth');

// 2. The spellings of the report, and the others the shell reads the same way.
const ESCAPES = {
  unicode: c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  unicodeUpper: c => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  braces: c => `\\u{${c.charCodeAt(0).toString(16)}}`,
  hex: c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`,
  octal: c => `\\${c.charCodeAt(0).toString(8)}`,
  notAnEscape: c => `\\${c}`,
};
const CONTINUATIONS = ['\\\n', '\\\r', '\\\u2028', '\\\u2029'];
let refused = 0;
for (const op of OPERATORS) {
  for (const quote of ['"', '\'']) {
    for (const [name, escape] of Object.entries(ESCAPES)) {
      for (let at = 0; at < op.length; at++) {
        const key = op.slice(0, at) + escape(op[at]) + op.slice(at + 1);
        const text = `{${quote}${key}${quote}: "this._id !== null"}`;
        if (!assertSafe(text, name)) refused++;
      }
      // every character escaped
      const all = [...op].map(escape).join('');
      if (!assertSafe(`{${quote}${all}${quote}: 1}`, `${name} everywhere`)) refused++;
    }
    for (const cut of CONTINUATIONS) {
      for (let at = 1; at < op.length; at++) {
        const text = `{${quote}${op.slice(0, at)}${cut}${op.slice(at)}${quote}: 1}`;
        if (!assertSafe(text, 'a line continuation')) refused++;
      }
    }
  }
}
assert.ok(refused > 100, `only ${refused} of the escaped spellings were refused`);
ok(`${refused} escaped or cut spellings of the three operators: none passes the check and reads as an operator`);

// 3. The spellings of the report, by name.
for (const text of [
  '{"\\u0024where": "this._id !== null"}', '{"\\x24where": "1"}', '{"$wh\\u0065re": "1"}', '{"\\u{24}where": "1"}', '{"\\44where": "1"}',
  '{"$wh\\\nere": "1"}', '{"$wh\\\rere": "1"}', '{"$expr": {"\\u0024function": {"body": "x", "args": [], "lang": "js"}}}',
  '{"x": {"\\u0024accumulator": {}}}', '{\'\\u0024where\': \'1\'}', '{"a": [{"\\u0024where": "1"}]}', '{"$or": [{"a": 1}, {"$wh\\x65re": "1"}]}',
]) assert.equal(passes(text), false, `must refuse ${JSON.stringify(text)}`);
ok('the escaped spellings of the report, and the octal and line-continuation ones, are refused');

// 4. An unquoted key cannot carry an escape.
for (const text of ['{\\u0024where: 1}', '{$wh\\u0065re: 1}', '{a: 1, \\u0024function: 1}']) {
  assert.equal(passes(text), false, `unquoted ${JSON.stringify(text)}`);
}
ok('an unquoted key with an escape is refused');

// 5. Random keys: pieces of an operator name, each spelled any way, with noise around. Nothing that passes may read as an operator.
let seed = 12345;
const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const spell = (ch) => {
  switch (random(8)) {
    case 0: return ESCAPES.unicode(ch);
    case 1: return ESCAPES.braces(ch);
    case 2: return ESCAPES.hex(ch);
    case 3: return ESCAPES.octal(ch);
    case 4: return ESCAPES.notAnEscape(ch);
    case 5: return `${ch}${CONTINUATIONS[random(CONTINUATIONS.length)]}`;
    default: return ch;
  }
};
let tried = 0;
for (let n = 0; n < 4000; n++) {
  const op = OPERATORS[random(OPERATORS.length)];
  const quote = random(2) ? '"' : '\'';
  const key = [...op].map(spell).join('');
  const depth = random(3);
  const inner = `${quote}${key}${quote}: ${random(2) ? '"1"' : '{}'}`;
  const text = depth === 0 ? `{${inner}}` : depth === 1 ? `{"a": 1, ${inner}}` : `{"$or": [{"a": 1}, {${inner}}]}`;
  assertSafe(text, 'random');
  tried++;
}
ok(`${tried} random spellings: nothing that passes the check reads as an operator`);

// 6. Ordinary filters still pass, and keys may still carry a quote or a backslash.
for (const text of [
  '{}', '{"a": 1}', '{name: "x", age: {$gte: 18}}', '{_id: ObjectId("507f1f77bcf86cd799439011")}', '{d: {$lt: ISODate("2026-01-01")}}',
  '{n: /^a.*/i}', "{'k': 'v', list: [1, 2.5, -3e2, null, true]}", '{d: new Date("2026-01-01")}', '{"a.b": 1, "c d": {"$in": [1, 2]}}',
  '{"a\\"b": 1}', '{\'a\\\'b\': 1}', '{"a\\\\b": 1}', '{"$or": [{"a": 1}, {"b": {"$exists": true}}]}', '{"s": "line\\nbreak \\u00e9 \\x41"}',
  '{"re": {"$regex": "^a\\\\d+$", "$options": "i"}}',
]) {
  assert.equal(checkMongoFilter(text), text, text);
}
ok('ordinary filters pass unchanged, with an escaped quote or backslash in a key and any escape in a value');

// 7. What is refused is said plainly.
assert.throws(() => checkMongoFilter('{"\\u0024where": 1}'), /escape/i);
ok('the refusal of an escape in a key names the escape');

console.log(`\n${checks} checks passed`);
