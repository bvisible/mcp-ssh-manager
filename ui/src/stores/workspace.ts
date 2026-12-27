/**
 * What is on screen.
 *
 * This keeps TransHub's model rather than inventing one: a list of `tabs`, each
 * with a `type`, a `title` and the `serverId` it belongs to, plus `addTab` /
 * `activateTab` / `removeTab` / `updateTab`. `ServerCard` and the rail were
 * written against exactly that, and matching it means they need no edit — which
 * is the difference between a port and a rewrite.
 *
 * What is added: the fixed views a control plane has and a file browser does
 * not (`servers`, `waiting`, `health`, `live`, `activity`, `options`). They are
 * a separate axis from tabs, because you always return to them and never close
 * them.
 */
import { create } from 'zustand';
import { readPreference, writePreference } from '@/lib/preferences';

export type ViewId = 'servers' | 'terminal' | 'waiting' | 'health' | 'live' | 'activity' | 'options';

/** The kinds of session that can be open. The first two are named as TransHub
 *  names them, so its components keep working. `local-terminal` is the one
 *  TransHub has that this did not: a shell on the machine in front of you. */
export type TabType = 'dual-browser' | 'ssh-terminal' | 'local-terminal';

export interface WorkspaceTab {
  id: string;
  type: TabType;
  title: string;
  /** Absent on a local shell, which belongs to no server. */
  serverId?: string;
  closable?: boolean;
  badge?: number;
}

interface WorkspaceState {
  view: ViewId;
  tabs: WorkspaceTab[];
  /** null when a fixed view is showing. */
  activeTabId: string | null;
  expanded: boolean;
  pendingCount: number;
  /** Those of an engine followed on another machine: they outlive a restart of this one. */
  remotePendingCount: number;
  /**
   * This tab's control plane handed over to the desktop application and is
   * stopping on purpose. The connection it then loses is not news to report.
   */
  handedOver: boolean;
  setHandedOver: (handedOver: boolean) => void;

  setView: (view: ViewId) => void;

  /** The Options tab showing, so something elsewhere (the update mark) can open one. */
  optionsTab: string;
  setOptionsTab: (tab: string) => void;

  /**
   * A host somebody asked to turn into a server, from somewhere that is not the
   * Servers screen — Known hosts, today. Read and cleared by ServersPage, which
   * opens its form with these fields already filled.
   */
  /** Set by anything that wants the import dialog opened on the Servers screen. */
  wantsImport: boolean;
  setWantsImport: (wants: boolean) => void;
  wantsAdd: boolean;
  setWantsAdd: (wants: boolean) => void;

  serverDraft: { host: string; port?: number } | null;
  setServerDraft: (draft: { host: string; port?: number } | null) => void;
  addTab: (tab: Omit<WorkspaceTab, 'closable'> & { closable?: boolean }) => void;
  activateTab: (id: string) => void;
  removeTab: (id: string) => void;
  updateTab: (id: string, updates: Partial<WorkspaceTab>) => void;
  toggleExpanded: () => void;
  setPendingCount: (count: number, remote: number) => void;
}

const STORAGE_KEY = 'ssh-manager.sidebar-expanded';

// Labels help on a first run; preserve every explicit choice made previously.
function readExpanded(): boolean {
  return readPreference(STORAGE_KEY) !== 'false';
}

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  view: 'servers',
  tabs: [],
  activeTabId: null,
  expanded: readExpanded(),
  pendingCount: 0,
  remotePendingCount: 0,
  handedOver: false,
  setHandedOver: handedOver => set({ handedOver }),

  setView: view => set({ view, activeTabId: null }),

  optionsTab: 'appearance',
  setOptionsTab: optionsTab => set({ optionsTab }),

  wantsImport: false,
  setWantsImport: wantsImport => set({ wantsImport }),
  wantsAdd: false,
  setWantsAdd: wantsAdd => set({ wantsAdd }),

  serverDraft: null,
  setServerDraft: serverDraft => set({ serverDraft }),

  addTab: tab => {
    const existing = get().tabs.find(t => t.id === tab.id);
    if (existing) return set({ activeTabId: existing.id });
    const created: WorkspaceTab = { closable: true, ...tab };
    set(state => ({ tabs: [...state.tabs, created], activeTabId: created.id }));
  },

  activateTab: id => set({ activeTabId: id }),

  removeTab: id =>
    set(state => {
      const tabs = state.tabs.filter(t => t.id !== id);
      // Closing the pane you are looking at has to land somewhere: the next
      // session if there is one, the server list otherwise.
      const activeTabId = state.activeTabId === id ? (tabs.at(-1)?.id ?? null) : state.activeTabId;
      return { tabs, activeTabId };
    }),

  updateTab: (id, updates) =>
    set(state => ({ tabs: state.tabs.map(t => (t.id === id ? { ...t, ...updates } : t)) })),

  toggleExpanded: () =>
    set(state => {
      const expanded = !state.expanded;
      writePreference(STORAGE_KEY, String(expanded));
      return { expanded };
    }),

  setPendingCount: (pendingCount, remotePendingCount) => set({ pendingCount, remotePendingCount }),
}));

/** Module evaluation can precede async hydration in the bundled application. */
export function initializeWorkspace(): void {
  useWorkspace.setState({ expanded: readExpanded() });
}
