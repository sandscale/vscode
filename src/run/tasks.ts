// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Tasks in Sandscale. Three ways, none of which changes another task: a task of type "sandscale" in
// tasks.json (its own command, or `task`: the label of another task whose command line is taken),
// the project's scripts and targets offered in Run Task, and the command Run a Task in Sandscale.
// (tasks.json has no way to send any other task type here: "runOn" takes only "default" and
// "folderOpen", and an extension cannot add a property to a task type it does not own.)

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { stepPick } from '../steps';
import { portsOf } from '../ports/declared';
import { OutputTerminal } from '../terminal';
import { cwdOf, envOf, fillIn, makeTargets, npmScripts, refusedLine, shellLine, vaultOf, type TaskArg } from './commandline';
import type { Runner, RunSpec } from './runner';
import { printable } from './sync';

export const TASK_TYPE = 'sandscale';

/** A task of type "sandscale" as tasks.json holds it. */
export interface SandscaleTask extends vscode.TaskDefinition {
  command?: string;
  /** The label of another task of this folder. */
  task?: string;
  cwd?: string;
  env?: Record<string, string>;
  vault?: Record<string, string>;
  template?: string;
  upload?: boolean;
  ports?: number[];
}

const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

function openFile(): string | undefined {
  const uri = vscode.window.activeTextEditor?.document.uri;
  return uri?.scheme === 'file' ? uri.fsPath : undefined;
}

/** The names a task answers to: its label, and "npm: test" the way the picker shows it. */
function namesOf(t: vscode.Task): string[] {
  const type = t.definition.type;
  const script = typeof t.definition.script === 'string' ? t.definition.script : undefined;
  return [t.name, `${t.source}: ${t.name}`, `${type}: ${t.name}`, ...(script ? [script, `${type}: ${script}`, `${type} run ${script}`] : [])];
}

/** The task a `task` reference means: by label, in this folder first; never another Sandscale task. */
export function findTask(tasks: readonly vscode.Task[], label: string, folder: vscode.WorkspaceFolder): vscode.Task | undefined {
  const own = (t: vscode.Task) => typeof t.scope === 'object' && t.scope.uri.toString() === folder.uri.toString();
  const hits = tasks.filter((t) => t.definition.type !== TASK_TYPE && namesOf(t).includes(label) && (own(t) || typeof t.scope !== 'object'));
  return hits.find((t) => t.name === label && own(t)) ?? hits.find(own) ?? hits[0];
}

export interface Retargeted {
  command: string;
  cwd: string;
  env: Record<string, string>;
  refused: string[];
}

/** Why a task cannot run in a sandbox, or undefined when it can. */
export function whyNot(t: vscode.Task): string | undefined {
  if (t.execution instanceof vscode.ShellExecution) return shellLine(t.execution as { commandLine?: string; command?: TaskArg; args?: TaskArg[] }) ? undefined : 'it has no command line';
  if (t.execution instanceof vscode.ProcessExecution) return 'it starts a program on this computer directly; make it a shell task';
  return 'an extension runs it; only shell tasks have a command line to send';
}

/** A shell task's command line, directory and plain variables, for the sandbox. */
export function retarget(t: vscode.Task, folder: vscode.WorkspaceFolder, workdir: string, file?: string): Retargeted {
  const no = whyNot(t);
  if (no) throw new Error(`The task ${printable(t.name)} cannot run in Sandscale: ${no}.`);
  const e = t.execution as vscode.ShellExecution;
  const line = shellLine(e as { commandLine?: string; command?: TaskArg; args?: TaskArg[] }) as string;
  const root = folder.uri.fsPath;
  const where = { root, workdir, ...(file ? { file } : {}) };
  const { env, refused } = envOf(e.options?.env);
  for (const k of Object.keys(env)) env[k] = fillIn(env[k] as string, where);
  return { command: fillIn(line, where), cwd: cwdOf(e.options?.cwd, root), env, refused };
}

/** Where the folder will be in its sandbox (a clone is in a directory of its own). */
function workdirOf(runner: Runner, folder: vscode.WorkspaceFolder): string {
  return runner.linked(folder)?.workdir ?? '/workspace';
}

/** What a task of type "sandscale" runs. The task it names is looked up when it runs, not when it is listed. */
export async function specOf(runner: Runner, def: SandscaleTask, folder: vscode.WorkspaceFolder, title: string, fetchTasks: () => Thenable<vscode.Task[]> = () => vscode.tasks.fetchTasks()): Promise<{ spec: RunSpec; refused: string[] }> {
  const vault = vaultOf(def.vault);
  const own = envOf(def.env);
  const common = {
    folder,
    title,
    ...(vault.length ? { vault } : {}),
    ...(typeof def.template === 'string' && def.template ? { template: def.template } : {}),
    ...(def.upload === false ? { upload: false } : {}),
    ports: portsOf(def.ports),
  };
  if (typeof def.command === 'string' && def.command.trim()) {
    const cwd = cwdOf(def.cwd, folder.uri.fsPath);
    return { spec: { ...common, command: def.command, ...(cwd ? { cwd } : {}), env: own.env }, refused: own.refused };
  }
  if (typeof def.task !== 'string' || !def.task) throw new Error('This task needs "command", or "task" with the label of another task.');
  const other = findTask(await fetchTasks(), def.task, folder);
  if (!other) throw new Error(`There is no task ${printable(def.task)} in this folder.`);
  const r = retarget(other, folder, workdirOf(runner, folder), openFile());
  const cwd = def.cwd !== undefined ? cwdOf(def.cwd, folder.uri.fsPath) : r.cwd;
  return { spec: { ...common, command: r.command, ...(cwd ? { cwd } : {}), env: { ...r.env, ...own.env } }, refused: [...r.refused, ...own.refused] };
}

