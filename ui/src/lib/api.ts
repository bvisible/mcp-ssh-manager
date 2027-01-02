/**
 * The SSH Manager adapter.
 *
 * TransHub's components never talk to Electron directly — they call
 * `window.api.*`, which Electron fills with IPC and the relay fills with
 * WebSocket RPC. This is the third filling: plain HTTP and SSE against the
 * control plane running on localhost.
 *
 * That indirection is the whole reason this port is small. Nothing below
 * changes a component; it changes what the components were already calling.
 *
 * Two shapes differ from Electron and are worth stating:
 *
 *   - **The token.** Every request carries it. Electron had a process boundary
 *     for authority; a page on localhost has a token, and a page without one is
 *     refused rather than trusted for being local.
 *   - **Events.** Electron pushes over IPC and returns an unsubscribe. Here the
 *     push is Server-Sent Events, and the same unsubscribe contract is kept so
 *     callers do not care which it is.
 */

const token = new URLSearchParams(window.location.search).get('token') ?? '';

/** Callers pass paths and names that may contain anything a filesystem allows. */
export function url(path: string, params: Record<string, string | number | undefined> = {}): string {
  const query = new URLSearchParams({ token });
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return `${path}?${query}`;
}

async function get<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
  const response = await fetch(url(path, params));
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
  return response.json() as Promise<T>;
}

