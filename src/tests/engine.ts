// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// One test run of one runner in one folder: the folder's sandbox, or that and copies of it. Every
// box works through its files, its output arrives live and its tests are marked when it is done.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import type { Sandscale } from '@sandscale/sdk';
import { readSettings, type App } from '../app';
import type { TestKind } from '../project';
import { followRun, type OutputStream } from '../run/follow';
import { boxGone, RUN_TIMEOUT_SECONDS, type FolderBox, type Runner, type RunSink } from '../run/runner';
import { settleRepoSettings } from '../repo';
import { Cancelled, printable } from '../run/sync';
import { balance, shardsSetting, unitOf, wantedShards } from './balance';
import type { ExtraBoxes } from './boxes';
import { collected, KIND_NAMES, listedGo, listStep, stepsFor, type Step } from './command';
import { parseReport } from './report';
import type { Picked, Report } from './types';

export interface Group {
  folder: vscode.WorkspaceFolder;
  kind: TestKind;
  picks: Picked[];
}

export interface Engine {
  app: App;
  runner: Runner;
  boxes: ExtraBoxes;
}

/** Takes the results of one command: its report, or why there is none. */
export type Mark = (picks: readonly Picked[], report: Report | undefined, problem?: string) => void;

const LANGUAGES: Record<TestKind, string> = { go: 'go', pytest: 'python', vitest: 'javascript', jest: 'javascript', node: 'javascript' };
const NOT_INSTALLED = /No module named|ModuleNotFoundError|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package) |MODULE_NOT_FOUND|no required module provides/;
/** Output of go test kept to be read as its report. */
const MAX_KEPT = 64 * 1024 * 1024;

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Whole lines of one box, each under the box's name; go's JSON is shown as go would print it. */
class ShardOutput {
  private readonly rest: Record<OutputStream, string> = { stdout: '', stderr: '' };
  private readonly kept: string[] = [];
  private size = 0;
  notInstalled = false;

  constructor(
    private readonly to: (text: string) => void,
    private readonly name: string,
    private readonly go: boolean,
  ) {}

  write(text: string, stream: OutputStream = 'stdout'): void {
    const lines = (this.rest[stream] + text).split('\n');
    this.rest[stream] = lines.pop() ?? '';
    // A line that never ends is shown in pieces.
    if (this.rest[stream].length > 64 * 1024 && !this.go) this.rest[stream] = (lines.push(this.rest[stream]), '');
    if (lines.length) this.show(lines);
  }

  line(text: string): void {
    this.to(`${this.name}${text}\n`);
  }

  /** Everything written so far (go: the report). */
  end(): string {
    for (const s of ['stdout', 'stderr'] as const) {
      if (this.rest[s]) this.show([this.rest[s]]);
      this.rest[s] = '';
    }
    return this.kept.join('\n');
  }

  private show(lines: string[]): void {
    let out = '';
    for (const raw of lines) {
      const l = this.go ? this.readable(raw) : raw;
      if (l === undefined) continue;
      if (!this.notInstalled && NOT_INSTALLED.test(l)) this.notInstalled = true;
      out += `${this.name}${l.replace(/\r$/, '')}\n`;
    }
    if (out) this.to(out);
  }

  private readable(line: string): string | undefined {
    if (!line.startsWith('{')) return line;
    let e: { Action?: unknown; Output?: unknown };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      return line;
    }
    if (this.size < MAX_KEPT) {
      this.kept.push(line);
      this.size += line.length;
    }
    const text = typeof e.Output === 'string' && (e.Action === 'output' || e.Action === 'build-output') ? e.Output.replace(/\n$/, '') : undefined;
    return text === undefined || text.startsWith('=== ') ? undefined : text;
  }
}

const timesKey = (g: Group) => `sandscale.tests.times:${g.folder.uri.toString()}|${g.kind}`;

/**
 * Runs the picks of a group and gives every command's results to `mark`. `parallel`: over several
 * boxes. True when nothing failed; undefined when it was stopped.
 */