function folderOfTask(task: vscode.Task): vscode.WorkspaceFolder | undefined {
  const scope = task.scope;
  return scope && typeof scope === 'object' ? scope : vscode.workspace.workspaceFolders?.[0];
}

/** The terminal of a task: it ends with the command's exit code, 1 when Sandscale could not run it. */
export function taskExecution(runner: Runner, title: string, spec: () => Promise<{ spec: RunSpec; refused: string[] }>): vscode.CustomExecution {
  return new vscode.CustomExecution(async () => {
    const term = new OutputTerminal(true);
    // Started once the editor listens, so not even a failure at once is missed.
    term.onOpen = () =>
      void (async () => {
        let s: RunSpec;
        try {
          const r = await spec();
          const line = refusedLine(r.refused);
          if (line) term.line(yellow(line));
          s = r.spec;
        } catch (e) {
          term.line(`\x1b[31m${runner.failure(e)}\x1b[0m`);
          term.end(1);
          return;
        }
        await runner.runTo({ ...s, title }, term);
      })();
    return term;
  });
}

/** A `sandscale` task of tasks.json, with something to run it. Problem matchers and groups stay as written there. */
export function resolveTask(runner: Runner, task: vscode.Task): vscode.Task | undefined {
  const def = task.definition as SandscaleTask;
  if (typeof def.command !== 'string' && typeof def.task !== 'string') return undefined;
  const folder = folderOfTask(task);
  if (!folder) return undefined;
  return new vscode.Task(def, folder, task.name, TASK_TYPE, taskExecution(runner, task.name, () => specOf(runner, def, folder, task.name)), task.problemMatchers);
}

async function text(file: string): Promise<string | undefined> {
  try {
    const st = await fs.lstat(file);
    return st.isFile() && st.size <= 1024 * 1024 ? await fs.readFile(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

async function present(root: string, ...names: string[]): Promise<boolean> {
  for (const n of names) if ((await text(path.join(root, n))) !== undefined) return true;
  return false;
}

/** The commands a project shows: package.json scripts, Makefile targets, Go tests and pytest. Read, never run. */
export async function detect(root: string): Promise<{ command: string; matcher?: string }[]> {
  const out: { command: string; matcher?: string }[] = [];
  const pkg = await text(path.join(root, 'package.json'));
  if (pkg !== undefined) {
    const lock = (await present(root, 'pnpm-lock.yaml')) ? 'pnpm' : (await present(root, 'yarn.lock')) ? 'yarn' : (await present(root, 'bun.lock', 'bun.lockb')) ? 'bun' : 'npm';
    out.push(...npmScripts(pkg, lock).map(({ command }) => ({ command })));
  }
  for (const name of ['GNUmakefile', 'makefile', 'Makefile']) {
    const mk = await text(path.join(root, name));
    if (mk === undefined) continue;
    out.push(...makeTargets(mk).map((t) => ({ command: `make ${t}` })));
    break;
  }
  if (await present(root, 'go.mod')) out.push({ command: 'go test ./...', matcher: '$go' });
  const pyproject = await text(path.join(root, 'pyproject.toml'));
  if ((pyproject !== undefined && /^\[tool\.pytest/m.test(pyproject)) || (await present(root, 'pytest.ini', 'conftest.py', 'tests/conftest.py'))) out.push({ command: 'python3 -m pytest' });
  return out;
}

/**
 * The detected tasks. They have no group on purpose: a build or test group would put them next to
 * the person's own in Run Build Task and change what that key does.
 */
export async function provideTasks(runner: Runner): Promise<vscode.Task[]> {
  if (!vscode.workspace.isTrusted) return [];
  const out: vscode.Task[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== 'file') continue;
    for (const d of await detect(folder.uri.fsPath)) {
      const def: SandscaleTask = { type: TASK_TYPE, command: d.command };
      const t = new vscode.Task(def, folder, d.command, 'Sandscale', taskExecution(runner, d.command, () => specOf(runner, def, folder, d.command)), d.matcher ? [d.matcher] : []);
      t.detail = 'Runs in the folder\'s Sandscale sandbox';
      out.push(t);
    }
  }
  return out;
}

/** Run a Task in Sandscale: the folder's shell tasks, the picked one's command run in the sandbox. */
export async function pickTask(runner: Runner): Promise<RunSpec | undefined> {
  const tasks = (await vscode.tasks.fetchTasks()).filter((t) => t.definition.type !== TASK_TYPE && folderOfTask(t));
  if (!tasks.length) throw new Error('This folder has no tasks yet. Add one to .vscode/tasks.json, or use Run Command in Sandscale.');
  const items = tasks
    .map((t) => {
      const reason = whyNot(t);
      const line = t.execution instanceof vscode.ShellExecution ? shellLine(t.execution as { commandLine?: string; command?: TaskArg; args?: TaskArg[] }) : undefined;
      return { label: printable(t.name), description: reason ? `not in Sandscale: ${reason}` : printable((line ?? '').slice(0, 80)), value: t, available: !reason, ...(reason ? { reason } : {}) };
    })
    .sort((a, b) => Number(b.available) - Number(a.available));
  const r = await stepPick({ title: 'Run a task in Sandscale', placeholder: 'Its command runs in the folder\'s sandbox; tasks.json is not changed', items });
  if (!r || r === 'back') return undefined;
  const folder = folderOfTask(r.value) as vscode.WorkspaceFolder;
  const x = retarget(r.value, folder, workdirOf(runner, folder), openFile());
  return { folder, command: x.command, title: r.value.name, env: x.env, ...(x.cwd ? { cwd: x.cwd } : {}) };
}
