import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeClaudeHookConfig } from '../../src/harnesses/claude/hooks-config.js';
import { codexHookSpecs } from '../../src/harnesses/codex/hook-spec.js';
import { writeCodexHooks } from '../../src/harnesses/codex/hooks-config.js';
import { writeCursorHooksConfig } from '../../src/harnesses/cursor/hooks-config.js';
import {
  COPILOT_INSTRUCTIONS_POINTER,
  SENTINEL_END,
  SENTINEL_START,
  writeCopilotHookConfig,
  writeCopilotInstructionsSentinel,
} from '../../src/harnesses/copilot/hooks-config.js';
import { KK_NAVIGATION_DIRECTIVE } from '../../src/lib/session-start.js';
import { sharedHookScriptPath } from '../../src/lib/shared-hooks.js';
import type { HarnessPaths } from '../../src/harnesses/types.js';

function copilotPaths(root: string): HarnessPaths {
  return {
    dir: join(root, '.github'),
    hooksDir: join(root, '.ai', 'kenkeep', 'hooks', 'copilot'),
    skillsDir: join(root, '.github', 'skills'),
    settingsFile: join(root, '.github', 'hooks', 'kk.json'),
  };
}

/**
 * Per-adapter hook registration adapters. Each `register` writes the kk
 * capture hook into the harness's native config and `readCommands` reads
 * every command string back out, so the parametrized round-trip below can
 * assert "what we registered is what the host will run" without caring
 * about each config format's nesting.
 */
interface HooksRoundTrip {
  id: string;
  register(root: string, home: string): Promise<void>;
  readCommands(root: string, home: string): string[];
  expected: string;
}

function flattenClaudeStyle(parsed: {
  hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
}): string[] {
  return Object.values(parsed.hooks ?? {}).flatMap(entries =>
    entries.flatMap(e => e.hooks.map(h => h.command))
  );
}

