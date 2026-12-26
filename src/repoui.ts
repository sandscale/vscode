// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The two commands that change what a folder was allowed (src/repo.ts): its settings and Vault
// secrets, and its token files. Both only decide; nothing is sent or started from here.

import * as vscode from 'vscode';
import { listFolder } from './project';
import { chooseAll, chooseTokenFiles } from './repo';
import { stepPick } from './steps';

type Guard = (fn: (...args: never[]) => Promise<unknown>) => (...args: never[]) => unknown;

async function whichFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
  if (!folders.length) throw new Error('Open a folder on this computer first.');
  if (folders.length === 1) return folders[0];
  const active = vscode.window.activeTextEditor && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
  if (active && folders.some((f) => f.uri.toString() === active.uri.toString())) return active;
  const r = await stepPick({ title: 'Which folder?', items: folders.map((f) => ({ label: f.name, description: f.uri.fsPath, value: f, available: true })) });
  return r && r !== 'back' ? r.value : undefined;
}

const say = (text: string) => void vscode.window.setStatusBarMessage(`Sandscale: ${text}`, 6000);

export function registerRepo(guard: Guard, state: vscode.Memento): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(
      'sandscale.useRepoSettings',
      guard(async () => {
        if (!vscode.workspace.isTrusted) throw new Error('This folder is not trusted yet, so its settings are not used.');
        const folder = await whichFolder();
        if (folder) say(await chooseAll(state, folder));
      }),
    ),
    vscode.commands.registerCommand(
      'sandscale.chooseYarnrc',
      guard(async () => {
        if (!vscode.workspace.isTrusted) throw new Error('This folder is not trusted yet, so nothing of it is sent.');
        const folder = await whichFolder();
        if (!folder) return;
        const s = await listFolder(folder.uri.fsPath, undefined, { sendTokenFiles: () => false });
        say(await chooseTokenFiles(state, folder, s.withToken));
      }),
    ),
  ];
}
