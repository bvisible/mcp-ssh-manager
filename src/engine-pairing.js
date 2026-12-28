/**
 * Pairing the desktop application with an engine elsewhere, so that it finds it again after either
 * of them restarts (src/remote-engine.js).
 *
 * The link `ssh-manager control` prints is a key for one run. Making it last would mean writing it
 * on the machine the agents work from, where it approves their commands. So the engine keeps a
 * public key instead: reading its file lets nobody in. The application holds the private key,
 * encrypted like the passwords of the vault, and signs a challenge to get a token for this run.
 *
 * The engine proves itself first, with a key of its own. While it is away, any program of its
 * machine can take its port, and would otherwise be shown to the person in its place. Each side
 * also signs the port the engine listens on: such a program could pass the questions on to the
 * engine, which by then listens elsewhere. That key is in clear in the engine's file, next to the
 * public ones: whoever reads it can pass for the engine, and still not decide in its place.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { managerHome } from './config-paths.js';
import { readUserState, writeUserState } from './user-state.js';
import { logger } from './logger.js';

const APPS_FILE = 'paired-apps.json';
const ENGINE_FILE = 'remote-engine.json';
const MAX_APPS = 20;
const CHALLENGE_MS = 60_000;
/** In place of a challenge, for an application this engine does not know. */
export const REFUSED = 'refused';

/**
 * @typedef {Object} PairedApp
 * @property {string} id
 * @property {string} name
 * @property {string} publicKey
 * @property {string} pairedAt
 *
 * @typedef {Object} PairingRecord - What the application remembers of the engine it is paired with
 * @property {string} server - The SSH server it is reached through
 * @property {number} port - The port of the link, on that server
 * @property {number} enginePort - The port the engine says it listens on
 * @property {boolean} fixedPort - Whether it was started with that port, and so comes back on it
 * @property {string} id - The name the engine gave this application
 * @property {string} engineKey - The public key the engine proves itself with
 * @property {boolean} follow - Follow it when the application starts
 */

/** @param {import('node:crypto').KeyObject} key */
const publicHalf = key => key.export({ type: 'spki', format: 'der' }).toString('base64');

/** @returns {{publicKey: string, privateKey: string}} The public key as base64 DER, the private one as PEM */
export function pairingKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicHalf(publicKey),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** @param {{id: string, port: number, challenge: string}} answer */
const signedText = ({ id, port, challenge }) => Buffer.from(`ssh-manager pairing v1\n${id}\n${port}\n${challenge}`);
/** @param {{id: string, port: number, nonce: string, challenge: string}} answer */
const provenText = ({ id, port, nonce, challenge }) => Buffer.from(`ssh-manager engine v1\n${id}\n${port}\n${nonce}\n${challenge}`);

/**
 * @param {string} privateKey
 * @param {{id: string, port: number, challenge: string}} answer - `port` is the engine's own
 * @returns {string}
 */
export function signChallenge(privateKey, answer) {
  return crypto.sign(null, signedText(answer), privateKey).toString('base64');
}

/** @param {unknown} encoded */
function publicKeyFrom(encoded) {
  try {
    if (typeof encoded === 'string' && encoded.length < 200) {
      const key = crypto.createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
      if (key.asymmetricKeyType === 'ed25519') return key;
    }
  } catch { /* said below */ }
  throw new Error('Not a public key this engine can use');
}

/**
 * @param {string} encoded - The signer's public key
 * @param {Buffer} text
 * @param {unknown} signature
 */
function signedBy(encoded, text, signature) {
  try {
    return typeof signature === 'string' && crypto.verify(null, text, publicKeyFrom(encoded), Buffer.from(signature, 'base64'));
  } catch { return false; }
}

/**
 * Whether a challenge, or a refusal, comes from the engine this application was paired with.
 * @param {string} engineKey
 * @param {{id: string, port: number, nonce: string, challenge: string}} answer - `nonce` is what it was asked with
 * @param {unknown} proof
 */
export function provesEngine(engineKey, answer, proof) {
  return signedBy(engineKey, provenText(answer), proof);
}

/** The applications an engine lets in. Read from the disk each time: the command line changes it too. */
export class PairedApps {
  /** @param {{ now?: () => number }} [options] */
  constructor({ now = Date.now } = {}) {
    this.now = now;
    /** Challenges are recognised rather than remembered, so asking for many costs nothing. */
    this.secret = crypto.randomBytes(32);
    /** @type {Map<string, number>} The ones that have served, until they expire. */
    this.served = new Map();
    /** Why the file could not be read, so that it is written down once rather than at each request. */
    this.unreadable = '';
  }

