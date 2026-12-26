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
import type { AgentTargets, Bundle } from './targets';

export type PluginAgentId = string;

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
  /** The binary whose presence says the agent's CLI is installed. */
  cli: string;
  /** What the plugin brings, as the plugin's own README says. */
  brings: string;
  /** Where the agent's documentation describes this install method. */
  docs: string;
  /** Steps run in order, undone in reverse. */
  steps: (home: string) => PluginStep[];
  /** What the person does once, after the install. */
  after: string;
  /** The plugin's files, for an editor with no install command (the extension writes them itself). */
  bundle?: Bundle;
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

export const CURSOR_REPO = 'https://github.com/sandscale/cursor-plugin';

const text = (r: RunResult) => `${r.stdout}\n${r.stderr}`;

/** The generator's table as plugin agents: only published plugins, each with its fixed commands. */
export function pluginAgentsFrom(doc: AgentTargets): PluginAgent[] {
  const out: PluginAgent[] = [];
  for (const a of doc.agents ?? []) {
    const p = a.plugin;
    if (a.order !== 'plugin' || !p || !p.published) continue;
    out.push({
      id: a.id,
      name: a.name,
      cli: p.cli,
      brings: p.brings,
      docs: p.docs,
      after: p.after,
      bundle: p.bundle,
      steps: (home) =>
        p.steps.map((st) => {
          const sub = (w: string) => w.split('{home}').join(home);
          const cmd = (argv: string[]): Command => ({ file: sub(argv[0]), args: argv.slice(1).map(sub) });
          const probe = st.present;
          return {
            title: st.title.split('{home}').join('~'),
            run: cmd(st.run),
            undo: st.undo_remove_dir ? { file: 'sandscale:rmdir', args: [sub(st.undo_remove_dir), st.undo_requires ?? ''] } : cmd(st.undo ?? []),
            present: async (e: PluginEnv) => {
              if (probe.command?.length) return new RegExp(probe.pattern ?? '', 'i').test(text(await e.run(cmd(probe.command))));
              if (probe.path) return exists(sub(probe.path));
              return false;
            },
          };
        }),
    });
  }
  return out;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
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
  if (c.file === 'sandscale:rmdir') return undoPluginDir(c.args[0], c.args[1], env.home);
  return env.run(c).catch((e: Error) => ({ code: 1, stdout: '', stderr: e.message }));
}

/**
 * Removes a plugin folder a command made, and only that: it must be a plugin folder under the
 * person's home and still hold the plugin's manifest.
 */
async function undoPluginDir(dir: string, requires: string, home: string): Promise<RunResult> {
  const abs = path.resolve(dir);
  const allowed = [path.join(home, '.cursor', 'plugins', 'local'), path.join(home, '.gemini', 'config', 'plugins')].some((r) => path.dirname(abs) === r);
  if (!allowed) return { code: 1, stdout: '', stderr: 'not a plugin folder' };
  if (!requires || !(await exists(path.join(abs, requires)))) return { code: 1, stdout: '', stderr: 'the folder is no longer the Sandscale plugin; left as it is' };
  await fs.rm(abs, { recursive: true, force: true });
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
