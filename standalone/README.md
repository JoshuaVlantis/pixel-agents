# Pixel Agents — Standalone Mode

Run Pixel Agents **without VS Code**. The office renders in your browser and
observes Claude Code sessions that you launch from any external terminal.

## Status

This is a first-cut MVP. It reuses the existing `server/` HTTP hook ingress and
the `core/src/messages.ts` protocol — the standalone host is purely additive,
the VS Code extension path is untouched.

What works today:

- React webview served as a regular SPA at `http://127.0.0.1:7777`
- Real-time `agentCreated` / `agentToolStart` / `agentStatus` / etc. over WebSocket
- Layout + config persisted to `~/.pixel-agents/layout.json` and
  `~/.pixel-agents/config.json` — same files the VS Code extension uses, so
  you can switch back and forth
- Optional one-shot installer for the Claude Code hook entries

What is intentionally out of scope for the MVP:

- The **+ Agent** button in the UI (no PTY in this host yet — launch `claude`
  from your own terminal instead)
- Team-aware sub-agent routing (works but only the simple cases are mapped)
- Heuristic / JSONL-polling fallback when hooks are unavailable
- Layout import/export, external asset directories, diagnostics view

## Requirements

- Node.js v22 (see `.nvmrc`)
- A working `claude` CLI on `$PATH`

## First run

From the repo root:

```bash
# 1. Install all deps
npm install
cd webview-ui && npm install && cd ..
cd server && npm install && cd ..
cd standalone && npm install && cd ..

# 2. Build the extension hook script + webview SPA
node esbuild.js          # produces dist/hooks/claude-hook.js
npm run build:webview    # produces dist/webview/

# 3. Start the standalone host and install hooks in one shot
cd standalone
npx tsx src/index.ts --install --port 7777
```

`--install` writes hook entries into `~/.claude/settings.json` pointing to
`~/.pixel-agents/hooks/claude-hook.js`. Each event POSTs to our server and the
bridge translates it into a `ServerMessage` that goes out to every connected
WebSocket client.

Subsequent runs do not need `--install`:

```bash
cd standalone
npx tsx src/index.ts --port 7777
```

## Use

1. Open `http://127.0.0.1:7777` in a browser
2. Run `claude` in any terminal (a normal terminal — not from inside VS Code)
3. Send a message. The character pops into the office on the first tool call
   or turn end

Behavior matches the VS Code extension's "external session" path: `SessionStart`
is buffered as pending; the agent is created on the first confirming event.
This filters out aborted / transient sessions so the office doesn't flicker.

## CLI flags

| Flag           | Default                | Purpose                                                        |
| -------------- | ---------------------- | -------------------------------------------------------------- |
| `--port <n>`   | `7777` or `$PIXEL_AGENTS_PORT` | Port to bind                                            |
| `--host <h>`   | `127.0.0.1` or `$PIXEL_AGENTS_HOST` | Bind address. Stay loopback unless you trust the LAN |
| `--install`    | off                    | Copy hook script + register entries in `~/.claude/settings.json` |
| `--repo-root <p>` | auto                | Override the auto-detected repo root                            |

## Security notes

- The host binds to `127.0.0.1` by default. Override with `--host 0.0.0.0`
  **only** if you understand that the auth token is loopback-only by design and
  the WebSocket transport currently does not authenticate.
- `~/.pixel-agents/server.json` is written `0600` and contains the hook auth
  token. The same file is used by the VS Code extension.

## How it plugs together

```
       claude (in any terminal)
              │
              │ runs hook script per event
              ▼
    ~/.pixel-agents/hooks/claude-hook.js   (built by esbuild from server/)
              │
              │ POST /api/hooks/claude  +  Bearer token
              ▼
        standalone/src/host.ts          (Express + ws)
              │
              ▼
        standalone/src/bridge.ts        (HookProvider.normalizeHookEvent
              │                          → ServerMessage from core/messages.ts)
              ▼
        WebSocket /ws  ─────────────►  webview-ui (React SPA in browser)
```

## VS Code path

This package does not touch `src/` (extension backend) or the existing
extension activation flow. The VS Code path is byte-for-byte identical to
upstream. `npm test` (138 tests) and `npm run check-types` both pass with this
package present.

## Known limitations

- WebSocket transport is unauthenticated. Acceptable for loopback only.
- The "+ Agent" button in the UI does nothing in standalone mode.
- `closeAgent` from the UI works; most other lifecycle ClientMessages are
  no-ops for now.
- Browser PNG-decode adds ~500 ms to first paint. The Vite-served dev mode
  pre-decodes via middleware; standalone production currently does not (room
  for a follow-up).

## Stopping

`Ctrl+C` the host. `~/.pixel-agents/server.json` is removed on exit when the
PID matches. The hook entries in `~/.claude/settings.json` persist; remove
them manually or add an `--uninstall` flag (TODO).
