// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The connect commands: "Connect Sandscale to This IDE's Agent", "Connect Other Agents in This
// Folder" and "Undo Connecting Sandscale". Each shows the exact change of every file in the diff
// editor and asks before writing; Cancel writes nothing; Undo puts every file back.

import * as os from 'node:os';
import * as vscode from 'vscode';
import { detectHost, type Host } from './host';
import { applyPlugin, commandLine, pluginAgentsFrom, planPlugin, realEnv, undoPlugin, type PluginAgent, type PluginEnv, type PluginUndoRecord } from './plugins';
import { applyPlan, ConnectError, isFixture, isVerified, parseTargets, planTargets, undoRecord, type AgentSetup, type AgentTargets, type PlannedFile, type Target, type TargetFile, type UndoRecord } from './targets';

declare const SANDSCALE_AGENT_TARGETS: string;

export const PREVIEW_SCHEME = 'sandscale-connect';
const UNDO_KEY = 'sandscale.connectUndo';
const PLUGIN_UNDO_KEY = 'sandscale.pluginUndo';
const KEEP_UNDO = 5;
/** Agents a folder can carry whatever the editor (the "other agents" command). */
export const FOLDER_AGENTS = ['agents_md', 'copilot', 'cline', 'roo', 'goose'];

export interface ConnectDeps {
  state: vscode.Memento;
  mcpUrl: () => string;
  home?: string;
  targets?: () => AgentTargets;
  /** How the agents' own install commands run (tests pass a fake). */
  plugins?: () => PluginEnv;
  log?: (line: string) => void;
}

let loaded: AgentTargets | undefined;
export function bundledTargets(): AgentTargets {
  loaded ??= parseTargets(SANDSCALE_AGENT_TARGETS);
  return loaded;
}

/** Read-only documents of the diff editor: the file as it is and as it would be. */
export class PreviewDocuments implements vscode.TextDocumentContentProvider {
  private docs = new Map<string, string>();
  private n = 0;
  put(text: string, label: string): vscode.Uri {
    const key = `${++this.n}`;
    this.docs.set(key, text);
    return vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: `/${label}`, query: key });
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.query) ?? '';
  }
  clear(): void {
    this.docs.clear();
  }
}

export function currentHost(): Host {
  return detectHost({ appName: vscode.env.appName, uriScheme: vscode.env.uriScheme, appHost: (vscode.env as { appHost?: string }).appHost });
}

async function pickFolder(): Promise<string | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
  if (folders.length <= 1) return folders[0]?.uri.fsPath;
  const pick = await vscode.window.showQuickPick(
    folders.map((f) => ({ label: f.name, description: f.uri.fsPath, path: f.uri.fsPath })),
    { title: 'Which folder should Sandscale connect?' },
  );
  return pick?.path;
}

function describe(p: PlannedFile): string {
  return `${p.before === undefined ? 'Creates' : 'Changes'} ${p.display}`;
}

/**
 * Shows each changing file's diff, asks once, and writes only on yes. Returns the undo record, or
 * undefined when the person cancelled or nothing changes.
 */
