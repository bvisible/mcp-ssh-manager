/**
 * Following an engine that runs on another machine.
 *
 * The control plane listens on the loopback address of the machine it runs on, and stays that way:
 * a page that approves commands on production servers is not something to put on a network. So the
 * desktop application goes to it instead, over SSH: a local port here, forwarded to the control
 * plane's own port there, and the link `ssh-manager control` printed for the token.
 *
 * This file holds the connection and the list of requests waiting over there, and gives that engine
 * the answers of the Waiting screen here. Drawing its own window and raising notifications is the
 * application's part (desktop/electron/main.js). The token is a
 * key to that engine: it is kept in memory, never written, and never part of `snapshot()`.
 *
 * The link serves one run of the engine. When the person asks for more than that, the application
 * is paired with the engine (engine-pairing.js): it then signs for a token by itself, after either
 * of them restarted. Before each connection the engine proves it is the one paired: until then
 * nothing is sent to that port or shown from it, and an open window reaches nothing.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { REFUSED, pairingKeys, provesEngine, signChallenge } from './engine-pairing.js';
import { listenOrReject } from './tunnel-manager.js';
import { connectServer } from './ssh-connection.js';
import { logger } from './logger.js';

const LOOPBACK = '127.0.0.1';
const LINK_HOSTS = new Set([LOOPBACK, 'localhost']);
/** Pauses between attempts after a lost connection; the last one repeats. */
const RETRY_MS = [1000, 2000, 5000, 10000, 30000];
const REQUEST_TIMEOUT_MS = 15000;
/** For the whole list of what is waiting, once its answer has begun. */
const READ_TIMEOUT_MS = 60000;
/** A list of waiting requests and a timeline: far below this, unless it is not a control plane. */
const MAX_STATE_BYTES = 32 * 1024 * 1024;
/** Any other answer: a challenge, a token, an error. */
const MAX_ANSWER_BYTES = 64 * 1024;
/** How many waiting requests are kept, and how much of a command, or of a call's arguments. */
const MAX_WAITING = 200;
const MAX_SHOWN = 16 * 1024;
const MAX_DEPTH = 10;
/** The longest a timer runs, hence the longest an engine can wait for a decision. */
const MAX_DURATION_MS = 2 ** 31 - 1;
const TOKEN = /^[0-9a-f]{32,128}$/i;
/** What trying again cannot repair: a person has to do something first. */
const FINAL = new Set(['link-refused', 'pairing-refused', 'pairing-locked', 'ssh-refused']);

/**
 * @typedef {'link-invalid'|'link-refused'|'ssh-refused'|'ssh-failed'|'engine-unreachable'
 *   |'pairing-refused'|'pairing-mismatch'|'pairing-locked'|'pairing-unsupported'|'pairing-failed'|'pairing-left'
 *   |'not-waiting'} RemoteEngineCode
 *
 * @typedef {Object} RemoteEngineSnapshot
 * @property {'disconnected'|'connecting'|'connected'|'reconnecting'} status
 * @property {string} [server] - The SSH server the engine is reached through
 * @property {number} waiting - Requests waiting for a decision over there
 * @property {RemoteEngineCode} [code] - Why it is not connected, when that is not a choice, or
 *   what became of a pairing that was asked for or ended
 * @property {string} [error] - The same, in the words of whatever failed
 * @property {{server: string, port: number, fixedPort: boolean}} [paired] - The engine this
 *   application is paired with; `fixedPort` false when it will come back on another port
 *
 * @typedef {Object} Session
 * @property {string} server
 * @property {number} port - The control plane's port, on the SSH host
 * @property {string|null} token - Null until a paired application has signed for one
 * @property {boolean} remember - Pair with this engine once connected
 * @property {(import('./engine-pairing.js').PairingRecord & {privateKey: string})|null} pairing
 * @property {{code: RemoteEngineCode, error: string}|null} notice - Said once connected
 * @property {net.Server|null} listener
 * @property {Set<net.Socket>} sockets
 * @property {any} ssh
 * @property {http.ClientRequest|null} events
 * @property {boolean} live - Following the engine right now
 * @property {boolean} closed
 * @property {number} attempt
 * @property {NodeJS.Timeout|null} timer
 * @property {Promise<void>|null} reading
 * @property {boolean} readAgain
 */

