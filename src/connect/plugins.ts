// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Sandscale's own plugin for an agent: the plugin already bundles the MCP server, the skills, the
// rules and (Claude Code) the hooks, and the agent updates it. For the agents that have a plugin
// system and a Sandscale plugin, "set up" runs that agent's own install commands, after the person
// saw them and said yes; where the agent's CLI is not on this machine, the same commands are shown to
// copy. Nothing is written by this module except, for Cursor, the folder the plugin is cloned into.
//
// Install methods, each checked against the agent's documentation (read 2026-12-26):
//   Claude Code  https://code.claude.com/docs/en/discover-plugins ("Install from your shell")
//   Codex        https://learn.chatgpt.com/docs/developer-commands (codex plugin ...)
//   Gemini CLI   https://geminicli.com/docs/extensions/reference/ (gemini extensions ...)
//   Cursor       https://docs.grok.com/build/agents-window/plugins ("Install from a local folder")
// Antigravity has a plugin system too (agy plugin install), but Sandscale ships no Antigravity
// plugin yet, so it stays with the MCP configuration and rules file of the connect targets.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type PluginAgentId = 'claude_code' | 'codex' | 'gemini_cli' | 'cursor';

export interface Command {
  file: string;
  args: string[];
}

export interface PluginStep {
  /** What the step does, in words. */
  title: string;
  run: Command;
  /** Undoes the step; present only for what Sandscale itself added. */
  undo: Command;
  /** True when the step's effect is already on this machine, so it is skipped and never undone. */
  present: (env: PluginEnv) => Promise<boolean>;
}

