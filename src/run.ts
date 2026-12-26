// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Run here in Sandscale: the current file, a command, a task or tests run in a sandbox of the
// person's. The folder goes up the fast way: a clone through the organization's source connection
// when the folder is a repository on one (then only the local changes are uploaded), otherwise an
// upload of the folder's files (never key or environment files). Output streams into a terminal in
// the editor and the exit code is shown. Every start, upload and command is decided by the server.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { Sandscale as SandscaleClient, type Sandscale, type TestFailure, type TestResults } from '@sandscale/sdk';
import type { App } from './app';
import { guarded } from './commands';
import { errorLine } from './model';
import {
  assignFailures,
  nodeRunnerOf,
  reportFile,
  runCommandFor,
  shq,
  testCommand,
  testKindOf,
  type TestKind,
} from './project';
import { registerDebug } from './run/debug';
import { RUN_TIMEOUT_SECONDS, Runner, type FolderBox } from './run/runner';
import { registerSent } from './run/sent';
import { pickTask, provideTasks, resolveTask, TASK_TYPE } from './run/tasks';
import { stepPick } from './steps';

export { Runner, resolveTask, type FolderBox };

/** The parallel work API, when the SDK has it. */
interface ParallelApi {
  shardTests(sandboxId: string, options: { shards: number; tests: string[]; command: string; workdir?: string; timeoutSeconds?: number; waitSeconds?: number; region?: string }): Promise<{
    forkId: string;
    passed: boolean;
    shards: { index: number; sandboxId: string; tests: string[]; run: { status: string; exitCode?: number; stdout?: string; stderr?: string; runId?: string }; results?: TestResults }[];
  }>;
}

export function parallelApi(client: Sandscale): ParallelApi | undefined {
  const p = (client as unknown as { parallel?: Partial<ParallelApi> }).parallel;
  return p && typeof p.shardTests === 'function' ? (p as ParallelApi) : undefined;
}

/** Whether the SDK bundled in this build has the parallel work API (no network: a client is only built). */
export function shardsAvailable(): boolean {
  return parallelApi(new SandscaleClient({ token: 'probe', baseUrl: 'https://api.sandscale.dev' })) !== undefined;
}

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
    ...registerSent((fn) => guarded(app, fn)),
  ];
  disposables.push(...registerTests(app, runner));
  return disposables;
}

// One level of braces: VS Code's glob does not nest them.
export const TEST_GLOB = `**/{*_test.go,test_*.py,*_test.py,*.test.js,*.test.ts,*.test.mjs,*.test.cjs,*.test.jsx,*.test.tsx,*.spec.js,*.spec.ts,*.spec.mjs,*.spec.cjs,*.spec.jsx,*.spec.tsx}`;
const TEST_EXCLUDE = '**/{node_modules,.git,vendor,dist,build,.venv,venv}/**';

/** The Test Explorer: test files of the folder, run in its Sandscale sandbox. */
function registerTests(app: App, runner: Runner): vscode.Disposable[] {
  const ctrl = vscode.tests.createTestController('sandscale', 'Sandscale');
  const discover = async () => {
    const files = await vscode.workspace.findFiles(TEST_GLOB, TEST_EXCLUDE, 2000);
    const items: vscode.TestItem[] = [];
    for (const uri of files) {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (!folder) continue;
      const rel = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
      const item = ctrl.createTestItem(uri.toString(), rel, uri);
      items.push(item);
    }
    ctrl.items.replace(items);
  };
  ctrl.refreshHandler = () => discover();
  const watcher = vscode.workspace.createFileSystemWatcher(TEST_GLOB);
  watcher.onDidCreate(() => void discover());
  watcher.onDidDelete(() => void discover());
  void discover();

  const run = async (request: vscode.TestRunRequest, token: vscode.CancellationToken, shards?: number) => {
    const testRun = ctrl.createTestRun(request);
    try {
      trusted();
      const chosen: vscode.TestItem[] = [];
      if (request.include) chosen.push(...request.include);
      else ctrl.items.forEach((i) => chosen.push(i));
      const excluded = new Set((request.exclude ?? []).map((i) => i.id));
      // Group by folder and test kind: each group is one command.
      const groups = new Map<string, { folder: vscode.WorkspaceFolder; kind: TestKind; items: vscode.TestItem[]; rels: string[] }>();
      for (const item of chosen) {
        if (excluded.has(item.id) || !item.uri) continue;
        const folder = vscode.workspace.getWorkspaceFolder(item.uri);
        if (!folder) continue;
        const rel = path.relative(folder.uri.fsPath, item.uri.fsPath).split(path.sep).join('/');
        const kind = testKindOf(rel, await nodeRunnerOf(folder.uri.fsPath));
        if (!kind) continue;
        const key = `${folder.uri.toString()}|${kind}`;
        const g = groups.get(key) ?? { folder, kind, items: [], rels: [] };
        g.items.push(item);
        g.rels.push(rel);
        groups.set(key, g);
        testRun.enqueued(item);
      }
      for (const g of groups.values()) {
        if (token.isCancellationRequested) break;
        for (const item of g.items) testRun.started(item);
        if (shards && shards > 1) await runShards(app, runner, testRun, g, shards);
        else await runGroup(runner, testRun, g);
      }
    } catch (e) {
      testRun.appendOutput(`Sandscale: ${errorLine(e)}\r\n`);
    } finally {
      testRun.end();
    }
  };
  ctrl.createRunProfile('Run in Sandscale', vscode.TestRunProfileKind.Run, (req, token) => {
    void guarded(app, () => run(req, token))();
  }, true);
  const shardProfile = ctrl.createRunProfile('Run in Sandscale, in parallel shards', vscode.TestRunProfileKind.Run, (req, token) => {
    void guarded(app, async () => {
      const client = app.requireClient();
      if (!parallelApi(client)) throw new Error('Parallel shards need a newer Sandscale SDK in this extension.');
      const n = await vscode.window.showInputBox({
        title: 'Run tests in parallel shards',
        prompt: 'How many boxes split the tests (2 to 16): the folder\'s sandbox and forks of it',
        value: '4',
        validateInput: (v) => (/^\d+$/.test(v) && Number(v) >= 2 && Number(v) <= 16 ? undefined : '2 to 16'),
      });
      if (n) await run(req, token, Number(n));
    })();
  });
  // Shards use the parallel work API: offered only when the SDK in this build has it.
  if (!shardsAvailable()) shardProfile.dispose();
  return [ctrl, watcher];
}

