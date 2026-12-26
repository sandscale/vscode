// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import { readFileSync, existsSync } from 'node:fs';
import { applyPlugin, commandLine, pluginAgentsFrom, planPlugin, undoPlugin, type Command, type PluginEnv, type RunResult } from '../src/connect/plugins';
import { connectOtherAgents, connectThisIde, methodFor, PreviewDocuments, setUpPlugin, undoLast } from '../src/connect/ui';
import { detectHost } from '../src/connect/host';
import { parseTargets } from '../src/connect/targets';

// The generator's real table (src/connect/agent-targets.json): the plugin commands, bundles and skills are its.
const doc = parseTargets(readFileSync(path.join(__dirname, '../src/connect/agent-targets.json'), 'utf8'));
const pluginAgent = (id: string) => pluginAgentsFrom(doc).find((a) => a.id === id);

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
    assert.deepEqual(lines('copilot_cli'), ['copilot plugin marketplace add sandscale/plugins', 'copilot plugin install sandscale@sandscale']);
    assert.deepEqual(lines('antigravity'), ['agy plugin install https://github.com/sandscale/antigravity-plugin']);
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
    assert.deepEqual(r.record!.done.map((d) => d.title), ['Install the plugin sandscale@sandscale']);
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
    for (const a of pluginAgentsFrom(doc)) for (const s of a.steps(home)) for (const c of [s.run, s.undo]) for (const arg of c.args) assert.match(arg, /^[A-Za-z0-9_@./:=~+-]+$/);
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
  const deps = (env: PluginEnv) => ({ state: memento, mcpUrl: () => 'https://mcp.sandscale.dev/mcp', home, plugins: () => env, targets: () => doc });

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

  it('the agent picker runs only the agents picked', async () => {
    const { env, ran } = fakeEnv(home);
    w.showQuickPick = async (items: { agent: { id: string } }[]) => items.filter((i) => i.agent.id === 'gemini_cli');
    answer = 'Run Commands';
    await connectOtherAgents(deps(env), new PreviewDocuments());
    assert.ok(ran.some((l) => l.startsWith('gemini extensions install')));
    assert.ok(!ran.some((l) => l.startsWith('claude') || l.startsWith('codex') || l.startsWith('git')));
  });
});