  /** @returns {{engineKey: string, apps: PairedApp[]}|null} Null where nothing was ever paired */
  #read() {
    const state = readUserState(APPS_FILE);
    if (!state) return null;
    const { engineKey, apps } = JSON.parse(state.text);
    if (typeof engineKey !== 'string' || !Array.isArray(apps)
      || apps.some(app => typeof app?.id !== 'string' || typeof app.publicKey !== 'string')) throw new Error('not a list of applications');
    return { engineKey, apps };
  }

  /** The same, and nothing when the file cannot be read, which then trusts nobody. */
  #readOrNothing() {
    try { return this.#read(); } catch (error) {
      if (this.unreadable !== error.message) logger.warn('The list of paired applications cannot be read', { error: error.message });
      this.unreadable = error.message;
      return null;
    }
  }

  /** @param {{engineKey: string, apps: PairedApp[]}} state */
  #write(state) {
    writeUserState(APPS_FILE, `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`);
  }

  /**
   * For whoever changes the list or answers for it: a file that cannot be read is an error, not an
   * empty list, and is not written over.
   */
  readOrFail() {
    try { return this.#read(); } catch (error) {
      throw new Error(`${path.join(managerHome(), APPS_FILE)} cannot be read: ${error.message}`);
    }
  }

  /** @returns {PairedApp[]} Nobody, when the file cannot be read */
  list() {
    return this.#readOrNothing()?.apps ?? [];
  }

  /** Whether anything was ever paired with this engine. */
  get used() {
    return this.#readOrNothing() !== null;
  }

  /**
   * @param {{name?: unknown, publicKey?: unknown}} app
   * @returns {{id: string, name: string, engineKey: string}} `engineKey` is for the application to keep
   */
  add({ name, publicKey }) {
    publicKeyFrom(publicKey);
    const { engineKey, apps } = this.readOrFail() ?? { engineKey: pairingKeys().privateKey, apps: [] };
    if (apps.length >= MAX_APPS) throw new Error(`${MAX_APPS} applications are paired already: remove one first`);
    const app = {
      id: crypto.randomBytes(8).toString('hex'),
      // Written by the other machine, and shown in a terminal.
      name: String(name ?? '').slice(0, 200).replace(/\s+/g, ' ').replace(/\p{C}/gu, '').trim().slice(0, 60) || '?',
      publicKey: /** @type {string} */ (publicKey),
      pairedAt: new Date(this.now()).toISOString(),
    };
    this.#write({ engineKey, apps: [...apps, app] });
    return { id: app.id, name: app.name, engineKey: publicHalf(crypto.createPublicKey(engineKey)) };
  }

  /** @param {string} id */
  remove(id) {
    const state = this.readOrFail();
    const left = state?.apps.filter(app => app.id !== id) ?? [];
    if (!state || left.length === state.apps.length) return false;
    this.#write({ ...state, apps: left });
    return true;
  }

  /** @param {string} text */
  #mac(text) {
    return crypto.createHmac('sha256', this.secret).update(text).digest('hex');
  }

  /**
   * A text to sign, good for a minute and for this run of the engine only, with the proof that it
   * comes from this engine. An application that is not paired is told so with the same proof: it
   * gives up on that, and on nobody else's word.
   * @param {{id?: unknown, nonce?: unknown}} question
   * @param {number} port - The port this engine listens on
   * @returns {{challenge: string, proof: string}|null} Null when there is nothing to say
   */
  challenge({ id, nonce }, port) {
    if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id) || typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) return null;
    const state = this.#readOrNothing();
    if (!state) return null;
    const text = `${this.now() + CHALLENGE_MS}.${crypto.randomBytes(16).toString('hex')}`;
    const challenge = state.apps.some(app => app.id === id) ? `${text}.${this.#mac(text)}` : REFUSED;
    try {
      return { challenge, proof: crypto.sign(null, provenText({ id, port, nonce, challenge }), state.engineKey).toString('base64') };
    } catch { return null; }
  }

  /**
   * @param {{id?: unknown, challenge?: unknown, signature?: unknown}} answer
   * @param {number} port - The port this engine listens on
   * @returns {string|null} The application that answered, or null
   */
  verify({ id, challenge, signature }, port) {
    if (typeof id !== 'string' || typeof challenge !== 'string' || typeof signature !== 'string') return null;
    const cut = challenge.lastIndexOf('.');
    const text = challenge.slice(0, Math.max(cut, 0));
    const given = Buffer.from(challenge.slice(cut + 1));
    const expected = Buffer.from(this.#mac(text));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const expiry = Number(text.split('.')[0]);
    const now = this.now();
    for (const [served, until] of this.served) if (until < now) this.served.delete(served);
    if (expiry < now || this.served.has(challenge)) return null;
    const app = this.list().find(entry => entry.id === id);
    if (!app || !signedBy(app.publicKey, signedText({ id, port, challenge }), signature)) return null;
    this.served.set(challenge, expiry);
    return id;
  }
}

/** The engine this application is paired with: one file, its key encrypted by the caller's vault. */
export class PairingFile {
  /** @param {{seal: (text: string) => string, open: (sealed: string) => string}} vault */
  constructor({ seal, open }) {
    this.seal = seal;
    this.open = open;
  }

  /** @returns {(PairingRecord & {privateKey: string})|null} The key still sealed; null when there is none */
  read() {
    try {
      const state = readUserState(ENGINE_FILE);
      if (!state) return null;
      const record = JSON.parse(state.text);
      if ([record.server, record.id, record.engineKey, record.privateKey].every(value => typeof value === 'string' && value)
        && [record.port, record.enginePort].every(value => Number.isInteger(value) && value > 0 && value < 65536)) return record;
      throw new Error('not a pairing');
    } catch (error) {
      logger.warn('The pairing with a remote engine cannot be read', { error: error.message });
      return null;
    }
  }

  /** @param {PairingRecord & {privateKey: string}} record - The key in clear: it is sealed here */
  save({ privateKey, ...record }) {
    writeUserState(ENGINE_FILE, `${JSON.stringify({ version: 1, ...record, privateKey: this.seal(privateKey) }, null, 2)}\n`);
  }

  /** @param {{follow?: boolean, server?: string}} changes */
  update(changes) {
    const record = this.read();
    if (record) writeUserState(ENGINE_FILE, `${JSON.stringify({ ...record, ...changes }, null, 2)}\n`);
  }

  clear() {
    fs.rmSync(path.join(managerHome(), ENGINE_FILE), { force: true });
  }
}
