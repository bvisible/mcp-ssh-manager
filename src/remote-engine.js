/**
 * Following an engine that runs on another machine.
 *
 * The control plane listens on the loopback address of the machine it runs on, and stays that way:
 * a page that approves commands on production servers is not something to put on a network. So the
 * desktop application goes to it instead, over SSH: a local port here, forwarded to the control
 * plane's own port there, and the link `ssh-manager control` printed for the token.
 *
 * This file holds the connection and the list of requests waiting over there; drawing the window
 * and raising notifications is the application's part (desktop/electron/main.js). The token is a
 * key to that engine: it is kept in memory, never written, and never part of `snapshot()`.
 */
import http from 'node:http';
import net from 'node:net';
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
/** How many waiting requests are kept, and how long their words may be. */
const MAX_WAITING = 200;
/** What trying again cannot repair: a person has to do something first. */
const FINAL = new Set(['link-refused', 'ssh-refused']);

/**
 * @typedef {'link-invalid'|'link-refused'|'ssh-refused'|'ssh-failed'|'engine-unreachable'} RemoteEngineCode
 *
 * @typedef {Object} RemoteEngineSnapshot
 * @property {'disconnected'|'connecting'|'connected'|'reconnecting'} status
 * @property {string} [server] - The SSH server the engine is reached through
 * @property {number} waiting - Requests waiting for a decision over there
 * @property {RemoteEngineCode} [code] - Why it is not connected, when that is not a choice
 * @property {string} [error] - The same, in the words of whatever failed
 *
 * @typedef {Object} Session
 * @property {string} server
 * @property {number} port - The control plane's port, on the SSH host
 * @property {string} token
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
 * A waiting request as this machine keeps it: the few words a menu and a notification show.
 *
 * The other machine writes them, and may be less trusted than this one: only text, of a bounded
 * length, is taken. Everything else about a request is shown by that engine's own page.
 *
 * @param {any} request
 * @returns {Array<{id: string, server: string, tool: string, command: string, destructive: boolean}>}
 */
function described(request) {
  if (typeof request?.id !== 'string' || !request.id || request.id.length > 100) return [];
  /** @param {unknown} value @param {number} length */
  const words = (value, length) => (typeof value === 'string' ? value.slice(0, length).replace(/\s+/g, ' ') : '');
  return [{
    id: request.id,
    server: words(request.server, 60),
    tool: words(request.tool, 60),
    command: words(request.command, 1000),
    destructive: request.destructive === true,
  }];
}

/**
 * @param {RemoteEngineCode} code
 * @param {string} message
 */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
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
    || !port || !/^[0-9a-f]{32,128}$/i.test(token)) throw invalid();
  return { port, token };
}

export class RemoteEngine {
  /**
   * @param {Object} options
   * @param {() => Record<string, any>} options.loadServers - The configured servers, read at each attempt
   * @param {number[]} [options.retryMs]
   * @param {number} [options.readMs]
   */
  constructor({ loadServers, retryMs = RETRY_MS, readMs = READ_TIMEOUT_MS }) {
    this.loadServers = loadServers;
    this.retryMs = retryMs;
    this.readMs = readMs;
    /** @type {Set<(snapshot: RemoteEngineSnapshot) => void>} */
    this.listeners = new Set();
    /** @type {Session|null} */
    this.session = null;
    /** @type {ReturnType<typeof described>} Requests waiting over there. */
    this.pending = [];
    /** @type {{status: RemoteEngineSnapshot['status'], server?: string, code?: RemoteEngineCode, error?: string}} */
    this.state = { status: 'disconnected' };
  }

  /** @returns {RemoteEngineSnapshot} */
  snapshot() {
    return { ...this.state, waiting: this.pending.length };
  }

  /** @param {(snapshot: RemoteEngineSnapshot) => void} listener */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The remote interface, as a window here opens it; null when there is none. Holds the token. */
  get url() {
    const { session } = this;
    if (!session?.listener || this.state.status === 'connecting') return null;
    const { port } = /** @type {net.AddressInfo} */ (session.listener.address());
    return `http://${LOOPBACK}:${port}/?token=${session.token}`;
  }

