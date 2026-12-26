// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What the Sandscale view lets the person do, beyond the first read-and-stop actions: create with
// every option the server offers, edit and save files, snapshots, templates, preview links,
// processes, workspaces, workstations, build hosts and Vault names. Every call goes through the
// SDK as the signed-in person; the server decides it. Destructive actions ask first, and a refusal
// (approval, re-verification, a limit) is shown as the server worded it.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ApprovalPendingError, SandscaleError, type Sandbox, type Sandscale, type VaultEnvRef } from '@sandscale/sdk';
import { readSettings, type App } from './app';
import { browsersFor, DesktopCancelled, desktopPageUrl, editorPageServed, openWithFreshTickets, requestDesktopTicket, type DesktopBrowser, type DesktopBrowserSetting, type EditorInfo } from './desktop';
import { confirm, guarded, nodeName, region } from './commands';
import { fileUri, validName } from './fs';
import { runSteps, stepInput, stepPick, type Step } from './steps';
import { hoursText } from './status';
import { describe, FROM, marked, startBox, valuesOf } from './defaults/apply';
import type { ProjectDefaults } from './defaults/read';
import type { ProjectSettings } from './defaults/ui';
import { bytes, errorLine, type Node } from './model';
import { denied, MAX_FILE_BYTES, templateFor } from './project';
import { Runner } from './run';
import { listVaultNames, vaultMounts, vaultNames } from './tree';
import { checkOrigin, safeLink } from './urls';
import {
  boxOptions,
  cpuChoices,
  diskChoices,
  memChoices,
  minutesToSeconds,
  networkChoices,
  nextVersion,
  parseEnvLine,
  runFinished,
  secretWarning,
  templateChoices,
  ttlChoices,
  validTemplateName,
  vaultRef,
  type BoxAnswers,
  type Choice,
  type LaunchOptions,
  type WorkstationLaunchOptions,
} from './wizard';

type Fn = (...args: never[]) => Promise<unknown>;

const LAST_BOX = 'sandscale.lastBox';
interface LastBox {
  template: string;
  cpu: number;
  memMb: number;
}

/** A quick pick over server choices; an unavailable one explains itself and asks again. */
async function pickChoice<T>(title: string, choices: Choice<T>[], placeHolder?: string): Promise<Choice<T> | undefined> {
  if (!choices.length) return undefined;
  for (;;) {
    const pick = await vscode.window.showQuickPick(
      choices.map((c) => ({ label: c.label, ...(c.description ? { description: c.description } : {}), choice: c })),
      { title, ...(placeHolder ? { placeHolder } : {}), matchOnDescription: true },
    );
    if (!pick) return undefined;
    if (pick.choice.available) return pick.choice;
    void vscode.window.showWarningMessage(`${pick.label}: ${pick.choice.reason || 'not available now'}`);
  }
}

function sink(app: App): { line(text: string): void } {
  return { line: (t) => app.log(t.replace(/\x1b\[[0-9;]*m/g, '')) };
}

async function chooseFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
  if (!folders.length) throw new Error('Open a folder on this machine first.');
  if (folders.length === 1) return folders[0];
  const pick = await vscode.window.showQuickPick(
    folders.map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })),
    { title: 'Which folder?' },
  );
  return pick?.folder;
}

function requireTrusted(): void {
  if (!vscode.workspace.isTrusted) throw new Error('Sending a folder to Sandscale is off in an untrusted folder.');
}

/** The box and directory a file-tree node stands for. */
function dirOfNode(node: Node): { box: Sandbox; path: string } | undefined {
  if (node.kind === 'group' && node.group === 'files') return { box: node.box, path: '/workspace' };
  if (node.kind === 'file' && node.entry.isDir) return { box: node.box, path: node.entry.path };
  return undefined;
}

function childUri(box: Sandbox, dir: string, name: string): vscode.Uri {
  return fileUri(box.id, `${dir.replace(/\/$/, '')}/${name}`, box.region);
}

export async function pollUntil<T>(fn: () => Promise<T>, done: (v: T) => boolean, opts: { intervalMs?: number; timeoutMs?: number; token?: vscode.CancellationToken } = {}): Promise<T> {
  const interval = opts.intervalMs ?? 2000;
  const end = Date.now() + (opts.timeoutMs ?? 120_000);
  for (;;) {
    const v = await fn();
    if (done(v) || Date.now() > end || opts.token?.isCancellationRequested) return v;
    await new Promise((r) => setTimeout(r, interval));
  }
}

