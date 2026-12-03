import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLOSE_TO_TRAY_KEY = 'ssh-manager.close-to-tray';

/**
 * Whether closing the last window should quit the application.
 *
 * Without a saved preference, each platform keeps its own convention: macOS
 * stays in the menu bar and Dock; Windows and Linux quit. When the user sets
 * the preference in Options, that choice wins — except on Windows and Linux
 * when no tray icon could be created, where staying alive with neither window
 * nor tray would leave an unreachable process holding the approval socket.
 *
 * @param {{ platform?: string, home?: string, hasTray?: boolean }} [options]
 * @returns {boolean}
 */
export function shouldQuitOnWindowAllClosed({
  platform = process.platform,
  home = process.env.SSH_MANAGER_HOME || path.join(os.homedir(), '.ssh-manager'),
  hasTray = true,
} = {}) {
  let keepInTray = platform === 'darwin';
  try {
    const preferences = JSON.parse(fs.readFileSync(path.join(home, 'preferences.json'), 'utf8'));
    const saved = preferences?.[CLOSE_TO_TRAY_KEY];
    if (saved === 'true' || saved === true) keepInTray = true;
    else if (saved === 'false' || saved === false) keepInTray = false;
  } catch {
    // Absent or unreadable preferences fall back to the platform default.
  }
  if (platform !== 'darwin' && !hasTray) return true;
  return !keepInTray;
}

/**
 * Release the control plane, then quit: what the 'before-quit' handler does
 * after preventing the first quit.
 *
 * The second quit waits for the next turn of the event loop. stop() can settle
 * within the turn that is still emitting 'before-quit' (ending its own
 * connections closes the servers on a next tick), and when the quit comes from
 * the system, a SIGTERM, Node runs that tick before the emit returns. quit()
 * then ran inside the first quit, which recorded "cancelled" on its way out:
 * the window closed, Electron took it for somebody closing a window, and the
 * application stayed open with no control plane, so neither socket.
 *
 * @param {{ quit: () => void }} app - Electron's application
 * @param {{ stop: () => Promise<unknown> }} plane - The running control plane
 */
export async function quitAfterStop(app, plane) {
  try {
    await plane.stop();
  } catch {
    // Shutting down is best effort; failing to release a socket must not stop
    // the app from exiting.
  }
  setImmediate(() => app.quit());
}