describe('plugin files, skills and rules by tier', () => {
  let home: string;
  let folder: string;
  const state = new Map<string, unknown>();
  const memento = { get: <T>(k: string) => state.get(k) as T, update: async (k: string, v: unknown) => void state.set(k, v), keys: () => [...state.keys()] } as unknown as vscode.Memento;
  const w = vscode.window as unknown as Record<string, unknown>;
  let asked: { msg: string; detail?: string }[];
  const diffs: string[] = [];
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ss-tier-')));
    folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ss-fold-')));
    state.clear();
    asked = [];
    diffs.length = 0;
    (vscode.workspace as Record<string, unknown>).workspaceFolders = [{ name: 'app', uri: { scheme: 'file', fsPath: folder } }];
    (vscode.commands as Record<string, unknown>).executeCommand = async (id: string, _l: unknown, _r: unknown, title: string) => {
      if (id === 'vscode.diff') diffs.push(title);
    };
    w.showInformationMessage = async (msg: string, ...rest: unknown[]) => {
      if (typeof rest[0] === 'object' && (rest[0] as { modal?: boolean }).modal) {
        asked.push({ msg, detail: (rest[0] as { detail?: string }).detail });
        return rest[rest.length - 1] === 'Write Files' ? 'Write Files' : rest[rest.length - 1];
      }
      return undefined;
    };
    w.showWarningMessage = async (msg: string, ...rest: unknown[]) => {
      asked.push({ msg, detail: (rest[0] as { detail?: string })?.detail });
      return typeof rest[0] === 'object' ? 'Undo' : undefined;
    };
  });
  afterEach(async () => {
    for (const d of [home, folder]) await fs.rm(d, { recursive: true, force: true });
  });
  const deps = () => ({ state: memento, mcpUrl: () => 'https://mcp.sandscale.dev/mcp', home, targets: () => doc });

  it('the order is the owner\'s: plugin, then skills, then rules', () => {
    const kind = (id: string) => {
      const m = methodFor(doc, doc.agents!.find((a) => a.id === id)!);
      return m.kind === 'files' ? m.how : m.kind;
    };
    assert.equal(kind('claude_code'), 'commands');
    assert.equal(kind('copilot_cli'), 'commands');
    assert.equal(kind('cursor'), 'plugin bundle');
    assert.equal(kind('windsurf'), 'skills');
    assert.equal(kind('kiro'), 'skills');
    assert.equal(kind('cline'), 'skills');
    assert.equal(kind('antigravity'), 'plugin bundle', 'no agy needed: the IDE gets the plugin folder');
    assert.equal(kind('goose'), 'rules');
  });

  it('Cursor: writes the plugin folder itself, lists its files, and Undo removes them', async () => {
    const r = await connectThisIde(deps(), new PreviewDocuments(), detectHost({ appName: 'Cursor', uriScheme: 'cursor' }));
    assert.ok(r && r.files.length > 20);
    const dir = path.join(home, '.cursor', 'plugins', 'local', 'sandscale');
    assert.ok(existsSync(path.join(dir, '.cursor-plugin', 'plugin.json')));
    assert.ok(existsSync(path.join(dir, 'mcp.json')));
    assert.deepEqual(diffs, [], 'plugin files are listed, not opened one by one');
    assert.match(asked[0].detail!, /Creates \d+ files in ~\/\.cursor\/plugins\/local\/sandscale\//);
    assert.match(asked[0].detail!, /git clone --depth 1 https:\/\/github.com\/sandscale\/cursor-plugin/);
    await undoLast(deps());
    assert.equal(existsSync(path.join(home, '.cursor')), false, 'everything it made is gone');
  });

  it('Windsurf: only our sandscale-* skill folders plus the MCP file, nothing of the person\'s', async () => {
    await fs.mkdir(path.join(folder, '.devin', 'skills', 'my-own'), { recursive: true });
    await fs.writeFile(path.join(folder, '.devin', 'skills', 'my-own', 'SKILL.md'), 'mine');
    w.showQuickPick = async (items: { agent: { id: string } }[]) => items.filter((i) => i.agent.id === 'windsurf');
    const r = await connectOtherAgents(deps(), new PreviewDocuments());
    assert.ok(r);
    const skills = (await fs.readdir(path.join(folder, '.devin', 'skills'))).sort();
    assert.ok(skills.includes('my-own') && skills.filter((s) => s.startsWith('sandscale-')).length >= 20);
    assert.equal(await fs.readFile(path.join(folder, '.devin', 'skills', 'my-own', 'SKILL.md'), 'utf8'), 'mine');
    assert.ok(existsSync(path.join(home, '.config', 'devin', 'mcp_config.json')));
    assert.ok(!existsSync(path.join(folder, '.devin', 'rules')), 'no rules file in the skills tier');
    await undoLast(deps());
    assert.deepEqual(await fs.readdir(path.join(folder, '.devin', 'skills')), ['my-own']);
    assert.equal(existsSync(path.join(home, '.config')), false);
  });

  it('a rules agent still merges between its markers', async () => {
    await fs.writeFile(path.join(folder, '.goosehints'), 'my hints\n');
    w.showQuickPick = async (items: { agent: { id: string } }[]) => items.filter((i) => i.agent.id === 'goose');
    await connectOtherAgents(deps(), new PreviewDocuments());
    const text = await fs.readFile(path.join(folder, '.goosehints'), 'utf8');
    assert.ok(text.startsWith('my hints\n') && text.includes('<!-- sandscale:begin -->'));
    await undoLast(deps());
    assert.equal(await fs.readFile(path.join(folder, '.goosehints'), 'utf8'), 'my hints\n');
  });
});
