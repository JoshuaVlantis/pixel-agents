/**
 * Standalone Pixel Agents entrypoint.
 *
 * Usage:
 *   npm run --workspace standalone dev                    # tsx dev mode
 *   node dist/standalone/index.js [--port N] [--install]  # production
 *
 * --install installs the Claude Code hook script + ~/.claude/settings.json
 *           entries so the user does not have to run the VS Code extension first.
 */

import * as fs from 'fs';
import * as path from 'path';

import { claudeProvider } from '../../server/src/providers/hook/claude/claude.js';
import {
  copyHookScript,
  installHooks,
} from '../../server/src/providers/hook/claude/claudeHookInstaller.js';

import { Bridge } from './bridge.js';
import { DEFAULT_HOST, DEFAULT_PORT } from './constants.js';
import { startHost } from './host.js';
import { PtyManager } from './ptyManager.js';

interface CliArgs {
  port: number;
  host: string;
  install: boolean;
  repoRoot: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    port: Number(process.env.PIXEL_AGENTS_PORT) || DEFAULT_PORT,
    host: process.env.PIXEL_AGENTS_HOST || DEFAULT_HOST,
    install: false,
    repoRoot: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (a === '--host' && argv[i + 1]) {
      args.host = argv[++i];
    } else if (a === '--install') {
      args.install = true;
    } else if (a === '--repo-root' && argv[i + 1]) {
      args.repoRoot = argv[++i];
    }
  }
  return args;
}

/** Walk up from this file to find the repo root (folder containing package.json + standalone/). */
function findRepoRoot(): string {
  // Works for both CJS (tsc-emitted) and tsx runtime; tsx polyfills __dirname.
  const here = __dirname;
  let cur = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'standalone')) && fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(
    'Could not locate repo root from ' + here + '. Pass --repo-root or run from the repo.',
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);

  const repoRoot = args.repoRoot || findRepoRoot();
  const webviewDir = path.join(repoRoot, 'dist', 'webview');

  if (!fs.existsSync(path.join(webviewDir, 'index.html'))) {
    console.error(
      '[Pixel Agents] dist/webview/index.html not found. Run `npm run build:webview` first.',
    );
    console.error(`  expected: ${webviewDir}`);
    process.exit(1);
  }

  if (args.install) {
    console.log('[Pixel Agents] Installing hook scripts...');
    copyHookScript(repoRoot);
    installHooks();
  }

  const pty = new PtyManager();
  const bridge = new Bridge(claudeProvider, pty);

  const handle = await startHost({
    bridge,
    host: args.host,
    port: args.port,
    pty,
    webviewDir,
  });

  console.log('[Pixel Agents] Open this URL in your browser:');
  console.log('              ' + handle.url);
  console.log('[Pixel Agents] Then run `claude` in any terminal (hooks must be installed).');

  const shutdown = async (): Promise<void> => {
    console.log('[Pixel Agents] Shutting down...');
    await handle.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((e: unknown) => {
  console.error('[Pixel Agents] Startup failed:', e);
  process.exit(1);
});