export async function runGroup(engine: Engine, g: Group, parallel: boolean, sink: RunSink, mark: Mark): Promise<boolean | undefined> {
  const { app, runner, boxes } = engine;
  await settleRepoSettings();
  const settings = readSettings();
  const root = g.folder.uri.fsPath;
  const title = `${KIND_NAMES[g.kind]} tests`;
  const module = g.kind === 'go' ? await goModule(root) : '';
  const files = await Promise.all(g.picks.map(async (p) => ({ rel: p.rel, bytes: await fs.stat(path.join(root, p.rel)).then((s) => s.size, () => 0) })));
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let ok = true;
  const done = await runner.inBox({ folder: g.folder, command: title, title, languageId: LANGUAGES[g.kind] }, sink, async ({ client, box, signal }) => {
    const wanted = parallel ? wantedShards(shardsSetting(settings.testsShards), files.length, new Set(files.map((f) => unitOf(g.kind, f.rel))).size) : 1;
    let count = wanted;
    if (wanted > 1) {
      const room = await freeBoxes(client);
      if (room !== undefined && room + 1 < wanted) {
        count = room + 1;
        sink.line(yellow(`Your organization has room for ${plural(count, 'box', 'boxes')} now, so this run uses ${count} instead of ${wanted}.`));
      }
    } else if (parallel) sink.line(dim(shardsSetting(settings.testsShards) === 'auto' ? 'One box is enough for these files. Set sandscale.tests.shards to use more.' : 'These tests run in one box.'));
    let copies: string[] = [];
    const used: { id: string; own: boolean; runs: string[] }[] = [];
    try {
      if (count > 1) {
        sink.line(dim(`Copying the sandbox for ${plural(count, 'box', 'boxes')}...`));
        const got = await boxes.copies(client, box, { count: count - 1, signal, line: (l) => sink.line(yellow(l)), words: (e) => runner.failure(e) });
        copies = got.ids;
        if (got.separate && g.kind === 'pytest' && !settings.testsCommand.trim() && copies.length && !signal.aborted) copies = await withPytest(client, box, boxes, copies, sink);
        if (!signal.aborted && copies.length + 1 < count) sink.line(yellow(`This run uses ${plural(copies.length + 1, 'box', 'boxes')} instead of ${count}.`));
      }
      if (signal.aborted) return;
      const times = app.context.workspaceState.get<Record<string, number>>(timesKey(g)) ?? {};
      const shares = balance(g.kind, files, copies.length + 1, times);
      const learned: Record<string, number> = {};
      await Promise.all(
        [box.id, ...copies].map(async (boxId, i) => {
          const at: FolderBox = { ...box, id: boxId };
          const usage = { id: boxId, own: i > 0, runs: [] as string[] };
          used.push(usage);
          try {
            const mine = new Set(shares[i] ?? []);
            const picks = g.picks.filter((p) => mine.has(p.rel));
            if (!picks.length) return;
            const steps = stepsFor(g.kind, picks, `/tmp/sandscale-tests-${id}-${i}`, settings.testsCommand);
            const name = shares.length > 1 ? `\x1b[36mshard ${i + 1}:\x1b[0m ` : '';
            const fine = await work(engine, client, at, g, steps, name, module, signal, sink, mark, usage.runs, learned);
            if (!fine) ok = false;
            if (shares.length > 1 && !signal.aborted) sink.line(`${name}${bold(`${plural(picks.length, 'file')} done${fine ? '' : ', with failures'}`)}`);
          } finally {
            // A copy ends as soon as its share is done, not when the slowest is.
            if (i > 0 && !(await boxes.stop(boxId))) sink.line(yellow(`Sandscale did not confirm that box ${i + 1} stopped; it ends by itself within 10 minutes.`));
          }
        }),
      );
      if (Object.keys(learned).length) await app.context.workspaceState.update(timesKey(g), Object.fromEntries(Object.entries({ ...times, ...learned }).slice(-5000)));
    } finally {
      await boxes.stopAll(copies);
    }
    if (parallel && !signal.aborted) sink.line(dim(await summary(client, box, used)));
    return signal.aborted ? undefined : true;
  });
  return done ? ok : undefined;
}

/** How many more boxes the organization may run now, as the server counts them. */
async function freeBoxes(client: Sandscale): Promise<number | undefined> {
  const limits = await client.capabilities().then((c) => c.limits, () => undefined);
  if (!limits?.maxConcurrentBoxes || limits.runningBoxes === undefined) return undefined;
  return Math.max(0, limits.maxConcurrentBoxes - limits.runningBoxes);
}

