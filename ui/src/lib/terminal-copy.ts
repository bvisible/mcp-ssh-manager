/**
 * Copy keys for the interface's terminals, on Windows and Linux.
 *
 * xterm turns Ctrl+C into ^C and cancels the key, so nothing is copied, and it
 * does nothing with Ctrl+Shift+C. macOS needs none of this: Cmd+C is the
 * browser's own copy, which xterm serves, and Ctrl+C only ever interrupts.
 *
 * - Ctrl+Shift+C copies the selection.
 * - On Windows, Ctrl+C copies the selection when there is one and drops it, so
 *   the next Ctrl+C interrupts, as in Windows Terminal. Without a selection it
 *   interrupts at once.
 * - On Linux, Ctrl+C always interrupts, as in other terminals there. A
 *   read-only panel has nothing to interrupt, so there it copies.
 *
 * Paste keeps the keys it had: Ctrl+V belongs to the program running in the
 * shell, and Shift+Insert and Ctrl+Shift+V are the browser's own.
 */
import type { Terminal } from '@xterm/xterm';

export function attachCopyKeys(term: Terminal, { readOnly = false } = {}) {
  if (/^(Mac|iP)/.test(navigator.platform)) return;
  const windows = navigator.platform.startsWith('Win');

  term.attachCustomKeyEventHandler(event => {
    // keyCode, as xterm itself reads Ctrl+C: the same key on any layout.
    if (event.type !== 'keydown' || event.keyCode !== 67) return true;
    if (!event.ctrlKey || event.altKey || event.metaKey) return true;
    if (!event.shiftKey && !windows && !readOnly) return true;
    if (!term.hasSelection()) return true;

    event.preventDefault();
    // The browser's own copy, which xterm answers with the selection. Unlike
    // the asynchronous clipboard it asks for no permission, and the desktop
    // application grants none but notifications.
    document.execCommand('copy');
    if (!event.shiftKey) term.clearSelection();
    return false;
  });
}
