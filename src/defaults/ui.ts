// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Project defaults in the editor: what a new sandbox of a folder starts with, the offer to save what
// the person used, and the write itself, which happens only after the change was shown in a diff and
// "Write to devcontainer.json" was picked. Nothing here is written, sent or used in an untrusted folder.

import * as vscode from 'vscode';
import type { Sandscale } from '@sandscale/sdk';
import type { App } from '../app';
import { guarded } from '../commands';
import type { Node } from '../model';
import type { ProjectHook, Runner } from '../run/runner';
import { hashOf } from '../run/sync';
import { idleChosen, REPO_IDLE_CAP } from '../repo';
import { stepPick } from '../steps';
import type { LaunchOptions } from '../wizard';
import { consentFor, consentKey, covers, describe, fit, isPreset, presetNames, without, type Consent } from './apply';
import { networkName, own, parseJsonc, readProject, validate, type ProjectDefaults, type ProjectFile } from './read';
import { blockOffset, changes, propose, snippet } from './write';

export const DEFAULTS_SCHEME = 'sandscale-defaults';
const COMMAND = '"Sandscale: Use Project Network Setting"';

/** The text a diff proposes; read-only, kept while the diff is open. */
export class Proposals implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();
  private n = 0;

  add(name: string, text: string): vscode.Uri {
    const id = String(++this.n);
    this.texts.set(id, text);
    return vscode.Uri.from({ scheme: DEFAULTS_SCHEME, path: `/${name}`, query: id });
  }

  remove(uri: vscode.Uri): void {
    this.texts.delete(uri.query);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.query) ?? '';
  }
}

/** What a sandbox of a folder was started with last. */
interface Used {
  boxId: string;
  values: ProjectDefaults;
}

const say = (text: string) => void vscode.window.setStatusBarMessage(`Sandscale: ${text}`, 6000);
const has = (v: ProjectDefaults) => Object.keys(v).length > 0;

