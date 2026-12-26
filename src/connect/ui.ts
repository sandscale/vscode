// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The connect commands: "Connect Sandscale to This IDE's Agent", "Connect Other Agents in This
// Folder" and "Undo Connecting Sandscale". Each shows the exact change of every file in the diff
// editor and asks before writing; Cancel writes nothing; Undo puts every file back.

import * as os from 'node:os';
import * as vscode from 'vscode';
import { detectHost, type Host } from './host';
import { applyPlan, ConnectError, isFixture, isVerified, parseTargets, planTargets, undoRecord, type AgentTargets, type PlannedFile, type Target, type UndoRecord } from './targets';

declare const SANDSCALE_AGENT_TARGETS: string;

export const PREVIEW_SCHEME = 'sandscale-connect';
const UNDO_KEY = 'sandscale.connectUndo';
const KEEP_UNDO = 5;
/** Agents a folder can carry whatever the editor (the "other agents" command). */
export const FOLDER_AGENTS = ['agents_md', 'copilot', 'cline', 'roo', 'goose'];

export interface ConnectDeps {
  state: vscode.Memento;
  mcpUrl: () => string;
  home?: string;
  targets?: () => AgentTargets;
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
  for (const p of changing) {
    const left = previews.put(p.before?.toString('utf8') ?? '', `current/${p.display}`);
    const right = previews.put(p.after, `proposed/${p.display}`);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${p.display}: ${p.before === undefined ? 'new file' : 'current'} ↔ with Sandscale`, { preview: false });
  }
  const detail = `${note ? `${note}\n\n` : ''}${changing.map(describe).join('\n')}\n\nThe diff of each file is open. No token is written: the agent asks you to sign in to Sandscale when it first connects. You can undo this.`;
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

function load(deps: ConnectDeps): AgentTargets {
  return (deps.targets ?? bundledTargets)();
}

/** One click: the detected editor's MCP configuration and rules. */
export async function connectThisIde(deps: ConnectDeps, previews: PreviewDocuments, host = currentHost()): Promise<UndoRecord | undefined> {
  const doc = load(deps);
  let target = doc.targets.find((t) => t.id === host.id);
  if (target && !isVerified(target)) {
    void vscode.window.showWarningMessage(`Sandscale cannot connect ${target.name}'s agent yet: its configuration is not checked against ${target.name}'s documentation. Nothing was written. Try Connect Other Agents in This Folder.`);
    return undefined;
  }
  let note = host.id === 'unknown' ? '' : `Recognized ${host.name} by its ${host.by === 'name' ? 'name' : 'URI scheme'}.`;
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

/** AGENTS.md, Copilot instructions, Cline, Roo, Goose: the agents a folder carries. */
export async function connectOtherAgents(deps: ConnectDeps, previews: PreviewDocuments): Promise<UndoRecord | undefined> {
  const doc = load(deps);
  const offered = doc.targets.filter((t) => FOLDER_AGENTS.includes(t.id) || (t.files.every((f) => f.scope === 'project') && !['vscode', 'vscodium', 'cursor', 'windsurf', 'kiro', 'trae', 'antigravity'].includes(t.id)));
  const picks = await vscode.window.showQuickPick(
    offered.map((t) => ({
      label: t.name,
      description: t.files.map((f) => f.path).join(', '),
      detail: isVerified(t) ? undefined : 'Not checked against its documentation yet: cannot be connected.',
      target: t,
    })),
    { title: 'Connect Sandscale to the agents of this folder', canPickMany: true },
  );
  if (!picks?.length) return undefined;
  const chosen = picks.map((p) => p.target);
  const unverified = chosen.filter((t) => !isVerified(t));
  if (unverified.length) {
    void vscode.window.showWarningMessage(`Sandscale cannot connect ${unverified.map((t) => t.name).join(', ')} yet: not checked against the documentation. Nothing was written.`);
    return undefined;
  }
  return run(deps, previews, chosen, `Connect Sandscale to ${chosen.map((t) => t.name).join(', ')}`);
}

/** Puts back every file the last connection wrote. */
export async function undoLast(deps: ConnectDeps): Promise<void> {
  const list = deps.state.get<UndoRecord[]>(UNDO_KEY) ?? [];
  const last = list[list.length - 1];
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