const roundTrips: HooksRoundTrip[] = [
  {
    id: 'claude',
    register: async root =>
      writeClaudeHookConfig(root, [
        { event: 'Stop', scriptPath: '.ai/kenkeep/hooks/claude/kk-capture.cjs' },
      ]),
    readCommands: root =>
      flattenClaudeStyle(JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8'))),
    expected:
      'if [ -f "$CLAUDE_PROJECT_DIR/.ai/kenkeep/hooks/claude/kk-capture.cjs" ]; then exec node "$CLAUDE_PROJECT_DIR/.ai/kenkeep/hooks/claude/kk-capture.cjs"; fi',
  },
  {
    id: 'codex',
    register: async root =>
      writeCodexHooks(root, [
        { event: 'Stop', scriptPath: '.ai/kenkeep/hooks/codex/kk-capture.cjs' },
      ]),
    readCommands: root =>
      flattenClaudeStyle(JSON.parse(readFileSync(join(root, '.codex/hooks.json'), 'utf8'))),
    expected:
      "sh -c 'if [ -f ./.ai/kenkeep/hooks/codex/kk-capture.cjs ]; then exec node ./.ai/kenkeep/hooks/codex/kk-capture.cjs; fi'",
  },
  {
    id: 'cursor',
    register: async root =>
      writeCursorHooksConfig(root, [
        { event: 'stop', scriptPath: '.ai/kenkeep/hooks/cursor/kk-capture.cjs' },
      ]),
    readCommands: root => {
      const parsed = JSON.parse(readFileSync(join(root, '.cursor/hooks.json'), 'utf8')) as {
        hooks: Record<string, Array<{ command: string }>>;
      };
      return Object.values(parsed.hooks).flatMap(entries => entries.map(e => e.command));
    },
    expected:
      "sh -c 'if [ -f ./.ai/kenkeep/hooks/cursor/kk-capture.cjs ]; then exec node ./.ai/kenkeep/hooks/cursor/kk-capture.cjs; fi'",
  },
  {
    id: 'copilot',
    register: async root => writeCopilotHookConfig(copilotPaths(root)),
    readCommands: root => {
      const parsed = JSON.parse(
        readFileSync(join(root, '.github', 'hooks', 'kk.json'), 'utf8')
      ) as {
        hooks: Record<string, Array<{ bash: string }>>;
      };
      return Object.values(parsed.hooks).flatMap(entries => entries.map(e => e.bash));
    },
    expected: 'kk-capture.cjs',
  },
];

describe('hook registration round-trip (parametrized over registered harnesses)', () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kk-hooks-roundtrip-'));
    home = mkdtempSync(join(tmpdir(), 'kk-hooks-home-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it.each(roundTrips)(
    '$id registers the kk capture hook and is idempotent across a rewrite',
    async ({ register, readCommands, expected }) => {
      await register(root, home);
      const commands = readCommands(root, home);
      expect(commands.some(c => c.includes(expected))).toBe(true);
      const first = JSON.stringify(commands);
      await register(root, home);
      expect(JSON.stringify(readCommands(root, home))).toBe(first);
    }
  );
});

/**
 * Runs the generated command the way the host does (through a shell) to prove
 * the guard: a missing script is a silent no-op, and a present script gets
 * stdin and keeps its own stdout and exit code. The Claude sandbox path holds
 * a space to cover quoting of `$CLAUDE_PROJECT_DIR`.
 */
describe('guarded hook commands run through sh', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'kk-hooks-sh-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const guarded = roundTrips
    .filter(rt => rt.id !== 'copilot')
    .map(rt => ({
      ...rt,
      scriptPath: `.ai/kenkeep/hooks/${rt.id}/kk-capture.cjs`,
      sandboxName: rt.id === 'claude' ? 'with space' : rt.id,
    }));

  it.each(guarded)(
    '$id exits 0 silently without the script and execs it when present',
    async ({ register, readCommands, scriptPath, sandboxName }) => {
      const sandbox = join(base, sandboxName);
      mkdirSync(sandbox, { recursive: true });
      await register(sandbox, base);
      const [command] = readCommands(sandbox, base);
      const input = '{"prompt":"x"}';
      const run = () =>
        spawnSync('sh', ['-c', command as string], {
          cwd: sandbox,
          env: { ...process.env, CLAUDE_PROJECT_DIR: sandbox },
          input,
          encoding: 'utf8',
        });

      const missing = run();
      expect(missing.status).toBe(0);
      expect(missing.stdout).toBe('');
      expect(missing.stderr).toBe('');

      const script = join(sandbox, scriptPath);
      mkdirSync(join(script, '..'), { recursive: true });
      writeFileSync(
        script,
        "process.stdin.pipe(process.stdout); process.stdin.on('end', () => process.exit(3));\n"
      );
      const present = run();
      expect(present.stdout).toBe(input);
      expect(present.status).toBe(3);
    }
  );
});

