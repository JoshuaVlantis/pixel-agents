/**
 * PTY manager — owns Claude Code child processes spawned via node-pty.
 *
 * Each PTY is keyed by Claude `session-id`. Lifecycle:
 *
 *   spawn(sessionId, cwd)  →  PTY child running `claude --session-id <sessionId>`
 *   write(sessionId, data) →  forwards keystrokes from the browser xterm
 *   resize(sessionId, …)   →  forwards terminal-size changes
 *   kill(sessionId)        →  SIGHUP + cleanup
 *
 * The `onData` listener forwards every chunk to whatever transport is attached
 * (host wires this to the per-session /pty WebSocket).
 */

import * as os from 'os';

import * as pty from 'node-pty';

import { claudeProvider } from '../../server/src/providers/hook/claude/claude.js';

interface PtySession {
  sessionId: string;
  proc: pty.IPty;
  dataListeners: Set<(chunk: string) => void>;
  exitListeners: Set<(code: number, signal: number) => void>;
}

export interface SpawnOptions {
  cwd: string;
  bypassPermissions?: boolean;
  cols?: number;
  rows?: number;
}

export class PtyManager {
  private sessions = new Map<string, PtySession>();

  spawn(sessionId: string, opts: SpawnOptions): void {
    if (this.sessions.has(sessionId)) return;
    const launch =
      claudeProvider.buildLaunchCommand?.(sessionId, opts.cwd, {
        bypassPermissions: opts.bypassPermissions,
      }) ?? { command: 'claude', args: ['--session-id', sessionId], env: { PWD: opts.cwd } };

    const proc = pty.spawn(launch.command, launch.args, {
      name: 'xterm-256color',
      cols: opts.cols ?? 120,
      rows: opts.rows ?? 30,
      cwd: opts.cwd,
      env: { ...process.env, ...launch.env, TERM: 'xterm-256color' } as Record<string, string>,
    });

    const session: PtySession = {
      sessionId,
      proc,
      dataListeners: new Set(),
      exitListeners: new Set(),
    };

    proc.onData((chunk) => {
      for (const fn of session.dataListeners) fn(chunk);
    });

    proc.onExit(({ exitCode, signal }) => {
      for (const fn of session.exitListeners) fn(exitCode, signal ?? 0);
      this.sessions.delete(sessionId);
    });

    this.sessions.set(sessionId, session);
  }

  /** Return true if there is a live PTY for this session. */
  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  write(sessionId: string, data: string): void {
    this.sessions.get(sessionId)?.proc.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    this.sessions.get(sessionId)?.proc.resize(cols, rows);
  }

  onData(sessionId: string, listener: (chunk: string) => void): () => void {
    const s = this.sessions.get(sessionId);
    if (!s) return () => undefined;
    s.dataListeners.add(listener);
    return () => s.dataListeners.delete(listener);
  }

  onExit(sessionId: string, listener: (code: number, signal: number) => void): () => void {
    const s = this.sessions.get(sessionId);
    if (!s) return () => undefined;
    s.exitListeners.add(listener);
    return () => s.exitListeners.delete(listener);
  }

  kill(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    try {
      s.proc.kill();
    } catch {
      // Already dead
    }
    this.sessions.delete(sessionId);
  }

  killAll(): void {
    for (const sid of [...this.sessions.keys()]) this.kill(sid);
  }
}

/** Best-effort default cwd when the webview's openClaude doesn't supply one. */
export function defaultCwd(): string {
  return process.env.PWD || os.homedir();
}
