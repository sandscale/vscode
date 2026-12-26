// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Run here in Sandscale: the current file, a command, a task or tests run in a sandbox of the
// person's. The folder goes up the fast way: a clone through the organization's source connection
// when the folder is a repository on one (then only the local changes are uploaded), otherwise an
// upload of the folder's files (never key or environment files). Output streams into a terminal in
// the editor and the exit code is shown. Every start, upload and command is decided by the server.

import * as path from 'node:path';
import * as vscode from 'vscode';
import type { App } from './app';
import { guarded } from './commands';
import { runCommandFor } from './project';
import { registerDebug } from './run/debug';
import { Runner, type FolderBox } from './run/runner';
import { registerRepo } from './repoui';
import { registerSent } from './run/sent';
import { pickTask, provideTasks, resolveTask, TASK_TYPE } from './run/tasks';
import { stepPick } from './steps';
import { TestExplorer } from './tests/explorer';

export { Runner, resolveTask, type FolderBox };
export { TEST_GLOB } from './tests/explorer';

/** The Test Explorer of this window: its copies of the sandbox are stopped when the window closes. */
export let tests: TestExplorer | undefined;

function folderOf(uri: vscode.Uri): vscode.WorkspaceFolder {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) throw new Error('Open the file from a folder: Run in Sandscale sends the folder it is in.');
  return folder;
}

function trusted(): void {
  if (!vscode.workspace.isTrusted) throw new Error('Run in Sandscale is off in an untrusted folder.');
}

export function registerRunHere(app: App, runner: Runner = new Runner(app)): vscode.Disposable[] {
  const reg = (id: string, fn: (...args: never[]) => Promise<unknown>) => vscode.commands.registerCommand(id, guarded(app, fn));
  const disposables: vscode.Disposable[] = [
    reg('sandscale.runFile', async (arg?: vscode.Uri) => {
      trusted();
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
      if (!uri || uri.scheme !== 'file') throw new Error('Open a file of a folder first.');
      const folder = folderOf(uri);
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      const rel = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
      const command = runCommandFor(rel, doc?.languageId);
      if (!command) throw new Error(`Sandscale does not know how to run ${rel}. Use Run Command in Sandscale.`);
      // The file as it is in the editor, on every run of the terminal.
      const before = async () => {
        if (doc?.isDirty) await doc.save();
      };
      await runner.runInTerminal({ folder, command, title: path.basename(rel), before, ...(doc ? { languageId: doc.languageId } : {}) });
    }),
    reg('sandscale.runCommand', async () => {
      trusted();
      const folder = vscode.window.activeTextEditor ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri) : vscode.workspace.workspaceFolders?.[0];
      if (!folder) throw new Error('Open a folder first.');
      const command = await vscode.window.showInputBox({ title: 'Run in Sandscale', prompt: `A command to run in the sandbox of ${folder.name}`, placeHolder: 'make test' });
      if (!command) return;
      const languageId = vscode.window.activeTextEditor?.document.languageId;
      await runner.runInTerminal({ folder, command, title: command.slice(0, 30), ...(languageId ? { languageId } : {}) });
    }),
    reg('sandscale.runTask', async () => {
      trusted();
      const spec = await pickTask(runner);
      if (spec) await runner.runInTerminal(spec);
    }),
    reg('sandscale.stopRun', async () => {
      const runs = runner.active;
      if (!runs.length) {
        void vscode.window.setStatusBarMessage('Sandscale: nothing is running', 4000);
        return;
      }
      const pick = runs.length === 1 ? { value: runs[0] } : await stepPick({ title: 'Stop a run', items: runs.map((r) => ({ label: r.title, description: r.command.slice(0, 80), value: r, available: true })) });
      if (pick && pick !== 'back') pick.value?.stop();
    }),
    reg('sandscale.showFolderBox', async () => {
      await vscode.commands.executeCommand('sandscale.resources.focus');
      const box = app.shownBox;
      if (!box) return;
      // An item the view does not list (yet) leaves the view as it is.
      await app.treeView?.reveal({ kind: 'sandbox', box }, { select: true, focus: true, expand: true }).then(undefined, () => undefined);
    }),
    vscode.tasks.registerTaskProvider(TASK_TYPE, {
      provideTasks: () => provideTasks(runner),
      resolveTask: (task) => resolveTask(runner, task),
    }),
    ...registerDebug(runner),
    ...registerSent((fn) => guarded(app, fn), app.context.workspaceState),
    ...registerRepo((fn) => guarded(app, fn), app.context.workspaceState),
  ];
  const explorer = new TestExplorer(app, runner, (fn) => async () => guarded(app, fn)());
  tests = explorer;
  disposables.push(explorer, reg('sandscale.discoverTests', () => explorer.listByHand()));
  return disposables;
}
