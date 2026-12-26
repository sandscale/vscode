// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Run here in Sandscale: the current file, a command, a task or tests run in a sandbox of the
// person's. The folder goes up the fast way: a clone through the organization's source connection
// when the folder is a repository on one (then only the local changes are uploaded), otherwise an
// upload of the folder's files (never key or environment files). Output streams into a terminal in
// the editor and the exit code is shown. Every start, upload and command is decided by the server.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Sandscale as SandscaleClient, type CreateSandboxOptions, type Sandscale, type TestFailure, type TestResults } from '@sandscale/sdk';
import { readSettings, type App } from './app';
import { guarded } from './commands';
import { errorLine } from './model';
import {
  assignFailures,
  git,
  listFolder,
  nodeRunnerOf,
  repoAddress,
  reportFile,
  runCommandFor,
  shq,
  templateFor,
  testCommand,
  testKindOf,
  type Selection,
  type TestKind,
} from './project';
import { OutputTerminal } from './terminal';

/** A sandbox kept for a folder between runs. */
export interface FolderBox {
  id: string;
  region?: string;
  /** Where the folder is in the sandbox. */
  workdir: string;
  /** When the folder was last sent (ms), for sending only what changed since. */
  syncedAt: number;
}

/** Where progress lines of a folder send go: a terminal of Run here, or the Sandscale output. */
export interface LineSink {
  line(text: string): void;
}

const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const RUN_TIMEOUT_SECONDS = 3600;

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

export class Runner {
  constructor(private readonly app: App) {}

  private key(folder: vscode.WorkspaceFolder): string {
    return `sandscale.box:${folder.uri.toString()}`;
  }

  /** The folder's sandbox, started (and the folder sent) when there is none running. */
  async boxFor(client: Sandscale, folder: vscode.WorkspaceFolder, languageId: string | undefined, term: OutputTerminal): Promise<FolderBox> {
    const settings = readSettings();
    const kept = settings.keepSandbox ? this.app.context.workspaceState.get<FolderBox>(this.key(folder)) : undefined;
    if (kept) {
      try {
        const box = await client.sandboxes.get(kept.id, kept.region ? { region: kept.region } : {});
        if (box.status === 'paused') await client.sandboxes.resume(kept.id, kept.region ? { region: kept.region } : {});
        if (box.status === 'running' || box.status === 'paused') {
          await this.sendChanges(client, folder, kept, term);
          return kept;
        }
      } catch {
        // gone: start a new one
      }
    }
    const template = templateFor(languageId, settings.template);
    term.line(`\x1b[2mStarting a ${template} sandbox...\x1b[0m`);
    const box = await client.sandboxes.create({
      template,
      ...(settings.region ? { region: settings.region } : {}),
      metadata: { started_from: 'vscode', folder: folder.name.slice(0, 60) },
    });
    const fresh: FolderBox = { id: box.id, workdir: '/workspace', syncedAt: 0, ...(box.region ? { region: box.region } : {}) };
    term.line(`\x1b[2mSandbox ${box.id} is ${box.status}.\x1b[0m`);
    await this.sendFolder(client, folder, fresh, term);
    if (settings.keepSandbox) await this.app.context.workspaceState.update(this.key(folder), fresh);
    this.app.tree.refresh();
    return fresh;
  }

  /** First send: a clone through a source connection when the folder is a connected repository, else an upload. */
  private async sendFolder(client: Sandscale, folder: vscode.WorkspaceFolder, box: FolderBox, term: LineSink): Promise<void> {
    const root = folder.uri.fsPath;
    const cloned = await this.tryClone(client, root, box, term).catch((e: unknown) => {
      term.line(`\x1b[2mClone not used: ${errorLine(e)}. Uploading instead.\x1b[0m`);
      return false;
    });
    if (cloned) {
      // The clone is at the local commit: send only what differs from it.
      const changed = new Set(
        (await git(root, ['status', '--porcelain', '-z', '--untracked-files=all']))
          .split('\0')
          .filter((l) => l.length > 3 && !l.startsWith('D') && l[1] !== 'D')
          .map((l) => l.slice(3)),
      );
      if (changed.size) await this.upload(client, root, box, await listFolder(root, (rel) => changed.has(rel)), term);
    } else {
      await this.upload(client, root, box, await listFolder(root), term);
    }
    box.syncedAt = Date.now();
  }

  private async sendChanges(client: Sandscale, folder: vscode.WorkspaceFolder, box: FolderBox, term: LineSink): Promise<void> {
    const since = box.syncedAt;
    const selection = await listFolder(folder.uri.fsPath);
    selection.files = selection.files.filter((f) => (f.mtimeMs ?? Number.MAX_SAFE_INTEGER) > since);
    if (selection.files.length) await this.upload(client, folder.uri.fsPath, box, selection, term);
    box.syncedAt = Date.now();
    await this.app.context.workspaceState.update(this.key(folder), box);
  }