export async function reviewAndWrite(deps: ConnectDeps, previews: PreviewDocuments, plan: PlannedFile[], label: string, note = ''): Promise<UndoRecord | undefined> {
  const changing = plan.filter((p) => p.changed);
  if (!changing.length) {
    void vscode.window.showInformationMessage(`${label}: already done, every file is as Sandscale would write it.`);
    return undefined;
  }
  const bulk = changing.filter((p) => p.kind === 'plugin' || p.kind === 'skill');
  const single = changing.filter((p) => !bulk.includes(p));
  for (const p of single) {
    const left = previews.put(p.before?.toString('utf8') ?? '', `current/${p.display}`);
    const right = previews.put(p.after, `proposed/${p.display}`);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${p.display}: ${p.before === undefined ? 'new file' : 'current'} ↔ with Sandscale`, { preview: false });
  }
  const groups = new Map<string, { n: number; changed: number }>();
  for (const p of bulk) {
    const key = p.kind === 'skill' ? p.display.replace(/\/sandscale-[^/]+\/.*$/, '/ (the sandscale-* folders)') : p.display.replace(/(\/sandscale\/).*$/, '$1');
    const g = groups.get(key) ?? { n: 0, changed: 0 };
    g.n++;
    if (p.before !== undefined) g.changed++;
    groups.set(key, g);
  }
  const bulkLines = [...groups].map(([k, g]) => `${g.changed ? 'Writes' : 'Creates'} ${g.n} files in ${k}${g.changed ? ` (${g.changed} replace files that exist)` : ''}`);
  const lines = single.map(describe).concat(bulkLines);
  const opened = single.length ? 'The diff of each file above is open; the plugin or skill files are listed, not opened one by one.' : 'The files are Sandscale\'s own plugin or skills, listed here rather than opened one by one.';
  const detail = `${note ? `${note}\n\n` : ''}${lines.join('\n')}\n\n${bulk.length ? opened : 'The diff of each file is open.'} No token is written: the agent asks you to sign in to Sandscale when it first connects. You can undo this.`;
  const choice = await vscode.window.showInformationMessage(`${label}?`, { modal: true, detail }, 'Write Files');
  if (choice !== 'Write Files') {
    void vscode.window.showInformationMessage('Nothing was written.');
    return undefined;
  }
  const record = await applyPlan(plan, label);
  const list = (deps.state.get<UndoRecord[]>(UNDO_KEY) ?? []).concat(record).slice(-KEEP_UNDO);
  await deps.state.update(UNDO_KEY, list);
  deps.log?.(`${label}: wrote ${record.files.map((f) => f.display).join(', ')}`);
  void vscode.window.showInformationMessage(`${label}: done (${record.files.length} ${record.files.length === 1 ? 'file' : 'files'}).`, 'Undo').then((c) => {
    if (c === 'Undo') void vscode.commands.executeCommand('sandscale.undoConnect');
  });
  return record;
}

async function run(deps: ConnectDeps, previews: PreviewDocuments, targets: Target[], label: string, note = ''): Promise<UndoRecord | undefined> {
  const needsFolder = targets.some((t) => t.files.some((f) => f.scope === 'project'));
  const folder = needsFolder ? await pickFolder() : undefined;
  if (needsFolder && !folder) {
    void vscode.window.showWarningMessage('Open a folder first: Sandscale writes the agent\'s rules into the folder.');
    return undefined;
  }
  try {
    const plan = await planTargets(targets, { folder, home: deps.home ?? os.homedir() }, deps.mcpUrl());
    return await reviewAndWrite(deps, previews, plan, label, note);
  } catch (e) {
    if (e instanceof ConnectError) {
      void vscode.window.showWarningMessage(`Sandscale: ${e.message}`);
      return undefined;
    }
    throw e;
  }
}


function pluginEnv(deps: ConnectDeps): PluginEnv {
  return deps.plugins ? deps.plugins() : realEnv(deps.home ?? os.homedir());
}

/**
 * Sets up Sandscale's plugin for one agent: shows the commands, asks, runs them, and records what
 * it did for Undo. Where the agent's CLI is not on this machine, offers the commands to copy.
 */
export async function setUpPlugin(deps: ConnectDeps, agent: PluginAgent): Promise<PluginUndoRecord | undefined> {
  const env = pluginEnv(deps);
  const home = env.home;
  const plan = await planPlugin(agent, env);
  const lines = plan.todo.map((s) => `${s.title}\n    ${commandLine(s.run, home)}`);
  if (!plan.todo.length) {
    void vscode.window.showInformationMessage(`Sandscale's plugin is already set up for ${agent.name}. ${agent.after}`);
    return undefined;
  }
  const already = plan.already.length ? `\n\nAlready on this machine, left as it is: ${plan.already.map((s) => s.title).join('; ')}.` : '';
  if (!plan.cliFound) {
    const all = plan.todo.map((s) => commandLine(s.run, home)).join('\n');
    const pick = await vscode.window.showInformationMessage(
      `${agent.name} is not installed on this machine (${agent.cli} was not found).`,
      { modal: true, detail: `Run these where ${agent.name} is installed:\n\n${all}\n\n${agent.after}` },
      'Copy Commands',
    );
    if (pick === 'Copy Commands') {
      await vscode.env.clipboard.writeText(`${all}\n`);
      void vscode.window.showInformationMessage('The commands are copied.');
    }
    return undefined;
  }
  const detail = `Sandscale's plugin brings ${agent.brings}. It updates itself through ${agent.name}.\n\nThese commands run on this machine, in order:\n\n${lines.join('\n')}${already}\n\nNo token is written: ${agent.name} asks you to sign in to Sandscale on first use. You can undo this. Documentation: ${agent.docs}`;
  const choice = await vscode.window.showInformationMessage(`Set up Sandscale for ${agent.name}?`, { modal: true, detail }, 'Run Commands');
  if (choice !== 'Run Commands') {
    void vscode.window.showInformationMessage('Nothing was run.');
    return undefined;
  }
  const result = await applyPlugin(plan, env);
  if (result.failed) {
    deps.log?.(`${agent.name}: ${result.failed.title} failed: ${result.failed.message}`);
    void vscode.window.showWarningMessage(`Sandscale could not set up ${agent.name}: "${result.failed.title}" failed (${result.failed.message}).${result.rolledBack.length ? ' What this run had done was undone.' : ''} Run the commands yourself if you prefer: ${plan.todo.map((s) => commandLine(s.run, home)).join(' ; ')}`);
    return undefined;
  }
  const record = result.record!;
  const list = (deps.state.get<PluginUndoRecord[]>(PLUGIN_UNDO_KEY) ?? []).concat(record).slice(-KEEP_UNDO);
  await deps.state.update(PLUGIN_UNDO_KEY, list);
  deps.log?.(`${record.label}: ${record.done.map((d) => d.title).join('; ')}`);
  void vscode.window.showInformationMessage(`${record.label}: done. ${agent.after}`, 'Undo').then((c) => {
    if (c === 'Undo') void vscode.commands.executeCommand('sandscale.undoConnect');
  });
  return record;
}

