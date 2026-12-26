// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The Test Explorer: the tests of the folder, found in the source without running anything, run in
// the folder's sandbox or spread over copies of it, with each test's result, time and failing line.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readSettings, type App } from '../app';
import { nodeRunnerOf, testKindOf, type TestKind } from '../project';
import type { Runner, RunSink } from '../run/runner';
import { printable } from '../run/sync';
import { toTerminal } from '../terminal';
import { ExtraBoxes } from './boxes';
import { KIND_NAMES, runnerTemplate } from './command';
import { discover } from './discover';
import { listTests, runGroup, type Engine, type Mark } from './engine';
import { TestTree, relOf } from './model';
import { segMatches, type At, type CaseResult, type Picked, type Status } from './types';

// One level of braces: VS Code's glob does not nest them.
export const TEST_GLOB = `**/{*_test.go,test_*.py,*_test.py,*.test.js,*.test.ts,*.test.mjs,*.test.cjs,*.test.jsx,*.test.tsx,*.spec.js,*.spec.ts,*.spec.mjs,*.spec.cjs,*.spec.jsx,*.spec.tsx}`;
const TEST_EXCLUDE = '**/{node_modules,.git,vendor,dist,build,.venv,venv}/**';
const MAX_TEST_FILES = 2000;
const MAX_SOURCE = 2 * 1024 * 1024;
/** How long closing the window waits for the copies to stop. */
const CLOSE_MS = 4000;

const RANK: Record<Status, number> = { skipped: 0, passed: 1, failed: 2, errored: 3 };

interface ItemGroup {
  folder: vscode.WorkspaceFolder;
  kind: TestKind;
  files: Map<vscode.TestItem, vscode.TestItem[]>;
}

export class TestExplorer {
  readonly ctrl = vscode.tests.createTestController('sandscale', 'Sandscale');
  readonly tree = new TestTree(this.ctrl);
  readonly boxes = new ExtraBoxes();
  readonly parallel: vscode.TestRunProfile;
  private readonly engine: Engine;
  private readonly stops = new Set<() => void>();
  private readonly going = new Set<Promise<unknown>>();
  private readonly typing = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly disposables: vscode.Disposable[] = [];
  private scan?: Promise<void>;
  private again = false;