/** Boxes made from a snapshot have the folder only: without pytest in it they are of no use. */
async function withPytest(client: Sandscale, box: FolderBox, boxes: ExtraBoxes, ids: string[], sink: RunSink): Promise<string[]> {
  const region = box.region ? { region: box.region } : {};
  const has = await client.sandboxes.run(ids[0] as string, ['python3', '-m', 'pytest', '--version'], { workdir: box.workdir, timeoutSeconds: 60, ...region }).then((r) => r.exitCode === 0, () => false);
  if (has) return ids;
  sink.line(yellow("pytest is installed outside the folder, and a snapshot holds only the folder, so the separate boxes don't have it."));
  await boxes.stopAll(ids);
  return [];
}

/** One box: its commands one after another. False when a test failed or something went wrong. */
async function work(engine: Engine, client: Sandscale, box: FolderBox, g: Group, steps: Step[], name: string, module: string, signal: AbortSignal, sink: RunSink, mark: Mark, runs: string[], learned: Record<string, number>): Promise<boolean> {
  const region = box.region ? { region: box.region } : {};
  let fine = true;
  for (const [i, step] of steps.entries()) {
    if (signal.aborted) return false;
    const out = new ShardOutput((t) => sink.write(t), name, g.kind === 'go');
    const where = { workdir: box.workdir, rels: step.picks.map((p) => p.rel) };
    out.line(bold(`$ ${printable(step.show)}`));
    if (step.coarse.length) out.line(yellow(`Some of the chosen tests have names only the run knows, so their whole file runs: ${step.coarse.slice(0, 5).map(printable).join(', ')}${step.coarse.length > 5 ? ', ...' : ''}`));
    let problem: string | undefined;
    let report: Report | undefined;
    let code = 1;
    try {
      const handle = await client.sandboxes.startCommand(box.id, ['sh', '-lc', step.command], { workdir: box.workdir, timeoutSeconds: RUN_TIMEOUT_SECONDS, ...region });
      runs.push(handle.runId);
      const kill = () => void handle.kill().catch(() => undefined);
      if (signal.aborted) kill();
      signal.addEventListener('abort', kill, { once: true });
      let lost = false;
      try {
        const end = await followRun(client, box, handle.runId, { onOutput: (d, s) => out.write(d, s), signal, ...engine.runner.followOptions });
        lost = !end;
        code = end?.exitCode ?? 1;
        if (!end) problem = 'The connection to Sandscale was lost before the tests ended.';
        else if (end.timedOut) problem = `The tests reached the time limit of ${RUN_TIMEOUT_SECONDS / 60} minutes.`;
        else if (end.oomKilled) problem = 'The tests ran out of memory.';
        else if (typeof end.raw.error === 'string' && end.raw.error) problem = printable(end.raw.error);
      } finally {
        signal.removeEventListener('abort', kill);
        if (lost) kill();
      }
      const text = out.end();
      if (!lost) {
        const source = step.report ? await readReport(client, box, step.report) : text;
        try {
          if (source !== undefined) report = parseReport(g.kind, source, where, module);
        } catch {
          problem ??= 'The test report could not be read.';
        }
      }
      if (report && !report.cases.length && !report.files.size) report = undefined;
      if (!report || code !== 0) problem ??= `The tests ended with exit code ${code}${report ? '' : ' and left no report'}; see the output.`;
    } catch (e) {
      out.end();
      if (e instanceof Cancelled || signal.aborted) return false;
      problem = boxGone(e) ? 'The sandbox ended before the tests did.' : engine.runner.failure(e);
      report = undefined;
    }
    if (signal.aborted) return false;
    if (problem && (!report || !/exit code/.test(problem))) out.line(yellow(problem));
    if (out.notInstalled && code !== 0) out.line(yellow(`The project's dependencies may be missing in the sandbox. Install them there once with Run a Command in Sandscale (for example ${g.kind === 'pytest' ? 'pip install pytest' : g.kind === 'go' ? 'go mod download' : 'npm ci'}).`));
    if (code !== 0 || !report) fine = false;
    for (const [file, f] of report?.files ?? []) {
      const whole = g.kind === 'go' ? step.picks.every((p) => !p.names || path.posix.dirname(p.rel) !== file) : step.picks.some((p) => p.rel === file && !p.names);
      if (f.ms !== undefined && !f.error && whole) learned[file] = Math.round(f.ms);
    }
    mark(step.picks, report, problem);
    // A box that is gone has nothing more to run in: the rest says the same.
    if (!report && problem && i < steps.length - 1 && !/exit code|time limit|memory|report/.test(problem)) {
      for (const s of steps.slice(i + 1)) mark(s.picks, undefined, problem);
      return false;
    }
  }
  return fine;
}

