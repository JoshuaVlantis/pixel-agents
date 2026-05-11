/**
 * Bridge: maps hook events from any HookProvider into ServerMessages broadcast to
 * connected webview WebSocket clients. Also receives ClientMessages from those
 * clients and applies them (layout save, settings, etc.).
 *
 * Owns a small agent registry keyed by Claude session_id. Lifecycle:
 *
 *   SessionStart        →  buffer as pending (no character yet)
 *   <confirmation>      →  promote pending → agent, emit agentCreated
 *   toolStart           →  agentStatus(active) + agentToolStart
 *   toolEnd             →  agentToolDone
 *   turnEnd             →  agentStatus(waiting) + agentToolsClear
 *   sessionEnd          →  agentClosed
 *
 * Sub-agent and permission flows are mapped but team-aware routing is out of scope
 * for the MVP. Heuristic / JSONL polling fallbacks live in the extension; standalone
 * relies on the hooks-first path.
 */

import * as crypto from 'crypto';

import type {
  AgentEvent,
  HookProvider,
} from '../../core/src/provider.js';
import type { ClientMessage, ServerMessage } from '../../core/src/messages.js';

import { readConfig, readLayout, updateConfig, writeLayout } from './persistence.js';
import { STANDALONE_VERSION } from './constants.js';
import { defaultCwd, type PtyManager } from './ptyManager.js';

interface RegisteredAgent {
  id: number;
  sessionId: string;
  transcriptPath?: string;
  cwd?: string;
  /** Last toolId emitted to clients (so toolEnd can target it without the raw hook id). */
  currentToolId?: string;
  /** Palette/hueShift/seatId picked or restored. Persisted via saveAgentSeats. */
  palette?: number;
  hueShift?: number;
  seatId?: string | null;
  isExternal: boolean;
}

interface PendingSession {
  sessionId: string;
  transcriptPath?: string;
  cwd?: string;
  /** True when we spawned the PTY ourselves (+Agent click). False for external sessions. */
  internal?: boolean;
}

type Broadcast = (msg: ServerMessage) => void;

const NOOP_BROADCAST: Broadcast = () => undefined;

export class Bridge {
  private agents = new Map<number, RegisteredAgent>();
  private sessionToAgentId = new Map<string, number>();
  private pending = new Map<string, PendingSession>();
  private nextId = 1;
  private nextToolId = 1;
  private broadcast: Broadcast = NOOP_BROADCAST;

  constructor(
    private readonly provider: HookProvider,
    private readonly pty: PtyManager,
  ) {}

  setBroadcast(broadcast: Broadcast): void {
    this.broadcast = broadcast;
  }

  /** Push initial snapshot to a newly-connected webview. */
  greet(send: Broadcast): void {
    const config = readConfig();
    const layout = readLayout();

    send({
      type: 'providerCapabilities',
      readingTools: [...this.provider.readingTools],
      subagentToolNames: [...this.provider.subagentToolNames],
    });

    send({ type: 'layoutLoaded', layout });

    send({
      type: 'settingsLoaded',
      soundEnabled: config.soundEnabled ?? true,
      lastSeenVersion: config.lastSeenVersion ?? '',
      extensionVersion: STANDALONE_VERSION,
      watchAllSessions: config.watchAllSessions ?? false,
      alwaysShowLabels: config.alwaysShowLabels ?? false,
      hooksEnabled: config.hooksEnabled ?? true,
      hooksInfoShown: config.hooksInfoShown ?? false,
      externalAssetDirectories: config.externalAssetDirectories ?? [],
    });

    const agentIds = [...this.agents.keys()];
    if (agentIds.length > 0) {
      const agentMeta: Record<string, { palette?: number; hueShift?: number; seatId?: string }> =
        {};
      const folderNames: Record<number, string> = {};
      const externalAgents: Record<number, boolean> = {};
      for (const [id, a] of this.agents) {
        agentMeta[String(id)] = {
          palette: a.palette,
          hueShift: a.hueShift,
          seatId: a.seatId ?? undefined,
        };
        if (a.cwd) folderNames[id] = a.cwd.split('/').pop() ?? '';
        if (a.isExternal) externalAgents[id] = true;
      }
      send({
        type: 'existingAgents',
        agents: agentIds,
        agentMeta,
        folderNames,
        externalAgents,
      });
    }
  }

  /** Entry point for a normalized hook event coming off the HTTP hook ingress. */
  handleHookEvent(rawEvent: Record<string, unknown>): void {
    const normalized = this.provider.normalizeHookEvent(rawEvent);
    if (!normalized) return;
    this.dispatch(normalized.sessionId, normalized.event);
  }

  /** Apply a ClientMessage received over WebSocket from a webview. */
  handleClientMessage(msg: ClientMessage): void {
    switch (msg.type) {
      case 'webviewReady':
        return;
      case 'saveLayout':
        writeLayout(msg.layout);
        return;
      case 'saveAgentSeats': {
        for (const [idStr, seat] of Object.entries(msg.seats)) {
          const id = Number(idStr);
          const agent = this.agents.get(id);
          if (!agent) continue;
          agent.palette = seat.palette;
          agent.hueShift = seat.hueShift;
          agent.seatId = seat.seatId;
        }
        return;
      }
      case 'setSoundEnabled':
        updateConfig({ soundEnabled: msg.enabled });
        return;
      case 'setLastSeenVersion':
        updateConfig({ lastSeenVersion: msg.version });
        return;
      case 'setAlwaysShowLabels':
        updateConfig({ alwaysShowLabels: msg.enabled });
        return;
      case 'setHooksEnabled':
        updateConfig({ hooksEnabled: msg.enabled });
        return;
      case 'setHooksInfoShown':
        updateConfig({ hooksInfoShown: true });
        return;
      case 'setWatchAllSessions':
        updateConfig({ watchAllSessions: msg.enabled });
        return;
      case 'closeAgent': {
        const agent = this.agents.get(msg.id);
        if (!agent) return;
        this.pty.kill(agent.sessionId);
        this.removeAgent(agent);
        this.broadcast({ type: 'agentClosed', id: msg.id });
        return;
      }
      case 'openClaude': {
        this.spawnLocalClaude(msg.folderPath, msg.bypassPermissions ?? false);
        return;
      }
      case 'focusAgent':
      case 'exportLayout':
      case 'importLayout':
      case 'openSessionsFolder':
      case 'addExternalAssetDirectory':
      case 'removeExternalAssetDirectory':
      case 'requestDiagnostics':
        // Not implemented in the MVP standalone host; intentionally silent.
        return;
    }
  }