export interface PluginAgent {
  id: PluginAgentId;
  name: string;
  /** The binary whose presence says the agent's CLI is installed (none for Cursor: git is needed). */
  cli: string;
  /** What the plugin brings, as the plugin's own README says. */
  brings: string;
  /** Where the agent's documentation describes this install method. */
  docs: string;
  /** Steps run in order, undone in reverse. */
  steps: (home: string) => PluginStep[];
  /** What the person does once, after the install. */
  after: string;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface PluginEnv {
  home: string;
  run: (c: Command) => Promise<RunResult>;
  /** True when the CLI answers --version. */
  has: (file: string) => Promise<boolean>;
}

const MARKETPLACE = 'sandscale/plugins';
export const CURSOR_REPO = 'https://github.com/sandscale/cursor-plugin';
export const GEMINI_REPO = 'https://github.com/sandscale/gemini-cli-sandscale';

const text = (r: RunResult) => `${r.stdout}\n${r.stderr}`;

export const PLUGIN_AGENTS: PluginAgent[] = [
  {
    id: 'claude_code',
    name: 'Claude Code',
    cli: 'claude',
    brings: 'the Sandscale MCP server, skills, commands, the runner subagent and three hooks that never block a command',
    docs: 'https://code.claude.com/docs/en/discover-plugins',
    after: 'Start Claude Code and sign in to Sandscale when it asks (or run /mcp).',
    steps: () => [
      {
        title: `Add the Sandscale marketplace (${MARKETPLACE})`,
        run: { file: 'claude', args: ['plugin', 'marketplace', 'add', MARKETPLACE] },
        undo: { file: 'claude', args: ['plugin', 'marketplace', 'remove', 'sandscale'] },
        present: async (e) => /sandscale\/plugins/i.test(text(await e.run({ file: 'claude', args: ['plugin', 'marketplace', 'list'] }))),
      },
      {
        title: 'Install the plugin sandscale@sandscale (for you, in every project)',
        run: { file: 'claude', args: ['plugin', 'install', 'sandscale@sandscale', '--scope', 'user'] },
        undo: { file: 'claude', args: ['plugin', 'uninstall', 'sandscale@sandscale', '--scope', 'user'] },
        present: async (e) => /sandscale@sandscale/i.test(text(await e.run({ file: 'claude', args: ['plugin', 'list'] }))),
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    cli: 'codex',
    brings: 'the Sandscale MCP server and skills (Codex reads the Claude Code plugin of the same marketplace)',
    docs: 'https://learn.chatgpt.com/docs/developer-commands',
    after: 'Start a new Codex session, then run: codex mcp login sandscale',
    steps: () => [
      {
        title: `Add the Sandscale marketplace (${MARKETPLACE})`,
        run: { file: 'codex', args: ['plugin', 'marketplace', 'add', MARKETPLACE] },
        undo: { file: 'codex', args: ['plugin', 'marketplace', 'remove', 'sandscale'] },
        present: async (e) => /sandscale/i.test(text(await e.run({ file: 'codex', args: ['plugin', 'marketplace', 'list'] }))),
      },
      {
        title: 'Install the plugin sandscale@sandscale',
        run: { file: 'codex', args: ['plugin', 'add', 'sandscale@sandscale'] },
        undo: { file: 'codex', args: ['plugin', 'remove', 'sandscale@sandscale'] },
        present: async (e) => /sandscale/i.test(text(await e.run({ file: 'codex', args: ['plugin', 'list'] }))),
      },
    ],
  },
  {
    id: 'gemini_cli',
    name: 'Gemini CLI',
    cli: 'gemini',
    brings: 'the Sandscale MCP server, skills, commands and the runner skill, as a Gemini CLI extension',
    docs: 'https://geminicli.com/docs/extensions/reference/',
    after: 'Restart Gemini CLI, then run /mcp auth sandscale',
    steps: (home) => [
      {
        title: `Install the extension from ${GEMINI_REPO} (updates itself)`,
        run: { file: 'gemini', args: ['extensions', 'install', GEMINI_REPO, '--consent', '--auto-update'] },
        undo: { file: 'gemini', args: ['extensions', 'uninstall', 'sandscale'] },
        present: async () => exists(path.join(home, '.gemini', 'extensions', 'sandscale', 'gemini-extension.json')),
      },
    ],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    cli: 'git',
    brings: 'the Sandscale MCP server, an always-on rule, skills, commands and the runner subagent, as a local Cursor plugin',
    docs: 'https://docs.grok.com/build/agents-window/plugins',
    after: 'Restart Cursor (or run Developer: Reload Window). Cursor asks you to sign in to Sandscale when the agent first uses it. Update later with: git -C ~/.cursor/plugins/local/sandscale pull',
    steps: (home) => {
      const dir = path.join(home, '.cursor', 'plugins', 'local', 'sandscale');
      return [
        {
          title: `Clone ${CURSOR_REPO} into ~/.cursor/plugins/local/sandscale`,
          run: { file: 'git', args: ['clone', '--depth', '1', CURSOR_REPO, dir] },
          // Undo removes the folder only when it is still the plugin's clone (see undoCursorDir).
          undo: { file: 'sandscale:rmdir', args: [dir] },
          present: async () => exists(dir),
        },
      ];
    },
  },
];

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

export function pluginAgent(id: string): PluginAgent | undefined {
  return PLUGIN_AGENTS.find((a) => a.id === id);
}

/** The commands as one line each, for the confirmation and the copy fallback. */
export function commandLine(c: Command, home = ''): string {
  const q = (s: string) => {
    const shown = home && s.startsWith(home) ? `~${s.slice(home.length)}` : s;
    return /^[A-Za-z0-9_@./:=~+-]+$/.test(shown) ? shown : JSON.stringify(shown);
  };
  if (c.file === 'sandscale:rmdir') return `rm -r ${q(c.args[0])}`;
  return [c.file, ...c.args].map(q).join(' ');
}

export interface PluginPlan {
  agent: PluginAgent;
  /** Steps that will run. */
  todo: PluginStep[];
  /** Steps already done on this machine: skipped, and never undone by Sandscale. */
  already: PluginStep[];
  /** True when the agent's CLI is on this machine. */
  cliFound: boolean;
}

export async function planPlugin(agent: PluginAgent, env: PluginEnv): Promise<PluginPlan> {
  const cliFound = await env.has(agent.cli);
  const todo: PluginStep[] = [];
  const already: PluginStep[] = [];
  for (const s of agent.steps(env.home)) {
    if (cliFound && (await s.present(env).catch(() => false))) already.push(s);
    else todo.push(s);
  }
  return { agent, todo, already, cliFound };
}

export interface PluginUndoRecord {
  kind: 'plugin';
  at: string;
  label: string;
  agent: PluginAgentId;
  /** What Sandscale did, in the order it did it. */
  done: { title: string; undo: Command }[];
}

export interface ApplyResult {
  record?: PluginUndoRecord;
  /** The step that failed and what it said, when one did. */
  failed?: { title: string; message: string };
  /** Steps undone after the failure. */
  rolledBack: string[];
}

/** Runs the steps in order. A failing step stops the run and undoes the steps this run did. */
export async function applyPlugin(plan: PluginPlan, env: PluginEnv, now = new Date()): Promise<ApplyResult> {
  const done: PluginUndoRecord['done'] = [];
  for (const s of plan.todo) {
    const r = await env.run(s.run).catch((e: Error) => ({ code: 1, stdout: '', stderr: e.message }));
    if (r.code !== 0) {
      const rolledBack: string[] = [];
      for (const d of [...done].reverse()) {
        const u = await runUndo(d.undo, env);
        if (u.code === 0) rolledBack.push(d.title);
      }
      return { failed: { title: s.title, message: shorten(`${r.stderr}\n${r.stdout}`) }, rolledBack };
    }
    done.push({ title: s.title, undo: s.undo });
  }
  return { rolledBack: [], record: done.length ? { kind: 'plugin', at: now.toISOString(), label: `Set up Sandscale for ${plan.agent.name}`, agent: plan.agent.id, done } : undefined };
}

export async function undoPlugin(record: PluginUndoRecord, env: PluginEnv): Promise<{ undone: string[]; failed: string[] }> {
  const undone: string[] = [];
  const failed: string[] = [];
  for (const d of [...record.done].reverse()) {
    const r = await runUndo(d.undo, env);
    (r.code === 0 ? undone : failed).push(d.title);
  }
  return { undone, failed };
}

async function runUndo(c: Command, env: PluginEnv): Promise<RunResult> {
  if (c.file === 'sandscale:rmdir') return undoCursorDir(c.args[0], env.home);
  return env.run(c).catch((e: Error) => ({ code: 1, stdout: '', stderr: e.message }));
}

/**
 * Removes the cloned plugin folder, and only that: it must be exactly
 * ~/.cursor/plugins/local/sandscale and still hold the plugin's manifest.
 */
async function undoCursorDir(dir: string, home: string): Promise<RunResult> {
  const want = path.join(home, '.cursor', 'plugins', 'local', 'sandscale');
  if (path.resolve(dir) !== want) return { code: 1, stdout: '', stderr: 'not the plugin folder' };
  if (!(await exists(path.join(dir, '.cursor-plugin', 'plugin.json')))) return { code: 1, stdout: '', stderr: 'the folder is no longer the Sandscale plugin; left as it is' };
  await fs.rm(dir, { recursive: true, force: true });
  return { code: 0, stdout: '', stderr: '' };
}

function shorten(s: string): string {
  const t = s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');
  return t.length > 300 ? `${t.slice(0, 300)}...` : t || 'the command failed without a message';
}

/** The real thing: spawns the command without a shell (except for the .cmd shims on Windows). */
export function realEnv(home = os.homedir()): PluginEnv {
  const run = (c: Command): Promise<RunResult> =>
    new Promise((resolve) => {
      execFile(c.file, c.args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, shell: process.platform === 'win32', windowsHide: true, env: { ...process.env, CI: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: err && !stderr ? String(err.message) : String(stderr) });
      });
    });
  return { home, run, has: async (file) => (await run({ file, args: ['--version'] })).code === 0 };
}