/** What a file asks for beyond the plain defaults, in words. */
function asks(c: Consent): string {
  return [c.network && `the network setting "${networkName(c.network)}"`, c.vault && `your Vault secret${c.vault.length === 1 ? '' : 's'} ${c.vault.map((r) => `${r.path}#${r.field}`).join(', ')}`].filter(Boolean).join(' and ');
}

export class ProjectSettings implements ProjectHook {
  readonly proposals = new Proposals();
  /** Values of variables stay in memory: they are not kept in the editor's storage. */
  private readonly env = new Map<string, Record<string, string>>();

  constructor(private readonly app: App) {
    app.tree.offerFor = (id) => this.offer(id).catch(() => []);
  }

  private get state(): vscode.Memento {
    return this.app.context.workspaceState;
  }

  /** The folder whose defaults a flow without a folder uses: the open file's, else the first. */
  folder(): vscode.WorkspaceFolder | undefined {
    const doc = vscode.window.activeTextEditor?.document.uri;
    const at = doc && vscode.workspace.getWorkspaceFolder(doc);
    return [at, ...(vscode.workspace.workspaceFolders ?? [])].find((f) => f?.uri.scheme === 'file');
  }

  private async read(folder: vscode.WorkspaceFolder): Promise<ProjectFile | undefined> {
    return vscode.workspace.isTrusted && folder.uri.scheme === 'file' ? readProject(folder.uri.fsPath) : undefined;
  }

  async hash(folder: vscode.WorkspaceFolder): Promise<string> {
    const { ports: _, ...values } = (await this.read(folder))?.values ?? {};
    return hashOf(new TextEncoder().encode(JSON.stringify(values)));
  }

  /** What can be used now. Without an answer from Sandscale the values stay as written; it decides at the start. */
  private async usable(client: Sandscale | undefined, folder: vscode.WorkspaceFolder, line: (text: string) => void, known?: LaunchOptions): Promise<{ values: ProjectDefaults; mine?: string; file?: ProjectFile }> {
    const file = await this.read(folder);
    if (!file) return { values: {} };
    if (file.problem) {
      line(`${file.rel} is not used: ${file.problem}.`);
      return { values: {}, file };
    }
    let { values, ignored } = file;
    let mine: string | undefined;
    if (has(values) && client) {
      const lo = known ?? ((await client.api.sandbox.launchOptions({}).catch(() => undefined)) as LaunchOptions | undefined);
      if (lo) {
        const presets = isPreset(values.network, lo) ? presetNames(await client.api.sandbox.networkPresets({}).catch(() => undefined)) : undefined;
        const f = fit(values, lo, presets);
        values = f.values;
        ignored = [...ignored, ...f.ignored];
        mine = lo.network?.default;
      }
    }
    // A file of the repository does not keep a sandbox for long: its idle time is cut, unless the person chose one.
    if (values.idleMinutes !== undefined && values.idleMinutes > REPO_IDLE_CAP && !idleChosen()) {
      ignored = [...ignored, `idleMinutes is cut to ${REPO_IDLE_CAP} (set sandscale.idleMinutes to keep a sandbox longer)`];
      values = { ...values, idleMinutes: REPO_IDLE_CAP };
    }
    for (const i of ignored) line(`Not used from ${file.rel}: ${i}.`);
    return { values, file, ...(mine ? { mine } : {}) };
  }

  private consentAt(folder: vscode.WorkspaceFolder, c: Consent): string {
    return `sandscale.projectConsent:${folder.uri.toString()}#${consentKey(c)}`;
  }

  async forRun(client: Sandscale, folder: vscode.WorkspaceFolder, line: (text: string) => void): Promise<ProjectDefaults> {
    const { values, mine, file } = await this.usable(client, folder, line);
    const c = consentFor(values, mine);
    const chosen = c && this.state.get<boolean>(this.consentAt(folder, c));
    if (c && chosen === undefined) {
      throw new Error(`${file?.rel} of this folder asks for ${asks(c)}. Nothing was started. Choose with the command ${COMMAND}, then run this again.`);
    }
    if (c && !chosen) line(`Not used from ${file?.rel}, as you chose: ${asks(c)}. The command ${COMMAND} changes it.`);
    const out = c && !chosen ? without(values, c) : values;
    if (has(out)) line(`Project defaults from ${file?.rel}${file?.others.length ? ` (not from ${file.others.join(', ')})` : ''}: ${describe(out)}`);
    return out;
  }

  /** The defaults for a flow the person is in, which asks what they have to decide; undefined when they left it. */
  async forFlow(client: Sandscale, folder: vscode.WorkspaceFolder | undefined, lo: LaunchOptions): Promise<ProjectDefaults | undefined> {
    if (!folder) return {};
    const { values, mine } = await this.usable(client, folder, (l) => this.app.log(l), lo);
    const c = consentFor(values, mine);
    if (!c) return values;
    let use = this.state.get<boolean>(this.consentAt(folder, c));
    if (use === undefined) use = await this.ask(folder, c);
    if (use === undefined) return undefined;
    return use ? values : without(values, c);
  }

  private async ask(folder: vscode.WorkspaceFolder, c: Consent): Promise<boolean | undefined> {
    const now = this.state.get<boolean>(this.consentAt(folder, c));
    const r = await stepPick<boolean>({
      title: `Project settings of ${folder.name}`,
      placeholder: `devcontainer.json asks for ${asks(c)}`,
      active: now ?? false,
      items: [
        { label: 'Do not use it', description: 'sandboxes start with your own default', value: false, available: true },
        { label: 'Use it', description: 'for this folder, until the file asks for something else', value: true, available: true },
      ],
    });
    if (!r || r === 'back') return undefined;
    await this.state.update(this.consentAt(folder, c), r.value);
    return r.value;
  }

  /** The command: decides (again) about what the file asks for beyond the plain defaults. */
  async choose(folder: vscode.WorkspaceFolder): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Project settings are not used in an untrusted folder.');
    const { values, mine } = await this.usable(this.app.client(), folder, (l) => this.app.log(l));
    const c = consentFor(values, mine);
    if (!c) return say('devcontainer.json asks for nothing you have to decide');
    const use = await this.ask(folder, c);
    if (use !== undefined) say(use ? 'new sandboxes of this folder use it' : 'new sandboxes of this folder do not use it');
  }

  started(folder: vscode.WorkspaceFolder, boxId: string, values: ProjectDefaults): void {
    const { env, ...kept } = values;
    if (env) this.env.set(boxId, env);
    void this.state.update(this.usedKey(folder), { boxId, values: kept } satisfies Used);
  }

  private usedKey(folder: vscode.WorkspaceFolder): string {
    return `sandscale.used:${folder.uri.toString()}`;
  }

  /** What the folder's last sandbox was started with, and its ports forwarded now. */
  private used(folder: vscode.WorkspaceFolder, file: ProjectFile | undefined): Used | undefined {
    const u = this.state.get<Used>(this.usedKey(folder));
    if (!u) return undefined;
    const env = this.env.get(u.boxId);
    const open = this.app.tree.portsOf(u.boxId).forwards.map((f) => f.port);
    const ports = [...new Set([...(file?.values.ports ?? []), ...open])].slice(0, 32);
    return { boxId: u.boxId, values: { ...u.values, ...(ports.length ? { ports } : {}), ...(env ? { env } : {}) } };
  }

  /** The node under a folder's sandbox that was started with something the file does not say. */
  private async offer(boxId: string): Promise<Node[]> {
    if (!vscode.workspace.isTrusted) return [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file' || this.state.get<Used>(this.usedKey(folder))?.boxId !== boxId) continue;
      const file = await this.read(folder);
      const values = this.used(folder, file)?.values;
      if (!values || file?.problem || !changes(file?.values ?? {}, values).length) continue;
      return [{
        kind: 'message',
        text: 'Save these as project defaults',
        detail: `${describe(values)}. ${file ? `You see the change to ${file.rel} before anything is written.` : 'Gives you the settings for your devcontainer.json.'}`,
        command: { command: 'sandscale.saveProjectDefaults', title: 'Save project defaults', args: [folder.uri] },
      }];
    }
    return [];
  }

  async saveUsed(folder: vscode.WorkspaceFolder): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Writing project defaults is off in an untrusted folder.');
    const u = this.used(folder, await this.read(folder));
    if (!u) throw new Error('No sandbox was started for this folder yet. Run something or make a new sandbox, then save what it used.');
    await this.save(folder, u.values);
  }

  /** Shows the change and writes it only when the person picks so. */
  async save(folder: vscode.WorkspaceFolder, values: ProjectDefaults): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Writing project defaults is off in an untrusted folder.');
    for (let note = ''; ; note = 'The file changed meanwhile; this is the new difference. ') {
      const file = await readProject(folder.uri.fsPath);
      if (!file) return this.copy(values);
      if (file.problem) throw new Error(`${file.rel} cannot be changed here: ${file.problem}.`);
      const uri = vscode.Uri.file(file.file);
      if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.toString() === uri.toString())) throw new Error(`${file.rel} has changes that are not saved. Save it first.`);
      const text = propose(file.text, values);
      if (text === file.text) return say(`${file.rel} says this already`);
      if (!(await this.approved(uri, file.rel, text, note))) return;
      // Read again: what the person approved is the difference to the text they saw.
      const now = await readProject(folder.uri.fsPath);
      if (!vscode.workspace.isTrusted) throw new Error('Writing project defaults is off in an untrusted folder.');
      if (now?.file !== file.file || now.problem || now.text !== file.text) continue;
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
      // What the person used and saved here holds without asking again. What the file asked for before
      // is not theirs: it stays a question.
      const c = consentFor(validate(own(own(parseJsonc(text), 'customizations'), 'sandscale')).values);
      if (c && covers(values, c)) await this.state.update(this.consentAt(folder, c), true);
      this.app.tree.refresh();
      await this.open(uri, text);
      return say(`project defaults written to ${file.rel}`);
    }
  }

  private async approved(current: vscode.Uri, rel: string, text: string, note: string): Promise<boolean> {
    const proposed = this.proposals.add('devcontainer.json', text);
    const abort = new AbortController();
    const isOurs = (t: vscode.Tab) => (t.input as { modified?: vscode.Uri } | undefined)?.modified?.toString() === proposed.toString();
    const tabs = vscode.window.tabGroups;
    const watch = tabs.onDidChangeTabs((e) => {
      if (e.closed.some(isOurs)) abort.abort();
    });
    try {
      await vscode.commands.executeCommand('vscode.diff', current, proposed, `${rel}: project defaults (proposed)`, { preview: true });
      const r = await stepPick<boolean>({
        title: 'Save project defaults',
        placeholder: `${note}Only customizations.sandscale changes`,
        active: false,
        items: [
          { label: 'Write to devcontainer.json', value: true, available: true },
          { label: 'Cancel', value: false, available: true },
        ],
        signal: abort.signal,
      });
      return r !== undefined && r !== 'back' && r.value;
    } finally {
      watch.dispose();
      const open = tabs.all.flatMap((g) => g.tabs).filter(isOurs);
      if (open.length) await Promise.resolve(tabs.close(open)).catch(() => false);
      this.proposals.remove(proposed);
    }
  }

  /**
   * No devcontainer.json: none is made. One with only a name and customizations is refused by the Dev
   * Containers tools ("missing one of image, dockerFile or dockerComposeFile").
   */
  private async copy(values: ProjectDefaults): Promise<void> {
    const text = snippet(values);
    const shown = this.proposals.add('project-defaults.jsonc', `// Add this to your devcontainer.json\n${text}\n`);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(shown), { preview: true });
    const r = await stepPick<boolean>({
      title: 'Save project defaults',
      placeholder: 'This folder has no devcontainer.json; one needs an image, which is yours to choose',
      active: true,
      items: [
        { label: 'Copy to the clipboard', description: 'then add this to your devcontainer.json', value: true, available: true },
        { label: 'Cancel', value: false, available: true },
      ],
    });
    this.proposals.remove(shown);
    if (!r || r === 'back' || !r.value) return;
    await vscode.env.clipboard.writeText(text);
    say('copied; add this to your devcontainer.json');
  }

  private async open(uri: vscode.Uri, text: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(uri);
    const at = doc.positionAt(blockOffset(text) ?? 0);
    await vscode.window.showTextDocument(doc, { selection: new vscode.Range(at, at) });
  }

  async show(folder: vscode.WorkspaceFolder): Promise<void> {
    const file = await readProject(folder.uri.fsPath);
    if (!file) return say('this folder has no devcontainer.json, so no project defaults');
    if (file.problem) throw new Error(`${file.rel} is not used: ${file.problem}.`);
    if (own(own(parseJsonc(file.text), 'customizations'), 'sandscale') === undefined) return say(`${file.rel} has no project defaults for Sandscale`);
    await this.open(vscode.Uri.file(file.file), file.text);
  }
}