/**
 * A waiting request as this machine keeps it.
 *
 * The other machine writes it, and may be less trusted than this one: only what a request is made
 * of is taken, of a bounded length. `whole` is false when something was left out: half a command is
 * how the wrong thing gets approved, so such a request is read in that engine's own window.
 *
 * @typedef {Object} WaitingRequest
 * @property {string} id
 * @property {string} server - As that engine names it
 * @property {string} host
 * @property {string} user
 * @property {string} mode
 * @property {string} tool
 * @property {string} command - As it was written, line breaks included
 * @property {object} [args] - Without a command only: they are then what is shown
 * @property {boolean} destructive
 * @property {boolean} whole
 * @property {number} since - Epoch ms, by the clock of this machine
 * @property {number} [until] - When that engine gives up, if it says so
 *
 * @typedef {Omit<WaitingRequest, 'since'|'until'> & {engine: string, waitingMs: number, expiresInMs?: number}} RemoteRequest
 *   `engine` is the SSH server that engine is reached through
 *
 * @param {any} request
 * @returns {WaitingRequest[]} One, or none for something that is not a request
 */
function described(request) {
  if (typeof request?.id !== 'string' || !request.id || request.id.length > 100) return [];
  let whole = true;
  /** @param {unknown} value @param {number} length */
  const text = (value, length) => {
    const written = typeof value === 'string' ? value : '';
    if ((value !== undefined && value !== null && typeof value !== 'string') || written.length > length) whole = false;
    return written.slice(0, length);
  };
  /** @param {unknown} value @param {number} length */
  const words = (value, length) => text(value, length).replace(/\s+/g, ' ');
  const command = text(request.command, MAX_SHOWN);
  // Only a request without a command is shown by its arguments, a deploy for instance.
  let args;
  if (!command && request.args && typeof request.args === 'object') {
    if (nestedWithin(request.args, MAX_DEPTH) && JSON.stringify(request.args).length <= MAX_SHOWN) args = request.args;
    else whole = false;
  }
  /** @param {unknown} ms */
  const duration = ms => (typeof ms === 'number' && ms >= 0 && ms <= MAX_DURATION_MS ? ms : undefined);
  const now = Date.now();
  const left = duration(request.expiresInMs);
  const kept = {
    id: request.id,
    server: words(request.server, 60),
    host: words(request.host, 255),
    user: words(request.user, 60),
    mode: words(request.mode, 20),
    tool: words(request.tool, 60),
    command,
    ...(args && { args }),
    destructive: request.destructive === true,
    since: now - (duration(request.waitingMs) ?? 0),
    ...(left !== undefined && { until: now + left }),
  };
  return [{ ...kept, whole }];
}

/** Whether a value read from JSON is nested no deeper than that. @param {unknown} value @param {number} levels @returns {boolean} */
function nestedWithin(value, levels) {
  if (!value || typeof value !== 'object') return true;
  return levels > 0 && Object.values(value).every(inner => nestedWithin(inner, levels - 1));
}

/** @param {any[]} listed @returns {WaitingRequest[]} An id stands for one request, the first that has it. */
function waitingRequests(listed) {
  const kept = new Map();
  for (const request of listed.flatMap(described)) {
    if (!kept.has(request.id)) kept.set(request.id, request);
    if (kept.size === MAX_WAITING) break;
  }
  return [...kept.values()];
}

/**
 * @param {RemoteEngineCode} code
 * @param {string} message
 * @param {number} [status] - What the engine answered, when it did
 */