function load(deps: ConnectDeps): AgentTargets {
  return (deps.targets ?? bundledTargets)();
}

/** How Sandscale is set up for an agent, by the owner's order: plugin, then skills, then rules. */
export type Method =
  | { kind: 'commands'; plugin: PluginAgent }
  | { kind: 'files'; how: 'plugin bundle' | 'skills' | 'rules'; target: Target; plugin?: PluginAgent }
  | { kind: 'none'; why: string };

function filesTarget(a: AgentSetup, files: TargetFile[]): Target {
  return { id: a.id, name: a.name, verified_against: a.verified_against, files };
}

export function methodFor(doc: AgentTargets, a: AgentSetup): Method {
  if (a.order === 'plugin' && a.plugin?.published) {
    const pa = pluginAgentsFrom(doc).find((x) => x.id === a.id);
    if (pa?.bundle) {
      const b = pa.bundle;
      const files: TargetFile[] = b.files.map((f) => ({ scope: b.scope, path: `${b.root}/${f.path}`, kind: 'plugin', merge: 'replace_file', content: f.content }));
      return { kind: 'files', how: 'plugin bundle', target: filesTarget(a, files), plugin: pa };
    }
    if (pa) return { kind: 'commands', plugin: pa };
  }
  const k = a.skills;
  if (a.order !== 'rules' && k && doc.skills?.length) {
    const files: TargetFile[] = doc.skills.flatMap((f) => f.files.map((x): TargetFile => ({ scope: k.scope, path: `${k.root}/${f.dir}/${x.path}`, kind: 'skill', merge: 'replace_file', content: x.content })));
    return { kind: 'files', how: 'skills', target: filesTarget(a, files.concat(k.mcp)) };
  }
  const t = a.rules_target ? doc.targets.find((x) => x.id === a.rules_target) : undefined;
  if (!t) return { kind: 'none', why: `Sandscale has no setup for ${a.name} yet.` };
  if (!isVerified(t)) return { kind: 'none', why: `Sandscale cannot connect ${a.name} yet: its configuration is not checked against ${a.name}'s documentation. Nothing was written.` };
  return { kind: 'files', how: 'rules', target: t };
}

const HOW: Record<string, string> = { 'plugin bundle': 'plugin', skills: 'skills and MCP configuration', rules: 'MCP configuration and rules' };

/** Sets up one agent by its method. */
export async function setUpAgent(deps: ConnectDeps, previews: PreviewDocuments, doc: AgentTargets, a: AgentSetup, note = ''): Promise<UndoRecord | undefined> {
  const m = methodFor(doc, a);
  if (m.kind === 'none') {
    void vscode.window.showWarningMessage(m.why);
    return undefined;
  }
  if (m.kind === 'commands') {
    await setUpPlugin(deps, m.plugin);
    return undefined;
  }
  let extra = note;
  if (m.plugin) {
    const line = m.plugin.steps(os.homedir()).map((s) => commandLine(s.run, os.homedir())).join(' ; ');
    extra = `${note ? `${note}\n\n` : ''}${m.plugin.name} has no install command in the editor, so Sandscale writes the plugin's files itself, with nothing to download. In a terminal the same plugin installs with: ${line}`;
  }
  return run(deps, previews, [m.target], `Set up Sandscale for ${a.name} (${HOW[m.how]})`, extra);
}

