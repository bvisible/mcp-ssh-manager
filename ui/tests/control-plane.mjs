// Started with a clean environment and a temporary cwd by the Playwright fixture.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlPlane } from '../../src/control-plane.js';
import { defaultSocketPath } from '../../src/approval.js';

/**
 * The desktop application, stood in for when a test asks for it: nothing is
 * downloaded or installed. The install walks through the real phases slowly
 * enough for a page to draw them, and "installs" by flipping a flag.
 */
function fakeDesktop() {
  let installed = false;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  return {
    status: () => ({
      supported: true,
      installed,
      path: installed ? '/Applications/SSH Manager.app' : null,
      version: installed ? '4.0.0-test' : null,
      method: 'auto',
    }),
    install: async ({ onProgress }) => {
      const total = 1000;
      onProgress({ phase: 'manifest', received: 0, total: 0 });
      await pause(200);
      for (const received of [0, 250, 500, 750, 1000]) {
        onProgress({ phase: 'download', file: 'SSH-Manager-4.0.0-test-arm64.zip', received, total });
        await pause(250);
      }
      onProgress({ phase: 'verify', received: total, total, passed: 'sha256' });
      await pause(200);
      onProgress({ phase: 'install', received: total, total });
      await pause(200);
      installed = true;
      return { path: '/Applications/SSH Manager.app', version: '4.0.0-test', downloaded: true };
    },
    open: async () => {},
    running: async () => false,
    platform: 'darwin',
  };
}

/**
 * The AI tools' world, kept inside the test's home: a desktop application laid
 * out as this platform's installer lays it out, npm's engine being this
 * checkout, and no `claude` or `codex` command, so every change lands in a file
 * the test can read.
 */
function fakeAgents() {
  const home = process.env.HOME;
  const root = process.platform === 'darwin'
    ? path.join(home, 'Applications', 'SSH Manager.app')
    : path.join(home, 'ssh-manager-app');
  const resources = process.platform === 'darwin' ? path.join(root, 'Contents', 'Resources') : path.join(root, 'resources');
  const binary = process.platform === 'darwin' ? path.join(root, 'Contents', 'MacOS', 'SSH Manager')
    : path.join(root, process.platform === 'win32' ? 'SSH Manager.exe' : 'ssh-manager');
  fs.mkdirSync(path.join(resources, 'engine', 'src'), { recursive: true });
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '');
  fs.writeFileSync(path.join(resources, 'engine', 'src', 'index.js'), '');
  fs.writeFileSync(path.join(resources, 'engine', 'package.json'), JSON.stringify({ version: '4.0.0-test' }));
  const checkout = fileURLToPath(new URL('../../src/index.js', import.meta.url));
  return {
    home,
    desktop: () => ({ supported: true, installed: true, path: process.platform === 'darwin' ? root : binary, version: '4.0.0-test', method: 'auto' }),
    which: async name => ({ node: process.execPath, 'mcp-ssh-manager': checkout })[name] ?? null,
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  };
}

/**
 * The desktop application's updater, stood in for when a test asks for it. It
 * walks the same states the real one does, slowly enough for a page to draw
 * them; "restarting" leaves a file behind instead of quitting anything.
 */
