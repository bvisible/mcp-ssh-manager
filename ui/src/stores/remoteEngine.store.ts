/**
 * An engine on another machine, followed by the desktop application.
 *
 * `info` is null everywhere but there: in a browser tab `/api/remote-engine` is a 404, and nothing
 * about it is drawn. Every change arrives on the event stream, including a connection lost and
 * found again while nobody is looking at Options.
 */
import { create } from 'zustand';
import { remoteEngine, state, type RemoteEngine } from '@/lib/api';

interface RemoteEngineState {
  info: RemoteEngine | null;
  busy: boolean;
  /** What went wrong with the last thing asked for. */
  failure: { code?: string; message: string } | null;
  load: () => Promise<void>;
  /** True once connected. */
  connect: (server: string, link: string, remember: boolean) => Promise<boolean>;
  /** Follow the paired engine again; true even while it is only being waited for. */
  resume: () => Promise<boolean>;
  forget: () => Promise<boolean>;
  disconnect: () => Promise<boolean>;
  open: () => Promise<boolean>;
}

export const useRemoteEngine = create<RemoteEngineState>(set => {
  const run = async (action: () => Promise<RemoteEngine>) => {
    set({ busy: true, failure: null });
    try {
      set({ info: await action() });
      return true;
    } catch (cause) {
      const { code, message } = cause as Error & { code?: string };
      set({ failure: { code, message } });
      return false;
    } finally {
      set({ busy: false });
    }
  };
  return {
    info: null,
    busy: false,
    failure: null,
    load: async () => {
      try { set({ info: await remoteEngine.status() }); } catch { /* the stream says it again on reconnection */ }
    },
    connect: (server, link, remember) => run(() => remoteEngine.connect(server, link, remember)),
    resume: () => run(remoteEngine.resume),
    forget: () => run(remoteEngine.forget),
    disconnect: () => run(remoteEngine.disconnect),
    open: () => run(remoteEngine.open),
  };
});

let started = false;

/** Load once and follow the event stream. Called by the App; safe to call twice. */
export function initRemoteEngine(): void {
  if (started) return;
  started = true;
  void useRemoteEngine.getState().load();
  state.subscribe(event => {
    if (event.type === 'connection' && event.status === 'connected') void useRemoteEngine.getState().load();
    if (event.type === 'remote-engine') {
      const { type: _type, ...info } = event;
      useRemoteEngine.setState({ info: info as unknown as RemoteEngine });
    }
  });
}