  private async tryClone(client: Sandscale, root: string, box: FolderBox, term: LineSink): Promise<boolean> {
    let remote: string;
    let head: string;
    try {
      remote = (await git(root, ['remote', 'get-url', 'origin'])).trim();
      head = (await git(root, ['rev-parse', 'HEAD'])).trim();
    } catch {
      return false;
    }
    const repo = repoAddress(remote);
    if (!repo) return false;
    const sources = (await client.sandboxes.sources().catch(() => [])).filter((s) => s.enabled && s.serves && s.sandboxGit !== 'off');
    for (const source of sources) {
      const repos = await client.sandboxes.sourceRepositories(source.id).catch(() => [] as string[]);
      const match = repos.find((r) => r.toLowerCase() === repo || repo.endsWith(`/${r.toLowerCase()}`));
      if (!match) continue;
      const dir = match.split('/').pop() ?? 'repo';
      term.line(`\x1b[2mCloning ${match} through the source connection ${source.name}...\x1b[0m`);
      const region = box.region ? { region: box.region } : {};
      const res = await client.sandboxes.gitClone(box.id, match, { connectionId: source.id, dir, ...region });
      if (res.exitCode !== 0) throw new Error(res.stderr.trim().split('\n').pop() || `git clone exit ${res.exitCode}`);
      box.workdir = `/workspace/${dir}`;
      const checkout = await client.sandboxes.run(box.id, ['git', 'checkout', '-q', head], { workdir: box.workdir, timeoutSeconds: 120, ...region });
      if (checkout.exitCode !== 0) {
        // The local commit is not on the server: upload the whole folder over the clone.
        term.line('\x1b[2mThe local commit is not pushed; uploading the folder over the clone.\x1b[0m');
        await this.upload(client, root, box, await listFolder(root), term);
      }
      return true;
    }
    return false;
  }

  private async upload(client: Sandscale, root: string, box: FolderBox, selection: Selection, term: LineSink): Promise<void> {
    if (selection.skippedSecret.length) term.line(`\x1b[33mNot uploaded (key or environment files): ${selection.skippedSecret.slice(0, 5).join(', ')}${selection.skippedSecret.length > 5 ? ', ...' : ''}\x1b[0m`);
    if (selection.skippedLarge.length) term.line(`\x1b[33mNot uploaded (over 20 MB): ${selection.skippedLarge.slice(0, 5).join(', ')}\x1b[0m`);
    if (selection.truncated) term.line('\x1b[33mThe folder is larger than 5000 files or 100 MB; the rest was not uploaded.\x1b[0m');
    let batch: { path: string; data: Uint8Array }[] = [];
    let size = 0;
    let sent = 0;
    const region = box.region ? { region: box.region } : {};
    const flush = async () => {
      if (!batch.length) return;
      await client.sandboxes.writeFiles(box.id, batch, { dir: box.workdir, ...region });
      sent += batch.length;
      batch = [];
      size = 0;
    };
    for (const f of selection.files) {
      batch.push({ path: f.rel, data: new Uint8Array(await fs.readFile(path.join(root, f.rel))) });
      size += f.size;
      if (size >= UPLOAD_CHUNK_BYTES) await flush();
    }
    await flush();
    if (sent) term.line(`\x1b[2mUploaded ${sent} file${sent === 1 ? '' : 's'} to ${box.workdir}.\x1b[0m`);
  }

  /** A new sandbox for the folder (what the person chose), the folder sent to it and kept for Run here. */
  async newFromFolder(folder: vscode.WorkspaceFolder, options: CreateSandboxOptions, sink: LineSink): Promise<FolderBox> {
    const client = this.app.requireClient();
    const box = await client.sandboxes.create({ ...options, metadata: { ...options.metadata, started_from: 'vscode', folder: folder.name.slice(0, 60) } });
    const fresh: FolderBox = { id: box.id, workdir: '/workspace', syncedAt: 0, ...(box.region ? { region: box.region } : {}) };
    sink.line(`Sandbox ${box.id} is ${box.status}.`);
    await this.sendFolder(client, folder, fresh, sink);
    await this.app.context.workspaceState.update(this.key(folder), fresh);
    this.app.tree.refresh();
    return fresh;
  }

  /**
   * Sends what changed in the folder since the last send to a sandbox (a new link, when the folder
   * was not linked to it, sends everything). Returns how many files went up. Files are never deleted
   * in the sandbox: a file removed here stays there.
   */
  async syncTo(folder: vscode.WorkspaceFolder, target: { id: string; region?: string }, sink: LineSink): Promise<number> {
    const client = this.app.requireClient();
    const kept = this.app.context.workspaceState.get<FolderBox>(this.key(folder));
    const box: FolderBox = kept && kept.id === target.id ? kept : { id: target.id, workdir: '/workspace', syncedAt: 0, ...(target.region ? { region: target.region } : {}) };
    const before = box.syncedAt;
    const selection = await listFolder(folder.uri.fsPath);
    selection.files = selection.files.filter((f) => (f.mtimeMs ?? Number.MAX_SAFE_INTEGER) > before);
    if (selection.files.length) await this.upload(client, folder.uri.fsPath, box, selection, sink);
    else sink.line('Nothing changed since the last send.');
    box.syncedAt = Date.now();
    await this.app.context.workspaceState.update(this.key(folder), box);
    return selection.files.length;
  }

