// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What a repository may ask of the person, and what waits for a yes. A folder brings its own files
// (.vscode/settings.json, tasks.json, .yarnrc.yml) and a hostile one can ask for much: a test command
// that runs with their Vault secrets, many boxes, a box that lives a day, a token file sent to a box.
// So each such value is shown once, and used only after the person allowed that exact value
// (remembered per folder and value). Their own settings (user scope) need no question.

import * as vscode from 'vscode';
import type { VaultEnvRef } from '@sandscale/sdk';
import type { TokenFile } from './project';
import { hashOf, printable } from './run/sync';
import { stepPick } from './steps';

/** Settings a folder can set for itself that change what runs or what it costs. */
export const REPO_SETTINGS = ['idleMinutes', 'tests.command', 'tests.shards'] as const;
/** What a folder asks for as idle time is cut to this, unless the person's own setting is higher. */
export const REPO_IDLE_CAP = 120;

let store: vscode.Memento | undefined;
/** Where the decisions are kept (the workspace state); set when the extension starts. */
export function useApprovalStore(memento: vscode.Memento | undefined): void {
  store = memento;
}

const digest = (v: unknown) => hashOf(new TextEncoder().encode(JSON.stringify(v ?? null)));
const here = () => vscode.workspace.workspaceFolders?.[0]?.uri.toString() ?? '';
const settingKey = (name: string, value: unknown) => `sandscale.repoSetting:${here()}#${name}#${digest(value)}`;
/** Asked and closed without an answer: not asked again until the editor restarts. */
const dismissed = new Set<string>();

/** A setting's value from the person (user scope) and from the folder (workspace or folder scope). */
export function split(name: string): { user: unknown; repo: unknown } {
  const s = vscode.workspace.getConfiguration('sandscale').inspect?.(name) as { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown } | undefined;
  return { user: s?.globalValue, repo: s?.workspaceFolderValue ?? s?.workspaceValue };
}

/** Whether the person allowed this folder's value: true, false, or undefined when never asked. */
export function approval(name: string, value: unknown): boolean | undefined {
  return store?.get<boolean>(settingKey(name, value));
}

/** The folder's value when the person allowed it, else the person's own, else `fallback`. */
export function repoAware<T>(name: string, fallback: T): T {
  const { user, repo } = split(name);
  const c = vscode.workspace.getConfiguration('sandscale');
  if (repo === undefined) return c.get<T>(name, fallback);
  return (approval(name, repo) === true ? repo : (user ?? fallback)) as T;
}

const idleOf = (v: unknown): number => Math.min(1440, Math.max(5, Math.round(Number(v)) || 30));

/** sandscale.idleMinutes: a folder's value counts only once allowed, and at most REPO_IDLE_CAP unless the person's own is higher. */
export function idleMinutes(): number {
  const { user, repo } = split('idleMinutes');
  if (repo !== undefined && approval('idleMinutes', repo) === true) return Math.min(idleOf(repo), Math.max(REPO_IDLE_CAP, user === undefined ? 0 : idleOf(user)));
  // Without the folder's value: the person's own, else the default (a plain get would show the folder's).
  if (repo !== undefined) return idleOf(user ?? 30);
  return idleOf(vscode.workspace.getConfiguration('sandscale').get<number>('idleMinutes', 30));
}

/** Whether idle time was chosen (by the person, or by the folder and allowed), so a project file's value gives way. */
export function idleChosen(): boolean {
  const { user, repo } = split('idleMinutes');
  return user !== undefined || (repo !== undefined && approval('idleMinutes', repo) === true);
}

/** A project file's idle time as it may be used: cut to REPO_IDLE_CAP. */
export const capIdle = (minutes: number): number => Math.min(minutes, REPO_IDLE_CAP);

export interface Asked {
  name: string;
  value: unknown;
  /** True, false or undefined (never asked). */
  now: boolean | undefined;
}

/** The folder's settings that differ from the person's own, with what was decided. */
export function asked(): Asked[] {
  const out: Asked[] = [];
  for (const name of REPO_SETTINGS) {
    const { user, repo } = split(name);
    if (repo !== undefined && JSON.stringify(repo) !== JSON.stringify(user)) out.push({ name, value: repo, now: approval(name, repo) });
  }
  return out;
}

const shown = (v: unknown) => printable(typeof v === 'string' ? JSON.stringify(v) : String(JSON.stringify(v))).slice(0, 160);

async function decide(a: Asked, again: boolean): Promise<boolean | undefined> {
  const r = await stepPick<boolean>({
    title: 'Settings of this folder',
    placeholder: `The folder's settings ask for sandscale.${a.name} = ${shown(a.value)}`,
    active: again ? (a.now ?? false) : false,
    items: [
      { label: 'Do not use it', description: 'your own setting, or the default, stays', value: false, available: true },
      { label: 'Use it', description: 'for this folder, until the folder asks for another value', value: true, available: true },
    ],
  });
  if (!r || r === 'back') return undefined;
  await store?.update(settingKey(a.name, a.value), r.value);
  return r.value;
}