describe('writeClaudeHookConfig (Claude settings.json specifics)', () => {
  let root: string;
  let settingsFile: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kk-hooks-config-'));
    settingsFile = join(root, '.claude/settings.json');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('treats an empty settings.json as an empty object and writes the canonical command', async () => {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(settingsFile, '{}');
    await writeClaudeHookConfig(root, [
      { event: 'SessionEnd', scriptPath: '.ai/kenkeep/hooks/claude/kk-capture.cjs' },
    ]);
    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8'));
    expect(parsed.hooks.SessionEnd[0].hooks[0].command).toBe(
      'if [ -f "$CLAUDE_PROJECT_DIR/.ai/kenkeep/hooks/claude/kk-capture.cjs" ]; then exec node "$CLAUDE_PROJECT_DIR/.ai/kenkeep/hooks/claude/kk-capture.cjs"; fi'
    );
  });

  it('preserves foreign hooks and scrubs previously-owned kk- hooks before rewriting', async () => {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(
      settingsFile,
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/kk-old-name.mjs"',
                },
              ],
            },
            { hooks: [{ type: 'command', command: 'node ./scripts/user-stop.mjs' }] },
          ],
        },
      })
    );

    await writeClaudeHookConfig(root, [
      { event: 'Stop', scriptPath: '.ai/kenkeep/hooks/claude/kk-capture.cjs' },
    ]);

    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8'));
    const commands = parsed.hooks.Stop.flatMap((e: { hooks: Array<{ command: string }> }) =>
      e.hooks.map(h => h.command)
    );
    expect(commands).not.toContain('node "$CLAUDE_PROJECT_DIR/.claude/hooks/kk-old-name.mjs"');
    expect(commands).toContain('node ./scripts/user-stop.mjs');
    expect(commands).toContain(
      'if [ -f "$CLAUDE_PROJECT_DIR/.ai/kenkeep/hooks/claude/kk-capture.cjs" ]; then exec node "$CLAUDE_PROJECT_DIR/.ai/kenkeep/hooks/claude/kk-capture.cjs"; fi'
    );
  });

  it('emits async: true only when the spec sets it and preserves matcher when set', async () => {
    await writeClaudeHookConfig(root, [
      { event: 'SessionStart', scriptPath: '.ai/kenkeep/hooks/claude/kk-session-start.cjs' },
      {
        event: 'SessionStart',
        scriptPath: '.ai/kenkeep/hooks/claude/kk-proposal-drain.cjs',
        async: true,
      },
      {
        event: 'UserPromptSubmit',
        scriptPath: '.ai/kenkeep/hooks/claude/kk-filter.cjs',
        matcher: '**/*.md',
      },
    ]);
    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8'));
    const sessionEntries = parsed.hooks.SessionStart as Array<{
      hooks: Array<{ command: string; async?: boolean }>;
    }>;
    const sessionStart = sessionEntries
      .flatMap(e => e.hooks)
      .find(h => h.command.includes('kk-session-start.cjs'));
    const drain = sessionEntries
      .flatMap(e => e.hooks)
      .find(h => h.command.includes('kk-proposal-drain.cjs'));
    expect(Object.prototype.hasOwnProperty.call(sessionStart, 'async')).toBe(false);
    expect(drain!.async).toBe(true);
    expect(parsed.hooks.UserPromptSubmit[0].matcher).toBe('**/*.md');
  });
});

