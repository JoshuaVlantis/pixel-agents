/**
 * Browser WebSocket transport.
 *
 * The standalone host (standalone/src/host.ts) accepts a WebSocket upgrade at
 * /ws and speaks the same ServerMessage / ClientMessage protocol the VS Code
 * webview exchanges via postMessage.
 *
 * This module:
 *   - opens a WebSocket to the same origin (path /ws)
 *   - dispatches inbound ServerMessages as window MessageEvents so the existing
 *     `useExtensionMessages` listener works unchanged
 *   - buffers outbound ClientMessages until the socket is open
 *
 * Only imported in browser runtime. Tree-shaken from the VS Code webview build.
 */

import type { ClientMessage, ServerMessage } from '../../core/src/messages.ts';
import { WS_RECONNECT_DELAY_MS, WS_TRANSPORT_PATH } from './constants';

type Sender = (msg: ClientMessage) => void;

let socket: WebSocket | null = null;
let connected = false;
const outboundQueue: ClientMessage[] = [];

/**
 * Open the WebSocket. Idempotent: a second call returns immediately.
 * Resolves once the socket is OPEN (or rejects on the first synchronous failure).
 * Reconnects automatically on close after a short delay.
 */
export function connectWebSocket(): Promise<void> {
  if (connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const url = wsUrl();
    try {
      socket = new WebSocket(url);
    } catch (e) {
      reject(e);
      return;
    }

    socket.addEventListener('open', () => {
      connected = true;
      console.log(`[ws] connected to ${url}`);
      flushQueue();
      resolve();
    });

    socket.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(typeof event.data === 'string' ? event.data : '') as ServerMessage;
        window.dispatchEvent(new MessageEvent('message', { data }));
      } catch (e) {
        console.warn('[ws] dropping malformed server message:', e);
      }
    });

    socket.addEventListener('close', () => {
      connected = false;
      socket = null;
      console.log(`[ws] disconnected, retrying in ${String(WS_RECONNECT_DELAY_MS)}ms`);
      setTimeout(() => {
        void connectWebSocket();
      }, WS_RECONNECT_DELAY_MS);
    });

    socket.addEventListener('error', (event) => {
      console.warn('[ws] error', event);
    });
  });
}

/**
 * Send a ClientMessage over the WebSocket. Queues until the socket is open.
 */
export const sendOverWebSocket: Sender = (msg: ClientMessage) => {
  if (connected && socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
  } else {
    outboundQueue.push(msg);
  }
};

function flushQueue(): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  while (outboundQueue.length > 0) {
    const msg = outboundQueue.shift();
    if (msg) socket.send(JSON.stringify(msg));
  }
}

function wsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${WS_TRANSPORT_PATH}`;
}