  /**
   * Eager-spawn path used when the webview clicks `+ Agent`.
   * Mirrors the VS Code extension's internal-session flow: we know the
   * session-id up front (we generated it), so the character appears
   * immediately. Hook events stream in over /api/hooks/claude as soon as the
   * spawned claude process emits SessionStart.
   */
  private spawnLocalClaude(folderPath: string | undefined, bypassPermissions: boolean): void {
    const sessionId = crypto.randomUUID();
    const cwd = folderPath && folderPath.length > 0 ? folderPath : defaultCwd();
    this.pty.spawn(sessionId, { cwd, bypassPermissions });
    this.createAgent({ sessionId, cwd, transcriptPath: undefined, internal: true });
  }

  private dispatch(sessionId: string, event: AgentEvent): void {
    if (event.kind === 'sessionStart') {
      const existing = this.sessionToAgentId.get(sessionId);
      if (existing !== undefined) return; // Already tracked
      this.pending.set(sessionId, {
        sessionId,
        transcriptPath: event.transcriptPath,
        cwd: event.cwd,
      });
      return;
    }

    if (event.kind === 'sessionEnd') {
      const pending = this.pending.get(sessionId);
      if (pending) {
        this.pending.delete(sessionId);
        return;
      }
      const id = this.sessionToAgentId.get(sessionId);
      if (id === undefined) return;
      const agent = this.agents.get(id);
      if (!agent) return;
      this.removeAgent(agent);
      this.broadcast({ type: 'agentClosed', id });
      return;
    }

    // Any non-lifecycle event confirms a pending session — create the agent now.
    let id = this.sessionToAgentId.get(sessionId);
    if (id === undefined) {
      const pending = this.pending.get(sessionId);
      if (!pending) return; // Unknown session, no SessionStart seen — drop.
      this.pending.delete(sessionId);
      id = this.createAgent(pending);
    }

    const agent = this.agents.get(id);
    if (!agent) return;

    this.routeEvent(agent, event);
  }

  private routeEvent(agent: RegisteredAgent, event: AgentEvent): void {
    switch (event.kind) {
      case 'toolStart': {
        const toolId = `t${this.nextToolId++}`;
        agent.currentToolId = toolId;
        const status = this.provider.formatToolStatus(event.toolName, event.input);
        this.broadcast({ type: 'agentStatus', id: agent.id, status: 'active' });
        this.broadcast({
          type: 'agentToolStart',
          id: agent.id,
          toolId,
          status,
          toolName: event.toolName,
          runInBackground: event.runInBackground,
        });
        return;
      }
      case 'toolEnd': {
        const toolId = agent.currentToolId;
        if (!toolId) return;
        agent.currentToolId = undefined;
        this.broadcast({ type: 'agentToolDone', id: agent.id, toolId });
        return;
      }
      case 'turnEnd': {
        this.broadcast({ type: 'agentToolsClear', id: agent.id });
        this.broadcast({ type: 'agentStatus', id: agent.id, status: 'waiting' });
        return;
      }
      case 'permissionRequest': {
        this.broadcast({ type: 'agentToolPermission', id: agent.id });
        return;
      }
      case 'subagentStart': {
        const toolId = `s${this.nextToolId++}`;
        const parentToolId = agent.currentToolId ?? toolId;
        this.broadcast({
          type: 'subagentToolStart',
          id: agent.id,
          parentToolId,
          toolId,
          status: this.provider.formatToolStatus(event.toolName, event.input),
        });
        return;
      }
      case 'subagentEnd': {
        const parentToolId = agent.currentToolId;
        if (!parentToolId) return;
        this.broadcast({
          type: 'subagentToolDone',
          id: agent.id,
          parentToolId,
          toolId: `s-end-${Date.now()}`,
        });
        return;
      }
      case 'subagentTurnEnd':
      case 'progress':
        // Not surfaced in MVP.
        return;
      case 'sessionStart':
      case 'sessionEnd':
        return; // Handled above
    }
  }

  private createAgent(pending: PendingSession): number {
    const id = this.nextId++;
    const folderName = pending.cwd ? pending.cwd.split('/').pop() : undefined;
    const isExternal = !pending.internal;
    const agent: RegisteredAgent = {
      id,
      sessionId: pending.sessionId,
      transcriptPath: pending.transcriptPath,
      cwd: pending.cwd,
      isExternal,
    };
    this.agents.set(id, agent);
    this.sessionToAgentId.set(pending.sessionId, id);
    this.broadcast({
      type: 'agentCreated',
      id,
      folderName,
      isExternal,
      sessionId: pending.internal ? pending.sessionId : undefined,
    });
    this.broadcast({ type: 'agentStatus', id, status: 'active' });
    return id;
  }

  private removeAgent(agent: RegisteredAgent): void {
    this.agents.delete(agent.id);
    this.sessionToAgentId.delete(agent.sessionId);
  }
}
