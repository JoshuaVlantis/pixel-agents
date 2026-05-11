/**
 * Standalone HTTP + WebSocket host.
 *
 *   GET  /             →  serves dist/webview/index.html (the React SPA)
 *   GET  /assets/*     →  serves webview-ui/public/assets/* (sprites, catalog, layouts)
 *   GET  /api/health   →  liveness probe
 *   POST /api/hooks/:provider → Claude Code hook ingress, auth + body-size guarded
 *   WS   /ws           →  bidirectional ServerMessage / ClientMessage stream
 *
 * Discovery: writes ~/.pixel-agents/server.json so the bundled claude-hook.js
 * can find us. Identical format to server/src/server.ts so the same hook script
 * works against both the VS Code extension and this host.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import express, { type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';

import type { ClientMessage, ServerMessage } from '../../core/src/messages.js';
import { HOOK_API_PREFIX, SERVER_JSON_DIR, SERVER_JSON_NAME } from '../../core/src/constants.js';

import { Bridge } from './bridge.js';
import { MAX_HOOK_BODY_SIZE, PTY_WS_PREFIX, WS_PATH } from './constants.js';
import { PtyManager } from './ptyManager.js';

const SERVER_JSON_PATH = path.join(os.homedir(), SERVER_JSON_DIR, SERVER_JSON_NAME);

export interface HostOptions {
  port: number;
  host: string;
  /** Absolute path to the built webview directory (contains index.html + /assets). */
  webviewDir: string;
  bridge: Bridge;
  pty: PtyManager;
}

export interface HostHandle {
  port: number;
  token: string;
  url: string;
  close(): Promise<void>;
}

export async function startHost(opts: HostOptions): Promise<HostHandle> {
  const token = crypto.randomUUID();
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: MAX_HOOK_BODY_SIZE }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', uptime: Math.floor(process.uptime()), pid: process.pid });
  });

  app.post(`${HOOK_API_PREFIX}/:providerId`, (req: Request, res: Response) => {
    if (!timingSafeBearer(req.headers.authorization, token)) {
      res.status(401).send('unauthorized');
      return;
    }
    const providerId = String(req.params.providerId ?? '');
    if (!/^[a-z0-9-]+$/.test(providerId)) {
      res.status(400).send('invalid provider id');
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || !body.session_id || !body.hook_event_name) {
      res.status(400).send('invalid payload');
      return;
    }
    try {
      opts.bridge.handleHookEvent(body);
      res.status(200).send('ok');
    } catch (e) {
      console.error('[Pixel Agents] hook event handler threw:', e);
      res.status(500).send('error');
    }
  });

  app.use(express.static(opts.webviewDir, { maxAge: '1h', index: 'index.html' }));

  app.get(/.*/, (_req: Request, res: Response) => {
    res.sendFile(path.join(opts.webviewDir, 'index.html'));
  });

  const server = app.listen(opts.port, opts.host);
  await once(server, 'listening');

  // Use noServer mode so we can route HTTP upgrades by path ourselves:
  //   /ws            → main ServerMessage / ClientMessage stream
  //   /pty/<sid>     → per-session PTY terminal I/O
  const wss = new WebSocketServer({ noServer: true });
  const ptyWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = req.url ?? '';
    if (reqUrl === WS_PATH) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
    } else if (reqUrl.startsWith(PTY_WS_PREFIX)) {
      const sessionId = reqUrl.slice(PTY_WS_PREFIX.length);
      if (!/^[a-zA-Z0-9-]+$/.test(sessionId) || !opts.pty.has(sessionId)) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      ptyWss.handleUpgrade(req, socket, head, (ws) => {
        wirePtyClient(ws, opts.pty, sessionId);
      });
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  });

  const clients = new Set<WebSocket>();

  function broadcast(msg: ServerMessage): void {
    const data = JSON.stringify(msg);
    for (const client of clients) {
      if (client.readyState === client.OPEN) client.send(data);
    }
  }

  opts.bridge.setBroadcast(broadcast);

  wss.on('connection', (ws) => {
    clients.add(ws);
    opts.bridge.greet((msg) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    });

    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as ClientMessage;
        opts.bridge.handleClientMessage(parsed);
      } catch (e) {
        console.warn('[Pixel Agents] dropping malformed client message:', e);
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
    });
  });

  writeServerJson(opts.port, token);

  const url = `http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host}:${opts.port}`;
  console.log(`[Pixel Agents] Standalone host listening on ${url}`);
  console.log(`[Pixel Agents] server.json: ${SERVER_JSON_PATH}`);

  const close = async (): Promise<void> => {
    for (const c of clients) c.close();
    wss.close();
    ptyWss.close();
    opts.pty.killAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeServerJson();
  };

  return { port: opts.port, token, url, close };
}

/**
 * Bind one xterm browser WebSocket to a PTY session: forwards JSON-framed input
 * + resize from the browser, streams every PTY chunk back, and tears everything
 * down when either side disconnects.
 */
function wirePtyClient(ws: WebSocket, pty: PtyManager, sessionId: string): void {
  const offData = pty.onData(sessionId, (chunk) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'output', data: chunk }));
  });
  const offExit = pty.onExit(sessionId, (code, signal) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'exit', code, signal }));
    ws.close();
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as PtyClientMessage;
      if (msg.type === 'input') pty.write(sessionId, msg.data);
      else if (msg.type === 'resize') pty.resize(sessionId, msg.cols, msg.rows);
    } catch (e) {
      console.warn('[Pixel Agents] dropping malformed PTY client message:', e);
    }
  });

  ws.on('close', () => {
    offData();
    offExit();
  });
}

/** PTY browser → server protocol. Server → browser uses `{type:'output'|'exit', ...}`. */
type PtyClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number };

function writeServerJson(port: number, token: string): void {
  const dir = path.dirname(SERVER_JSON_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = SERVER_JSON_PATH + '.tmp';
  fs.writeFileSync(
    tmp,
    JSON.stringify({ port, pid: process.pid, token, startedAt: Date.now() }, null, 2),
    { mode: 0o600 },
  );
  fs.renameSync(tmp, SERVER_JSON_PATH);
}

function removeServerJson(): void {
  try {
    if (!fs.existsSync(SERVER_JSON_PATH)) return;
    const existing = JSON.parse(fs.readFileSync(SERVER_JSON_PATH, 'utf-8')) as { pid?: number };
    if (existing.pid === process.pid) fs.unlinkSync(SERVER_JSON_PATH);
  } catch {
    /* file may already be gone */
  }
}

function timingSafeBearer(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const expected = `Bearer ${token}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function once<E extends string>(emitter: { once(event: E, cb: () => void): unknown }, event: E): Promise<void> {
  return new Promise((resolve) => emitter.once(event, () => resolve()));
}