  constructor(
    private readonly app: App,
    private readonly runner: Runner,
    private readonly guard: (fn: () => Promise<unknown>) => () => Promise<unknown>,
  ) {
    this.engine = { app, runner, boxes: this.boxes };
    const { ctrl } = this;
    ctrl.resolveHandler = (item) => (item ? this.load(item) : this.discover());
    ctrl.refreshHandler = async () => {
      await this.discover(true);
      if (this.boxWanted()) await this.listInBox(this.quietSink());
    };
    ctrl.createRunProfile('Run in Sandscale', vscode.TestRunProfileKind.Run, (r, t) => this.start(r, t, false), true);
    this.parallel = ctrl.createRunProfile('Run in Sandscale (parallel)', vscode.TestRunProfileKind.Run, (r, t) => this.start(r, t, true));
    const watcher = vscode.workspace.createFileSystemWatcher(TEST_GLOB);
    this.disposables.push(
      ctrl,
      watcher,
      watcher.onDidCreate(() => void this.discover()),
      watcher.onDidDelete(() => void this.discover()),
      watcher.onDidChange((uri) => this.changed(uri)),
      vscode.workspace.onDidChangeTextDocument((e) => this.changed(e.document.uri, 300)),
      vscode.workspace.onDidOpenTextDocument((d) => this.changed(d.uri)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.discover()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sandscale.tests.command')) void this.discover();
      }),
    );
    void this.discover().then(() => {
      if (this.boxWanted()) void this.listInBox(this.quietSink());
    });
  }

  dispose(): void {
    for (const t of this.typing.values()) clearTimeout(t);
    this.typing.clear();
    for (const d of this.disposables) d.dispose();
  }

  /** The window closes: every run ends and every copy is stopped, as far as the editor waits. */
  async close(): Promise<void> {
    for (const stop of this.stops) stop();
    const ended = Promise.all([...this.going, this.boxes.stopAll()]).then(() => undefined, () => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ended, new Promise<void>((r) => (timer = setTimeout(r, CLOSE_MS)))]);
    clearTimeout(timer);
  }

  // Discovery: the source only.

  /** Finds the test files; `reread`: and reads again the ones already read. One scan at a time. */
  async discover(reread = false): Promise<void> {
    if (this.scan) {
      this.again = true;
      await this.scan;
      if (!reread) return;
    }
    this.scan = this.scanFiles().catch((e: unknown) => this.app.log(`Tests: ${String(e)}`));
    await this.scan;
    this.scan = undefined;
    if (this.again) {
      this.again = false;
      await this.discover();
    }
    if (reread) await Promise.all(this.tree.files().filter((f) => this.tree.file(f)?.found).map((f) => this.read(f)));
  }

  private async scanFiles(): Promise<void> {
    const uris = await vscode.workspace.findFiles(TEST_GLOB, TEST_EXCLUDE, MAX_TEST_FILES);
    const byFolder = new Map<string, { folder: vscode.WorkspaceFolder; uris: vscode.Uri[] }>();
    for (const uri of uris) {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (!folder) continue;
      const key = folder.uri.toString();
      const f = byFolder.get(key) ?? { folder, uris: [] };
      f.uris.push(uri);
      byFolder.set(key, f);
    }
    const settings = readSettings();
    const folders = new Set<string>();
    for (const { folder, uris: list } of byFolder.values()) {
      const node = await nodeRunnerOf(folder.uri.fsPath);
      const parent = this.tree.folderItem(folder);
      const files = new Set<string>();
      const kinds = new Set<TestKind>();
      for (const uri of list) {
        const rel = relOf(folder, uri);
        const kind = testKindOf(rel, node);
        if (!kind) continue;
        kinds.add(kind);
        files.add(this.tree.fileItem(parent, folder, uri, rel, kind).id);
      }
      const gone: string[] = [];
      parent.children.forEach((c) => void (files.has(c.id) || gone.push(c.id)));
      for (const id of gone) parent.children.delete(id);
      if (!files.size) continue;
      folders.add(parent.id);
      parent.description = [...kinds].map((k) => describeRunner(k, settings.testsCommand)).join(', ');
    }
    const gone: string[] = [];
    this.ctrl.items.forEach((i) => void (folders.has(i.id) || gone.push(i.id)));
    for (const id of gone) this.ctrl.items.delete(id);
    // The marks beside the code of the files that are open now.
    const open = new Set(vscode.workspace.textDocuments.map((d) => d.uri.toString()));
    await Promise.all(this.tree.files().filter((f) => open.has(f.id) && !this.tree.file(f)?.found).map((f) => this.read(f)));
  }

  /** The tests of a file, when they are asked for the first time. */
  private async load(item: vscode.TestItem): Promise<void> {
    if (this.tree.file(item) && !this.tree.file(item)?.found) await this.read(item);
  }

  private async read(item: vscode.TestItem): Promise<void> {
    const m = this.tree.file(item);
    if (!m || !item.uri) return;
    const file = item.uri;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === file.toString());
    let text = doc?.getText();
    if (text === undefined) {
      const size = await fs.stat(file.fsPath).then((s) => (s.isFile() ? s.size : -1), () => -1);
      text = size >= 0 && size <= MAX_SOURCE ? await fs.readFile(file.fsPath, 'utf8').catch(() => '') : '';
    }
    this.tree.apply(item, discover(m.kind, text));
  }

  private changed(uri: vscode.Uri, wait = 0): void {
    if (uri.scheme !== 'file') return;
    const id = uri.toString();
    const item = this.tree.files().find((f) => f.id === id);
    if (!item) return;
    clearTimeout(this.typing.get(id));
    this.typing.set(id, setTimeout(() => {
      this.typing.delete(id);
      void this.read(item);
    }, wait));
  }

  // Discovery with the project's own runner, in the sandbox.

  private boxWanted(): boolean {
    return readSettings().testsDiscoverInBox && vscode.workspace.isTrusted && this.app.client() !== undefined;
  }

  private quietSink(): RunSink {
    return { line: () => undefined, write: () => undefined };
  }

  /** The command: the output in a terminal, the end in the status bar. */
  async listByHand(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Run in Sandscale is off in an untrusted folder.');
    await this.discover(true);
    if (!this.tree.files().length) {
      void vscode.window.setStatusBarMessage('Sandscale: no test files in this folder', 5000);
      return;
    }
    const term = this.runner.openTerminal('list tests');
    const n = await this.listInBox(term);
    term.end(n === undefined ? 1 : 0);
    if (n !== undefined) void vscode.window.setStatusBarMessage(`Sandscale: ${n} ${n === 1 ? 'test' : 'tests'} listed by the project's runner`, 5000);
  }

  /** How many tests the runners named; undefined when a list failed (the sink says why). */
  private listInBox(sink: RunSink): Promise<number | undefined> {
    return this.track(async () => {
      const groups = this.group(this.tree.files(), new Set());
      const stop = () => sink.onCancel?.();
      this.stops.add(stop);
      let n = 0;
      try {
        for (const g of groups) {
          if (g.kind === 'node') {
            sink.line(`${KIND_NAMES.node} has no way to list tests without running them: the ones in the source are shown.`);
            continue;
          }
          const files = [...g.files.keys()];
          await Promise.all(files.map((f) => this.load(f)));
          const report = await listTests(this.engine, g.folder, g.kind, files.map((f) => this.tree.file(f)?.rel ?? ''), sink);
          if (!report) return undefined;
          for (const [file, f] of report.files) if (f.error) sink.line(`${printable(file)}: ${printable(f.error.split('\n')[0] ?? '')}`);
          for (const c of report.cases) {
            const file = this.fileFor(files, g.kind, c);
            if (file && this.tree.place(file, c.path)) n++;
          }
        }
        return n;
      } catch (e) {
        const line = this.runner.failure(e);
        sink.line(line);
        this.app.log(`Tests: ${line}`);
        return undefined;
      } finally {
        this.stops.delete(stop);
      }
    });
  }

  // Runs.

  private track<T>(fn: () => Promise<T>): Promise<T> {
    const p = fn();
    this.going.add(p);
    const done = () => void this.going.delete(p);
    p.then(done, done);
    return p;
  }

  private start(request: vscode.TestRunRequest, token: vscode.CancellationToken, parallel: boolean): Promise<void> {
    return this.track(() => this.guard(() => this.run(request, token, parallel))().then(() => undefined));
  }

  /** One group for each folder and runner; the items of each file that are asked for. */
  private group(items: readonly vscode.TestItem[], excluded: ReadonlySet<string>): ItemGroup[] {
    const groups = new Map<string, ItemGroup>();
    const add = (item: vscode.TestItem) => {
      if (this.tree.meta(item)?.type === 'folder') {
        item.children.forEach(add);
        return;
      }
      const file = this.tree.fileOf(item);
      const m = file && this.tree.file(file);
      if (!file || !m) return;
      for (let up = item.parent; up; up = up.parent) if (excluded.has(up.id)) return;
      const left = this.tree.without(item, excluded);
      if (!left.length) return;
      const key = `${m.folder.uri.toString()}|${m.kind}`;
      const g = groups.get(key) ?? { folder: m.folder, kind: m.kind, files: new Map<vscode.TestItem, vscode.TestItem[]>() };
      g.files.set(file, [...new Set([...(g.files.get(file) ?? []), ...left])]);
      groups.set(key, g);
    };
    items.forEach(add);
    return [...groups.values()];
  }

  /** What to ask the runner for. go runs packages: a file of one that is not chosen whole is its tests by name. */
  private picks(g: ItemGroup): Map<Picked, vscode.TestItem> {
    const out = new Map<Picked, vscode.TestItem>();
    const dir = (f: vscode.TestItem) => path.posix.dirname(this.tree.file(f)?.rel ?? '');
    const chosen = new Set([...g.files].filter(([f, items]) => items.includes(f)).map(([f]) => f));
    const partial = g.kind === 'go' ? new Set(this.tree.files(g.folder).filter((f) => this.tree.file(f)?.kind === 'go' && !chosen.has(f)).map(dir)) : new Set<string>();
    for (const [file, items] of g.files) {
      const tops: vscode.TestItem[] = [];
      file.children.forEach((c) => tops.push(c));
      const p = this.tree.picked(file, items.includes(file) && partial.has(dir(file)) ? tops : items);
      if (!p.names || p.names.length) out.set(p, file);
    }
    return out;
  }

  /** The item of the file a result is of; go tells only the package. */
  private fileFor(files: readonly vscode.TestItem[], kind: TestKind, c: Pick<CaseResult, 'file' | 'path'>): vscode.TestItem | undefined {
    if (kind !== 'go') return files.find((f) => this.tree.file(f)?.rel === c.file);
    const here = files.filter((f) => path.posix.dirname(this.tree.file(f)?.rel ?? '') === c.file);
    return here.find((f) => this.tree.file(f)?.found?.some((x) => x.name === c.path[0])) ?? (here.length === 1 ? here[0] : undefined);
  }

  private async run(request: vscode.TestRunRequest, token: vscode.CancellationToken, parallel: boolean): Promise<void> {
    const run = this.ctrl.createTestRun(request);
    const say = (text: string) => run.appendOutput(`${text}\r\n`);
    const waiting = new Set<vscode.TestItem>();
    const sinks = new Set<RunSink>();
    let stopped = token.isCancellationRequested;
    const stop = () => {
      stopped = true;
      for (const s of sinks) s.onCancel?.();
    };
    const listening = token.onCancellationRequested(stop);
    this.stops.add(stop);
    try {
      if (!vscode.workspace.isTrusted) {
        say('Run in Sandscale is off in an untrusted folder.');
        return;
      }
      await this.scan;
      let items: readonly vscode.TestItem[] = request.include ?? [];
      if (!request.include) {
        const all: vscode.TestItem[] = [];
        this.ctrl.items.forEach((i) => void all.push(i));
        items = all;
      }
      const excluded = new Set((request.exclude ?? []).map((i) => i.id));
      await Promise.all(this.group(items, excluded).flatMap((g) => [...g.files.keys()]).map((f) => this.load(f)));
      const groups = this.group(items, excluded);
      for (const g of groups)
        for (const list of g.files.values())
          for (const leaf of list.flatMap((i) => this.tree.leaves(i))) {
            waiting.add(leaf);
            run.enqueued(leaf);
          }
      if (!groups.length) say('No tests were chosen.');
      for (const g of groups) {
        if (stopped) break;
        const picks = this.picks(g);
        const name = `${KIND_NAMES[g.kind]} tests`;
        const term = parallel ? undefined : this.runner.openTerminal(name);
        const sink: RunSink = {
          line: (l) => (term?.line(l), run.appendOutput(toTerminal(`${l}\n`))),
          write: (t) => (term?.write(t), run.appendOutput(toTerminal(t))),
        };
        sinks.add(sink);
        if (term) term.onCancel = stop;
        const mine = [...g.files.values()].flat().flatMap((i) => this.tree.leaves(i));
        for (const leaf of mine) run.started(leaf);
        const began = Date.now();
        try {
          const ok = await runGroup(this.engine, { folder: g.folder, kind: g.kind, picks: [...picks.keys()] }, parallel, sink, this.marker(run, picks, waiting));
          term?.end(ok === undefined ? 130 : ok ? 0 : 1, { took: `${((Date.now() - began) / 1000).toFixed(1)} s`, ...(ok === undefined ? { stopped: true } : {}) });
          if (ok === undefined) stopped = true;
        } catch (e) {
          // One line, and the tests that did not run say the same.
          const line = this.runner.failure(e);
          sink.line(line);
          term?.end(1);
          for (const leaf of waiting) run.errored(leaf, new vscode.TestMessage(line));
          waiting.clear();
          break;
        } finally {
          sinks.delete(sink);
        }
      }
      if (stopped) {
        say('Stopped.');
        for (const leaf of waiting) run.skipped(leaf);
      }
    } finally {
      this.stops.delete(stop);
      listening.dispose();
      run.end();
    }
  }

  /** Marks the tests of the picks from a report, or with the reason there is none. */
  private marker(run: vscode.TestRun, picks: ReadonlyMap<Picked, vscode.TestItem>, waiting: Set<vscode.TestItem>): Mark {
    return (done, report, problem) => {
      const here = done.flatMap((p) => {
        const file = picks.get([...picks.keys()].find((k) => k === p || (k.rel === p.rel && !p.names)) as Picked);
        return file ? [{ pick: p, file }] : [];
      });
      const files = here.map((h) => h.file);
      const kind = this.tree.file(files[0] as vscode.TestItem)?.kind;
      if (!kind) return;
      const settled = new Map<vscode.TestItem, { status: Status; ms?: number; messages: vscode.TestMessage[] }>();
      for (const c of report?.cases ?? []) {
        const file = this.fileFor(files, kind, c);
        const pick = here.find((h) => h.file === file)?.pick;
        if (!file || !pick || !chosen(pick, c.path)) continue;
        const item = this.tree.place(file, c.path);
        if (!item) continue;
        const was = settled.get(item);
        const now = { status: c.status, messages: [...(was?.messages ?? [])], ms: (was?.ms ?? 0) + (c.ms ?? 0) };
        if (was && RANK[was.status] > RANK[c.status]) now.status = was.status;
        if (c.status === 'failed' || c.status === 'errored') now.messages.push(this.message(item, c));
        settled.set(item, now);
      }
      for (const [item, r] of settled) {
        waiting.delete(item);
        if (r.status === 'passed') run.passed(item, r.ms);
        else if (r.status === 'skipped') run.skipped(item);
        else if (r.status === 'failed') run.failed(item, r.messages, r.ms);
        else run.errored(item, r.messages, r.ms);
      }
      const seen = new Set(settled.keys());
      for (const { pick, file } of here) {
        const rel = this.tree.file(file)?.rel ?? '';
        const entry = report?.files.get(kind === 'go' ? path.posix.dirname(rel) : rel);
        if (!pick.names && report && entry && !entry.error && kind !== 'go') this.tree.prune(file, seen);
        const left = (pick.names ? [...waiting].filter((i) => this.tree.fileOf(i) === file) : [...this.tree.leaves(file), ...[...waiting].filter((i) => this.tree.fileOf(i) === file)]).filter((i) => !seen.has(i));
        if (entry?.error) {
          const message = new vscode.TestMessage(entry.error);
          const at = this.location(file, entry.at) ?? new vscode.Location(file.uri as vscode.Uri, new vscode.Position(0, 0));
          message.location = at;
          // go: the error is the package's, shown once at its line's file.
          if (kind !== 'go' || !entry.at || entry.at.file === rel) run.errored(file, message);
        }
        const why = entry?.error ? `The file did not run to its end: ${entry.error.split('\n').find((l) => l.trim()) ?? ''}` : !report || !entry ? (problem ?? 'The run ended without a result for this test.') : entry.cut ? `The package's tests ended before this one: ${entry.cut}` : undefined;
        for (const item of new Set(left)) {
          waiting.delete(item);
          // A declaration whose rows have results is shown by them; so is a suite.
          if (item === file && (entry?.error || file.children.size > 0)) continue;
          if (item.children.size > 0) continue;
          if (why) run.errored(item, new vscode.TestMessage(why));
          else {
            run.skipped(item);
            if (item !== file) run.appendOutput(toTerminal(`The runner did not run "${printable(item.label)}" of ${printable(rel)}.\n`));
          }
        }
      }
    };
  }

  private message(item: vscode.TestItem, c: CaseResult): vscode.TestMessage {
    const text = c.message || 'The test failed.';
    const m = c.expected !== undefined && c.actual !== undefined ? vscode.TestMessage.diff(text, c.expected, c.actual) : new vscode.TestMessage(text);
    const at = this.location(item, c.at) ?? (item.uri && item.range ? new vscode.Location(item.uri, item.range.start) : undefined);
    if (at) m.location = at;
    return m;
  }

  /** A place in a file of the folder; the report's paths were already held to it. */
  private location(item: vscode.TestItem, at: At | undefined): vscode.Location | undefined {
    const file = this.tree.fileOf(item);
    const m = file && this.tree.file(file);
    if (!m || !at || !Number.isInteger(at.line) || at.line < 1) return undefined;
    const uri = at.file === m.rel && file.uri ? file.uri : vscode.Uri.joinPath(m.folder.uri, ...at.file.split('/'));
    return new vscode.Location(uri, new vscode.Position(at.line - 1, 0));
  }
}

/** "npx --yes vitest run", or "Vitest: npm test --" when the command does not say what it runs. */
function describeRunner(kind: TestKind, configured: string): string {
  const command = printable(runnerTemplate(kind, configured).replaceAll('{tests}', '').replace(/\s+/g, ' ').trim());
  return command.toLowerCase().includes(KIND_NAMES[kind].toLowerCase()) ? command : `${KIND_NAMES[kind]}: ${command}`;
}

/** Whether a result is of what was asked for: a filter can match more than the names it was made of. */
function chosen(pick: Picked, names: readonly string[]): boolean {
  if (!pick.names || pick.names.some((n) => n.segs.some((s) => s.opaque))) return true;
  return pick.names.some((n) => n.segs.length <= names.length && n.segs.every((s, i) => segMatches(s, names[i] as string)));
}
