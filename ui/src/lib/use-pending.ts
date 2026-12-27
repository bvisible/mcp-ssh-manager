/**
 * The approval queue, live.
 *
 * Shared by the Waiting screen and the banner on the Servers screen, so the two
 * can never disagree about what is waiting. Pushed rather than polled: a
 * request that waits on a timer is a request whose answer arrives late, and
 * the agent is blocked meanwhile.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  changesQueue, remoteEngine, state,
  type PendingRequest, type QueueState, type RemotePendingRequest,
} from '@/lib/api';

/** A waiting request, from this machine's engine or from one followed elsewhere. */
export interface WaitingRequest extends PendingRequest {
  /** Its own in the list: the id alone is not, since each engine chooses its ids. */
  key: string;
  /** The engine it waits on, when that is not this machine's. */
  engine?: string;
  /** False when it cannot be shown whole here, and so not approved here either. */
  whole: boolean;
  /** Epoch ms, for a wait that is counted here rather than read again every second. */
  since: number;
  /** When the engine gives up, if it says so. */
  until?: number;
}

function listed({ pending, remotePending = [] }: QueueState): WaitingRequest[] {
  const now = Date.now();
  const clock = ({ waitingMs, expiresInMs }: PendingRequest) => ({
    since: now - waitingMs,
    until: expiresInMs === undefined ? undefined : now + expiresInMs,
  });
  return [
    ...pending.map(request => ({ ...request, ...clock(request), key: request.id, whole: true })),
    ...remotePending.map((request: RemotePendingRequest) => ({ ...request, ...clock(request), key: `remote:${request.id}` })),
    // The agent that has been blocked longest comes first, whichever machine it is on.
  ].sort((a, b) => a.since - b.since);
}

/** Answer a request, on the engine it waits on. */
export function answer(request: WaitingRequest, approved: boolean): Promise<unknown> {
  return (request.engine === undefined ? state : remoteEngine).decide(request.id, approved);
}

export function usePendingRequests(): { pending: WaitingRequest[]; drop: (key: string) => void } {
  const [pending, setPending] = useState<WaitingRequest[]>([]);
  const asked = useRef(0);

  useEffect(() => {
    const refresh = () => {
      const turn = ++asked.current;
      // An answer overtaken by a later one would bring back what has gone since.
      return state.get().then(queue => { if (turn === asked.current) setPending(listed(queue)); }).catch(() => {});
    };
    void refresh();
    return state.subscribe(event => { if (changesQueue(event)) void refresh(); });
  }, []);

  // Removed at once on an answer, before the queue event confirms it: a
  // decided request that lingers for a beat invites a second click.
  const drop = useCallback((key: string) => {
    setPending(current => current.filter(request => request.key !== key));
  }, []);

  return { pending, drop };
}
