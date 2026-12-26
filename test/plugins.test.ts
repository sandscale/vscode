// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import { applyPlugin, commandLine, pluginAgent, PLUGIN_AGENTS, planPlugin, undoPlugin, type Command, type PluginEnv, type RunResult } from '../src/connect/plugins';
import { connectOtherAgents, PreviewDocuments, setUpPlugin, undoLast } from '../src/connect/ui';
import { parseTargets } from '../src/connect/targets';

/** A machine that has the given CLIs and answers the list commands from `state`. */
function fakeEnv(home: string, opts: { has?: string[]; marketplace?: boolean; plugin?: boolean; failOn?: string } = {}) {
  const ran: string[] = [];
  const state = { marketplace: opts.marketplace ?? false, plugin: opts.plugin ?? false };
  const env: PluginEnv = {
    home,
    has: async (f) => (opts.has ?? ['claude', 'codex', 'gemini', 'git']).includes(f),
    run: async (c: Command): Promise<RunResult> => {
      const line = commandLine(c);
      ran.push(line);
      const ok = { code: 0, stdout: '', stderr: '' };
      if (opts.failOn && line.includes(opts.failOn)) return { code: 1, stdout: '', stderr: 'boom' };
      if (/ marketplace list/.test(line)) return { ...ok, stdout: state.marketplace ? 'sandscale  sandscale/plugins' : 'none' };
      if (/ plugin list/.test(line)) return { ...ok, stdout: state.plugin ? 'sandscale@sandscale  enabled' : 'none' };
      if (/ marketplace add /.test(line)) state.marketplace = true;
      if (/ marketplace remove /.test(line)) state.marketplace = false;
      if (/ (plugin install|plugin add) /.test(line)) state.plugin = true;
      if (/ (plugin uninstall|plugin remove) /.test(line)) state.plugin = false;
      if (c.file === 'git' && c.args[0] === 'clone') {
        const dir = c.args[c.args.length - 1];
        await fs.mkdir(path.join(dir, '.cursor-plugin'), { recursive: true });
        await fs.writeFile(path.join(dir, '.cursor-plugin', 'plugin.json'), '{"name":"sandscale"}');
      }
      return ok;
    },
  };
  return { env, ran, state };
}

describe('Sandscale plugin per agent', () => {
  let home: string;
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ss-plug-')));
  });
  afterEach(async () => fs.rm(home, { recursive: true, force: true }));

  it('names the install commands of each agent as its documentation gives them', async () => {
    const lines = (id: string) => pluginAgent(id)!.steps(home).map((s) => commandLine(s.run, home));
    assert.deepEqual(lines('claude_code'), ['claude plugin marketplace add sandscale/plugins', 'claude plugin install sandscale@sandscale --scope user']);
    assert.deepEqual(lines('codex'), ['codex plugin marketplace add sandscale/plugins', 'codex plugin add sandscale@sandscale']);
    assert.deepEqual(lines('gemini_cli'), ['gemini extensions install https://github.com/sandscale/gemini-cli-sandscale --consent --auto-update']);
    assert.deepEqual(lines('cursor'), ['git clone --depth 1 https://github.com/sandscale/cursor-plugin ~/.cursor/plugins/local/sandscale']);
  });

  it('runs the steps in order and records them for Undo', async () => {
    const { env, ran } = fakeEnv(home);
    const plan = await planPlugin(pluginAgent('claude_code')!, env);
    assert.equal(plan.cliFound, true);
    const r = await applyPlugin(plan, env);
    assert.equal(r.failed, undefined);
    assert.deepEqual(ran.filter((l) => !/ list$/.test(l)), ['claude plugin marketplace add sandscale/plugins', 'claude plugin install sandscale@sandscale --scope user']);
    assert.equal(r.record!.done.length, 2);
  });

  it('skips what is already there and never undoes it', async () => {
    const { env, ran, state } = fakeEnv(home, { marketplace: true });
    const plan = await planPlugin(pluginAgent('claude_code')!, env);
    assert.equal(plan.already.length, 1);
    const r = await applyPlugin(plan, env);
    assert.deepEqual(r.record!.done.map((d) => d.title), ['Install the plugin sandscale@sandscale (for you, in every project)']);
    await undoPlugin(r.record!, env);
    assert.equal(state.plugin, false);
    assert.equal(state.marketplace, true, "the person's own marketplace stays");
    assert.ok(!ran.some((l) => l.includes('marketplace remove')));
  });

  it('does nothing when the plugin is already fully set up', async () => {
    const { env } = fakeEnv(home, { marketplace: true, plugin: true });
    const plan = await planPlugin(pluginAgent('codex')!, env);
    assert.equal(plan.todo.length, 0);
  });

  it('a failing step stops the run and undoes what the run did', async () => {
    const { env, state } = fakeEnv(home, { failOn: 'plugin install' });
    const r = await applyPlugin(await planPlugin(pluginAgent('claude_code')!, env), env);
    assert.equal(r.failed?.message, 'boom');
    assert.equal(r.record, undefined);
    assert.equal(state.marketplace, false, 'the marketplace this run added is removed again');
  });

  it('Cursor: clones, and Undo removes only that folder', async () => {
    const { env } = fakeEnv(home);
    const dir = path.join(home, '.cursor', 'plugins', 'local', 'sandscale');
    const r = await applyPlugin(await planPlugin(pluginAgent('cursor')!, env), env);
    assert.ok((await fs.stat(dir)).isDirectory());
    const u = await undoPlugin(r.record!, env);
    assert.deepEqual(u.failed, []);
    await assert.rejects(fs.stat(dir));
    assert.ok((await fs.stat(path.join(home, '.cursor', 'plugins', 'local'))).isDirectory(), 'its parent folders stay');
  });

  it('Cursor: leaves a folder that is no longer the plugin', async () => {
    const { env } = fakeEnv(home);
    const r = await applyPlugin(await planPlugin(pluginAgent('cursor')!, env), env);
    const dir = path.join(home, '.cursor', 'plugins', 'local', 'sandscale');
    await fs.rm(path.join(dir, '.cursor-plugin'), { recursive: true });
    await fs.writeFile(path.join(dir, 'mine.txt'), 'mine');
    const u = await undoPlugin(r.record!, env);
    assert.equal(u.failed.length, 1);
    assert.ok((await fs.stat(path.join(dir, 'mine.txt'))).isFile());
  });

  it('refuses to remove any other folder', async () => {
    const { env } = fakeEnv(home);
    const u = await undoPlugin({ kind: 'plugin', at: '', label: '', agent: 'cursor', done: [{ title: 'x', undo: { file: 'sandscale:rmdir', args: [path.join(home, 'Documents')] } }] }, env);
    assert.equal(u.failed.length, 1);
  });

  it('every command is fixed text: no shell, no value from the machine or a setting', () => {
    for (const a of PLUGIN_AGENTS) for (const s of a.steps(home)) for (const c of [s.run, s.undo]) for (const arg of c.args) assert.match(arg, /^[A-Za-z0-9_@./:=~+-]+$/);
  });
});