async function readResults(client: Sandscale, kind: TestKind, boxId: string, runId: string | undefined, region?: string): Promise<TestResults | undefined> {
  const opts = region ? { region } : {};
  try {
    if (kind === 'go') return runId ? await client.sandboxes.runTestResults(runId, opts) : undefined;
    const file = reportFile(kind);
    return file ? await client.sandboxes.testResults(boxId, file, opts) : undefined;
  } catch {
    return undefined;
  }
}

function failureMessage(f: TestFailure, uri?: vscode.Uri): vscode.TestMessage {
  const m = new vscode.TestMessage(`${f.suite ? `${f.suite} > ` : ''}${f.name}: ${f.message}${f.output ? `\n${f.output}` : ''}`);
  if (uri && f.line && f.line > 0) m.location = new vscode.Location(uri, new vscode.Position(f.line - 1, 0));
  return m;
}

/** Marks each test file of a group from the exit code and the report. */
export function settle(testRun: vscode.TestRun, items: vscode.TestItem[], rels: string[], exitCode: number, results: TestResults | undefined, durationMs?: number): void {
  const { byFile, unattributed } = assignFailures(rels, results?.failures ?? []);
  items.forEach((item, i) => {
    const rel = rels[i] ?? '';
    const failures = byFile.get(rel) ?? [];
    if (failures.length) testRun.failed(item, failures.map((f) => failureMessage(f, item.uri)), durationMs);
    else if (exitCode === 0) testRun.passed(item, durationMs);
    else if (results && results.failed > 0 && unattributed.length === 0) testRun.passed(item, durationMs);
    else testRun.errored(item, new vscode.TestMessage(unattributed.length ? unattributed.map((f) => `${f.name}: ${f.message}`).join('\n') : `The tests ended with exit code ${exitCode}; see the output.`), durationMs);
  });
}

async function runGroup(runner: Runner, testRun: vscode.TestRun, g: { folder: vscode.WorkspaceFolder; kind: TestKind; items: vscode.TestItem[]; rels: string[] }): Promise<void> {
  const { command } = testCommand(g.kind, g.rels);
  const started = Date.now();
  const r = await runner.run(g.folder, command, `tests (${g.kind})`);
  const results = r.box ? await readResults(r.client, g.kind, r.box.id, r.runId, r.box.region) : undefined;
  if (results) testRun.appendOutput(`Sandscale: ${results.passed} passed, ${results.failed} failed, ${results.skipped} skipped\r\n`);
  settle(testRun, g.items, g.rels, r.exitCode, results, Date.now() - started);
}

async function runShards(
  app: App,
  runner: Runner,
  testRun: vscode.TestRun,
  g: { folder: vscode.WorkspaceFolder; kind: TestKind; items: vscode.TestItem[]; rels: string[] },
  shards: number,
): Promise<void> {
  const client = app.requireClient();
  const api = parallelApi(client);
  if (!api) throw new Error('Parallel shards are not available in this build.');
  const term = runner.openTerminal(`tests in ${shards} shards`);
  const box = await runner.boxFor(client, g.folder, undefined, term);
  // `{tests}` is each shard's files, quoted by the SDK; `{shard}` its number.
  const template = testCommand(g.kind, ['__TESTS__']).command.replace(shq('__TESTS__'), '{tests}');
  term.line(`\x1b[1m$ ${template}\x1b[0m  \x1b[2m(${shards} shards)\x1b[0m`);
  const started = Date.now();
  const result = await api.shardTests(box.id, { shards, tests: g.rels, command: template, workdir: box.workdir, timeoutSeconds: RUN_TIMEOUT_SECONDS, ...(box.region ? { region: box.region } : {}) });
  for (const s of result.shards) {
    term.line(`\x1b[1m--- shard ${s.index} (${s.tests.length} files): ${s.run.status}${s.run.exitCode !== undefined ? `, exit ${s.run.exitCode}` : ''}\x1b[0m`);
    if (s.run.stdout) term.write(s.run.stdout);
    if (s.run.stderr) term.write(s.run.stderr);
    // Each shard's files are settled by that shard's exit code and report.
    const idx = s.tests.map((t) => g.rels.indexOf(t)).filter((i) => i >= 0);
    settle(testRun, idx.map((i) => g.items[i] as vscode.TestItem), idx.map((i) => g.rels[i] as string), s.run.exitCode ?? -1, s.results, Date.now() - started);
  }
  term.end(result.passed ? 0 : 1);
}