describe('writeCodexHooks (Codex hooks.json specifics)', () => {
  let root: string;
  let hooksFile: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kk-codex-hooks-'));
    hooksFile = join(root, '.codex/hooks.json');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('writes the canonical multi-event shape, including async drain entries', async () => {
    await writeCodexHooks(root, [
      { event: 'Stop', scriptPath: '.ai/kenkeep/hooks/codex/kk-capture.cjs' },
      { event: 'SessionStart', scriptPath: '.ai/kenkeep/hooks/codex/kk-session-start.cjs' },
      {
        event: 'SessionStart',
        scriptPath: '.ai/kenkeep/hooks/codex/kk-proposal-drain.cjs',
        async: true,
      },
    ]);
    const parsed = JSON.parse(readFileSync(hooksFile, 'utf8'));
    expect(parsed.hooks.Stop[0].hooks[0]).toEqual({
      type: 'command',
      command:
        "sh -c 'if [ -f ./.ai/kenkeep/hooks/codex/kk-capture.cjs ]; then exec node ./.ai/kenkeep/hooks/codex/kk-capture.cjs; fi'",
      timeout: 30,
    });
    expect(parsed.hooks.SessionStart).toHaveLength(2);
    expect(parsed.hooks.SessionStart[1].hooks[0].command).toBe(
      "sh -c 'if [ -f ./.ai/kenkeep/hooks/codex/kk-proposal-drain.cjs ]; then exec node ./.ai/kenkeep/hooks/codex/kk-proposal-drain.cjs; fi'"
    );
  });

  it('replaces old, legacy, and guarded owned entries on upgrade and keeps user entries', async () => {
    const userCommand = 'echo user-hook';
    const owned = (command: string) => ({ hooks: [{ type: 'command', command }] });
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(
      hooksFile,
      JSON.stringify({
        hooks: {
          Stop: [
            owned('node ./.ai/kenkeep/hooks/codex/kk-capture.cjs'),
            owned('node ./.codex/hooks/kk-old.cjs'),
            owned(
              'if [ -f ./.ai/kenkeep/hooks/codex/kk-capture.cjs ]; then exec node ./.ai/kenkeep/hooks/codex/kk-capture.cjs; fi'
            ),
            owned(userCommand),
          ],
        },
      })
    );

    const specs = codexHookSpecs.map(spec => ({
      event: spec.event,
      scriptPath: sharedHookScriptPath('codex', spec.scriptPath),
      ...(spec.async ? { async: true } : {}),
    }));
    await writeCodexHooks(root, specs);

    const parsed = JSON.parse(readFileSync(hooksFile, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const commandsFor = (event: string) =>
      (parsed.hooks[event] ?? []).flatMap(entry => entry.hooks.map(h => h.command));
    const events = new Set(codexHookSpecs.map(spec => spec.event));
    for (const event of events) {
      const ours = commandsFor(event).filter(c => c.includes('.ai/kenkeep/hooks/codex/kk-'));
      expect(ours).toHaveLength(codexHookSpecs.filter(spec => spec.event === event).length);
    }
    const all = Object.keys(parsed.hooks).flatMap(commandsFor);
    expect(all).toContain(userCommand);
    expect(all.some(c => c.includes('.codex/hooks/kk-old.cjs'))).toBe(false);
  });

  it('refuses to write when .codex/config.toml defines a [hooks] table', async () => {
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(
      join(root, '.codex/config.toml'),
      ['[hooks]', '', '[[hooks.Stop]]', 'command = "echo hi"', ''].join('\n')
    );
    let caught: Error | null = null;
    try {
      await writeCodexHooks(root, [
        { event: 'Stop', scriptPath: '.ai/kenkeep/hooks/codex/kk-capture.cjs' },
      ]);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain('Refusing to write .codex/hooks.json');
    expect(caught!.message).toContain('.codex/config.toml already defines [hooks]');
    expect(caught!.message).toContain(
      'https://github.com/e0ipso/kenkeep/blob/main/docs/installation.md#per-harness-notes'
    );
  });
});

describe('writeCursorHooksConfig (Cursor hooks.json specifics)', () => {
  let root: string;
  let hooksFile: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kk-cursor-hooks-'));
    hooksFile = join(root, '.cursor/hooks.json');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('writes the native Cursor shape and replaces old unguarded owned entries', async () => {
    mkdirSync(join(root, '.cursor'), { recursive: true });
    writeFileSync(
      hooksFile,
      JSON.stringify({
        version: 1,
        hooks: {
          stop: [
            { command: 'node ./.ai/kenkeep/hooks/cursor/kk-capture.cjs' },
            { command: 'node ./.cursor/hooks/kk-capture.mjs' },
          ],
        },
      })
    );
    await writeCursorHooksConfig(root, [
      { event: 'stop', scriptPath: '.ai/kenkeep/hooks/cursor/kk-capture.cjs' },
      { event: 'sessionStart', scriptPath: '.ai/kenkeep/hooks/cursor/kk-session-start.cjs' },
    ]);
    const parsed = JSON.parse(readFileSync(hooksFile, 'utf8'));
    expect(parsed.version).toBe(1);
    expect(parsed.hooks.stop).toEqual([
      {
        command:
          "sh -c 'if [ -f ./.ai/kenkeep/hooks/cursor/kk-capture.cjs ]; then exec node ./.ai/kenkeep/hooks/cursor/kk-capture.cjs; fi'",
        timeout: 30,
      },
    ]);
    expect(parsed.hooks.sessionStart[0].command).toBe(
      "sh -c 'if [ -f ./.ai/kenkeep/hooks/cursor/kk-session-start.cjs ]; then exec node ./.ai/kenkeep/hooks/cursor/kk-session-start.cjs; fi'"
    );
  });
});

describe('writeCopilotHookConfig and sentinel (Copilot specifics)', () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kk-copilot-cfg-'));
    home = mkdtempSync(join(tmpdir(), 'kk-copilot-home-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('writes a deterministic { version, hooks } document to the repo-level .github/hooks/kk.json only', async () => {
    const paths = copilotPaths(root);
    await writeCopilotHookConfig(paths);

    const repoFile = join(root, '.github', 'hooks', 'kk.json');
    const parsed = JSON.parse(readFileSync(repoFile, 'utf8'));
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.hooks).sort()).toEqual(['agentStop', 'sessionEnd', 'sessionStart']);

    for (const entries of Object.values(parsed.hooks) as Array<
      Array<{ type: string; bash: string; timeoutSec: number; env?: Record<string, string> }>
    >) {
      for (const entry of entries) {
        expect(entry.type).toBe('command');
        // Repo-agnostic walk-up command: the config is committed in the repo,
        // so it must contain no per-repo absolute path (a checkout at another
        // path must still work), and it must locate the session repo's own
        // script copy from the session cwd upward.
        expect(entry.bash).toContain('.ai/kenkeep/hooks/copilot/');
        expect(entry.bash).toContain('exec node');
        expect(entry.bash).not.toContain(root);
        expect(entry.timeoutSec).toBe(30);
        // No static recursion-guard env: stamping KENKEEP_BUILDER_INTERNAL=1
        // here would no-op every hook in every live session. The guard rides
        // the headless runner's child env instead.
        expect(entry.env).toBeUndefined();
      }
    }
    expect(parsed.hooks.sessionStart).toHaveLength(2);
    expect(parsed.hooks.sessionEnd).toHaveLength(2);
    expect(parsed.hooks.agentStop).toHaveLength(1);

    // Nothing is written outside the repo: no user-level ~/.copilot/hooks/kk.json
    // and no in-repo .copilot/hooks/kk.json artifact.
    expect(existsSync(join(home, 'hooks', 'kk.json'))).toBe(false);
    expect(existsSync(join(root, '.copilot', 'hooks', 'kk.json'))).toBe(false);
  });

  it('appends a static pointer block, preserves user content, and is zero-diff on re-run', async () => {
    // A27: the tracked .github/copilot-instructions.md must carry only static
    // shared content. The catalog body, directive and per-user state travel
    // through the sessionStart hook's additionalContext instead, so the
    // installer's block must not embed ENTRY.md.
    mkdirSync(join(root, '.ai', 'kenkeep'), { recursive: true });
    writeFileSync(
      join(root, '.ai', 'kenkeep', 'ENTRY.md'),
      `# Knowledge base index\n\n${KK_NAVIGATION_DIRECTIVE}\n\n## Branches\n_0 nodes_\n`
    );
    const instructionsFile = join(root, '.github', 'copilot-instructions.md');
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(instructionsFile, 'USER CONTENT HERE\n');

    await writeCopilotInstructionsSentinel(copilotPaths(root));
    const first = readFileSync(instructionsFile, 'utf8');
    expect(first).toContain('USER CONTENT HERE');
    expect(first).toContain(SENTINEL_START);
    expect(first).toContain(SENTINEL_END);
    expect(first).toContain(COPILOT_INSTRUCTIONS_POINTER);
    expect(first).toContain('.ai/kenkeep/ENTRY.md');
    expect(first).not.toContain('Knowledge base index');
    expect(first).not.toContain('## Branches');
    expect(first).not.toContain(KK_NAVIGATION_DIRECTIVE);
    expect(first.split(SENTINEL_START)).toHaveLength(2);

    await writeCopilotInstructionsSentinel(copilotPaths(root));
    const second = readFileSync(instructionsFile, 'utf8');
    expect(second).toBe(first);
    expect(second.split(SENTINEL_START)).toHaveLength(2);
  });

  it('replaces a legacy catalog-carrying block with the static pointer on upgrade', async () => {
    // Repos installed before A27 carry the full catalog (and possibly a
    // teammate's hostname) between the markers. The upsert must swap that
    // block for the static pointer in place, keeping user text around it.
    const instructionsFile = join(root, '.github', 'copilot-instructions.md');
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(
      instructionsFile,
      `HEAD\n\n${SENTINEL_START}\nkenkeep: repo on some-host. Curation queue: 3\n\n# kenkeep\n## Branches\n${SENTINEL_END}\n\nTAIL\n`
    );

    await writeCopilotInstructionsSentinel(copilotPaths(root));
    const body = readFileSync(instructionsFile, 'utf8');
    expect(body.startsWith('HEAD\n')).toBe(true);
    expect(body.endsWith('\nTAIL\n')).toBe(true);
    expect(body).toContain(COPILOT_INSTRUCTIONS_POINTER);
    expect(body).not.toContain('some-host');
    expect(body).not.toContain('## Branches');
    expect(body.split(SENTINEL_START)).toHaveLength(2);
  });
});
