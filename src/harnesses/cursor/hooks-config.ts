import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteJson } from '../../lib/fs-atomic.js';
import { guardedNodeCommand, posixShCommand } from '../../lib/shared-hooks.js';
import type { HookEvent } from '../types.js';

/**
 * Path markers for hook commands owned by this package. Entries whose
 * `command` includes one of these substrings are replaced on upgrade;
 * user hooks are preserved.
 */
const OWNED_COMMAND_MARKERS = ['.ai/kenkeep/hooks/cursor/kk-', '.cursor/hooks/kk-'];

const DEFAULT_HOOK_TIMEOUT_SECONDS = 30;

const CursorHookCommandSchema = z
  .object({
    command: z.string(),
    timeout: z.number().optional(),
  })
  .passthrough();

const CursorHooksFileSchema = z
  .object({
    version: z.number().optional(),
    hooks: z.record(z.array(CursorHookCommandSchema)).optional(),
  })
  .passthrough();

export type CursorHookCommand = z.infer<typeof CursorHookCommandSchema>;
export type CursorHooksFile = z.infer<typeof CursorHooksFileSchema>;

export interface CursorHookWritePaths {
  dir: string;
  settingsFile: string;
}

export function cursorHookConfigPaths(repoRoot: string): CursorHookWritePaths {
  const dir = join(repoRoot, '.cursor');
  return {
    dir,
    settingsFile: join(dir, 'hooks.json'),
  };
}

export function readCursorHooks(paths: CursorHookWritePaths): CursorHooksFile {
  if (!existsSync(paths.settingsFile)) return { version: 1, hooks: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(paths.settingsFile, 'utf8'));
  } catch (err) {
    throw new Error(`Could not parse existing ${paths.settingsFile}: ${(err as Error).message}`);
  }
  const parsed = CursorHooksFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Existing ${paths.settingsFile} does not match expected shape: ${parsed.error.message}`
    );
  }
  return parsed.data;
}

function isOwnedCommand(command: string): boolean {
  return OWNED_COMMAND_MARKERS.some(marker => command.includes(marker));
}

/**
 * Merges owned kb hook entries into `.cursor/hooks.json`. User hooks whose
 * commands do not include a shared or legacy kenkeep hook marker are preserved.
 */
export async function writeCursorHooksConfig(
  repoRoot: string,
  hooks: Array<{ event: HookEvent; scriptPath: string; matcher?: string; async?: boolean }>
): Promise<void> {
  const paths = cursorHookConfigPaths(repoRoot);
  const existing = readCursorHooks(paths);
  const hookTable: Record<string, CursorHookCommand[]> = { ...(existing.hooks ?? {}) };

  for (const [event, entries] of Object.entries(hookTable)) {
    const filtered = entries.filter(entry => !isOwnedCommand(entry.command));
    if (filtered.length === 0) delete hookTable[event];
    else hookTable[event] = filtered;
  }

  for (const hook of hooks) {
    const list = (hookTable[hook.event] ??= []);
    list.push({
      // Cursor docs say `command` "can be a shell string" but do not name the
      // shell on macOS or Linux (https://cursor.com/docs/agent/hooks). The
      // guard is wrapped in an explicit `sh -c` so it does not depend on it.
      command: posixShCommand(guardedNodeCommand(`./${hook.scriptPath}`)),
      timeout: DEFAULT_HOOK_TIMEOUT_SECONDS,
    });
  }

  const out: CursorHooksFile = { version: 1, hooks: hookTable };
  atomicWriteJson(paths.settingsFile, out);
}