function fakeAppUpdates() {
  let state = { currentVersion: '4.0.0-beta.3', status: 'idle', channel: 'preview' };
  const listeners = new Set();
  const set = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(state); };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  return {
    snapshot: () => state,
    check: async () => {
      set({ status: 'checking' });
      await pause(300);
      set({ status: 'available', version: '4.1.0', checkedAt: new Date().toISOString() });
    },
    download: async () => {
      for (const percent of [0, 40, 80, 100]) { set({ status: 'downloading', version: '4.1.0', percent }); await pause(250); }
      set({ status: 'ready', percent: 100 });
    },
    install: () => fs.writeFileSync(path.join(process.env.HOME, 'update-installed.flag'), '1'),
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

/**
 * The desktop application's connection to an engine elsewhere, stood in for: it opens no SSH
 * connection. The link decides the outcome, and "opening" leaves a file behind. A link with
 * another port than 8722 stands for an engine that picks a new one at each start.
 *
 * What waits over there is read from remote-requests.json in the test's home, at each connection;
 * the decisions go to remote-decisions.json. A request whose id says so is no longer waiting
 * when it is answered, or loses its answer; "drop" loses the connection for good.
 */
function fakeRemoteEngine() {
  let state = { status: 'disconnected', waiting: 0 };
  let paired = null;
  let requests = [];
  let readAt = 0;
  const decisions = [];
  const listeners = new Set();
  const set = next => { state = next; for (const listener of listeners) listener(state); };
  return {
    snapshot: () => ({ ...state, ...(paired && { paired }) }),
    connect: async ({ server, link, remember }) => {
      const fail = code => Object.assign(new Error(`fixture: ${code}`), { code });
      if (!link.startsWith('http://127.0.0.1:')) throw fail('link-invalid');
      set({ status: 'connecting', server, waiting: 0 });
      await new Promise(resolve => setTimeout(resolve, 300));
      if (link.includes('old')) { set({ status: 'disconnected', server, waiting: 0, code: 'link-refused' }); throw fail('link-refused'); }
      if (remember) paired = { server, port: Number(new URL(link).port), fixedPort: link.includes(':8722/') };
      const listed = path.join(process.env.HOME, 'remote-requests.json');
      requests = fs.existsSync(listed) ? JSON.parse(fs.readFileSync(listed, 'utf8')) : [];
      readAt = Date.now();
      set({ status: 'connected', server, waiting: requests.length || 2 });
    },
    requests: () => requests.map(request => ({
      ...request, engine: state.server, waitingMs: request.waitingMs + Date.now() - readAt,
      ...(request.expiresInMs && { expiresInMs: request.expiresInMs - (Date.now() - readAt) }),
    })),
    decide: async (id, decision) => {
      if (id.startsWith('lost')) throw Object.assign(new Error('fixture: no answer'), { code: 'engine-unreachable' });
      if (!id.startsWith('gone')) {
        decisions.push({ id, decision });
        fs.writeFileSync(path.join(process.env.HOME, 'remote-decisions.json'), JSON.stringify(decisions));
      }
      requests = id === 'drop' ? [] : requests.filter(request => request.id !== id);
      set({ ...state, status: id === 'drop' ? 'reconnecting' : 'connected', waiting: requests.length });
      if (id.startsWith('gone')) throw Object.assign(new Error('fixture: gone'), { code: 'not-waiting' });
    },
    resume: async () => set({ status: 'connected', server: paired.server, waiting: 0 }),
    forget: async () => {
      const { server } = paired;
      const told = state.status === 'connected';
      paired = null;
      set(told ? { status: 'disconnected', waiting: 0 } : { status: 'disconnected', server, waiting: 0, code: 'pairing-left' });
    },
    disconnect: () => set({ status: 'disconnected', waiting: 0 }),
    open: () => fs.writeFileSync(path.join(process.env.HOME, 'remote-opened.flag'), '1'),
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

/**
 * A shell on this machine, stood in for: it runs nothing, echoes what it is
 * sent so the screen shows it, and appends every write to typed.txt in the
 * test's home, in the order the control plane handed them over.
 */
function fakeLocalShell() {
  return async () => {
    const data = new Set();
    const typed = path.join(process.env.HOME, 'typed.txt');
    return {
      shell: 'zsh',
      onData: handler => { data.add(handler); queueMicrotask(() => handler('fixture % ')); },
      onExit: () => {},
      write: bytes => {
        fs.appendFileSync(typed, bytes);
        for (const handler of data) handler(bytes.toString('utf8'));
      },
      resize: () => {},
      kill: () => {},
    };
  };
}

const offerDesktop = process.env.UI_TEST_OFFER_DESKTOP === '1';
const plane = new ControlPlane({
  socketPath: defaultSocketPath(),
  port: 0,
  auditPaths: [],
  agents: fakeAgents(),
  ...(process.env.UI_TEST_APP_UPDATES === '1' ? { appUpdates: fakeAppUpdates(), remoteEngine: fakeRemoteEngine() } : {}),
  ...(offerDesktop ? { offerDesktop, desktop: fakeDesktop(), handoverMs: 60_000 } : {}),
});
if (process.env.UI_TEST_LOCAL_SHELL === '1') plane.setLocalShellProvider(fakeLocalShell());
const { url } = await plane.start();
process.send?.({ url });
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await plane.stop();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('disconnect', stop);