describe('the set-up flow', () => {
  let home: string;
  const state = new Map<string, unknown>();
  const memento = { get: <T>(k: string) => state.get(k) as T, update: async (k: string, v: unknown) => void state.set(k, v), keys: () => [...state.keys()] } as unknown as vscode.Memento;
  const w = vscode.window as unknown as Record<string, unknown>;
  let asked: { msg: string; detail?: string }[];
  let answer: string | undefined;
  let copied: string | undefined;
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ss-plug-')));
    state.clear();
    asked = [];
    answer = undefined;
    copied = undefined;
    w.showInformationMessage = async (msg: string, ...rest: unknown[]) => {
      if (typeof rest[0] === 'object' && (rest[0] as { modal?: boolean }).modal) {
        asked.push({ msg, detail: (rest[0] as { detail?: string }).detail });
        return answer;
      }
      return undefined;
    };
    w.showWarningMessage = async (msg: string, ...rest: unknown[]) => {
      asked.push({ msg, detail: (rest[0] as { detail?: string })?.detail });
      return typeof rest[0] === 'object' ? answer : undefined;
    };
    (vscode.env as unknown as Record<string, unknown>).clipboard = { writeText: async (t: string) => void (copied = t) };
  });
  afterEach(async () => fs.rm(home, { recursive: true, force: true }));
  const deps = (env: PluginEnv) => ({ state: memento, mcpUrl: () => 'https://mcp.sandscale.dev/mcp', home, plugins: () => env, targets: () => parseTargets('{"version":1,"source_digest":"fixture","targets":[]}') });

  it('shows the commands, runs nothing on Cancel', async () => {
    const { env, ran } = fakeEnv(home);
    const r = await setUpPlugin(deps(env), pluginAgent('claude_code')!);
    assert.equal(r, undefined);
    assert.match(asked[0].detail!, /claude plugin marketplace add sandscale\/plugins/);
    assert.match(asked[0].detail!, /No token is written/);
    assert.ok(!ran.some((l) => / (add|install) /.test(l)), 'only the read-only checks ran');
  });

  it('runs on yes, and Undo runs the reverse commands', async () => {
    const { env, ran, state: s } = fakeEnv(home);
    answer = 'Run Commands';
    const r = await setUpPlugin(deps(env), pluginAgent('codex')!);
    assert.equal(r?.done.length, 2);
    assert.equal(s.plugin, true);
    answer = 'Undo';
    await undoLast(deps(env));
    assert.equal(s.plugin, false);
    assert.equal(s.marketplace, false);
    assert.ok(ran.includes('codex plugin remove sandscale@sandscale'));
  });

  it('without the agent installed, runs nothing and offers the commands to copy', async () => {
    const { env, ran } = fakeEnv(home, { has: [] });
    answer = 'Copy Commands';
    const r = await setUpPlugin(deps(env), pluginAgent('gemini_cli')!);
    assert.equal(r, undefined);
    assert.equal(ran.length, 0);
    assert.match(copied!, /^gemini extensions install https:\/\/github.com\/sandscale\/gemini-cli-sandscale/);
  });

  it('the agent picker offers the four plugin agents and runs only the ones picked', async () => {
    const { env, ran } = fakeEnv(home);
    w.showQuickPick = async (items: { plugin?: { id: string } }[]) => items.filter((i) => i.plugin?.id === 'gemini_cli');
    answer = 'Run Commands';
    await connectOtherAgents(deps(env), new PreviewDocuments());
    assert.ok(ran.some((l) => l.startsWith('gemini extensions install')));
    assert.ok(!ran.some((l) => l.startsWith('claude') || l.startsWith('codex') || l.startsWith('git')));
  });
});
