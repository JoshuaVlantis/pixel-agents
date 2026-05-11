import { isBrowserRuntime } from './runtime';
import { sendOverWebSocket } from './wsTransport';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };

/**
 * Single outbound message channel. Resolves to either:
 *   - the VS Code webview API (postMessage to the extension host), or
 *   - the WebSocket transport (postMessage to the standalone host).
 *
 * Call sites are identical in both runtimes: `vscode.postMessage({ type: ... })`.
 */
export const vscode: { postMessage(msg: unknown): void } = isBrowserRuntime
  ? { postMessage: (msg: unknown) => sendOverWebSocket(msg as never) }
  : (acquireVsCodeApi() as { postMessage(msg: unknown): void });