function failure(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

/**
 * The port and token in the link `ssh-manager control` prints.
 *
 * Only that link: an address other than the loopback one would have this machine send the token,
 * and show approvals, somewhere the engine does not listen.
 *
 * @param {unknown} link
 * @returns {{port: number, token: string}}
 */
export function parseEngineLink(link) {
  const invalid = () => failure('link-invalid',
    'Paste the link "ssh-manager control" printed on that machine, like http://127.0.0.1:PORT/?token=…');
  /** @type {URL} */
  let url;
  try { url = new URL(String(link ?? '').trim()); } catch { throw invalid(); }
  const token = url.searchParams.get('token') ?? '';
  const port = Number(url.port);
  if (url.protocol !== 'http:' || !LINK_HOSTS.has(url.hostname) || url.username || url.password
    || !port || !TOKEN.test(token)) throw invalid();
  return { port, token };
}

export class RemoteEngine {
  /**
   * @param {Object} options
   * @param {() => Record<string, any>} options.loadServers - The configured servers, read at each attempt
   * @param {import('./engine-pairing.js').PairingFile|null} [options.pairing] - Where a pairing is kept
   * @param {number[]} [options.retryMs]
   * @param {number} [options.readMs]
   */
  constructor({ loadServers, pairing = null, retryMs = RETRY_MS, readMs = READ_TIMEOUT_MS }) {
    this.loadServers = loadServers;
    this.pairing = pairing;
    /** What is on the disk, for a snapshot that is asked for every second. */
    this.record = pairing?.read() ?? null;
    this.retryMs = retryMs;
    this.readMs = readMs;
    /** @type {Set<(snapshot: RemoteEngineSnapshot) => void>} */
    this.listeners = new Set();
    /** @type {Session|null} */
    this.session = null;
    /** @type {WaitingRequest[]} Requests waiting over there. */
    this.pending = [];
    /** @type {{status: RemoteEngineSnapshot['status'], server?: string, code?: RemoteEngineCode, error?: string}} */
    this.state = { status: 'disconnected' };
  }

  /** @returns {RemoteEngineSnapshot} */
  snapshot() {
    const { record } = this;
    return {
      ...this.state,
      waiting: this.pending.length,
      ...(record && { paired: { server: record.server, port: record.port, fixedPort: record.fixedPort !== false } }),
    };
  }

  /** Whether the application is to follow the paired engine when it starts. */
  get follow() {
    return Boolean(this.record && this.record.follow !== false);
  }

  /** @returns {RemoteRequest[]} What waits over there, as the Waiting screen here shows it */
  requests() {
    const now = Date.now();
    const engine = this.state.server ?? '';
    return this.pending.map(({ since, until, ...request }) => ({
      ...request,
      engine,
      waitingMs: Math.max(0, now - since),
      ...(until !== undefined && { expiresInMs: Math.max(0, until - now) }),
    }));
  }

  /**
   * Answer a request waiting over there. Only one this machine lists: an answer is to what was shown.
   * @param {string} id
   * @param {'allow'|'deny'} decision
   */
  async decide(id, decision) {
    const { session } = this;
    const gone = () => failure('not-waiting', 'That request is no longer waiting');
    if (!session?.live || !this.pending.some(request => request.id === id)) throw gone();
    let answered = true;
    try {
      await this.#ask(session, 'POST', '/api/decide', { id, decision });
    } catch (error) {
      if (error.status !== 409) throw error;
      answered = false;
    }
    if (this.session === session && this.pending.some(request => request.id === id)) {
      this.pending = this.pending.filter(request => request.id !== id);
      this.#tell();
    }
    if (!answered) throw gone();
  }

  /** @param {(snapshot: RemoteEngineSnapshot) => void} listener */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The remote interface, as a window here opens it; null when there is none. Holds the token. */
  get url() {
    const { session } = this;
    if (!session?.listener || !session.token || this.state.status === 'connecting') return null;
    const { port } = /** @type {net.AddressInfo} */ (session.listener.address());
    return `http://${LOOPBACK}:${port}/?token=${session.token}`;
  }

  /**
   * @param {{server: string, link: string, remember?: boolean}} request - `remember` pairs this
   *   application with the engine
   * @returns {Promise<RemoteEngineSnapshot>}
   */
  async connect({ server, link, remember = false }) {
    const { port, token } = parseEngineLink(link);
    const session = this.#start({ server, port, token, remember: remember && this.pairing !== null });
    try {
      await this.#listen(session);
      await this.#open(session);
    } catch (error) {
      if (!session.closed) {
        this.#close(session);
        this.#set({ status: 'disconnected', server, code: error.code, error: error.message });
      }
      throw error;
    }
    return this.snapshot();
  }

  /**
   * Follow the engine this application is paired with, and wait for it when it is not there.
   * @returns {Promise<RemoteEngineSnapshot>} After the first attempt
   */
  async resume() {
    this.record = this.pairing?.read() ?? null;
    const { record } = this;
    if (!record) return this.snapshot();
    const session = this.#start({ server: record.server, port: record.port, pairing: record });
    this.#keepFollowing(true);
    try {
      await this.#listen(session);
      await this.#open(session);
    } catch (error) {
      this.#failed(session, error);
    }
    return this.snapshot();
  }

  disconnect() {
    if (this.session) this.#close(this.session);
    if (this.state.status !== 'disconnected' || this.state.code) this.#set({ status: 'disconnected' });
  }

  /** The person leaves the engine: not followed at the next start either, but still paired. */
  leave() {
    this.#keepFollowing(false);
    this.disconnect();
  }

  /**
   * End the pairing. That engine is told, which takes a connection when there is none: the key it
   * keeps would otherwise stay there.
   */
  async forget() {
    const { record } = this;
    if (!record) return this.snapshot();
    let session = this.session?.live && this.session.pairing?.id === record.id ? this.session : null;
    let told = false;
    try {
      if (!session) {
        session = this.#start({ server: record.server, port: record.port, pairing: record });
        await this.#listen(session);
        await this.#open(session);
      }
      // It closes our connections with its answer, which is not a connection lost.
      session.live = false;
      await this.#ask(session, 'DELETE', `/api/pairings?id=${encodeURIComponent(record.id)}`);
      told = true;
    } catch (error) {
      // Said by the engine itself: it was removed there already.
      told = error.code === 'pairing-refused';
    }
    // Something else was asked for meanwhile.
    if (this.session && this.session !== session) return this.snapshot();
    this.disconnect();
    this.pairing?.clear();
    this.record = null;
    this.#set(told ? { status: 'disconnected' } : {
      status: 'disconnected', server: record.server, code: 'pairing-left', error: `${record.server} could not be told`,
    });
    return this.snapshot();
  }

  /**
   * The SSH server an engine is reached through has another name. A connection goes on as it is.
   * @param {string} from
   * @param {string} to
   */
  renameServer(from, to) {
    if (this.record?.server === from) {
      this.record = { ...this.record, server: to };
      this.pairing?.update({ server: to });
    }
    if (this.session?.server === from) this.session.server = to;
    if (this.state.server === from) this.#set({ ...this.state, server: to });
  }

  /** @param {boolean} follow */
  #keepFollowing(follow) {
    if (!this.record || this.follow === follow) return;
    this.record = { ...this.record, follow };
    // Which engine to follow at the next start is no reason to fail now.
    try { this.pairing?.update({ follow }); } catch (error) {
      logger.warn('The choice to follow the remote engine could not be written', { error: error.message });
    }
  }

  /**
   * @param {{server: string, port: number, token?: string, remember?: boolean, pairing?: Session['pairing']}} engine
   * @returns {Session}
   */
  #start({ server, port, token = null, remember = false, pairing = null }) {
    this.disconnect();
    /** @type {Session} */
    const session = {
      server, port, token, remember, pairing, notice: null,
      listener: null, sockets: new Set(), ssh: null, events: null,
      live: false, closed: false, attempt: 0, timer: null, reading: null, readAgain: false,
    };
    this.session = session;
    this.#set({ status: 'connecting', server });
    return session;
  }

  /** One local port for the whole session, so an open window survives a reconnection. @param {Session} session */
  async #listen(session) {
    const listener = net.createServer(socket => { void this.#forward(session, socket); });
    await listenOrReject(listener, 0, LOOPBACK);
    session.listener = listener;
    if (session.closed) listener.close();
  }

  /** @param {typeof this.state} state */
  #set(state) {
    this.state = state;
    this.#tell();
  }

  #tell() {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      // Called in the middle of connecting or retrying, which a menu that cannot be drawn must not stop.
      try { listener(snapshot); } catch (error) {
        logger.error('A listener of the remote engine failed', { error: error.message });
      }
    }
  }

  /** @param {Session} session */
  #close(session) {
    session.closed = true;
    if (session.timer) clearTimeout(session.timer);
    this.#release(session);
    session.listener?.close();
    if (this.session === session) this.session = null;
    this.pending = [];
  }

  /** Drop the SSH connection and what runs over it, keeping the local port. @param {Session} session */
  #release(session) {
    session.live = false;
    session.events?.destroy();
    session.events = null;
    for (const socket of session.sockets) socket.destroy();
    session.sockets.clear();
    const { ssh } = session;
    session.ssh = null;
    ssh?.dispose();
  }

  /**
   * One connection of a window to the local port, carried to the engine's port on the SSH host.
   * @param {Session} session
   * @param {net.Socket} socket
   */
  async #forward(session, socket) {
    session.sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => session.sockets.delete(socket));
    try {
      if (!session.live || !session.ssh) throw new Error('Not connected');
      const channel = await session.ssh.forwardOut(LOOPBACK, socket.remotePort || 0, LOOPBACK, session.port);
      if (socket.destroyed) { channel.destroy(); return; }
      socket.on('close', () => channel.destroy());
      channel.on('error', () => socket.destroy());
      channel.on('close', () => socket.destroy());
      socket.pipe(channel).pipe(socket);
    } catch {
      // Refused over there, or no connection: the caller sees its socket close.
      socket.destroy();
    }
  }

  /** @param {Session} session */
  async #open(session) {
    let ssh;
    try {
      ssh = await connectServer(session.server, this.loadServers(), { readyTimeout: REQUEST_TIMEOUT_MS, actor: 'human' });
    } catch (error) {
      const final = error.level === 'client-authentication' || /host key/i.test(error.message);
      throw failure(final ? 'ssh-refused' : 'ssh-failed', error.message);
    }
    if (session.closed) {
      ssh.dispose();
      throw failure('ssh-failed', 'Disconnected');
    }
    session.ssh = ssh;
    ssh.client.on('close', () => this.#lost(session, ssh));

    if (session.remember) await this.#pair(session);
    const challenge = session.pairing ? await this.#challenge(session) : '';
    if (!session.token) await this.#signIn(session, challenge);
    // The stream before the list: a request raised between the two is then announced, not missed.
    try {
      await this.#follow(session, ssh);
    } catch (error) {
      if (error.code !== 'link-refused' || !session.pairing) throw error;
      // It restarted, and knows no token of its former run.
      await this.#signIn(session, challenge);
      await this.#follow(session, ssh);
    }
    await this.#read(session);
    if (session.closed || session.ssh !== ssh || !session.events || session.events.destroyed) {
      throw failure('engine-unreachable', 'The connection closed while it was being set up');
    }
    session.live = true;
    session.attempt = 0;
    this.#set({ status: 'connected', server: session.server, ...session.notice });
    session.notice = null;
    logger.info('Following a remote engine', { server: session.server, port: session.port });
  }

  /** @param {Session} session */
  #unreachable(session) {
    return failure('engine-unreachable', `No control plane answered on port ${session.port} of ${session.server}`);
  }

  /**
   * Have the engine keep a public key for this application, then use it: the token of the link,
   * which other pages may hold, is not needed any more. An engine that cannot is followed all the
   * same, as long as its link lasts.
   * @param {Session} session
   */
  async #pair(session) {
    session.remember = false;
    const { publicKey, privateKey } = pairingKeys();
    let answer;
    try {
      answer = await this.#ask(session, 'POST', '/api/pairings', { name: os.hostname(), publicKey });
      if (typeof answer.id !== 'string' || !/^[0-9a-f]{8,64}$/.test(answer.id)
        || !Number.isInteger(answer.port) || answer.port < 1 || answer.port > 65535
        || typeof answer.engineKey !== 'string' || !answer.engineKey || answer.engineKey.length > 200) throw failure('pairing-failed', 'Unexpected answer');
    } catch (error) {
      if (error.code === 'link-refused') throw error;
      session.notice = { code: error.status === 404 ? 'pairing-unsupported' : 'pairing-failed', error: error.message };
      return;
    }
    const record = {
      server: session.server, port: session.port, enginePort: answer.port, fixedPort: answer.fixedPort === true,
      id: answer.id, engineKey: answer.engineKey, follow: true,
    };
    try {
      this.pairing?.save({ ...record, privateKey });
    } catch (error) {
      await this.#ask(session, 'DELETE', `/api/pairings?id=${answer.id}`).catch(() => { /* a key nobody holds */ });
      session.notice = { code: 'pairing-failed', error: error.message };
      return;
    }
    this.record = this.pairing?.read() ?? null;
    session.pairing = this.record;
    session.token = null;
  }

  /**
   * Ask for something to sign, and have the engine prove it is the one this application knows. The
   * question carries no token: whoever took its port may be the one answering.
   * @param {Session} session
   */
  async #challenge(session) {
    const { id, enginePort: port, engineKey } = /** @type {NonNullable<Session['pairing']>} */ (session.pairing);
    const nonce = crypto.randomBytes(16).toString('hex');
    const mismatch = () => failure('pairing-mismatch',
      `What answers on port ${session.port} of ${session.server} is not the engine this application is paired with`);
    const { challenge, proof } = await this.#ask(session, 'POST', '/api/pairings/challenge', { id, nonce })
      .catch(error => { throw error.code === 'link-refused' ? mismatch() : error; });
    if (typeof challenge !== 'string' || !provesEngine(engineKey, { id, port, nonce, challenge }, proof)) throw mismatch();
    if (challenge === REFUSED) throw failure('pairing-refused', 'That engine no longer knows this application');
    return challenge;
  }

  /**
   * Get a token for this run of the engine, with the key of the pairing.
   * @param {Session} session
   * @param {string} challenge
   */
  async #signIn(session, challenge) {
    const { id, enginePort: port, privateKey } = /** @type {NonNullable<Session['pairing']>} */ (session.pairing);
    let signature;
    try {
      signature = signChallenge(/** @type {any} */ (this.pairing).open(privateKey), { id, port, challenge });
    } catch (error) {
      // A keychain that is locked, perhaps. Each new try could bring its prompt back.
      throw failure('pairing-locked', `The key of the pairing cannot be read: ${error.message}`);
    }
    // It has just said that it knows this application: a refusal is for an answer that came too late.
    const { token } = await this.#ask(session, 'POST', '/api/pairings/session', { id, challenge, signature })
      .catch(error => { throw error.code === 'link-refused' ? this.#unreachable(session) : error; });
    if (typeof token !== 'string' || !TOKEN.test(token)) throw this.#unreachable(session);
    session.token = token;
  }

  /**
   * A small question to the engine, and its answer.
   * @param {Session} session
   * @param {string} method
   * @param {string} path
   * @param {object} [payload]
   * @returns {Promise<any>}
   */
  async #ask(session, method, path, payload) {
    const answer = await this.#get(session, path, { method, payload });
    const body = await this.#body(session, answer, MAX_ANSWER_BYTES, REQUEST_TIMEOUT_MS);
    try { return Object(JSON.parse(body)); } catch { throw this.#unreachable(session); }
  }

  /**
   * @param {Session} session
   * @param {{request: http.ClientRequest, response: http.IncomingMessage}} answer
   * @param {number} most - Characters
   * @param {number} ms
   */
  async #body(session, { request, response }, most, ms) {
    let body = '';
    response.setEncoding('utf8');
    const deadline = setTimeout(() => request.destroy(), ms);
    try {
      for await (const chunk of response) {
        body += chunk;
        if (body.length > most) request.destroy();
      }
    } catch {
      throw this.#unreachable(session);
    } finally {
      clearTimeout(deadline);
    }
    return body;
  }

  /**
   * One request over the SSH connection. It does not go through the local port, which is for the
   * windows and carries nothing until the engine is known to be the right one.
   * @param {Session} session
   * @param {string} path
   * @param {{method?: string, payload?: object}} [options]
   * @returns {Promise<{request: http.ClientRequest, response: http.IncomingMessage}>}
   */
  #get(session, path, { method = 'GET', payload } = {}) {
    return new Promise((resolve, reject) => {
      const unreachable = () => this.#unreachable(session);
      // Neither the question that has the engine prove itself nor the signed answer needs a token.
      const token = path.startsWith('/api/pairings/') ? null : session.token;
      // No `agent`, not even `false`: it would open a connection of its own, on this machine.
      const request = http.request({
        host: LOOPBACK, port: session.port, path, method,
        headers: { ...(token && { 'x-control-token': token }), ...(payload && { 'content-type': 'application/json' }) },
        createConnection: /** @type {any} */ ((/** @type {any} */ _options, /** @type {(error: any, channel?: any) => void} */ connected) => {
          Promise.resolve(session.ssh?.forwardOut(LOOPBACK, 0, LOOPBACK, session.port)).then(channel => {
            if (!channel) throw new Error('Not connected');
            connected(null, channel);
          }).catch(connected);
        }),
      });
      request.end(payload && JSON.stringify(payload));
      let answered = false;
      // Said here too: a request that has no connection yet is destroyed without a word.
      const deadline = setTimeout(() => { request.destroy(); reject(unreachable()); }, REQUEST_TIMEOUT_MS);
      request.on('error', () => { clearTimeout(deadline); if (!answered) reject(unreachable()); });
      // Destroyed before an answer: no 'error' is promised for that.
      request.on('close', () => { clearTimeout(deadline); if (!answered) reject(unreachable()); });
      request.on('response', async response => {
        clearTimeout(deadline);
        answered = true;
        response.on('error', () => { /* the close that follows is what is acted on */ });
        if (response.statusCode === 200) return resolve({ request, response });
        if (response.statusCode === 401 || response.statusCode === 403) {
          request.destroy();
          return reject(failure('link-refused', 'That engine refused the link: it changes each time "ssh-manager control" starts'));
        }
        const said = await this.#body(session, { request, response }, MAX_ANSWER_BYTES, REQUEST_TIMEOUT_MS)
          .then(body => JSON.parse(body).error).catch(() => null);
        const error = unreachable();
        if (said && typeof said === 'string') error.message = said.replace(/\p{C}/gu, ' ').slice(0, 300);
        reject(Object.assign(error, { status: response.statusCode }));
      });
    });
  }

  /**
   * @param {Session} session
   * @param {any} ssh
   */
  async #follow(session, ssh) {
    const { request, response } = await this.#get(session, '/api/events');
    session.events = request;
    let rest = '';
    response.setEncoding('utf8');
    response.on('data', chunk => {
      const lines = (rest + chunk).split('\n');
      rest = /** @type {string} */ (lines.pop());
      // Only a signal: what is waiting is then read from the engine, which is the one that knows.
      if (lines.some(line => /^data:.*"type":"(?:pending|resolved|expired)"/.test(line))) {
        this.#read(session).catch(() => this.#lost(session, ssh));
      }
      if (rest.length > MAX_STATE_BYTES) request.destroy();
    });
    response.on('close', () => this.#lost(session, ssh));
  }

  /** Read what is waiting; a call during a reading asks for one more. @param {Session} session */
  #read(session) {
    if (session.reading) {
      session.readAgain = true;
      return session.reading;
    }
    const run = async () => {
      do {
        session.readAgain = false;
        const body = await this.#body(session, await this.#get(session, '/api/state'), MAX_STATE_BYTES, this.readMs);
        let pending;
        try { pending = JSON.parse(body).pending; } catch { /* reported below */ }
        if (!Array.isArray(pending)) {
          throw failure('engine-unreachable', `What answers on port ${session.port} of ${session.server} is not a control plane`);
        }
        if (session.closed) return;
        this.pending = waitingRequests(pending);
        if (session.live) this.#tell();
      } while (session.readAgain);
    };
    session.reading = run().finally(() => { session.reading = null; });
    return session.reading;
  }

  /**
   * The connection went away without anyone asking for it.
   * @param {Session} session
   * @param {any} ssh - The connection it happened on: an older one no longer matters
   */
  #lost(session, ssh) {
    if (session.closed || !session.live || session.ssh !== ssh) return;
    this.#release(session);
    // What was waiting may have been answered since: shown again only once read again.
    this.pending = [];
    this.#retry(session);
  }

  /**
   * An attempt that did not end connected: given up, or made again.
   * @param {Session} session
   * @param {any} error
   */
  #failed(session, error) {
    if (session.closed) return;
    this.#release(session);
    const { code, message } = error;
    if (!FINAL.has(code)) return this.#retry(session, { code, error: message });
    this.#close(session);
    this.#set({ status: 'disconnected', server: session.server, code, error: message });
  }

  /**
   * @param {Session} session
   * @param {{code?: RemoteEngineCode, error?: string}} [why] - What the last attempt met
   */
  #retry(session, why = {}) {
    this.#set({ status: 'reconnecting', server: session.server, ...why });
    const pause = this.retryMs[Math.min(session.attempt++, this.retryMs.length - 1)];
    session.timer = setTimeout(async () => {
      session.timer = null;
      try {
        await this.#open(session);
      } catch (error) {
        this.#failed(session, error);
      }
    }, pause);
  }
}
