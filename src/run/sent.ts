// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Show What Is Sent: which files of the folder go to its sandbox and which stay, with the reason.
// Works signed out and offline: it reads the folder, nothing else. Names and sizes, never contents.

import * as vscode from 'vscode';
import { readSettings } from '../app';
import { bytes } from '../model';
import { listFolder, type LeftOutBy, type Selection } from '../project';
import { sendTokenFiles } from '../repo';
import { stepPick } from '../steps';
import { printable } from './sync';

export const SENT_SCHEME = 'sandscale-sent';

const REASONS: Record<LeftOutBy, string> = {
  git: 'Ignored by .gitignore',
  sandscaleignore: 'Left out by .sandscaleignore',
  setting: 'Left out by the setting sandscale.sync.exclude',
  folder: 'Dependency and build folders (this folder is not a git repository)',
};

const count = (n: number, word = 'file') => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

/** "2 files stay here", "1 folder stays here". */
function stays(names: readonly string[]): string {
  const folders = names.filter((n) => n.endsWith('/')).length;
  const word = folders === names.length ? 'folder' : folders ? 'file or folder' : 'file';
  const s = names.length === 1;
  return `${count(names.length, word).replace('file or folders', 'files or folders')} ${s ? 'stays' : 'stay'} here`;
}

export interface Group {
  label: string;
  names: string[];
}

/** The groups of names that stay here, the ones that matter first. */
export function leftOut(s: Selection): Group[] {
  const by = (b: LeftOutBy) => s.ignored.filter((i) => i.by === b).map((i) => i.rel);
  return [
    { label: 'Key or environment files: these never go up, whatever is configured', names: s.skippedSecret },
    { label: 'Hold a token: "Sandscale: Choose What To Do With .yarnrc.yml" sends them', names: s.withToken.map((t) => t.rel) },
    { label: 'Over 20 MB', names: s.skippedLarge },
    { label: 'Over the limit of 5,000 files or 100 MB', names: s.overCap },
    ...(['sandscaleignore', 'setting', 'git', 'folder'] as const).map((b) => ({ label: REASONS[b], names: by(b) })),
  ].filter((g) => g.names.length > 0);
}

/** The read-only document. */
export function sentDocument(folder: string, s: Selection): string {
  const total = s.files.reduce((n, f) => n + f.size, 0);
  const out = [
    `What Run in Sandscale sends of ${printable(folder)}`,
    '',
    `Sent: ${count(s.files.length)}, ${bytes(total)}. After the first time, only what changed.`,
    'The files here stay as they are; the sandbox gets a copy.',
    '',
  ];
  const groups = leftOut(s);
  if (groups.length) {
    out.push('Stays here', '');
    for (const g of groups) {
      out.push(`  ${g.label} (${g.names.length.toLocaleString('en-US')})`);
      out.push(...g.names.slice(0, 500).map((n) => `    ${printable(n)}`));
      if (g.names.length > 500) out.push(`    and ${(g.names.length - 500).toLocaleString('en-US')} more`);
      out.push('');
    }
  }
  out.push('Sent', '');
  const width = Math.max(0, ...s.files.map((f) => bytes(f.size).length));
  out.push(...s.files.map((f) => `  ${bytes(f.size).padStart(width)}  ${printable(f.rel)}`));
  out.push('', 'To leave out more, add a .sandscaleignore file (written like .gitignore) or set sandscale.sync.exclude.', '');
  return out.join('\n');
}

export function registerSent(guard: (fn: (...args: never[]) => Promise<unknown>) => (...args: never[]) => unknown, state: vscode.Memento): vscode.Disposable[] {
  const texts = new Map<string, string>();
  const changed = new vscode.EventEmitter<vscode.Uri>();
  return [
    changed,
    vscode.workspace.registerTextDocumentContentProvider(SENT_SCHEME, { onDidChange: changed.event, provideTextDocumentContent: (uri) => texts.get(uri.toString()) ?? 'Run Sandscale: Show What Is Sent again.' }),
    vscode.commands.registerCommand(
      'sandscale.showSent',
      guard(async () => {
        if (!vscode.workspace.isTrusted) throw new Error('This folder is not trusted yet, so nothing of it is sent or listed.');
        const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
        const active = vscode.window.activeTextEditor ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri) : undefined;
        const folder = folders.length > 1 ? await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Which folder?' }) : (active ?? folders[0]);
        if (!folder) {
          if (!folders.length) throw new Error('Open a folder first.');
          return;
        }
        const s = await listFolder(folder.uri.fsPath, undefined, { exclude: readSettings().syncExclude, explain: true, sendTokenFiles: sendTokenFiles(state, folder) });
        const total = s.files.reduce((n, f) => n + f.size, 0);
        const items = [
          { label: `$(cloud-upload) ${count(s.files.length)}, ${bytes(total)}`, description: 'sent to the sandbox', value: 0, available: true },
          ...leftOut(s).map((g, i) => ({ label: `$(circle-slash) ${stays(g.names)}`, description: g.label, value: i + 1, available: true })),
        ];
        const pick = await stepPick({ title: `What is sent of ${printable(folder.name)}`, placeholder: 'Pick one to see the names', items });
        if (!pick || pick === 'back') return;
        const uri = vscode.Uri.from({ scheme: SENT_SCHEME, path: `/${folder.name}: what is sent` });
        texts.set(uri.toString(), sentDocument(folder.name, s));
        changed.fire(uri);
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
      }),
    ),
  ];
}