/** One click: the detected editor's setup. */
export async function connectThisIde(deps: ConnectDeps, previews: PreviewDocuments, host = currentHost()): Promise<UndoRecord | undefined> {
  const doc = load(deps);
  const note0 = host.id === 'unknown' ? '' : `Recognized ${host.name} by its ${host.by === 'name' ? 'name' : 'URI scheme'}.`;
  if (doc.agents?.length) {
    let agent = doc.agents.find((a) => a.id === host.id);
    if (!agent) {
      const pick = await vscode.window.showQuickPick(
        doc.agents.map((a) => ({ label: a.name, description: tierLabel(doc, a), agent: a })),
        { title: `Sandscale does not recognize ${host.name}. Which agent should it set up?` },
      );
      if (!pick) return undefined;
      agent = pick.agent;
      return setUpAgent(deps, previews, doc, agent);
    }
    return setUpAgent(deps, previews, doc, agent, note0);
  }
  let target = doc.targets.find((t) => t.id === host.id);
  if (target && !isVerified(target)) {
    void vscode.window.showWarningMessage(`Sandscale cannot connect ${target.name}'s agent yet: its configuration is not checked against ${target.name}'s documentation. Nothing was written. Try Connect Other Agents in This Folder.`);
    return undefined;
  }
  let note = note0;
  if (!target) {
    note = '';
    const pick = await vscode.window.showQuickPick(
      doc.targets.filter(isVerified).map((t) => ({ label: t.name, description: t.files.map((f) => (f.scope === 'user' ? `~/${f.path}` : f.path)).join(', '), target: t })),
      { title: `Sandscale does not recognize ${host.name}. Which agent should it connect?` },
    );
    if (!pick) return undefined;
    target = pick.target;
  }
  return run(deps, previews, [target], `Connect Sandscale to ${target.name}'s agent`, note);
}

function tierLabel(doc: AgentTargets, a: AgentSetup): string {
  const m = methodFor(doc, a);
  if (m.kind === 'none') return 'not available yet';
  if (m.kind === 'commands') return 'Sandscale plugin (install commands)';
  return m.how === 'plugin bundle' ? 'Sandscale plugin (files)' : m.how === 'skills' ? 'Sandscale skills and MCP configuration' : 'MCP configuration and rules';
}

/**
 * The agents of this machine and folder, each by the first method it has: Sandscale's plugin
 * (the agent's own install commands, or the plugin's files for an editor with none), else
 * Sandscale's skills with the MCP configuration, else the MCP configuration and a rules file merged
 * between Sandscale's markers.
 */
export async function connectOtherAgents(deps: ConnectDeps, previews: PreviewDocuments): Promise<UndoRecord | undefined> {
  const doc = load(deps);
  if (!doc.agents?.length) {
    void vscode.window.showWarningMessage('Sandscale has no agent setup table in this version.');
    return undefined;
  }
  const items = doc.agents.map((a) => {
    const m = methodFor(doc, a);
    return { label: a.name, description: tierLabel(doc, a), detail: m.kind === 'none' ? m.why : undefined, agent: a };
  });
  const picks = await vscode.window.showQuickPick(items, { title: 'Set up Sandscale for your agents', canPickMany: true });
  if (!picks?.length) return undefined;
  const blocked = picks.filter((p) => methodFor(doc, p.agent).kind === 'none');
  if (blocked.length) {
    void vscode.window.showWarningMessage(`Sandscale cannot set up ${blocked.map((p) => p.label).join(', ')} yet. Nothing was written for it.`);
  }
  let last: UndoRecord | undefined;
  for (const p of picks) {
    if (blocked.includes(p)) continue;
    last = (await setUpAgent(deps, previews, doc, p.agent)) ?? last;
  }
  return last;
}

