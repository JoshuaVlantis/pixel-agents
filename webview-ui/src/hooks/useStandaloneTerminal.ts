/**
 * Tracks the currently-active "internal" PTY session in standalone mode.
 *
 * Subscribes to window MessageEvents (the same channel useExtensionMessages
 * uses) and watches for `agentCreated` events that include a `sessionId` —
 * the standalone host only sets this on internal (`+Agent`-click) spawns.
 * Removes the entry on the matching `agentClosed`.
 *
 * Returns the most-recently-spawned active session, so the TerminalPanel
 * can mount/unmount in step with the +Agent / close buttons.
 */

import { useEffect, useState } from 'react';

import type { ServerMessage } from '../../../core/src/messages';

interface InternalSession {
  agentId: number;
  sessionId: string;
}

export function useStandaloneTerminal(): InternalSession | null {
  const [sessions, setSessions] = useState<InternalSession[]>([]);

  useEffect(() => {
    function onMessage(event: MessageEvent<ServerMessage>) {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'agentCreated' && msg.sessionId && msg.isExternal === false) {
        setSessions((prev) => [
          ...prev.filter((s) => s.agentId !== msg.id),
          { agentId: msg.id, sessionId: msg.sessionId! },
        ]);
        return;
      }
      if (msg.type === 'agentClosed') {
        setSessions((prev) => prev.filter((s) => s.agentId !== msg.id));
      }
    }

    window.addEventListener('message', onMessage as EventListener);
    return () => window.removeEventListener('message', onMessage as EventListener);
  }, []);

  return sessions.length > 0 ? sessions[sessions.length - 1] : null;
}
