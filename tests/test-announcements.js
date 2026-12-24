// Which waiting requests the desktop application announces, and which it stays quiet about.
import assert from 'node:assert/strict';
import { Announcements } from '../desktop/electron/announcements.mjs';

let passed = 0;
const ok = label => { passed++; console.log(`\x1b[32m✓\x1b[0m ${passed}. ${label}`); };
const ids = requests => requests.map(request => request.id);
const here = id => ({ id });
const there = id => ({ id: `remote:${id}`, remote: true });

{
  const announcements = new Announcements();
  assert.deepEqual(ids(announcements.next([here('a')])), ['a']);
  assert.deepEqual(ids(announcements.next([here('a'), here('b')])), ['b']);
  assert.deepEqual(ids(announcements.next([here('b')])), []);
  assert.deepEqual(ids(announcements.next([here('a')])), ['a'], 'one that left and came back is new again');
  ok('a request is announced once for as long as it waits');
}

{
  const announcements = new Announcements();
  announcements.next([here('a'), there('x'), there('y')]);
  assert.deepEqual(ids(announcements.next([here('a')], { reconnecting: true })), []);
  assert.deepEqual(ids(announcements.next([here('a'), there('y'), there('z')])), ['remote:z'], 'only what was asked meanwhile');
  assert.deepEqual(ids(announcements.next([here('a'), there('x')])), ['remote:x'], 'one answered during the drop was forgotten');
  announcements.next([], { reconnecting: true });
  assert.deepEqual(ids(announcements.next([here('a')])), ['a'], 'a drop over there says nothing of what waits here');
  ok('a dropped connection does not announce the same requests again when it is back');
}

{
  let now = 0;
  const announcements = new Announcements({ now: () => now });
  const flood = round => Array.from({ length: 200 }, (_, n) => there(`${round}-${n}`));
  const first = announcements.next([...flood(0), here('mine')]);
  assert.equal(first.filter(request => request.remote).length, 10);
  assert.ok(ids(first).includes('mine'), 'what waits here is never held back');
  assert.deepEqual(announcements.next(flood(1)), []);
  now = 10_001;
  assert.equal(announcements.next(flood(2)).length, 10);
  ok('another machine cannot bury this one in notifications');
}

console.log(`\n✅ ${passed} checks passed`);