/** Puts back every file the last connection wrote. */
export async function undoLast(deps: ConnectDeps): Promise<void> {
  const list = deps.state.get<UndoRecord[]>(UNDO_KEY) ?? [];
  const plugins = deps.state.get<PluginUndoRecord[]>(PLUGIN_UNDO_KEY) ?? [];
  const lastPlugin = plugins[plugins.length - 1];
  const lastFiles = list[list.length - 1];
  if (lastPlugin && (!lastFiles || lastPlugin.at > lastFiles.at)) {
    const detail = `Runs, in this order:\n\n${[...lastPlugin.done].reverse().map((d) => `${d.title}: ${commandLine(d.undo, pluginEnv(deps).home)}`).join('\n')}\n\nOnly what Sandscale added is removed.`;
    const ok = await vscode.window.showWarningMessage(`Undo "${lastPlugin.label}"?`, { modal: true, detail }, 'Undo');
    if (ok !== 'Undo') return;
    const r = await undoPlugin(lastPlugin, pluginEnv(deps));
    await deps.state.update(PLUGIN_UNDO_KEY, plugins.slice(0, -1));
    deps.log?.(`Undo ${lastPlugin.label}: undone ${r.undone.join('; ') || 'none'}; failed ${r.failed.join('; ') || 'none'}`);
    void vscode.window.showInformationMessage(r.failed.length ? `Undo could not finish: ${r.failed.join('; ')}. Run the commands above yourself.` : `Undone: ${lastPlugin.label}.`);
    return;
  }
  const last = lastFiles;
  if (!last) {
    void vscode.window.showInformationMessage('Sandscale has nothing to undo.');
    return;
  }
  const restore = last.files.filter((f) => f.existed).map((f) => f.display);
  const remove = last.files.filter((f) => !f.existed).map((f) => f.display);
  const detail = [restore.length ? `Restores ${restore.join(', ')} as it was.` : '', remove.length ? `Removes ${remove.join(', ')}, which it created.` : ''].filter(Boolean).join('\n');
  const ok = await vscode.window.showWarningMessage(`Undo "${last.label}"?`, { modal: true, detail }, 'Undo');
  if (ok !== 'Undo') return;
  let result = await undoRecord(last);
  if (result.skipped.length) {
    const force = await vscode.window.showWarningMessage(
      `${result.skipped.join(', ')} changed after Sandscale wrote ${result.skipped.length === 1 ? 'it' : 'them'}.`,
      { modal: true, detail: 'Put back the version from before Sandscale anyway? Your later changes to these files would be lost.' },
      'Put Back Anyway',
    );
    if (force !== 'Put Back Anyway') {
      void vscode.window.showInformationMessage(`Undo left ${result.skipped.join(', ')} as ${result.skipped.length === 1 ? 'it is' : 'they are'}; the rest was put back.`);
      await deps.state.update(UNDO_KEY, list.slice(0, -1).concat({ ...last, files: last.files.filter((f) => result.skipped.includes(f.display)) }));
      return;
    }
    const again = await undoRecord({ ...last, files: last.files.filter((f) => result.skipped.includes(f.display)) }, true);
    result = { restored: result.restored.concat(again.restored), removed: result.removed.concat(again.removed), skipped: [] };
  }
  await deps.state.update(UNDO_KEY, list.slice(0, -1));
  deps.log?.(`Undo ${last.label}: restored ${result.restored.join(', ') || 'none'}; removed ${result.removed.join(', ') || 'none'}`);
  const n = result.restored.length + result.removed.length;
  void vscode.window.showInformationMessage(`Undone: ${n === 1 ? 'the file is' : `all ${n} files are`} as before.`);
}

export function registerConnect(context: vscode.ExtensionContext, deps: Omit<ConnectDeps, 'state'>): vscode.Disposable[] {
  const previews = new PreviewDocuments();
  const full: ConnectDeps = { ...deps, state: context.globalState };
  const guard = (fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
    } catch (e) {
      deps.log?.(`connect: ${(e as Error).message}`);
      void vscode.window.showErrorMessage(`Sandscale: ${(e as Error).message}`);
    }
  };
  return [
    vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, previews),
    vscode.commands.registerCommand('sandscale.connectAgent', guard(() => connectThisIde(full, previews))),
    vscode.commands.registerCommand('sandscale.connectOtherAgents', guard(() => connectOtherAgents(full, previews))),
    vscode.commands.registerCommand('sandscale.undoConnect', guard(() => undoLast(full))),
  ];
}

export { isFixture };
