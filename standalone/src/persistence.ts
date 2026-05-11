/**
 * User-level layout + config persistence for the standalone host.
 *
 * Mirrors src/layoutPersistence.ts and src/configPersistence.ts but is decoupled
 * from vscode. Reads / writes the SAME ~/.pixel-agents/{layout,config}.json files
 * the VS Code extension uses, so a user can switch between modes seamlessly.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const PIXEL_AGENTS_DIR = path.join(os.homedir(), '.pixel-agents');
const LAYOUT_FILE = path.join(PIXEL_AGENTS_DIR, 'layout.json');
const CONFIG_FILE = path.join(PIXEL_AGENTS_DIR, 'config.json');

export interface StandaloneConfig {
  externalAssetDirectories?: string[];
  soundEnabled?: boolean;
  alwaysShowLabels?: boolean;
  hooksEnabled?: boolean;
  hooksInfoShown?: boolean;
  watchAllSessions?: boolean;
  lastSeenVersion?: string;
}

function ensureDir(): void {
  if (!fs.existsSync(PIXEL_AGENTS_DIR)) {
    fs.mkdirSync(PIXEL_AGENTS_DIR, { recursive: true, mode: 0o700 });
  }
}

function readJson<T>(file: string): T | null {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file: string, data: unknown): void {
  ensureDir();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readLayout(): Record<string, unknown> | null {
  return readJson<Record<string, unknown>>(LAYOUT_FILE);
}

export function writeLayout(layout: Record<string, unknown>): void {
  writeJsonAtomic(LAYOUT_FILE, layout);
}

export function readConfig(): StandaloneConfig {
  return readJson<StandaloneConfig>(CONFIG_FILE) ?? {};
}

export function writeConfig(config: StandaloneConfig): void {
  writeJsonAtomic(CONFIG_FILE, config);
}

export function updateConfig(patch: Partial<StandaloneConfig>): StandaloneConfig {
  const next = { ...readConfig(), ...patch };
  writeConfig(next);
  return next;
}