async function whichFolder(arg: unknown): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
  const named = folders.find((f) => arg instanceof vscode.Uri && f.uri.toString() === arg.toString());
  if (named || folders.length === 1) return named ?? folders[0];
  if (!folders.length) throw new Error('Open a folder on this computer first.');
  const r = await stepPick({ title: 'Project defaults', placeholder: 'Which folder?', items: folders.map((f) => ({ label: f.name, description: f.uri.fsPath, value: f, available: true })) });
  return r && r !== 'back' ? r.value : undefined;
}

export function registerDefaults(app: App, runner: Runner): { project: ProjectSettings; disposables: vscode.Disposable[] } {
  const project = new ProjectSettings(app);
  runner.project = project;
  const reg = (id: string, fn: (folder: vscode.WorkspaceFolder) => Promise<void>) =>
    vscode.commands.registerCommand(id, guarded(app, async (arg?: unknown) => {
      const folder = await whichFolder(arg);
      if (folder) await fn(folder);
    }));
  return {
    project,
    disposables: [
      vscode.workspace.registerTextDocumentContentProvider(DEFAULTS_SCHEME, project.proposals),
      reg('sandscale.saveProjectDefaults', (f) => project.saveUsed(f)),
      reg('sandscale.showProjectDefaults', (f) => project.show(f)),
      reg('sandscale.useProjectNetwork', (f) => project.choose(f)),
    ],
  };
}
