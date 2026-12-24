/** How many notifications another machine's engine may raise in a stretch of time. */
const REMOTE_LIMIT = 10;
const REMOTE_STRETCH_MS = 10_000;

/**
 * Which waiting requests are to be announced.
 *
 * Once for as long as they wait, whatever the queue does meanwhile. Two things are particular to an
 * engine followed on another machine: a dropped connection empties its list without anything having
 * been answered, so what was announced is remembered until it is back; and that machine decides what
 * it lists, so it can raise only so many at once. What is held back still waits in the menu.
 */
export class Announcements {
  /** @param {{ now?: () => number }} [options] */
  constructor({ now = Date.now } = {}) {
    this.now = now;
    /** @type {Set<string>} */
    this.announced = new Set();
    /** @type {number[]} When the last remote ones were raised. */
    this.raised = [];
  }

  /**
   * @template {{ id: string, remote?: boolean }} T
   * @param {T[]} pending - Requests waiting for a decision, here and on the remote engine
   * @param {{ reconnecting?: boolean }} [remote] - The remote list is empty for want of a connection
   * @returns {T[]}
   */
  next(pending, { reconnecting = false } = {}) {
    const waiting = new Set(pending.map(request => request.id));
    for (const id of [...this.announced]) {
      if (!waiting.has(id) && !(reconnecting && id.startsWith('remote:'))) this.announced.delete(id);
    }
    const now = this.now();
    this.raised = this.raised.filter(at => now - at < REMOTE_STRETCH_MS);
    return pending.filter(request => {
      if (this.announced.has(request.id)) return false;
      this.announced.add(request.id);
      if (!request.remote) return true;
      if (this.raised.length >= REMOTE_LIMIT) return false;
      this.raised.push(now);
      return true;
    });
  }
}