async function readReport(client: Sandscale, box: FolderBox, file: string): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await client.sandboxes.readFile(box.id, file, box.region ? { region: box.region } : {}));
  } catch {
    return undefined;
  }
}

/** The module path of the folder's go.mod: what a package's import path starts with. */
async function goModule(root: string): Promise<string> {
  const text = await fs.readFile(path.join(root, 'go.mod'), 'utf8').catch(() => '');
  return /^module[ \t]+"?([^\s"]+)/m.exec(text)?.[1] ?? '';
}

/** "3 boxes, 1.4 minutes of box time": from the times the server recorded, or only the boxes. */
async function summary(client: Sandscale, box: FolderBox, used: { id: string; own: boolean; runs: string[] }[]): Promise<string> {
  const region = box.region ? { region: box.region } : {};
  const boxes = `Sandscale: ${plural(used.length, 'box', 'boxes')}`;
  try {
    const ms = await Promise.all(
      used.map(async (u) => {
        if (u.own) {
          const b = await client.sandboxes.get(u.id, region);
          return b.startedAt && b.terminatedAt ? b.terminatedAt.getTime() - b.startedAt.getTime() : NaN;
        }
        const runs = await Promise.all(u.runs.map((r) => client.sandboxes.getRun(r, region)));
        return runs.reduce((n, r) => n + (typeof r.duration_ms === 'number' ? r.duration_ms : NaN), 0);
      }),
    );
    const minutes = ms.reduce((a, b) => a + b, 0) / 60_000;
    if (Number.isFinite(minutes)) return `${boxes}, ${minutes < 0.1 ? 'under 0.1' : minutes.toFixed(1)} minutes of box time.`;
  } catch {
    // the boxes alone, then
  }
  return `${boxes}.`;
}

/** The real names of a folder's tests, listed by the project's own runner in the folder's sandbox. Undefined: stopped, or the runner has no list. */
export async function listTests(engine: Engine, folder: vscode.WorkspaceFolder, kind: TestKind, rels: string[], sink: RunSink): Promise<Report | undefined> {
  await settleRepoSettings();
  const module = kind === 'go' ? await goModule(folder.uri.fsPath) : '';
  const base = `/tmp/sandscale-tests-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}-list`;
  const step = listStep(kind, rels, base, readSettings().testsCommand);
  if (!step) return undefined;
  return engine.runner.inBox({ folder, command: step.show, title: `List ${KIND_NAMES[kind]} tests`, languageId: LANGUAGES[kind] }, sink, async ({ client, box, signal }) => {
    const region = box.region ? { region: box.region } : {};
    sink.line(bold(`$ ${printable(step.show)}`));
    const handle = await client.sandboxes.startCommand(box.id, ['sh', '-lc', step.command], { workdir: box.workdir, timeoutSeconds: 600, ...region });
    const kill = () => void handle.kill().catch(() => undefined);
    signal.addEventListener('abort', kill, { once: true });
    let text = '';
    try {
      const end = await followRun(client, box, handle.runId, {
        onOutput: (d, s) => {
          sink.write(d, s);
          if (s === 'stdout' && text.length < MAX_KEPT) text += d;
        },
        signal,
        ...engine.runner.followOptions,
      });
      if (!end) {
        kill();
        throw new Error('The connection to Sandscale was lost before the tests were listed.');
      }
      const where = { workdir: box.workdir, rels };
      if (step.report) {
        const source = await readReport(client, box, step.report);
        if (source === undefined) throw new Error(`The tests could not be listed (exit code ${end.exitCode ?? 1}); see the output.`);
        return parseReport(kind, source, where, module);
      }
      const cases = kind === 'pytest' ? collected(text).map((c) => ({ ...c, status: 'skipped' as const })) : listedGo(text, module, rels);
      if (!cases.length && end.exitCode !== 0) throw new Error(`The tests could not be listed (exit code ${end.exitCode ?? 1}); see the output.`);
      return { cases, files: new Map() };
    } finally {
      signal.removeEventListener('abort', kill);
    }
  });
}