  /**
   * @param {{server: string, link: string}} request
   * @returns {Promise<RemoteEngineSnapshot>}
   */
  async connect({ server, link }) {
    const { port, token } = parseEngineLink(link);
    this.disconnect();

    /** @type {Session} */
    const session = {
      server, port, token, listener: null, sockets: new Set(), ssh: null, events: null,
      live: false, closed: false, attempt: 0, timer: null, reading: null, readAgain: false,
    };
    this.session = session;
    this.#set({ status: 'connecting', server });
    try {
      // One local port for the whole session, so an open window survives a reconnection.
      const listener = net.createServer(socket => { void this.#forward(session, socket); });
      await listenOrReject(listener, 0, LOOPBACK);
      session.listener = listener;
      if (session.closed) listener.close();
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

  disconnect() {
    if (this.session) this.#close(this.session);
    if (this.state.status !== 'disconnected' || this.state.code) this.#set({ status: 'disconnected' });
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
   * One connection to the local port, carried to the engine's port on the SSH host.
   * @param {Session} session
   * @param {net.Socket} socket
   */
  async #forward(session, socket) {
    session.sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => session.sockets.delete(socket));
    try {
      if (!session.ssh) throw new Error('Not connected');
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

    // The stream before the list: a request raised between the two is then announced, not missed.
    await this.#follow(session, ssh);
    await this.#read(session);
    if (session.closed || session.ssh !== ssh || !session.events || session.events.destroyed) {
      throw failure('engine-unreachable', 'The connection closed while it was being set up');
    }
    session.live = true;
    session.attempt = 0;
    this.#set({ status: 'connected', server: session.server });
    logger.info('Following a remote engine', { server: session.server, port: session.port });
  }

  /** @param {Session} session */
  #unreachable(session) {
    return failure('engine-unreachable', `No control plane answered on port ${session.port} of ${session.server}`);
  }

  /**
   * @param {Session} session
   * @param {string} path
   * @returns {Promise<{request: http.ClientRequest, response: http.IncomingMessage}>}
   */
  #get(session, path) {
    return new Promise((resolve, reject) => {
      const { port } = /** @type {net.AddressInfo} */ (/** @type {net.Server} */ (session.listener).address());
      const unreachable = () => this.#unreachable(session);
      const request = http.get({ host: LOOPBACK, port, path, agent: false, headers: { 'x-control-token': session.token } });
      const deadline = setTimeout(() => request.destroy(), REQUEST_TIMEOUT_MS);
      request.on('error', () => { clearTimeout(deadline); reject(unreachable()); });
      // Destroyed before an answer: no 'error' is promised for that.
      request.on('close', () => { clearTimeout(deadline); reject(unreachable()); });
      request.on('response', response => {
        clearTimeout(deadline);
        response.on('error', () => { /* the close that follows is what is acted on */ });
        if (response.statusCode === 200) return resolve({ request, response });
        request.destroy();
        reject(response.statusCode === 401 || response.statusCode === 403
          ? failure('link-refused', 'That engine refused the link: it changes each time "ssh-manager control" starts')
          : unreachable());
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
        const { request, response } = await this.#get(session, '/api/state');
        let body = '';
        response.setEncoding('utf8');
        const deadline = setTimeout(() => request.destroy(), this.readMs);
        try {
          for await (const chunk of response) {
            body += chunk;
            if (body.length > MAX_STATE_BYTES) request.destroy();
          }
        } catch {
          throw this.#unreachable(session);
        } finally {
          clearTimeout(deadline);
        }
        let pending;
        try { pending = JSON.parse(body).pending; } catch { /* reported below */ }
        if (!Array.isArray(pending)) {
          throw failure('engine-unreachable', `What answers on port ${session.port} of ${session.server} is not a control plane`);
        }
        if (session.closed) return;
        this.pending = pending.flatMap(described).slice(0, MAX_WAITING);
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

  /** @param {Session} session */
  #retry(session) {
    this.#set({ status: 'reconnecting', server: session.server });
    const pause = this.retryMs[Math.min(session.attempt++, this.retryMs.length - 1)];
    session.timer = setTimeout(async () => {
      session.timer = null;
      try {
        await this.#open(session);
      } catch (error) {
        if (session.closed) return;
        this.#release(session);
        if (!FINAL.has(error.code)) return this.#retry(session);
        this.#close(session);
        this.#set({ status: 'disconnected', server: session.server, code: error.code, error: error.message });
      }
    }, pause);
  }
}
