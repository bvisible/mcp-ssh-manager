/**
 * The applications paired with this engine: they follow it from another machine and need no link.
 *
 * Empty for nearly everyone, and then nothing about it is drawn. One can also be removed from the
 * command line, so the list is read again whenever the control plane says it moved.
 */
import { create } from 'zustand';
import { pairings, state, type PairedApp } from '@/lib/api';

interface PairingsState {
  apps: PairedApp[];
  load: () => Promise<void>;
  /** Rejects with the reason when it could not be removed. */
  remove: (id: string) => Promise<void>;
}

export const usePairings = create<PairingsState>((set, get) => ({
  apps: [],
  load: async () => {
    try { set({ apps: await pairings.list() }); } catch { /* the stream says it again on reconnection */ }
  },
  remove: async id => {
    try { await pairings.remove(id); } finally { await get().load(); }
  },
}));

let started = false;

/** Load once and follow the event stream. Called by the App; safe to call twice. */
export function initPairings(): void {
  if (started) return;
  started = true;
  void usePairings.getState().load();
  state.subscribe(event => {
    if (event.type === 'pairings' || (event.type === 'connection' && event.status === 'connected')) void usePairings.getState().load();
  });
}
