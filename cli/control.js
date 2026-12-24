#!/usr/bin/env node
// `ssh-manager control` — run the control plane.
//
// Starts the approval socket the engine talks to and a local page to watch and
// decide on. Runs in the foreground until Ctrl-C.

import { ControlPlane } from '../src/control-plane.js';
import { defaultSocketPath } from '../src/approval.js';
import { ConfigLoader } from '../src/config-loader.js';
import { desktopStatus } from '../src/desktop-install.js';
import { GREEN, YELLOW, DIM, BOLD, RESET } from './style.js';

/**
 * Audit logs to follow: whatever the configured servers write.
 * @returns {Promise<string[]>} Distinct existing-or-future audit paths
 */
async function discoverAuditPaths() {
  try {
    const loader = new ConfigLoader();
    const servers = await loader.load();
    return [...new Set([...servers.values()].map(s => s.auditLog).filter(Boolean))];
  } catch {
    return [];
  }
}

async function main() {
  const args = process.argv.slice(2);
  const portFlag = args.indexOf('--port');
  const port = portFlag >= 0 ? Number(args[portFlag + 1]) : 0;

  const socketPath = defaultSocketPath();
  const auditPaths = await discoverAuditPaths();

  // A host that starts this command for its own window (it sets
  // SSH_MANAGER_PARENT_WATCH, below) is a desktop shell already: nothing to offer.
  const offerDesktop = !process.env.SSH_MANAGER_PARENT_WATCH;
  const plane = new ControlPlane({
    socketPath,
    port,
    auditPaths,
    offerDesktop,
    // The page said "continued in the desktop app" and the plane has stopped,
    // leaving the approval socket to the application.
    onHandover: () => {
      console.log('\nContinued in the desktop app — this control plane has stopped.');
      process.exit(0);
    },
  });
  const { url } = await plane.start();

  console.log(`
${GREEN}${BOLD}Control plane running${RESET}

  ${BOLD}Open:${RESET}   ${url}
  ${DIM}Socket: ${socketPath}${RESET}
  ${DIM}Audit:  ${auditPaths.length ? auditPaths.join(', ') : 'no server has AUDIT_LOG set — the timeline will only show approvals'}${RESET}

${DIM}The link carries a one-time token for this run. It approves commands on your
servers, so treat it like a password. The one place to paste it is your own
SSH Manager application, to follow this engine (Options, Remote engine).

Servers configured to require approval in the vault pause here for a decision.
Run this process while using approval; stop it with Ctrl-C.${RESET}
`);

  if (offerDesktop) {
    const app = desktopStatus();
    if (app.installed || app.supported) {
      console.log(`Prefer a window? ${BOLD}ssh-manager app${RESET} ${app.installed ? 'opens' : 'installs and opens'} the desktop app.\n`);
    }
  }

  if (auditPaths.length === 0) {
    console.log(`${YELLOW}Tip:${RESET} set ${BOLD}SSH_SERVER_<NAME>_AUDIT_LOG=/path/to/audit.jsonl${RESET} to see everything, not just approvals.\n`);
  }

  // A control plane outliving the window that launched it is worse than none:
  // it keeps the approval socket, so agents block on a UI nobody can see. When
  // the parent dies the process is reparented to init, so a changed ppid is the
  // signal — but only the desktop app asks for this, by setting
  // SSH_MANAGER_PARENT_WATCH.
  //
  // It must not be inferred. Two earlier attempts were wrong, both silently:
  // watching stdin (resume() on an empty pipe fires 'end' at once, killing the
  // control plane the instant the app started it), then keying off a non-TTY
  // stdin — which is also true for `ssh-manager control > log 2>&1 &`, where the
  // launching shell exits immediately and would take the control plane with it.
  if (process.env.SSH_MANAGER_PARENT_WATCH) {
    const parentPid = process.ppid;
    const watcher = setInterval(() => {
      if (process.ppid !== parentPid) {
        console.log('\nParent process gone — stopping.');
        clearInterval(watcher);
        shutdown();
      }
    }, 2000);
    watcher.unref();
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  async function shutdown() {
    console.log('\nStopping — pending requests will be refused.');
    await plane.stop();
    process.exit(0);
  }
}

main().catch(error => {
  console.error(`Failed to start the control plane: ${error.message}`);
  if (error.code === 'EADDRINUSE') {
    console.error('Another control plane is already running, or a stale socket is in the way.');
  }
  process.exit(1);
});
