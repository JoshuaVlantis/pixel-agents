/**
 * Per-session PTY WebSocket client.
 *
 * Connects to /pty/<sessionId> on the same origin. The standalone host
 * (standalone/src/host.ts) accepts the upgrade and bridges to a node-pty
 * child running `claude --session-id <sessionId>`.
 *
 * Wire protocol:
 *   browser → server  { type:'input', data:string }
 *                     { type:'resize', cols:number, rows:number }
 *   server → browser  { type:'output', data:string }
 *                     { type:'exit', code:number, signal:number }
 */

import { PTY_WS_PATH_PREFIX } from './constants';

type Inbound =
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number; signal: number };

export interface PtyClientHandlers {
  onOutput: (chunk: string) => void;
  onExit?: () => void;
}

export interface PtyClient {
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
}

export function openPtyClient(sessionId: string, handlers: PtyClientHandlers): PtyClient {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${window.location.host}${PTY_WS_PATH_PREFIX}${sessionId}`;
  const ws = new WebSocket(url);
  let open = false;
  const queue: string[] = [];

  ws.addEventListener('open', () => {
    open = true;
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) ws.send(item);
    }
  });

  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    try {
      const msg = JSON.parse(event.data) as Inbound;
      if (msg.type === 'output') handlers.onOutput(msg.data);
      else if (msg.type === 'exit') {
        handlers.onExit?.();
        ws.close();
      }
    } catch {
      // Ignore malformed frames.
    }
  });

  ws.addEventListener('close', () => {
    handlers.onExit?.();
  });

  function send(payload: string): void {
    if (open && ws.readyState === WebSocket.OPEN) ws.send(payload);
    else queue.push(payload);
  }

  return {
    write: (data: string) => send(JSON.stringify({ type: 'input', data })),
    resize: (cols: number, rows: number) =>
      send(JSON.stringify({ type: 'resize', cols, rows })),
    close: () => ws.close(),
  };
}
