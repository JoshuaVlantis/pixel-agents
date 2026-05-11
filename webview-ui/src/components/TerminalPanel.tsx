/**
 * In-browser xterm panel wired to a standalone-host PTY session.
 *
 * Mounts as a docked bottom panel only in browser runtime when a `+ Agent`
 * click has produced an "internal" agent (agentCreated with sessionId). The
 * PTY child running `claude --session-id <sid>` is owned by the standalone
 * server's PtyManager; this component just renders xterm.js and pipes I/O
 * over /pty/<sid>.
 *
 * Tree-shaken from the VS Code webview build (isBrowserRuntime gate in App).
 */

import '@xterm/xterm/css/xterm.css';

import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef } from 'react';

import {
  TERMINAL_BG_COLOR,
  TERMINAL_BORDER_COLOR,
  TERMINAL_FG_COLOR,
  TERMINAL_FONT_FAMILY,
  TERMINAL_INITIAL_COLS,
  TERMINAL_INITIAL_ROWS,
  TERMINAL_PANEL_HEIGHT_PX,
} from '../constants';
import { openPtyClient, type PtyClient } from '../ptyClient';

interface TerminalPanelProps {
  sessionId: string;
  onExit?: () => void;
}

export function TerminalPanel({ sessionId, onExit }: TerminalPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const ptyRef = useRef<PtyClient | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cols: TERMINAL_INITIAL_COLS,
      rows: TERMINAL_INITIAL_ROWS,
      cursorBlink: true,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: 13,
      theme: {
        background: TERMINAL_BG_COLOR,
        foreground: TERMINAL_FG_COLOR,
        cursor: TERMINAL_FG_COLOR,
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);

    // Defer fit one frame so the container has its final size.
    requestAnimationFrame(() => {
      try {
        fit.fit();
      } catch {
        /* container not measurable yet */
      }
    });

    const pty = openPtyClient(sessionId, {
      onOutput: (chunk) => term.write(chunk),
      onExit: () => onExit?.(),
    });

    term.onData((data) => pty.write(data));
    term.onResize(({ cols, rows }) => pty.resize(cols, rows));

    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* ignore */
      }
    });
    resizeObserver.observe(container);

    termRef.current = term;
    ptyRef.current = pty;

    return () => {
      resizeObserver.disconnect();
      pty.close();
      term.dispose();
      termRef.current = null;
      ptyRef.current = null;
    };
  }, [sessionId, onExit]);

  return (
    <div
      ref={containerRef}
      style={{
        position: 'fixed',
        left: 0,
        right: 0,
        bottom: 0,
        height: `${String(TERMINAL_PANEL_HEIGHT_PX)}px`,
        background: TERMINAL_BG_COLOR,
        borderTop: `2px solid ${TERMINAL_BORDER_COLOR}`,
        zIndex: 50,
        boxSizing: 'border-box',
        padding: '4px',
      }}
    />
  );
}