/** Before a run: asks once about each value of the folder that was never decided. Nothing else is asked. */
export async function settleRepoSettings(): Promise<void> {
  if (!store || !vscode.workspace.isTrusted) return;
  for (const a of asked()) {
    const key = settingKey(a.name, a.value);
    if (a.now !== undefined || dismissed.has(key)) continue;
    if ((await decide(a, false)) === undefined) dismissed.add(key);
  }
}

// ---- Vault secrets a task asks for

const refsKey = (refs: readonly VaultEnvRef[]) => digest(refs.map((r) => [r.name, r.path, r.field]).sort());
const vaultAt = (folder: vscode.WorkspaceFolder, refs: readonly VaultEnvRef[]) => `sandscale.repoVault:${folder.uri.toString()}#${refsKey(refs)}`;
const lastAt = (folder: vscode.WorkspaceFolder) => `sandscale.repoVault.last:${folder.uri.toString()}`;

const list = (refs: readonly VaultEnvRef[]) => refs.map((r) => `${printable(r.name)} (${printable(r.path)}#${printable(r.field)})`).join(', ');

/** Whether the person lets this task's Vault secrets into its sandbox. Always asked once per exact list; never assumed. */
export async function allowVault(state: vscode.Memento, folder: vscode.WorkspaceFolder, refs: readonly VaultEnvRef[], who: string): Promise<boolean> {
  if (!refs.length) return true;
  const known = state.get<boolean>(vaultAt(folder, refs));
  if (known !== undefined) return known;
  const r = await stepPick<boolean>({
    title: `Vault secrets for ${printable(who)}`,
    placeholder: `This folder's task asks for your Vault secrets: ${list(refs)}`,
    active: false,
    items: [
      { label: 'Do not give them', description: 'the task does not start', value: false, available: true },
      { label: 'Give them to this task', description: 'for this folder, until the task asks for other secrets', value: true, available: true },
    ],
  });
  if (!r || r === 'back') {
    await state.update(lastAt(folder), { refs, who });
    return false;
  }
  await state.update(vaultAt(folder, refs), r.value);
  if (!r.value) await state.update(lastAt(folder), { refs, who });
  return r.value;
}

/** The refusal line of a task whose Vault secrets were not allowed. */
export const vaultRefusal = (refs: readonly VaultEnvRef[]): string =>
  `This task asks for your Vault secrets (${list(refs)}). Nothing was started. Allow them with the command "Sandscale: Use Settings and Vault Secrets of This Folder", then run it again.`;

/** The command: decides again about the folder's settings and about the Vault secrets asked for last. */
export async function chooseAll(state: vscode.Memento, folder: vscode.WorkspaceFolder): Promise<string> {
  let any = false;
  for (const a of asked()) {
    any = true;
    await decide(a, true);
  }
  const last = state.get<{ refs: VaultEnvRef[]; who: string }>(lastAt(folder));
  if (last?.refs.length) {
    any = true;
    const r = await stepPick<boolean>({
      title: `Vault secrets for ${printable(last.who)}`,
      placeholder: `The task asked for: ${list(last.refs)}`,
      active: state.get<boolean>(vaultAt(folder, last.refs)) ?? false,
      items: [
        { label: 'Do not give them', value: false, available: true },
        { label: 'Give them to this task', value: true, available: true },
      ],
    });
    if (r && r !== 'back') {
      await state.update(vaultAt(folder, last.refs), r.value);
      if (r.value) await state.update(lastAt(folder), undefined);
    }
  }
  return any ? 'saved' : 'this folder asks for nothing you have to decide';
}

// ---- Token files: .yarnrc.yml and .yarnrc

const yarnAt = (folder: vscode.WorkspaceFolder) => `sandscale.tokenFiles:${folder.uri.toString()}`;
const tokenHash = (files: readonly TokenFile[]) => digest(files.map((f) => `${f.rel}:${f.hash}`).sort());

/** What listFolder asks: whether the held-back files go up (only after "send", and only while they are as they were). */
export function sendTokenFiles(state: vscode.Memento, folder: vscode.WorkspaceFolder): (files: TokenFile[]) => boolean {
  const c = state.get<{ send: boolean; h: string }>(yarnAt(folder));
  return (files) => !!c && c.send && c.h === tokenHash(files);
}

/** The command: sends the folder's token file, or keeps it here and says to use Vault. */
export async function chooseTokenFiles(state: vscode.Memento, folder: vscode.WorkspaceFolder, held: TokenFile[]): Promise<string> {
  if (!held.length) return 'no .yarnrc.yml of this folder holds a token';
  const was = state.get<{ send: boolean; h: string }>(yarnAt(folder));
  const r = await stepPick<boolean>({
    title: `${held.map((f) => printable(f.rel)).join(', ')} of ${printable(folder.name)}`,
    placeholder: 'It holds a token or password. It stays here unless you send it',
    active: was?.send ?? false,
    items: [
      { label: `Send ${held.map((f) => printable(f.rel)).join(', ')} (contains a token)`, description: 'the sandbox gets the token as it is written there', value: true, available: true },
      { label: 'Use Vault instead', description: 'it stays here; put the token in Vault and name it under "vault" of a task', value: false, available: true },
    ],
  });
  if (!r || r === 'back') return 'nothing changed';
  await state.update(yarnAt(folder), { send: r.value, h: tokenHash(held) });
  return r.value ? 'it is sent from now on, until it changes' : 'it stays here';
}