  /** The sandbox a folder is linked to (the last one sent to), if any. */
  linked(folder: vscode.WorkspaceFolder): FolderBox | undefined {
    return this.app.context.workspaceState.get<FolderBox>(this.key(folder));
  }

  /** Runs a command in the folder's sandbox with its output in a terminal; resolves with the result. */
  async run(
    folder: vscode.WorkspaceFolder,
    command: string,
    title: string,
    languageId?: string,
    existing?: OutputTerminal,
  ): Promise<{ exitCode: number; runId?: string; box?: FolderBox; client: Sandscale; term: OutputTerminal }> {
    const client = this.app.requireClient();
    const term = existing ?? this.openTerminal(title);
    let runId: string | undefined;
    try {
      const box = await this.boxFor(client, folder, languageId, term);
      const region = box.region ? { region: box.region } : {};
      term.line(`\x1b[1m$ ${command}\x1b[0m`);
      const handle = await client.sandboxes.startCommand(box.id, ['sh', '-lc', command], { workdir: box.workdir, timeoutSeconds: RUN_TIMEOUT_SECONDS, ...region });
      runId = handle.runId;
      term.onCancel = () => void handle.kill().catch(() => undefined);
      const result = await handle.wait({ onStdout: (d) => term.write(d), onStderr: (d) => term.write(d) });
      if (result.error) term.line(`\x1b[31m${result.error}\x1b[0m`);
      if (result.timedOut) term.line('\x1b[31mThe command reached its time limit.\x1b[0m');
      if (result.oomKilled) term.line('\x1b[31mThe command ran out of memory.\x1b[0m');
      for (const n of result.notices ?? []) term.line(`\x1b[2m${n.message}\x1b[0m`);
      if (!existing) term.end(result.exitCode);
      if (!vscode.window.state.focused) void vscode.window.showInformationMessage(`Sandscale: ${title} finished with exit code ${result.exitCode}.`);
      this.app.tree.refresh();
      return { exitCode: result.exitCode, runId, box, client, term };
    } catch (e) {
      term.line(`\x1b[31mSandscale: ${errorLine(e)}\x1b[0m`);
      if (!existing) term.end(-1);
      throw e;
    }
  }

  openTerminal(title: string): OutputTerminal {
    const term = new OutputTerminal();
    const t = vscode.window.createTerminal({ name: `Sandscale: ${title}`, pty: term, iconPath: new vscode.ThemeIcon('cloud') });
    t.show(true);
    return term;
  }
}

function folderOf(uri: vscode.Uri): vscode.WorkspaceFolder {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) throw new Error('Open the file from a folder: Run here in Sandscale sends the folder it is in.');
  return folder;
}

function trusted(): void {
  if (!vscode.workspace.isTrusted) throw new Error('Run here in Sandscale is off in an untrusted folder.');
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
      if (doc?.isDirty) await doc.save();
      const rel = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
      const command = runCommandFor(rel, doc?.languageId);
      if (!command) throw new Error(`Sandscale does not know how to run ${rel}. Use Run a Command in Sandscale.`);
      await runner.run(folder, command, path.basename(rel), doc?.languageId);
    }),
    reg('sandscale.runCommand', async () => {
      trusted();
      const folder = vscode.window.activeTextEditor ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri) : vscode.workspace.workspaceFolders?.[0];
      if (!folder) throw new Error('Open a folder first.');
      const command = await vscode.window.showInputBox({ title: 'Run in Sandscale', prompt: `A command to run in the sandbox of ${folder.name}`, placeHolder: 'make test' });
      if (!command) return;
      await runner.run(folder, command, command.slice(0, 30), vscode.window.activeTextEditor?.document.languageId);
    }),
    vscode.tasks.registerTaskProvider('sandscale', {
      provideTasks: () => [],
      resolveTask: (task) => resolveTask(runner, task),
    }),
  ];
  disposables.push(...registerTests(app, runner));
  return disposables;
}

/** A `sandscale` task of tasks.json: its command runs in the folder's sandbox. */
export function resolveTask(runner: Runner, task: vscode.Task): vscode.Task | undefined {
  const def = task.definition as { type: string; command?: string };
  if (typeof def.command !== 'string' || def.command === '') return undefined;
  const scope = task.scope;
  const folder = scope && typeof scope === 'object' ? scope : vscode.workspace.workspaceFolders?.[0];
  if (!folder) return undefined;
  const command = def.command;
  return new vscode.Task(
    def,
    folder,
    task.name,
    'sandscale',
    new vscode.CustomExecution(async () => {
      const term = new OutputTerminal();
      void (async () => {
        try {
          trusted();
          const r = await runner.run(folder, command, task.name, undefined, term);
          term.end(r.exitCode);
        } catch (e) {
          term.line(`\x1b[31mSandscale: ${errorLine(e)}\x1b[0m`);
          term.end(-1);
        }
      })();
      return term;
    }),
  );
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
