import { nativeLanguage, nativeText } from './locale.mjs';

// Electron's aggregate menu roles generate English child labels regardless of
// the in-app language. Keep individual roles for native shortcuts and behavior,
// and supply each visible label from the same saved preference as the UI.
export function applicationMenuTemplate({ isMac, onOpenBrowser, onCheckUpdates, language = nativeLanguage() }) {
  const text = message => nativeText(message, {}, language);
  const item = (role, label) => ({ role, label: text(label) });
  const separator = () => ({ type: 'separator' });
  return [
    ...(isMac ? [{ label: 'SSH Manager', submenu: [
      item('about', 'About SSH Manager'), separator(),
      { role: 'services', label: text('Services'), submenu: [] }, separator(),
      item('hide', 'Hide SSH Manager'), item('hideOthers', 'Hide Others'),
      item('unhide', 'Show All'), separator(), item('quit', 'Quit SSH Manager'),
    ] }] : []),
    { label: text('File'), submenu: [
      { label: text('Open in browser'), accelerator: 'CmdOrCtrl+B', click: onOpenBrowser },
      separator(), isMac ? item('close', 'Close') : item('quit', 'Quit'),
    ] },
    { label: text('Edit'), submenu: [
      item('undo', 'Undo'), item('redo', 'Redo'), separator(),
      item('cut', 'Cut'), item('copy', 'Copy'), item('paste', 'Paste'),
      item('pasteAndMatchStyle', 'Paste and Match Style'), item('delete', 'Delete'),
      item('selectAll', 'Select All'),
      ...(isMac ? [separator(), { label: text('Speech'), submenu: [
        item('startSpeaking', 'Start Speaking'), item('stopSpeaking', 'Stop Speaking'),
      ] }] : []),
    ] },
    { label: text('View'), submenu: [
      item('reload', 'Reload'), item('forceReload', 'Force reload'),
      item('toggleDevTools', 'Developer tools'), separator(),
      item('resetZoom', 'Actual size'), item('zoomIn', 'Zoom in'), item('zoomOut', 'Zoom out'),
      separator(), item('togglefullscreen', 'Toggle fullscreen'),
    ] },
    { label: text('Window'), submenu: [
      item('minimize', 'Minimize'), item('zoom', 'Zoom'),
      ...(isMac ? [separator(), item('front', 'Bring All to Front')] : [item('close', 'Close')]),
    ] },
    { role: 'help', label: text('Help'), submenu: [
      { label: text('Check for Updates…'), click: onCheckUpdates },
    ] },
  ];
}

/**
 * The menu of a right click, in a text field or on selected text.
 *
 * A browser tab has one of its own. A window of the application has none unless
 * it builds it, so a right click did nothing, in a terminal included, where
 * Windows users expect it to copy and paste.
 *
 * @param {{isEditable: boolean, selectionText: string,
 *   editFlags: {canCut: boolean, canCopy: boolean, canPaste: boolean, canSelectAll: boolean}}} params
 *   What Electron's `context-menu` event reports.
 * @param {string} [language]
 * @returns {Array<{role?: any, label?: string, enabled?: boolean, type?: 'separator'}>}
 *   Empty where there is nothing to edit or to copy.
 */
export function contextMenuTemplate({ isEditable, selectionText, editFlags }, language = nativeLanguage()) {
  if (!isEditable && !selectionText) return [];
  const item = (role, label, enabled) => ({ role, label: nativeText(label, {}, language), enabled });
  const copy = item('copy', 'Copy', editFlags.canCopy);
  if (!isEditable) return [copy];
  return [
    item('cut', 'Cut', editFlags.canCut),
    copy,
    item('paste', 'Paste', editFlags.canPaste),
    { type: 'separator' },
    item('selectAll', 'Select All', editFlags.canSelectAll),
  ];
}