export function registerActions(app: App, runner: Runner, project?: ProjectSettings): vscode.Disposable[] {
  const reg = (id: string, fn: Fn) => vscode.commands.registerCommand(id, guarded(app, fn));
  const done = (text: string) => {
    void vscode.window.setStatusBarMessage(`Sandscale: ${text}`, 4000);
    app.refreshAll();
  };
  const progress = <T>(title: string, task: (token: vscode.CancellationToken) => Promise<T>) =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (_p, token) => task(token));

  /** Picks one Vault secret by name (never its value) and the field and variable it becomes. */
  async function askVault(client: Sandscale): Promise<VaultEnvRef | undefined> {
    const names = vaultMounts((await client.api.vault.mountsList({})) as Record<string, unknown>);
    if (!names.length) throw new Error('No Vault mounts you can read.');
    const mount = names.length === 1 ? names[0] : await vscode.window.showQuickPick(names, { title: 'Vault mount' });
    if (!mount) return undefined;
    let dir = '';
    for (;;) {
      const list = vaultNames(await listVaultNames(client, mount, dir));
      if (!list.length) throw new Error('No secret names here.');
      const pick = await vscode.window.showQuickPick(list, { title: `Vault ${mount}/${dir}`, placeHolder: 'Choose a secret (names only)' });
      if (!pick) return undefined;
      if (pick.endsWith('/')) {
        dir = dir ? `${dir}/${pick.slice(0, -1)}` : pick.slice(0, -1);
        continue;
      }
      const secretPath = `${mount}/${dir ? `${dir}/` : ''}${pick}`;
      const field = await vscode.window.showInputBox({ title: `Field of ${secretPath}`, prompt: 'Which field of the secret the variable gets', value: 'value' });
      if (!field) return undefined;
      const name = await vscode.window.showInputBox({
        title: 'Variable name in the sandbox',
        value: pick.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase(),
        validateInput: (v) => {
          const r = vaultRef(v, secretPath, field);
          return typeof r === 'string' ? r : undefined;
        },
      });
      if (!name) return undefined;
      const ref = vaultRef(name, secretPath, field);
      if (typeof ref === 'string') throw new Error(ref);
      return ref;
    }
  }

  /**
   * The Advanced path: every option the server offers now, one question a step with Back, a step
   * counter and a check as you type. `quick` asks only for the size (used for a folder). What the
   * project's file says is where each question starts, and holds for what is not asked.
   */
  async function askBox(client: Sandscale, opts: { quick?: boolean; template?: string; lo?: LaunchOptions; defaults?: ProjectDefaults; canSave?: boolean } = {}): Promise<BoxAnswers | undefined> {
    const lo = opts.lo ?? ((await client.api.sandbox.launchOptions({})) as LaunchOptions);
    if (!lo.can_start) throw new Error(lo.refusal?.message || lo.refusal?.code || 'Sandscale cannot start a sandbox now.');
    const last = app.context.globalState.get<LastBox>(LAST_BOX);
    const d = opts.defaults ?? {};
    const a = { ...answersFrom(d, lo), template: opts.template ?? '' };
    const title = 'New sandbox';
    const pick = <T,>(t: string, items: Choice<T>[], active: T | undefined, apply: (v: T) => void, placeholder?: string): Step => async (n, total) => {
      const r = await stepPick({ title: `${title}: ${t}`, step: n, total, items, ...(active !== undefined ? { active } : {}), canBack: n > 1, ...(placeholder ? { placeholder } : {}) });
      if (r === 'back') return 'back';
      if (!r) return 'cancel';
      apply(r.value);
      return 'next';
    };
    const steps: Step[] = [];
    if (!a.template) {
      steps.push(pick('template', marked(templateChoices(lo.templates), d.template, d.template ?? ''), (readSettings().template || d.template) ?? last?.template, (v) => (a.template = v), 'Choose what the sandbox starts from'));
    }
    steps.push(pick('vCPUs', marked(cpuChoices(lo.size), d.size?.vcpus, `${d.size?.vcpus} vCPU`), d.size?.vcpus ?? last?.cpu ?? lo.size.default_cpu, (v) => (a.cpu = v), lo.size.note ?? 'How many vCPUs it has'));
    steps.push(pick('memory', marked(memChoices(lo.size), d.size?.memoryMb, `${d.size?.memoryMb} MB`), d.size?.memoryMb ?? last?.memMb ?? lo.size.default_mem_mb, (v) => (a.memMb = v), lo.size.plan_name ? `Your plan: ${lo.size.plan_name}` : 'How much memory it has'));
    if (!opts.quick) {
      const disk = d.size?.diskGb && d.size.diskGb * 1024;
      const disks = marked(diskChoices(lo.size), disk || undefined, `${d.size?.diskGb} GB`);
      if (disks.length) steps.push(pick('disk', disks, disk || lo.size.included_disk_mb, (v) => (a.diskMb = v), lo.size.disk_note ?? 'The disk of /workspace'));
      const nets = marked(networkChoices(lo.network), d.network, `${d.network}`);
      if (nets.length) steps.push(pick('network', nets, d.network ?? lo.network.default, (v) => (a.network = v), 'The default is the safest'));
      const ttls = marked(ttlChoices(lo.ttl), a.timeoutSeconds || undefined, `${d.idleMinutes} minutes`);
      const life = a.timeoutSeconds || undefined;
      if (ttls.length) {
        steps.push(async (n, total) => {
          const r = await stepPick({ title: `${title}: how long it lives`, step: n, total, items: [...ttls, { label: 'Another number of minutes...', value: -1, available: true }], ...(life ? { active: life } : {}), canBack: true });
          if (r === 'back') return 'back';
          if (!r) return 'cancel';
          if (r.value !== -1) {
            a.timeoutSeconds = r.value;
            return 'next';
          }
          const t = await stepInput({
            title: `${title}: lifetime in minutes`,
            step: n,
            total,
            canBack: true,
            validate: (v) => (typeof minutesToSeconds(v, lo.ttl.max_seconds) === 'string' ? (minutesToSeconds(v, lo.ttl.max_seconds) as string) : undefined),
          });
          if (t === 'back') return 'back';
          if (!t) return 'cancel';
          a.timeoutSeconds = minutesToSeconds(t.value, lo.ttl.max_seconds) as number;
          return 'next';
        });
      }
      steps.push(async (n, total) => {
        const r = await stepInput({
          title: `${title}: name (optional)`,
          step: n,
          total,
          prompt: 'A name makes it easy to find. Leave empty to skip.',
          canBack: true,
          ...(a.name ? { value: a.name } : {}),
          validate: (v) => (v.length > (lo.name.max_length ?? 128) ? `At most ${lo.name.max_length} characters` : undefined),
        });
        if (r === 'back') return 'back';
        if (!r) return 'cancel';
        if (r.value) a.name = r.value;
        else delete a.name;
        return 'next';
      });
      steps.push(async (n, total) => {
        for (;;) {
          const summary = [a.template, a.cpu ? `${a.cpu} vCPU` : '', a.memMb ? `${a.memMb >= 1024 ? a.memMb / 1024 : a.memMb} ${a.memMb >= 1024 ? 'GB' : 'MB'}` : '', a.network && a.network !== 'none' ? `network ${a.network}` : ''].filter(Boolean).join(' · ');
          const more = (n2: number, theirs: number) => `${n2} set${theirs ? `, ${theirs} ${FROM}` : ''}`;
          const r = await stepPick<'go' | 'env' | 'vault' | 'save'>({
            title: `${title}: review`,
            step: n,
            total,
            canBack: true,
            placeholder: 'Create it now, or add environment variables or a Vault secret first',
            items: [
              { label: '$(check) Create the sandbox', description: summary, value: 'go', available: true },
              { label: '$(add) Add an environment variable', description: more(Object.keys(a.env).length, Object.keys(d.env ?? {}).length), value: 'env', available: true },
              { label: '$(key) Give it a Vault secret', description: more(a.vaultEnv.length, d.vault?.length ?? 0), value: 'vault', available: true },
              ...(opts.canSave ? [{ label: `$(${a.saveDefaults ? 'pass-filled' : 'circle-large-outline'}) Also save as project defaults`, description: a.saveDefaults ? 'on: you see the change before it is written' : 'off', value: 'save' as const, available: true }] : []),
            ],
          });
          if (r === 'back') return 'back';
          if (!r) return 'cancel';
          if (r.value === 'go') return 'next';
          if (r.value === 'save') {
            a.saveDefaults = !a.saveDefaults;
          } else if (r.value === 'env') {
            const line = await stepInput({
              title: `${title}: environment variable`,
              prompt: 'NAME=value. Use a Vault secret for anything private.',
              canBack: true,
              validate: (v) => {
                const p = parseEnvLine(v);
                if (typeof p === 'string') return p;
                return secretWarning(p.name);
              },
            });
            if (line && line !== 'back') {
              const p = parseEnvLine(line.value);
              if (typeof p !== 'string') a.env[p.name] = p.value;
            }
          } else {
            const ref = await askVault(client);
            if (ref) a.vaultEnv.push(ref);
          }
        }
      });
    }
    return (await runSteps(steps)) ? a : undefined;
  }

  /** The remembered choices of the last sandbox, used as the starting point of the next one. */
  const remember = (a: BoxAnswers) => void app.context.globalState.update(LAST_BOX, { template: a.template, cpu: a.cpu, memMb: a.memMb } satisfies LastBox);

  /** The project's values as answers; what the file does not say is left to the server. */
  function answersFrom(d: ProjectDefaults, lo: LaunchOptions): BoxAnswers {
    const life = Math.min((d.idleMinutes ?? 0) * 60, lo.ttl?.max_seconds ?? Infinity);
    return { template: templateFor(undefined, readSettings().template || (d.template ?? '')), cpu: d.size?.vcpus ?? 0, memMb: d.size?.memoryMb ?? 0, diskMb: (d.size?.diskGb ?? 0) * 1024, network: d.network ?? '', timeoutSeconds: life, env: { ...d.env }, vaultEnv: [...(d.vault ?? [])] };
  }

  /** A short success message with the one thing to do next. */
  const toast = (text: string, action?: { label: string; run: () => Thenable<unknown> | void }) => {
    app.refreshAll();
    void vscode.window.showInformationMessage(`Sandscale: ${text}`, ...(action ? [action.label] : [])).then((c) => {
      if (c && action && c === action.label) void action.run();
    });
  };

  const sandboxOf = (node: Node): Sandbox | undefined => (node.kind === 'sandbox' || node.kind === 'group' || node.kind === 'file' || node.kind === 'port' || node.kind === 'process' ? node.box : undefined);

  // ------------------------------------------------------------------ the commands
  return [
    reg('sandscale.createSandbox', async () => {
      const client = app.requireClient();
      const [lo, caps] = await Promise.all([client.api.sandbox.launchOptions({}) as Promise<LaunchOptions>, client.capabilities().catch(() => undefined)]);
      if (!lo.can_start) throw new Error(lo.refusal?.message || lo.refusal?.code || 'Sandscale cannot start a sandbox now.');
      const folder = vscode.workspace.isTrusted ? project?.folder() : undefined;
      const d = await project?.forFlow(client, folder, lo);
      if (project && !d) return;
      const { ports: _, ...start } = d ?? {};
      const { template: _t, ...rest } = start;
      const theirs = Object.keys(start).length ? answersFrom(start, lo) : undefined;
      const last = app.context.globalState.get<LastBox>(LAST_BOX);
      const templates = templateChoices(lo.templates);
      const first = last && templates.find((t) => t.value === last.template && t.available);
      const left = caps?.usage?.available && caps.usage.vcpuHoursIncluded !== 'unlimited' ? ` ${hoursText(caps.usage.vcpuHoursRemaining ?? 0)} vCPU-hours left this period.` : '';
      const advanced = { label: '$(settings-gear) Advanced options...', description: 'Size, disk, network, lifetime, name, variables, secrets', value: '__advanced__', available: true } as Choice<string>;
      const items: Choice<string>[] = [
        ...(theirs ? [{ label: `$(repo) ${theirs.template.replace(/^builtin:/, '')}`, description: [FROM, describe(rest)].filter(Boolean).join(', '), value: '__project__', available: true }] : []),
        ...(first ? [{ ...first, label: `$(history) ${first.value.replace(/^builtin:/, '')}`, description: `last used${last?.cpu ? `, ${last.cpu} vCPU` : ''}` }] : []),
        ...templates.filter((t) => !first || t.value !== first.value).map((t) => ({ ...t, label: `$(vm) ${t.value.replace(/^builtin:/, '')}` })),
        advanced,
      ];
      const r = await stepPick({ title: 'New sandbox', placeholder: `Pick what to start from. ${theirs ? 'The first is what this project says.' : 'It uses your last size.'}${left}`, items, ...(theirs ? { active: '__project__' } : first ? { active: first.value } : {}) });
      if (!r || r === 'back') return;
      let answers: BoxAnswers | undefined;
      if (r.value === '__advanced__') answers = await askBox(client, { lo, ...(d ? { defaults: d } : {}), canSave: folder !== undefined });
      else if (r.value === '__project__') answers = theirs;
      else answers = { template: r.value, cpu: last && last.template === r.value ? last.cpu : 0, memMb: last && last.template === r.value ? last.memMb : 0, network: '', timeoutSeconds: 0, env: {}, vaultEnv: [] };
      if (!answers) return;
      remember(answers);
      const box = await progress(`Starting a ${answers.template.replace(/^builtin:/, '')} sandbox`, () => startBox(client, boxOptions(answers)));
      if (folder) project?.started(folder, box.id, valuesOf(boxOptions(answers)));
      toast(`Your sandbox is ${box.status === 'running' ? 'ready' : box.status}.`, { label: 'Open terminal', run: () => vscode.commands.executeCommand('sandscale.openTerminal', { kind: 'sandbox', box }) });
      if (folder && answers.saveDefaults) await project?.saveUsed(folder);
    }),

    reg('sandscale.createSandboxFromFolder', async (arg?: vscode.Uri) => {
      requireTrusted();
      const client = app.requireClient();
      const folder = (arg instanceof vscode.Uri ? vscode.workspace.getWorkspaceFolder(arg) : undefined) ?? (await chooseFolder());
      if (!folder) return;
      const lo = (await client.api.sandbox.launchOptions({})) as LaunchOptions;
      const defaults = await project?.forFlow(client, folder, lo);
      if (project && !defaults) return;
      const guess = templateFor(undefined, readSettings().template || (defaults?.template ?? ''));
      const a = await askBox(client, { quick: true, lo, ...(defaults ? { defaults } : {}), ...(lo.templates.some((t) => t.id === guess && t.startable) ? { template: guess } : {}) });
      if (!a) return;
      const box = await progress(`Sending ${folder.name} to a new sandbox`, () => runner.newFromFolder(folder, boxOptions(a), sink(app)));
      toast(`${folder.name} is in your new sandbox.`, { label: 'Open terminal', run: async () => vscode.commands.executeCommand('sandscale.openTerminal', { kind: 'sandbox', box: await client.sandboxes.get(box.id, box.region ? { region: box.region } : {}) }) });
    }),

    reg('sandscale.syncFolder', async (node?: Node) => {
      requireTrusted();
      const client = app.requireClient();
      const folder = await chooseFolder();
      if (!folder) return;
      let target: { id: string; region?: string } | undefined;
      if (node && node.kind === 'sandbox') target = { id: node.box.id, ...(node.box.region ? { region: node.box.region } : {}) };
      else target = runner.linked(folder);
      if (!target) throw new Error('This folder is not linked to a sandbox yet: use New Sandbox from This Folder, or Sync Folder on a sandbox in the view.');
      const id = target.id;
      const n = await progress(`Sending changes of ${folder.name}`, () => runner.syncTo(folder, target, sink(app)));
      void client;
      done(n ? `sent ${n} changed file${n === 1 ? '' : 's'} to ${id}` : `nothing changed since the last send to ${id}`);
    }),

    reg('sandscale.extend', async (node: Node) => {
      if (node.kind !== 'sandbox') return;
      const text = await vscode.window.showInputBox({
        title: `Change the lifetime of ${nodeName(node)}`,
        prompt: 'Minutes from now until it ends (never past the plan\'s session length; the server says what is left)',
        value: '60',
        validateInput: (v) => (typeof minutesToSeconds(v) === 'string' ? (minutesToSeconds(v) as string) : undefined),
      });
      if (!text) return;
      const life = await app.requireClient().sandboxes.setTimeout(node.box.id, minutesToSeconds(text) as number, region(node.box));
      done(`${nodeName(node)} ends ${life.expiresAt ? life.expiresAt.toISOString().slice(11, 16) + ' UTC' : `in ${text} minutes`}`);
    }),

    reg('sandscale.addToExplorer', async (node: Node) => {
      if (node.kind !== 'sandbox') return;
      const at = vscode.workspace.workspaceFolders?.length ?? 0;
      const ok = vscode.workspace.updateWorkspaceFolders(at, 0, { uri: fileUri(node.box.id, '/workspace', node.box.region), name: `Sandscale: ${nodeName(node)}` });
      if (!ok) throw new Error('This editor did not add the folder.');
    }),

    // Files
    reg('sandscale.newFile', async (node: Node) => {
      const d = dirOfNode(node);
      if (!d) return;
      const name = await vscode.window.showInputBox({ title: `New file in ${d.path}`, validateInput: validName });
      if (!name) return;
      const uri = childUri(d.box, d.path, name);
      try {
        await vscode.workspace.fs.stat(uri);
        throw new Error(`${name} already exists in ${d.path}.`);
      } catch (e) {
        if (!(e instanceof vscode.FileSystemError)) throw e;
      }
      await vscode.workspace.fs.writeFile(uri, new Uint8Array());
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
      app.refreshAll();
    }),
    reg('sandscale.newFolder', async (node: Node) => {
      const d = dirOfNode(node);
      if (!d) return;
      const name = await vscode.window.showInputBox({ title: `New folder in ${d.path}`, validateInput: validName });
      if (!name) return;
      await vscode.workspace.fs.createDirectory(childUri(d.box, d.path, name));
      done(`created ${name}`);
    }),
    reg('sandscale.uploadFile', async (node: Node) => {
      const d = dirOfNode(node);
      if (!d) return;
      const picks = await vscode.window.showOpenDialog({ canSelectMany: true, canSelectFiles: true, canSelectFolders: false, title: `Upload to ${d.path}`, openLabel: 'Upload' });
      if (!picks?.length) return;
      const client = app.requireClient();
      let n = 0;
      for (const uri of picks) {
        const name = path.basename(uri.fsPath);
        const st = await fs.stat(uri.fsPath);
        if (st.size > MAX_FILE_BYTES) throw new Error(`${name} is ${bytes(st.size)}; the most to upload here is ${bytes(MAX_FILE_BYTES)}.`);
        if (denied(name) && !(await confirm(`Upload ${name}?`, 'Upload', 'It looks like a key or environment file. Use a Vault secret for private values.'))) continue;
        await client.sandboxes.writeStream(d.box.id, `${d.path.replace(/\/$/, '')}/${name}`, new Uint8Array(await fs.readFile(uri.fsPath)), region(d.box));
        n++;
      }
      done(`uploaded ${n} file${n === 1 ? '' : 's'} to ${d.path}`);
    }),
    reg('sandscale.renameFile', async (node: Node) => {
      if (node.kind !== 'file') return;
      const name = await vscode.window.showInputBox({ title: `Rename ${node.entry.name}`, value: node.entry.name, validateInput: validName });
      if (!name || name === node.entry.name) return;
      const dir = node.entry.path.slice(0, node.entry.path.lastIndexOf('/')) || '/';
      await vscode.workspace.fs.rename(fileUri(node.box.id, node.entry.path, node.box.region), childUri(node.box, dir, name), { overwrite: false });
      done(`renamed to ${name}`);
    }),
    reg('sandscale.deleteFile', async (node: Node) => {
      if (node.kind !== 'file') return;
      const what = node.entry.isDir ? `the folder ${node.entry.name} and everything in it` : node.entry.name;
      if (!(await confirm(`Delete ${what}?`, 'Delete', `It is removed from the sandbox ${node.box.id} and cannot be brought back.`))) return;
      await vscode.workspace.fs.delete(fileUri(node.box.id, node.entry.path, node.box.region), { recursive: node.entry.isDir });
      done(`deleted ${node.entry.name}`);
    }),

    // Snapshots
    reg('sandscale.restoreSnapshot', async (node: Node) => {
      if (node.kind !== 'snapshot') return;
      const client = app.requireClient();
      const box = await progress(`Starting a sandbox from ${node.snap.label || node.snap.id}`, () => client.sandboxes.create({ snapshotId: node.snap.id, ...region(node.snap), metadata: { started_from: 'vscode' } }));
      done(`sandbox ${box.id} ${box.status} from the snapshot`);
    }),
    reg('sandscale.retrySnapshot', async (node: Node) => {
      if (node.kind !== 'snapshot') return;
      const snap = node.snap;
      const snapshot = await progress('Taking a new snapshot', () => app.requireClient().sandboxes.snapshot(snap.instanceId, { ...(snap.label ? { label: snap.label } : {}), ...region(snap) }));
      toast(`A new snapshot (${snapshot.status}) was started. Delete the old one when you no longer need it.`);
    }),
    reg('sandscale.deleteSnapshot', async (node: Node) => {
      if (node.kind !== 'snapshot') return;
      if (!(await confirm(`Delete the snapshot ${node.snap.label || node.snap.id}?`, 'Delete', 'Sandboxes and templates made from it keep working only if they no longer need it; it cannot be brought back.'))) return;
      await app.requireClient().snapshots.delete(node.snap.id, region(node.snap));
      done('snapshot deleted');
    }),

    // Templates
    reg('sandscale.createTemplate', async (node?: Node) => {
      const client = app.requireClient();
      const mode =
        node && node.kind === 'snapshot'
          ? 'snapshot'
          : node && node.kind === 'sandbox'
            ? 'box'
            : (
                await vscode.window.showQuickPick(
                  [
                    { label: 'From a Dockerfile', id: 'docker', description: 'Build an image from the text of a Dockerfile' },
                    { label: 'From a running sandbox', id: 'box', description: 'Snapshot it and make the snapshot a template' },
                    { label: 'From a snapshot', id: 'snapshot', description: 'Use a snapshot you already have' },
                  ],
                  { title: 'New template' },
                )
              )?.id;
      if (!mode) return;
      const name = await vscode.window.showInputBox({ title: 'Template name', validateInput: validTemplateName });
      if (!name) return;
      const version = nextVersion();
      if (mode === 'docker') {
        const dockerfile = await askDockerfile();
        if (!dockerfile) return;
        const r = await progress(`Building the template ${name}`, () => client.templates.build({ name, version, dockerfile }));
        done(`template ${r.template.name} ${r.build.status}`);
        return;
      }
      let snapshotId: string | undefined;
      let reg2: { region?: string } = {};
      if (mode === 'snapshot') {
        if (node && node.kind === 'snapshot') {
          snapshotId = node.snap.id;
          reg2 = region(node.snap);
        } else {
          const snaps = (await client.snapshots.list({ limit: 100 })).data.filter((s) => s.status === 'ready');
          const pick = await vscode.window.showQuickPick(
            snaps.map((s) => ({ label: s.label || s.id, description: `${s.status} · ${bytes(s.sizeBytes)}`, snap: s })),
            { title: 'Which snapshot' },
          );
          if (!pick) return;
          snapshotId = pick.snap.id;
          reg2 = region(pick.snap);
        }
      } else {
        let box: Sandbox | undefined = node && node.kind === 'sandbox' ? node.box : undefined;
        if (!box) {
          const boxes = (await client.sandboxes.list({ limit: 100 })).data.filter((b) => b.status === 'running');
          const pick = await vscode.window.showQuickPick(
            boxes.map((b) => ({ label: b.name || b.id, description: b.template ?? '', box: b })),
            { title: 'Which running sandbox' },
          );
          box = pick?.box;
        }
        if (!box) return;
        const b = box;
        const snap = await progress(`Taking a snapshot of ${b.name || b.id}`, async (token) => {
          const s = await client.sandboxes.snapshot(b.id, { label: `template ${name}`, ...region(b) });
          return pollUntil(
            async () => (await client.sandboxes.listSnapshots(b.id, region(b))).find((x) => x.id === s.id) ?? s,
            (x) => x.status === 'ready' || x.status === 'failed',
            { token, timeoutMs: 300_000 },
          );
        });
        if (snap.status !== 'ready') throw new Error(`The snapshot is ${snap.status}${snap.failure ? `: ${snap.failure}` : ''}. The template was not made.`);
        snapshotId = snap.id;
        reg2 = region(b);
      }
      const tpl = await client.templates.create({ name, version, snapshotId, ...reg2 });
      done(`template ${tpl.name} ${tpl.status}`);
    }),
    reg('sandscale.templateStatus', async (node: Node) => {
      if (node.kind !== 'template') return;
      const st = await app.requireClient().templates.buildStatus(node.tpl.id, region(node.tpl));
      const parts = [`${node.tpl.name}: ${st.status}${st.status === 'building' ? ` (${st.progressPercent}%)` : ''}`];
      if (st.error) parts.push(st.error);
      if (st.build?.failureMessage) parts.push(st.build.failureMessage);
      void vscode.window.showInformationMessage(`Sandscale: ${parts.join('. ')}`);
    }),
    reg('sandscale.rebuildTemplate', async (node: Node) => {
      if (node.kind !== 'template') return;
      const dockerfile = await askDockerfile();
      if (!dockerfile) return;
      const version = nextVersion(node.tpl.version);
      const r = await progress(`Rebuilding ${node.tpl.name} as ${version}`, () => app.requireClient().templates.build({ name: node.tpl.name, version, dockerfile, ...region(node.tpl) }));
      done(`template ${r.template.name} ${version} ${r.build.status}`);
    }),
    reg('sandscale.deleteTemplate', async (node: Node) => {
      if (node.kind !== 'template') return;
      if (!(await confirm(`Delete the template ${node.tpl.name}?`, 'Delete', 'New sandboxes can no longer start from it. Sandboxes running now are not affected.'))) return;
      await app.requireClient().templates.delete(node.tpl.id, region(node.tpl));
      done('template deleted');
    }),

    // Ports and preview links
    reg('sandscale.closePort', async (node: Node) => {
      if (node.kind !== 'port') return;
      if (!(await confirm(`Close port ${node.exposure.port}?`, 'Close', 'Its preview links stop working.'))) return;
      await app.requireClient().sandboxes.closePort(node.box.id, node.exposure.port, region(node.box));
      done(`port ${node.exposure.port} closed`);
    }),
    reg('sandscale.copyPreviewLink', async (node: Node) => {
      if (node.kind !== 'port' || !node.link) return;
      const link = safeLink(node.link.url);
      if (!link) throw new Error('Sandscale gave a link this editor will not use.');
      await vscode.env.clipboard.writeText(link);
      void vscode.window.setStatusBarMessage('Sandscale: preview link copied', 3000);
    }),

    // Processes
    reg('sandscale.startProcess', async (node: Node) => {
      const box = sandboxOf(node);
      if (!box) return;
      const command = await vscode.window.showInputBox({ title: `Start a background process in ${box.name || box.id}`, prompt: 'A shell line, run in /workspace and kept running', placeHolder: 'npm run dev' });
      if (!command) return;
      const p = await app.requireClient().sandboxes.startProcess(box.id, command, { workdir: '/workspace', ...region(box) });
      app.processStarted?.(box, p.processId);
      done(`process ${p.processId} started`);
    }),
    reg('sandscale.killProcess', async (node: Node) => {
      if (node.kind !== 'process') return;
      if (!(await confirm(`Stop the process ${node.proc.command.slice(0, 40)}?`, 'Stop', 'It receives SIGTERM.'))) return;
      const ok = await app.requireClient().sandboxes.killProcess(node.box.id, node.proc.processId, region(node.box));
      done(ok ? 'process stopped' : 'the process was not running');
    }),
    reg('sandscale.processLogs', async (node: Node) => {
      if (node.kind !== 'process') return;
      const client = app.requireClient();
      const ch = vscode.window.createOutputChannel(`Sandscale: ${node.proc.command.slice(0, 40) || node.proc.processId}`);
      app.context.subscriptions.push(ch);
      ch.show(true);
      await progress(`Following ${node.proc.processId}`, async (token) => {
        let offset: number | undefined;
        for (;;) {
          const logs = await client.sandboxes.processLogs(node.box.id, node.proc.processId, { ...region(node.box), ...(offset === undefined ? { tailBytes: 65536 } : { offset }) });
          if (logs.text) ch.append(logs.text);
          offset = logs.nextOffset;
          if (logs.state !== 'running' || token.isCancellationRequested) {
            if (logs.state !== 'running') ch.appendLine(`\n[process ${logs.state}${logs.exitCode !== undefined ? `, exit ${logs.exitCode}` : ''}]`);
            return;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
      });
    }),

    // Workspaces
    reg('sandscale.createWorkspace', async () => {
      const client = app.requireClient();
      const raw = (await client.api.workspaces.templatesList({})) as { templates?: { id?: string; name?: string; description?: string; active_version_id?: string | null }[] };
      const templates = (raw.templates ?? []).filter((t) => t.id);
      if (!templates.length) throw new Error('No workspace templates are available to you.');
      const pick = await vscode.window.showQuickPick(
        templates.map((t) => ({ label: t.name || t.id || '', description: t.description ?? '', tpl: t })),
        { title: 'New workspace: template' },
      );
      if (!pick) return;
      const tpl = pick.tpl;
      const parameters: Record<string, string> = {};
      if (tpl.id && tpl.active_version_id) {
        const params = ((await client.api.workspaces.templatesVersionsParametersList({ id: tpl.id, vid: tpl.active_version_id })) as { parameters?: { name?: string; display_name?: string; description?: string; default_value?: string; required?: boolean; sensitive?: boolean; type?: string }[] }).parameters ?? [];
        for (const p of params) {
          if (!p.name) continue;
          if (p.sensitive) {
            if (p.required) {
              await app.openConsole('/workspaces/new');
              throw new Error(`The parameter ${p.display_name || p.name} is secret: create this workspace in the console, where it is entered securely.`);
            }
            continue;
          }
          const v = await vscode.window.showInputBox({
            title: `${p.display_name || p.name}${p.required ? '' : ' (optional)'}`,
            prompt: p.description || `Parameter ${p.name} (${p.type ?? 'string'}). The server checks the value.`,
            ...(p.default_value !== undefined ? { value: p.default_value } : {}),
            validateInput: (x) => (p.required && !x ? 'Required' : undefined),
          });
          if (v === undefined) return;
          if (v !== '') parameters[p.name] = v;
        }
      }
      const name = await vscode.window.showInputBox({ title: 'Workspace name', validateInput: (v) => (v.trim() ? undefined : 'A name is needed') });
      if (!name) return;
      const repository = await vscode.window.showInputBox({ title: 'Repository to clone (optional)', prompt: 'owner/name or a URL the template can clone; leave empty for none' });
      if (repository === undefined) return;
      const caps = await client.capabilities();
      let reg2: { region?: string } = {};
      if (caps.regions.length > 1) {
        const r = await vscode.window.showQuickPick(
          caps.regions.map((x) => ({ label: x.id, description: x.status ?? '' })),
          { title: 'Region' },
        );
        if (!r) return;
        reg2 = { region: r.label };
      }
      const created = await progress(`Creating ${name}`, () =>
        client.workspaces.create({ name, templateId: tpl.id ?? '', ...(Object.keys(parameters).length ? { parameters } : {}), ...(repository ? { repository } : {}), ...reg2 }),
      );
      done(`workspace ${created.workspace.name} ${created.workspace.status}`);
    }),
    reg('sandscale.editWorkspace', async (node: Node) => {
      if (node.kind !== 'workspace') return;
      const what = await vscode.window.showQuickPick(
        [
          { label: 'Rename', id: 'name' },
          { label: 'Idle timeout', id: 'idle', description: 'Minutes without use before it stops' },
          { label: 'Lifetime', id: 'ttl', description: 'Hours until it stops' },
        ],
        { title: `Edit ${nodeName(node)}` },
      );
      if (!what) return;
      const client = app.requireClient();
      if (what.id === 'name') {
        const name = await vscode.window.showInputBox({ title: 'New name', value: node.ws.name, validateInput: (v) => (v.trim() ? undefined : 'A name is needed') });
        if (!name) return;
        await client.workspaces.update(node.ws.id, { name, ...region(node.ws) });
      } else {
        const text = await vscode.window.showInputBox({ title: what.id === 'idle' ? 'Idle timeout in minutes' : 'Lifetime in hours', validateInput: (v) => (/^\d+$/.test(v) && Number(v) > 0 ? undefined : 'A whole number') });
        if (!text) return;
        await client.workspaces.update(node.ws.id, what.id === 'idle' ? { idleTimeoutSeconds: Number(text) * 60, ...region(node.ws) } : { ttlSeconds: Number(text) * 3600, ...region(node.ws) });
      }
      done('workspace updated');
    }),
    reg('sandscale.deleteWorkspace', async (node: Node) => {
      if (node.kind !== 'workspace') return;
      if (!(await confirm(`Delete the workspace ${nodeName(node)}?`, 'Delete', 'Its disk and everything on it are removed and cannot be brought back.'))) return;
      await app.requireClient().workspaces.delete(node.ws.id, region(node.ws));
      done('workspace is being deleted');
    }),

    // Workstations
    reg('sandscale.createWorkstation', async () => {
      const client = app.requireClient();
      const lo = (await client.api.sandbox.workstationLaunchOptions({})) as WorkstationLaunchOptions;
      if (!lo.can_create) throw new Error(lo.refusal?.message || lo.refusal?.code || 'No workstation can be created now.');
      const name = await vscode.window.showInputBox({ title: 'Workstation name', prompt: 'Unique in your organization', validateInput: (v) => (v.trim() ? undefined : 'A name is needed') });
      if (!name) return;
      const cpu = await pickChoice('Workstation: vCPUs', cpuChoices(lo.size), lo.size?.note ?? 'vCPUs');
      if (!cpu) return;
      const mem = await pickChoice('Workstation: memory', memChoices(lo.size), 'Memory');
      if (!mem) return;
      const idleText = await vscode.window.showInputBox({
        title: 'Idle minutes before it sleeps',
        value: String(lo.idle?.default_minutes ?? 30),
        validateInput: (v) => {
          if (!/^\d+$/.test(v)) return 'A whole number of minutes';
          const n = Number(v);
          if (lo.idle?.min_minutes !== undefined && n < lo.idle.min_minutes) return `At least ${lo.idle.min_minutes}`;
          if (lo.idle?.max_minutes !== undefined && n > lo.idle.max_minutes) return `At most ${lo.idle.max_minutes}`;
          return undefined;
        },
      });
      if (!idleText) return;
      const r = (await progress(`Creating ${name}`, () => client.api.sandbox.workstationCreate({ name, cpu_count: cpu.value, mem_mb: mem.value, idle_minutes: Number(idleText) }))) as { name?: string; state?: string; workstation?: { name?: string; state?: string } };
      const w = r.workstation ?? r;
      done(`workstation ${w.name ?? name} ${w.state ?? 'created'}`);
    }),
    reg('sandscale.deleteWorkstation', async (node: Node) => {
      if (node.kind !== 'workstation') return;
      if (!(await confirm(`Delete the workstation ${nodeName(node)}?`, 'Delete', 'Its disk and the snapshot it sleeps in are removed and cannot be brought back.'))) return;
      await app.requireClient().api.sandbox.workstationDelete({ id: node.station.id ?? '', confirm: true });
      done('workstation is being deleted');
    }),
    reg('sandscale.openDesktop', async (node: Node) => {
      if (node.kind !== 'workstation') return;
      const client = app.requireClient();
      const id = node.station.id ?? '';
      let station = node.station;
      if (station.state === 'sleeping' || station.state === 'stopped') {
        if (!(await confirm(`Wake ${nodeName(node)} to open its desktop?`, 'Wake', 'It starts on a new machine; its disk is restored.'))) return;
        await client.api.sandbox.workstationWake({ id });
        station = await progress(`Waking ${nodeName(node)}`, async (token) =>
          pollUntil(
            async () => (await client.api.sandbox.workstationGet({ id })) as typeof node.station,
            (s) => s.state === 'running',
            { token, timeoutMs: 180_000, intervalMs: 3000 },
          ),
        );
        if (station.state !== 'running') throw new Error(`${nodeName(node)} is ${station.state ?? 'not running'} yet. Try again in a moment.`);
      }
      const instanceId = station.instance_id;
      if (!instanceId) {
        // No sandbox to ask a ticket for yet: the console's page does the whole thing.
        await app.openConsole(`/workstations/${encodeURIComponent(id)}`);
        return;
      }
      // Ask the server whether the desktop opens and why not, before anything else.
      const avail = await client.api.sandbox.instancesDesktopGet({ id: instanceId });
      if (!avail.available) throw new Error(avail.reason || 'The server does not offer this desktop now.');
      const s = readSettings();
      const desktopUrl = checkOrigin(s.desktopUrl, 'sandscale.desktopUrl');
      const apiUrl = checkOrigin(s.apiUrl, 'sandscale.apiUrl');
      if (!(await editorPageServed(desktopUrl, instanceId))) {
        // This Sandscale does not serve the editor page yet: the console's page does the whole thing.
        app.log(`the desktop host serves no editor page at ${new URL(desktopUrl).origin}; opening the console's page`);
        await app.openConsole(`/workstations/${encodeURIComponent(id)}`);
        return;
      }
      // A single-use ticket for the person's own session, asked for again for every browser tried:
      // control first, watching only when the server says no (once, then kept for the next attempts).
      // Approval, re-verification and person-only answers are shown as the server worded them (see guarded).
      let viewOnly = false;
      const origin = new URL(desktopUrl).origin;
      const mint = async (): Promise<string> => {
        let ticket;
        try {
          ticket = await requestDesktopTicket(client, instanceId, origin, viewOnly, station.region);
        } catch (e) {
          if (viewOnly || !(e instanceof SandscaleError) || e instanceof ApprovalPendingError || e.code === 'elevation_required' || e.code === 'person_required' || e.status === 401 || e.status >= 500) throw e;
          const choice = await vscode.window.showWarningMessage(`Sandscale: ${errorLine(e)}`, 'Watch Only');
          if (choice !== 'Watch Only') throw new DesktopCancelled();
          viewOnly = true;
          ticket = await requestDesktopTicket(client, instanceId, origin, true, station.region);
        }
        return desktopPageUrl(desktopUrl, apiUrl, instanceId, ticket, nodeName(node));
      };
      try {
        const where = await openInEditorBrowser(mint, s.desktopBrowser, async () => app.openConsole(`/workstations/${encodeURIComponent(id)}`), (l) => app.log(l));
        app.log(`desktop of ${id} opened in ${where}`);
      } catch (e) {
        if (!(e instanceof DesktopCancelled)) throw e;
      }
    }),

    // Build hosts
    reg('sandscale.startLease', async () => {
      const client = app.requireClient();
      const pools = await client.buildHosts.listPools();
      if (!pools.data.length) throw new Error('No build host pools are available to you.');
      const pool = await vscode.window.showQuickPick(
        pools.data.map((p) => ({ label: p.name, description: `${p.backend}${p.requiresApproval ? ' · needs approval' : ''}`, pool: p })),
        { title: 'Build host pool' },
      );
      if (!pool) return;
      const sizes = pool.pool.sizes.map((s) => ({ label: `${s.name}${s.name === pool.pool.defaultSize ? ' (default)' : ''}`, description: `${s.cpuCores} vCPU, ${s.memoryGb} GB`, size: s.name }));
      const size = sizes.length ? await vscode.window.showQuickPick(sizes, { title: 'Size' }) : undefined;
      if (sizes.length && !size) return;
      const minutes = await vscode.window.showInputBox({ title: 'How long (minutes)', value: '60', validateInput: (v) => (typeof minutesToSeconds(v) === 'string' ? (minutesToSeconds(v) as string) : undefined) });
      if (!minutes) return;
      const purpose = await vscode.window.showInputBox({ title: 'What for (optional)', prompt: 'Shown on the lease' });
      if (purpose === undefined) return;
      const lease = await progress('Starting a build host lease', () =>
        client.buildHosts.start(pool.pool.id, { ...(size ? { size: size.size } : {}), ttlSeconds: minutesToSeconds(minutes) as number, ...(purpose ? { purpose } : {}), ...region(pool.pool) }),
      );
      done(`lease ${lease.id} ${lease.state}`);
    }),
    reg('sandscale.runOnLease', async (node: Node) => {
      if (node.kind !== 'lease') return;
      const command = await vscode.window.showInputBox({ title: `Run on ${nodeName(node)}`, prompt: 'A command; it runs through a shell in your home folder on the host', placeHolder: 'make -j8' });
      if (!command) return;
      const runId = await startLeaseRun(app.requireClient(), node.lease.id, command, node.lease.region);
      app.refreshAll();
      await showLeaseRun(app, node.lease.id, runId, node.lease.region);
    }),
    reg('sandscale.showLeaseRun', async (node: Node) => {
      if (node.kind !== 'leaserun') return;
      await showLeaseRun(app, node.lease.id, node.run.id, node.lease.region);
    }),

    // Vault (names only)
    reg('sandscale.addSecret', async () => {
      void vscode.window.showInformationMessage('Sandscale: secret values are entered on the secure secret page of the console, never in this editor.');
      await app.openConsole('/vault');
    }),
    reg('sandscale.updateSecret', async (node: Node) => {
      if (node.kind !== 'vault') return;
      await app.openConsole('/vault');
    }),
    reg('sandscale.deleteSecret', async (node: Node) => {
      if (node.kind !== 'vault' || node.folder) return;
      if (!(await confirm(`Delete the secret ${node.mount}/${node.path}?`, 'Delete', 'The latest version is marked deleted; older versions stay in Vault.'))) return;
      await app.requireClient().api.vault.secretDelete({ mount: node.mount, path: node.path, confirm: true });
      done('secret deleted');
    }),
  ];

  async function askDockerfile(): Promise<string | undefined> {
    const active = vscode.window.activeTextEditor?.document;
    let text: string | undefined;
    if (active && /(^|\/)Dockerfile[^/]*$/.test(active.uri.path) && active.uri.scheme === 'file') {
      const use = await vscode.window.showQuickPick(['Use the open Dockerfile', 'Choose another file...'], { title: 'Dockerfile' });
      if (!use) return undefined;
      if (use.startsWith('Use')) text = active.getText();
    }
    if (text === undefined) {
      const picks = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Choose the Dockerfile', openLabel: 'Use' });
      if (!picks?.[0]) return undefined;
      const st = await fs.stat(picks[0].fsPath);
      if (st.size > 256 * 1024) throw new Error('A Dockerfile over 256 KB is not sent from here.');
      text = await fs.readFile(picks[0].fsPath, 'utf8');
    }
    if (/^\s*(COPY|ADD)\s/im.test(text)) void vscode.window.showWarningMessage('Sandscale: this Dockerfile has COPY or ADD. No build context is sent from here, so those lines will fail unless they use URLs.');
    return text;
  }
}

/** What this editor is: its name and version, its commands, and which of them an outside extension claims. */
export async function editorInfo(): Promise<EditorInfo> {
  const commands = new Set(await vscode.commands.getCommands(true));
  const candidates = ['workbench.action.openBrowserEditor', 'workbench.action.browser.open', 'simpleBrowser.api.open', 'simpleBrowser.show'];
  const claimed = new Set<string>();
  let simpleBrowserBuiltIn = false;
  for (const ext of vscode.extensions.all) {
    const pkg = ext.packageJSON as { isBuiltin?: boolean; contributes?: { commands?: { command?: string }[] }; activationEvents?: string[] };
    // Part of the product: shipped under the editor's own folder (what `isBuiltin` says).
    const builtIn = pkg.isBuiltin === true || ext.extensionPath.startsWith(vscode.env.appRoot);
    if (ext.id === 'vscode.simple-browser') simpleBrowserBuiltIn = builtIn;
    if (builtIn) continue;
    for (const id of candidates) {
      if ((pkg.contributes?.commands ?? []).some((c) => c.command === id) || (pkg.activationEvents ?? []).includes(`onCommand:${id}`)) claimed.add(id);
    }
  }
  return { appName: vscode.env.appName, version: vscode.version, commands, simpleBrowserBuiltIn, claimedByExtension: claimed };
}

/**
 * Shows the desktop page in the editor's own browser, the best one the product provides, with a
 * fresh ticket for each browser tried, and says which opened it. `mint` returns the page's URL with a
 * new ticket. If every editor browser refuses, `fallback` opens the console's page in the system
 * browser (no ticket).
 */
export async function openInEditorBrowser(mint: () => Promise<string>, setting: DesktopBrowserSetting, fallback: () => Promise<void>, log: (line: string) => void = () => undefined): Promise<DesktopBrowser> {
  const info = await editorInfo();
  const browsers = browsersFor(info, setting);
  return openWithFreshTickets(
    browsers,
    mint,
    async (b, url) => {
      if (b === 'cursor-browser') await vscode.commands.executeCommand('workbench.action.openBrowserEditor', { url });
      else if (b === 'vscode-browser') await vscode.commands.executeCommand('workbench.action.browser.open', url);
      else {
        // The built-in extension is made to register its commands first, so another extension cannot
        // have taken the command's name before it.
        await vscode.extensions.getExtension('vscode.simple-browser')?.activate();
        await vscode.commands.executeCommand('simpleBrowser.api.open', url);
      }
    },
    fallback,
    log,
  );
}

/** Records and starts a command on a lease's host; the run's id. The server answers 201 with the run itself. */
export async function startLeaseRun(client: Sandscale, leaseId: string, command: string, regionId?: string): Promise<string> {
  const started = (await client.api.workspaces.buildLeasesRunsCreate({ leaseID: leaseId, argv: ['sh', '-lc', command], ...(regionId ? { region: regionId } : {}) } as never)) as Record<string, unknown>;
  const runId = typeof started.id === 'string' ? started.id : '';
  if (!runId) throw new Error('Sandscale recorded the command but named no run.');
  return runId;
}

/**
 * A run's log. The route answers plain text (not JSON), so it is read as a raw response through the
 * SDK's transport, as the person; the host stores it when the run ends.
 */
export async function readRunLog(client: Sandscale, leaseId: string, runId: string, regionId?: string): Promise<string> {
  const response = await client.transport.request<Response>({
    method: 'GET',
    path: `/api/v1/orgs/${encodeURIComponent(client.transport.requireOrg())}/build/leases/${encodeURIComponent(leaseId)}/runs/${encodeURIComponent(runId)}/log`,
    accept: 'text/plain',
    raw: true,
    ...(regionId ? { region: regionId } : {}),
  });
  return await response.text();
}

/** Shows one lease run: its state, then its log once the host stored it (a run's log is kept when it ends). */
export async function showLeaseRun(app: App, leaseId: string, runId: string, regionId?: string): Promise<void> {
  const client = app.requireClient();
  const ch = vscode.window.createOutputChannel(`Sandscale: run ${runId.slice(0, 8)}`);
  app.context.subscriptions.push(ch);
  ch.show(true);
  const opts = regionId ? { region: regionId } : {};
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Run ${runId.slice(0, 8)}`, cancellable: true }, async (_p, token) => {
    let last = '';
    const run = await pollUntil(
      async () => {
        const r = await client.buildHosts.getRun(leaseId, runId, opts);
        if (r.state !== last) {
          last = r.state;
          ch.appendLine(`[${r.state}${r.exitCode !== undefined ? `, exit ${r.exitCode}` : ''}] ${r.command}`);
        }
        return r;
      },
      (r) => runFinished(r.state) || r.exitCode !== undefined,
      { token, timeoutMs: 3_600_000, intervalMs: 3000 },
    );
    if (!runFinished(run.state) && run.exitCode === undefined) {
      ch.appendLine('Still running; open the run again to see more.');
      return;
    }
    try {
      ch.appendLine((await readRunLog(client, leaseId, runId, regionId)) || '(the host stored an empty log)');
    } catch (e) {
      ch.appendLine(`No log yet: ${errorLine(e)}`);
    }
  });
}