async function post<T>(path: string, body?: unknown, params?: Record<string, string | number | undefined>): Promise<T> {
  const response = await fetch(url(path, params), {
    method: 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const answer = await response.json().catch(() => ({}));
    // `code`, where the control plane gives one, tells failures apart without reading a sentence.
    throw Object.assign(new Error(answer.error ?? response.statusText), { code: answer.code as string | undefined });
  }
  return response.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Types — the shapes the components already expect
// ---------------------------------------------------------------------------

export interface ServerAccount {
  id: string;
  label: string;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  isDefault?: boolean;
  metadata?: { hasSudo?: boolean; isRoot?: boolean; description?: string };
}

export interface ServerConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  defaultDirectory?: string;
  category?: string;
  accounts?: ServerAccount[];
  /** SSH Manager additions, absent from TransHub's model. */
  mode?: 'unrestricted' | 'readonly' | 'restricted';
  /** Only what is known to read runs, on top of the mode. Without a mode the server is read only. */
  strictReads?: boolean;
  approval?: 'never' | 'destructive' | 'except-reads' | 'always';
  description?: string;
  proxyJump?: string;
  proxyCommand?: string;
  platform?: string;
  forwardAgent?: boolean;
  /** The public key of the one SSH-agent identity to use; the private key never enters the engine. */
  agentPublicKeyPath?: string;
  /** A password is saved in the vault (its value never leaves it). */
  hasPassword?: boolean;
  allowPatterns?: string[];
  denyPatterns?: string[];
  auditLog?: string;
  /** Names it had before it was renamed; they still lead to it. */
  formerNames?: string[];
}

export interface RemoteFileInfo {
  name: string;
  path: string;
  size: number;
  isDirectory: boolean;
  isSymlink: boolean;
  modifyTime: number;
  accessTime: number;
  permissions: number;
  owner: number;
  group: number;
}

/** What the vault hands back, before it is shaped into a ServerConfig. */
interface VaultServer {
  name: string;
  host: string;
  port?: number;
  user?: string;
  hasPassword?: boolean;
  keyPath?: string;
  defaultDir?: string;
  group?: string;
  mode?: ServerConfig['mode'];
  strictReads?: boolean;
  approval?: ServerConfig['approval'];
  accounts?: ServerAccount[];
  description?: string;
  proxyJump?: string;
  proxyCommand?: string;
  platform?: string;
  forwardAgent?: boolean;
  agentPublicKeyPath?: string;
  allowPatterns?: string[];
  denyPatterns?: string[];
  auditLog?: string;
  formerNames?: string[];
}

// ---------------------------------------------------------------------------
// Servers — the encrypted vault behind the same calls
// ---------------------------------------------------------------------------

/**
 * The vault speaks the engine's vocabulary (`user`, `keyPath`, `defaultDir`);
 * the components speak TransHub's (`username`, `privateKey`, `defaultDirectory`).
 * Translating here rather than renaming either side keeps the engine's config
 * format — which is published, documented and depended on — untouched.
 */
function toServerConfig(server: VaultServer): ServerConfig {
  return {
    id: server.name,
    name: server.name,
    host: server.host,
    port: server.port ?? 22,
    username: server.user ?? '',
    privateKey: server.keyPath,
    defaultDirectory: server.defaultDir,
    category: server.group,
    mode: server.mode,
    strictReads: server.strictReads,
    approval: server.approval,
    accounts: server.accounts,
    description: server.description,
    proxyJump: server.proxyJump,
    proxyCommand: server.proxyCommand,
    platform: server.platform,
    forwardAgent: server.forwardAgent,
    agentPublicKeyPath: server.agentPublicKeyPath,
    hasPassword: server.hasPassword,
    allowPatterns: server.allowPatterns,
    denyPatterns: server.denyPatterns,
    auditLog: server.auditLog,
    formerNames: server.formerNames,
  };
}

/** Bringing servers in from another tool, or from a file somebody sent you. */
export interface ImportSource { id: string; label: string; count: number }
export interface ImportedServer {
  name: string; host: string; user?: string; port?: number;
  keyPath?: string; defaultDir?: string; group?: string;
  platform?: string; proxyJump?: string; description?: string;
}
export interface ImportPreview {
  source: string;
  fresh: ImportedServer[];
  conflicts: ImportedServer[];
  warnings: string[];
}

export const imports = {
  /** Only the places on this machine that actually hold something. */
  sources: () => get<{ sources: ImportSource[]; formats: string[] }>('/api/import/sources'),

  /** Read without writing, so the operator sees what is about to happen. */
  preview: (body: { source?: string; filename?: string; content?: string; format?: string }) =>
    post<ImportPreview>('/api/import/preview', body),

  /** Write back exactly the list that was confirmed, not the file again. */
  apply: (servers: ImportedServer[]) =>
    post<{ ok: boolean; written: number }>('/api/import/apply', { servers }),
};

export const servers = {
  async list(): Promise<ServerConfig[]> {
    const data = await get<{ servers: VaultServer[] }>('/api/servers');
    return data.servers.map(toServerConfig);
  },

  /** `current` is the name the server has now, when it is being edited: `config.name` may be a new one. */
  async save(config: ServerConfig, current?: string): Promise<void> {
    const agentKey = config.agentPublicKeyPath?.trim();
    await post('/api/servers', {
      name: config.name,
      renamedFrom: current,
      host: config.host,
      port: config.port,
      user: config.username,
      password: config.password,
      keyPath: config.privateKey,
      passphrase: config.passphrase,
      defaultDir: config.defaultDirectory,
      group: config.category,
      mode: config.mode,
      strictReads: config.strictReads,
      approval: config.approval,
      description: config.description,
      proxyJump: config.proxyJump,
      proxyCommand: config.proxyCommand,
      platform: config.platform,
      forwardAgent: config.forwardAgent,
      // Explicit '' when it was cleared, so a lower-priority .env cannot fill it back in.
      agentPublicKeyPath: config.agentPublicKeyPath === undefined ? undefined : agentKey ?? '',
      allowPatterns: config.allowPatterns,
      denyPatterns: config.denyPatterns,
      auditLog: config.auditLog,
      // An agent key cannot be combined with a password, a private key or agent
      // forwarding: the engine refuses the connection if the vault holds both. The form
      // says so before saving; saving removes them (null removes a saved secret).
      ...(agentKey ? { password: null, keyPath: '', forwardAgent: false } : {}),
    });
  },

  async remove(name: string): Promise<void> {
    const response = await fetch(url('/api/servers', { name }), { method: 'DELETE' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
  },
};



// ---------------------------------------------------------------------------
// Saved commands
// ---------------------------------------------------------------------------

export interface SavedCommand {
  id: string;
  name: string;
  command: string;
  description?: string;
  /** Empty means every server. */
  serverNames: string[];
  confirmBeforeRun: boolean;
  workingDirectory?: string;
}

export const commands = {
  /**
   * Pass a server to get the ones offered there — the global list plus those
   * that name it. `suggestions` is non-empty only when nothing is saved yet.
   */
  list: (server?: string) =>
    get<{ commands: SavedCommand[]; suggestions: Omit<SavedCommand, 'id'>[] }>('/api/commands', { server }),

  save: async (command: Omit<SavedCommand, 'id'> & { id?: string }) =>
    (await post<{ command: SavedCommand }>('/api/commands', command)).command,

  remove: async (id: string) => {
    const response = await fetch(url('/api/commands', { id }), { method: 'DELETE' });
    if (!response.ok) throw new Error(response.statusText);
  },
};

// ---------------------------------------------------------------------------
// Migration from files
// ---------------------------------------------------------------------------

export interface PendingServer {
  name: string;
  host: string;
  user?: string;
  /** How many secrets it holds — never which, or their values. */
  secrets: number;
  source: 'env' | 'toml';
}

export const migration = {
  state: () => get<{
    pending: PendingServer[];
    inVault: number;
    envPath: string | null;
    hasVault: boolean;
    /** Servers of the vault that a file declares too, with that file (null: the environment). */
    declared?: Record<string, string | null>;
  }>('/api/migration'),

  /** Named servers only. A button that moves everything gets pressed by accident. */
  run: (servers: string[]) => post<{ imported: string[] }>('/api/migration', { servers }),
};

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export const files = {
  list: (server: string, path: string) =>
    get<{ path: string; entries: RemoteFileInfo[] }>('/api/files', { server, path }),

  /** Create or overwrite a file. Used by "New file" in the context menu. */
  write: (server: string, path: string, content: string) =>
    post('/api/files/write', { content }, { server, path }),

  mkdir: (server: string, path: string) => post('/api/files/mkdir', { server, path }),

  rename: (server: string, from: string, to: string) => post('/api/files/rename', { server, from, to }),

  remove: (server: string, path: string, isDirectory: boolean) =>
    post('/api/files/delete', { server, path, isDirectory }),

  /** A URL rather than bytes: let the browser stream the download itself. */
  downloadUrl: (server: string, path: string) => url('/api/files/read', { server, path }),

  async upload(server: string, path: string, file: Blob): Promise<void> {
    const response = await fetch(url('/api/files/write', { server, path }), { method: 'POST', body: file });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
  },
};


// ---------------------------------------------------------------------------
// This machine
// ---------------------------------------------------------------------------

/**
 * The control plane runs on the operator's own machine, so it can read that
 * machine's disk — which is what makes a local/remote pair possible. A page in
 * a browser could not; the page is not what reads it.
 */
export const local = {
  list: (path?: string) =>
    get<{ path: string; entries: RemoteFileInfo[]; home: string; separator: string }>(
      '/api/local/files', { path }),

  mkdir: (path: string) => post('/api/local/mkdir', { path }),

  rename: (from: string, to: string) => post('/api/local/rename', { from, to }),

  remove: (path: string, isDirectory: boolean) => post('/api/local/delete', { path, isDirectory }),

  /** Open the enclosing folder in Finder / Explorer / the desktop's file manager. */
  /** Create an empty file. Fails rather than truncating an existing one. */
  touch: (path: string) => post('/api/local/touch', { path }),

  reveal: (path: string) => post('/api/local/reveal', { path }),
};

export interface TransferEvent {
  type: 'transfer';
  id: string;
  direction: 'upload' | 'download';
  server: string;
  done: number;
  total: number;
  state: 'started' | 'progress' | 'done' | 'failed';
  file?: string;
  error?: string;
}

export const transfers = {
  /**
   * Move files between the two panes. The bytes go directly between this
   * machine and the server through the control plane — the browser never holds
   * them, which is both faster and the only way a large file works at all.
   */
  start: (request: {
    server: string;
    direction: 'upload' | 'download';
    items: { local: string; remote: string }[];
  }) => post<{ id: string; count: number }>('/api/transfer', request),
};

// ---------------------------------------------------------------------------
// Shells
// ---------------------------------------------------------------------------

export interface ShellHandle {
  id: string;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(handler: (chunk: Uint8Array) => void): () => void;
  onExit(handler: () => void): void;
  close(): Promise<void>;
}

const encoder = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));

/** Which machine a shell runs on. `local` is this one. */
export type ShellTarget = { local: true } | { server: string };

export const shells = {
  async open(target: ShellTarget, cols: number, rows: number): Promise<ShellHandle> {
    const { id } = await post<{ id: string }>('/api/terminal', { ...target, cols, rows });
    const source = new EventSource(url('/api/terminal/stream', { id }));
    let onExit: (() => void) | null = null;

    // Errors on an EventSource are also how it reports the stream ending, and a
    // closed shell is not a failure — it is the user typing `exit`.
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) onExit?.();
    };

    // Keystrokes go out one request at a time, in order. Sent each on its own
    // fetch, several were in flight at once and the control plane wrote them as
    // they arrived: on a busy machine `mo --help` reached the shell as
    // `mo- elh-p`. What is typed while a request is out waits and leaves with
    // the next one, so fast typing costs one round trip, not one per key.
    let unsent = '';
    let sending = false;
    const flush = async () => {
      sending = true;
      try {
        while (unsent) {
          const data = unsent;
          unsent = '';
          try {
            await fetch(url('/api/terminal/input', { id }), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: toBase64(encoder.encode(data)) }),
            });
          } catch { /* the stream reports a closed shell; keep the order for what follows */ }
        }
      } finally {
        sending = false;
      }
    };

    return {
      id,
      write: data => {
        unsent += data;
        if (!sending) void flush();
      },
      resize: (nextCols, nextRows) => {
        void fetch(url('/api/terminal/resize', { id }), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cols: nextCols, rows: nextRows }),
        });
      },
      onData: handler => {
        // Bytes, not text: the terminal stream carries escape sequences and
        // UTF-8 that can be split across two events, so decoding is the
        // emulator's job, not ours.
        const listener = (event: MessageEvent) => handler(fromBase64(JSON.parse(event.data).chunk));
        source.addEventListener('message', listener);
        return () => source.removeEventListener('message', listener);
      },
      onExit: handler => { onExit = handler; },
      close: async () => {
        source.close();
        await fetch(url('/api/terminal', { id }), { method: 'DELETE' });
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Commands, health, and what the agents are doing
// ---------------------------------------------------------------------------

export const ssh = {
  execute: (server: string, command: string) =>
    post<{ stdout: string; stderr: string; code: number }>('/api/execute', { server, command }),
};

export interface HealthResult {
  server: string;
  host: string;
  reachable: boolean;
  tookMs: number;
  error?: string;
  /** The engine's own shape — snake_case in places, and `disks`, not `disk`. */
  cpu?: { percent?: number; usage?: string; status?: string };
  memory?: { total_mb?: number; used_mb?: number; free_mb?: number; percent?: number; status?: string };
  disks?: { filesystem?: string; device?: string; mount: string; size: string; used: string; avail: string; percent: number; status?: string }[];
  load_average?: string;
  /** Already reads "up 42 days" — prefixing it again is how you get "up up". */
  uptime?: string;
  overall_status?: 'healthy' | 'warning' | 'critical';
  /** Thresholds this machine crossed, computed by the control plane. */
  alerts?: HealthAlert[];
}

export interface HealthAlert {
  type: 'cpu' | 'memory' | 'disk';
  mount?: string;
  severity: 'warning' | 'critical';
  message: string;
  value: number;
  threshold: number;
}

export interface Thresholds {
  cpu: number;
  memory: number;
  disk: number;
  enabled: boolean;
}


/** One command an agent ran, as recorded on this machine. */
export interface CommandLogEntry {
  ts: string;
  server: string;
  command: string;
  code: number | null;
  durationMs?: number;
  /** Only present when SSH_MANAGER_LOG_OUTPUT=1. */
  output?: string;
}

export const history = {
  /**
   * What agents ran, from a log the control plane keeps itself — no AUDIT_LOG
   * to configure on each server.
   */
  get: (limit = 500) =>
    get<{ entries: CommandLogEntry[]; path: string; recordsOutput: boolean }>('/api/history', { limit }),

  clear: async () => {
    const response = await fetch(url('/api/history'), { method: 'DELETE' });
    if (!response.ok) throw new Error(response.statusText);
  },
};

export const thresholds = {
  get: () => get<{ thresholds: Thresholds }>('/api/thresholds'),
  save: (next: Partial<Thresholds>) => post<{ thresholds: Thresholds }>('/api/thresholds', next),
};

export const health = {
  /**
   * Probed on demand, never on a timer: every probe is an SSH handshake, and a
   * dashboard that connects to every production box on a schedule is worse
   * than no dashboard.
   *
   * The server name goes in the query rather than the body — that is what the
   * route reads, and sending it in the body silently probed everything.
   */
  check: (server?: string) => post<{ results: HealthResult[] }>('/api/health', undefined, { name: server }),
};

export interface ApprovalRequest {
  id: string;
  ts: string;
  server: string;
  host: string;
  user: string;
  mode: 'unrestricted' | 'readonly' | 'restricted';
  tool: string;
  command?: string;
  /**
   * The tool's arguments as the engine sent them, with every secret already
   * replaced (the audit log's own redaction). It is what a request without a
   * command, such as a deploy or an upload, asks to do.
   */
  args?: Record<string, unknown>;
  destructive: boolean;
}

/**
 * What the queue serves: the request as the engine sent it, plus the one thing
 * the request itself cannot know — how long an agent has been blocked waiting
 * for an answer.
 */
export interface PendingRequest extends ApprovalRequest {
  waitingMs: number;
  /** What is left before the engine gives up; absent for an engine that does not say. */
  expiresInMs?: number;
}

/** A request waiting on an engine followed on another machine (src/remote-engine.js). */
export interface RemotePendingRequest extends PendingRequest {
  /** The SSH server that engine is reached through. */
  engine: string;
  /** False when it was too long to be taken whole: it is read in that engine's own window. */
  whole: boolean;
}

export interface QueueState {
  pending: PendingRequest[];
  /** Only inside the desktop application. Their ids are that engine's: never mix the two lists by id. */
  remotePending?: RemotePendingRequest[];
  timeline: TimelineEntry[];
}

export interface TimelineEntry {
  ts: string;
  server?: string;
  tool?: string;
  command?: string;
  /** Whether the action went ahead. Absent for entries that record no decision. */
  allowed?: boolean;
  reason?: string;
  /** Which layer decided: the control plane, a security mode, the audit log. */
  source?: string;
}

export interface LiveStream {
  id: string;
  server: string;
  command: string;
  /** null while the command is still running. */
  code: number | null;
  scrollback: string;
  ts: string;
}

export interface Group {
  name: string;
  description?: string;
  servers: string[];
  strategy?: 'parallel' | 'sequential';
  delay?: number;
  stopOnError?: boolean;
  /** Built from the servers' own `group` field rather than named in a file. */
  dynamic?: boolean;
  fromConfig?: boolean;
  explicit?: boolean;
  serverCount: number;
}

export interface GroupRunEvent {
  type: 'group-run';
  id: string;
  group?: string;
  command?: string;
  state: 'started' | 'progress' | 'done' | 'failed';
  total?: number;
  done?: number;
  server?: string;
  code?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
}

export const groups = {
  save: (group: Omit<Group, 'serverCount'>) => post<{ ok: true; name: string }>('/api/groups', group),

  remove: async (name: string) => {
    const response = await fetch(url('/api/groups', { name }), { method: 'DELETE' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
  },

  /**
   * Answered immediately; results arrive on the event stream. A command across
   * twenty machines takes as long as the slowest one.
   */
  run: (group: string, command: string) =>
    post<{ id: string; servers: number }>('/api/groups/run', { group, command }),
};

export interface Options {
  /** The version of the engine serving the interface. */
  version: string;
  groups: Group[];
  hostKeys: {
    host: string;
    port: number;
    /** A host can hold several keys of different types. */
    keys: { type: string; fingerprint: string }[];
  }[];
  tunnels: { id: string; description?: string }[];
  tunnelsStale: boolean;
  /**
   * Whether a shell on *this* machine can be opened. False for the interface
   * served by `ssh-manager control` in a browser, where allocating one is not
   * possible — and, over a network, would not be desirable either.
   */
  localShell: boolean;
  /** Whether this process can see an SSH agent (SSH_AUTH_SOCK is set). */
  agentSocket?: boolean;
}

export const hostKeys = {
  forget: async (host: string, port: number) => {
    const response = await fetch(url('/api/hostkey', { host, port }), { method: 'DELETE' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
  },
};

/**
 * The events that change the approval queue. Three, not one: a request appears
 * (`pending`), is answered (`resolved`), or vanishes because the agent that
 * asked went away (`expired`). Listening only for the first leaves a badge
 * showing a number that is no longer true.
 */
const QUEUE_EVENTS: readonly string[] = ['pending', 'resolved', 'expired'];

/**
 * Whether the queue is to be read again after an event: it changed here, it may have on an engine
 * followed elsewhere, or the stream is back after a break nobody could announce anything in.
 */
export function changesQueue(event: { type: string; [key: string]: unknown }): boolean {
  return QUEUE_EVENTS.includes(event.type) || event.type === 'remote-engine'
    || (event.type === 'connection' && event.status === 'connected');
}

/** Subscribers to the single event stream, and the stream itself. */
const handlers = new Set<(event: { type: string; [key: string]: unknown }) => void>();
let shared: EventSource | null = null;
let connectionStatus: 'connecting' | 'connected' | 'disconnected' = 'connecting';

function broadcastConnection(status: typeof connectionStatus) {
  connectionStatus = status;
  for (const listener of [...handlers]) listener({ type: 'connection', status });
}

export const state = {
  get: () => get<QueueState>('/api/state'),
  streams: () => get<{ streams: LiveStream[] }>('/api/streams'),
  options: () => get<Options>('/api/options'),
  decide: (id: string, approved: boolean) =>
    post('/api/decide', { id, decision: approved ? 'allow' : 'deny' }),

  /**
   * The live channel. One connection carries approvals, timeline entries,
   * command output and transfer progress; the caller filters by `type`.
   *
   * One connection for the whole page, shared between callers. There are eight
   * subscription sites in this interface and a browser allows six concurrent
   * HTTP/1.1 connections per origin — a connection per subscriber does not
   * merely waste sockets, it eventually starves the page of the ability to
   * fetch anything at all. It also made the server unable to answer a simple
   * question: an event held for a page that had not connected yet was handed
   * to whichever subscriber opened first, which was rarely the one that cared.
   */
  subscribe(handler: (event: { type: string; [key: string]: unknown }) => void): () => void {
    handlers.add(handler);
    if (!shared) {
      shared = new EventSource(url('/api/events'));
      connectionStatus = 'connecting';
      shared.addEventListener('open', () => broadcastConnection('connected'));
      shared.addEventListener('error', () => broadcastConnection('disconnected'));
      shared.addEventListener('message', (event: MessageEvent) => {
        let parsed;
        try { parsed = JSON.parse(event.data); } catch { return; } // a malformed frame is not worth a crash
        // A copy, so a handler that unsubscribes on the way through does not
        // change the set being walked.
        for (const listener of [...handlers]) listener(parsed);
      });
    }
    handler({ type: 'connection', status: connectionStatus });
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) { shared?.close(); shared = null; }
    };
  },
};

/**
 * The desktop application, as `ssh-manager control` offers it to a browser
 * tab: whether it exists for this machine, whether it is installed, and the
 * two things you can ask for. Absent (404) inside the application itself and
 * from an engine older than 4.0, which is what `status` returning null means.
 */
export interface DesktopStatus {
  supported: boolean;
  installed: boolean;
  path?: string | null;
  version?: string | null;
  /** `terminal` where installing needs a password typed in a terminal (Linux .deb). */
  method?: 'auto' | 'terminal' | null;
  /** The version this engine would install: its own. */
  engineVersion?: string;
  /** Where to pick a file by hand when nothing can be installed here. */
  releases?: string;
  installing?: boolean;
  /** Installed and opened; this control plane is about to stop for it. */
  handingOver?: boolean;
  phase?: string | null;
  received?: number;
  total?: number;
  error?: string | null;
}

export const desktop = {
  status: async (): Promise<DesktopStatus | null> => {
    const response = await fetch(url('/api/desktop'));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
    return response.json() as Promise<DesktopStatus>;
  },
  install: () => post<unknown>('/api/desktop/install'),
  open: () => post<unknown>('/api/desktop/open'),
};

/** An ssh-manager an AI tool can be pointed at. */
export interface AgentEngine {
  kind: 'app' | 'npm';
  command: string;
  args: string[];
  version: string | null;
}

/** One AI tool and what its ssh-manager entry starts. */
export interface AgentClient {
  id: 'claude-code' | 'claude-desktop' | 'codex';
  name: string;
  installed: boolean;
  configPath: string;
  /** `other` is a checkout or a custom command; null, no entry at all. */
  engine: 'app' | 'npm' | 'other' | null;
  version: string | null;
}

export const agents = {
  status: () => get<{ engines: { app: AgentEngine | null; npm: AgentEngine | null }; clients: AgentClient[] }>('/api/agents'),
  use: (client: AgentClient['id'], engine: AgentEngine['kind']) =>
    post<{ client: AgentClient }>('/api/agents/use', { client, engine }),
};

/**
 * The desktop application's own updates, as it reports them: what is running,
 * what is on offer, and how far a download has got.
 */
export interface AppUpdate {
  currentVersion: string;
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error';
  /** The version on offer (available, downloading, ready). */
  version?: string;
  /** Download progress, 0 to 100. */
  percent?: number;
  /** ISO time of the last completed check. */
  checkedAt?: string;
  /** Why the last check or download failed. */
  error?: string;
  /** A preview build is offered newer previews as well as the stable release. */
  channel: 'stable' | 'preview';
}

export const appUpdate = {
  /** null outside the desktop application, where /api/app-update is a 404. */
  status: async (): Promise<AppUpdate | null> => {
    const response = await fetch(url('/api/app-update'));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
    return response.json() as Promise<AppUpdate>;
  },
  check: () => post<AppUpdate>('/api/app-update/check'),
  download: () => post<AppUpdate>('/api/app-update/download'),
  /** The application quits and installs; the page loses its connection on purpose. */
  install: () => post<{ ok: true; restarting: true }>('/api/app-update/install'),
};

/** An engine on another machine, followed by the desktop application over SSH. */
export interface RemoteEngine {
  status: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  server?: string;
  /** Requests waiting for a decision over there. */
  waiting: number;
  /** Why it is not connected, when nobody asked for that; or what became of a pairing. */
  code?: string;
  error?: string;
  /** The engine this application is paired with. Not `fixedPort`: it comes back on another port. */
  paired?: { server: string; port: number; fixedPort: boolean };
}

export const remoteEngine = {
  /** null outside the desktop application, where /api/remote-engine is a 404. */
  status: async (): Promise<RemoteEngine | null> => {
    const response = await fetch(url('/api/remote-engine'));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
    return response.json() as Promise<RemoteEngine>;
  },
  connect: (server: string, link: string, remember: boolean) =>
    post<RemoteEngine>('/api/remote-engine/connect', { server, link, remember }),
  resume: () => post<RemoteEngine>('/api/remote-engine/resume', {}),
  forget: () => post<RemoteEngine>('/api/remote-engine/forget', {}),
  disconnect: () => post<RemoteEngine>('/api/remote-engine/disconnect', {}),
  open: () => post<RemoteEngine>('/api/remote-engine/open', {}),
  /** Answer a request of that engine. */
  decide: (id: string, approved: boolean) =>
    post<RemoteEngine>('/api/remote-engine/decide', { id, decision: approved ? 'allow' : 'deny' }),
};

/** An application that follows this engine from another machine. */
export interface PairedApp { id: string; name: string; pairedAt: string; connected: boolean }

export const pairings = {
  list: async () => (await get<{ pairings: PairedApp[] }>('/api/pairings')).pairings,
  remove: async (id: string) => {
    const response = await fetch(url('/api/pairings', { id }), { method: 'DELETE' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText);
  },
};

export const api = { servers, groups, commands, thresholds, history, migration, files, local, transfers, shells, ssh, health, state, hostKeys, desktop, agents, appUpdate, remoteEngine, pairings };
export type Api = typeof api;

export interface VaultStatus {
  exists: boolean;
  readable: boolean;
  reason?: string;
  servers: number;
  secrets: number;
  keySource: string;
}
export interface RestorePreview {
  servers: string[];
  conflicts: string[];
  removed: string[];
  replacesUnreadable: boolean;
  revision: string;
}
export const vault = {
  status: () => get<VaultStatus>('/api/vault/status'),
  backup: (passphrase: string) => post<{ filename: string; content: string }>('/api/vault/backup', { passphrase }),
  preview: (content: string, passphrase: string) => post<RestorePreview>('/api/vault/restore', { content, passphrase }),
  restore: (content: string, passphrase: string, revision: string) => post<RestorePreview & { ok: true }>('/api/vault/restore', { content, passphrase, revision, confirm: true }),
};
