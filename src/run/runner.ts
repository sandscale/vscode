// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Runs a command in the folder's sandbox: finds or starts the sandbox, sends what changed in the
// folder, follows the output live and ends with an exit code. One sandbox per folder, reused. The
// files here stay the source of truth; every start, upload and command is decided by the server.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { ApprovalPendingError, type CreateSandboxOptions, type Sandbox, type Sandscale, type VaultEnvRef } from '@sandscale/sdk';
import { readSettings, type App } from '../app';
import { errorLine, explain, personRequiredText, shortId } from '../model';
import { startBox, startOptions, valuesOf } from '../defaults/apply';
import type { ProjectDefaults } from '../defaults/read';
import { allowVault, capIdle, idleChosen, sendTokenFiles, settleRepoSettings, vaultRefusal } from '../repo';
import { git, listFolder, repoAddress, templateFor, type Candidate } from '../project';
import { NotSignedInError } from '../session';
import { OutputTerminal } from '../terminal';
import { checkOrigin, safeLink } from '../urls';
import { connectionLost, followRun, type FollowOptions, type OutputStream } from './follow';
import { endOf, Lifetimes } from './lifetime';
import { Cancelled, hashOf, printable, removeCommands, syncFolder, type Lines, type Manifest, type SyncResult } from './sync';

/** A sandbox kept for a folder between runs. */
export interface FolderBox {
  id: string;
  region?: string;
  /** Where the folder is in the sandbox. */
  workdir: string;
  /** When the folder was last sent (ms). */
  syncedAt: number;
  /** Started by Run in Sandscale with the idle time; one the person made keeps the lifetime they chose. */
  managed?: boolean;
  /** The project's idle time and a hash of the project defaults it was started with. */
  idleMinutes?: number;
  defaults?: string;
}

/** The project's own settings for new sandboxes (src/defaults/ui.ts). */
export interface ProjectHook {
  /** What a new sandbox of the folder starts with; throws when the person has to decide first. */
  forRun(client: Sandscale, folder: vscode.WorkspaceFolder, line: (text: string) => void): Promise<ProjectDefaults>;
  /** A hash of what the folder's file says now. */
  hash(folder: vscode.WorkspaceFolder): Promise<string>;
  /** What a sandbox of the folder was started with, for the offer to save it. */
  started(folder: vscode.WorkspaceFolder, boxId: string, values: ProjectDefaults): void;
}

/** Where a run's output goes: a terminal, a task's terminal or the Debug Console. */
export interface RunSink extends Lines {
  write(text: string, stream?: OutputStream): void;
  onCancel?: () => void;
}

export interface RunSpec {
  folder: vscode.WorkspaceFolder;
  /** The command line, given to `sh -lc` as it is. */
  command: string;
  title: string;
  languageId?: string;
  /** Directory of the folder to run in (relative, forward slashes). */
  cwd?: string;
  /** Plain variables of the command. */
  env?: Record<string, string>;
  /** Vault secrets the sandbox is started with, by reference. */
  vault?: VaultEnvRef[];
  template?: string;
  /** Ports its server listens on, forwarded to this computer while it runs. */
  ports?: number[];
  /** False: run in the sandbox as it is, without sending the folder's changes first. */
  upload?: boolean;
  /** Done before each run of a terminal (saves the open file). */
  before?: () => Promise<void>;
}

export interface RunOutcome {
  exitCode: number;
  runId?: string;
  box?: FolderBox;
  client: Sandscale;
  durationMs: number;
  /** The person stopped it. */
  stopped?: boolean;
}

/** A run going on now, for Stop Run. */
export interface ActiveRun {
  title: string;
  command: string;
  startedAt: number;
  stop: () => void;
}

export const RUN_TIMEOUT_SECONDS = 3600;
/** The exit code of a run the person stopped (128 + SIGINT, as a shell says it). */
export const STOPPED = 130;
const GONE = new Set(['not_found', 'sandbox_not_found', 'instance_not_active', 'instance_not_found', 'sandbox_gone']);

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

/** Whether the server says the sandbox is over (then the folder goes to a new one, no error). */
export function boxGone(e: unknown): boolean {
  const err = (e && typeof e === 'object' ? e : {}) as { status?: unknown; code?: unknown };
  return err.status === 404 || err.status === 410 || (typeof err.code === 'string' && GONE.has(err.code));
}

/** A failure in one line of a terminal: plain words, what to do next and where. */
export function failureLine(e: unknown, consoleUrl: string): string {
  if (e instanceof ApprovalPendingError) {
    return `Sandscale: this waits for an approval: ${e.message} ${safeLink(e.consoleUrl) ? `Decide it at ${safeLink(e.consoleUrl)}, then run this again.` : 'Decide it in the console, then run this again.'}`;
  }
  const person = personRequiredText(e);
  if (person) return person;
  if (e instanceof NotSignedInError) return 'Sandscale: you are not signed in, so nothing was run.';
  if (e && typeof e === 'object' && (e as { status?: unknown }).status === undefined && !connectionLost(e)) return `Sandscale: ${errorLine(e)}`;
  const x = explain(connectionLost(e) && (e as { status?: unknown }).status === undefined ? { status: 0, message: errorLine(e) } : e);
  return `Sandscale: ${x.text}${x.billing ? ` ${consoleUrl}/billing` : ''}`;
}

/** "3.2 s", "2 min 5 s": how long a run took. */
export function took(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** "api-tests (2 vCPU, 4 GB, us1)". */
export function boxLine(b: Sandbox): string {
  const size = [b.cpuCount ? `${b.cpuCount} vCPU` : '', b.memoryMb ? (b.memoryMb >= 1024 ? `${Math.round((b.memoryMb / 1024) * 10) / 10} GB` : `${b.memoryMb} MB`) : '', b.region ?? ''].filter(Boolean).join(', ');
  const name = b.name || b.metadata?.name || `${(b.template ?? b.templateId ?? 'sandbox').replace(/^builtin:/, '')} ${shortId(b.id)}`;
  return `${printable(name)}${size ? ` (${size})` : ''}`;
}

export class Runner {
  readonly lifetimes: Lifetimes;
  private readonly runs = new Set<ActiveRun>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** The organization's longest lifetime, read once. */
  private maxTtl?: Promise<number | undefined>;
  /** How a dropped output stream is retried (tests make it short). */
  followOptions: Pick<FollowOptions, 'delays' | 'sleep'> = {};

  /** Set by the forwarded ports: called when a run starts in a sandbox; what it answers, when it ended. */
  duringRun?: (box: FolderBox, spec: RunSpec, line: (text: string, failed?: boolean) => void) => () => void;

  /** Set by the project defaults. */
  project?: ProjectHook;

  constructor(private readonly app: App) {
    this.lifetimes = new Lifetimes((l) => app.log(l));
  }

  private get state(): vscode.Memento {
    return this.app.context.workspaceState;
  }

  /** A task with its own template or Vault secrets has its own sandbox: neither can be changed later. */
  private key(folder: vscode.WorkspaceFolder, spec: Pick<RunSpec, 'template' | 'vault'> = {}): string {
    const own = spec.template || spec.vault?.length ? `#${hashOf(new TextEncoder().encode(JSON.stringify([spec.template ?? '', spec.vault ?? []])))}` : '';
    return `sandscale.box:${folder.uri.toString()}${own}`;
  }

  private manifestKey(key: string): string {
    return key.replace(/^sandscale\.box:/, 'sandscale.sent:');
  }

  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve()).then(fn, fn);
    this.locks.set(key, run.catch(() => undefined));
    return run;
  }

  /** The runs going on now, oldest first. */
  get active(): ActiveRun[] {
    return [...this.runs];
  }

  /** The person's setting, else what the project says, else the setting's default. */
  private async idleSeconds(client: Sandscale, project?: number): Promise<number> {
    this.maxTtl ??= client.capabilities().then(
      (c) => c.limits?.maxTtlSeconds,
      () => {
        this.maxTtl = undefined;
        return undefined;
      },
    );
    const wanted = (idleChosen() ? readSettings().idleMinutes : (project !== undefined ? capIdle(project) : readSettings().idleMinutes)) * 60;
    const max = await this.maxTtl;
    return max && max > 0 ? Math.min(wanted, max) : wanted;
  }

  /** The folder's sandbox, started (and the folder sent) when there is none running. */
  async boxFor(client: Sandscale, folder: vscode.WorkspaceFolder, languageId: string | undefined, out: Lines, spec: Partial<RunSpec> = {}, cancelled: () => boolean = () => false): Promise<FolderBox> {
    return (await this.prepare(client, folder, languageId, out, spec, cancelled)).box;
  }

  private prepare(client: Sandscale, folder: vscode.WorkspaceFolder, languageId: string | undefined, out: Lines, spec: Partial<RunSpec>, cancelled: () => boolean): Promise<{ box: FolderBox; record: Sandbox }> {
    const key = this.key(folder, spec);
    // One at a time per sandbox: two runs started together share it instead of starting two.
    return this.locked(key, async () => {
      // What the folder asks for waits for a yes: its settings, and the Vault secrets of a task.
      await settleRepoSettings();
      if (spec.vault?.length && !(await allowVault(this.state, folder, spec.vault, spec.title ?? spec.command ?? 'a task'))) throw new Error(vaultRefusal(spec.vault));
      const kept = readSettings().keepSandbox ? this.state.get<FolderBox>(key) : undefined;
      if (kept) {
        try {
          return await this.reuse(client, folder, key, kept, out, spec, cancelled);
        } catch (e) {
          if (!boxGone(e)) throw e;
          // It ended: the folder here is the source of truth, so it goes to a new one.
        }
      }
      if (cancelled()) throw new Cancelled();
      return this.fresh(client, folder, key, languageId, out, spec, cancelled);
    });
  }

  private async reuse(client: Sandscale, folder: vscode.WorkspaceFolder, key: string, kept: FolderBox, out: Lines, spec: Partial<RunSpec>, cancelled: () => boolean): Promise<{ box: FolderBox; record: Sandbox }> {
    const region = kept.region ? { region: kept.region } : {};
    const record = await client.sandboxes.get(kept.id, region);
    if (record.status === 'paused') await client.sandboxes.resume(kept.id, region);
    else if (record.status !== 'running') throw Object.assign(new Error('The sandbox ended.'), { code: 'instance_not_active' });
    out.line(dim(`In ${boxLine(record)}`));
    if (kept.defaults !== undefined && this.project && (await this.project.hash(folder)) !== kept.defaults) {
      out.line(dim('The project defaults changed since this sandbox started; the next new one uses them.'));
    }
    if (spec.upload !== false) await this.send(client, folder, key, kept, out, cancelled);
    return { box: kept, record };
  }

  private async fresh(client: Sandscale, folder: vscode.WorkspaceFolder, key: string, languageId: string | undefined, out: Lines, spec: Partial<RunSpec>, cancelled: () => boolean): Promise<{ box: FolderBox; record: Sandbox }> {
    const settings = readSettings();
    const project = (await this.project?.forRun(client, folder, (l) => out.line(dim(printable(l))))) ?? {};
    const defaults = await this.project?.hash(folder);
    const template = spec.template || templateFor(languageId, settings.template || (project.template ?? ''));
    const own = new Set((spec.vault ?? []).map((r) => r.name));
    const vault = [...(spec.vault ?? []), ...(project.vault ?? []).filter((r) => !own.has(r.name))];
    out.line(dim(`Starting a ${template.replace(/^builtin:/, '')} sandbox...`));
    if (cancelled()) throw new Cancelled();
    const options: CreateSandboxOptions = {
      ...startOptions(project),
      template,
      timeoutSeconds: await this.idleSeconds(client, project.idleMinutes),
      ...(vault.length ? { vaultEnv: vault } : {}),
      ...(settings.region ? { region: settings.region } : {}),
      metadata: { started_from: 'vscode', folder: folder.name.slice(0, 60) },
    };
    const record = await startBox(client, options);
    const box: FolderBox = { id: record.id, workdir: '/workspace', syncedAt: 0, managed: true, ...(project.idleMinutes ? { idleMinutes: project.idleMinutes } : {}), ...(defaults !== undefined ? { defaults } : {}), ...(record.region ? { region: record.region } : {}) };
    // Known from here on, so a stopped first run does not leave a sandbox nobody remembers.
    if (settings.keepSandbox) await this.state.update(key, box);
    // A task with a sandbox of its own says there what it needs.
    if (!spec.template && !own.size) this.project?.started(folder, box.id, { ...valuesOf(options), ...(idleChosen() ? { idleMinutes: settings.idleMinutes } : {}) });
    out.line(dim(`In ${boxLine(record)}`));
    if (spec.upload !== false) await this.first(client, folder, key, box, out, cancelled);
    this.app.tree.refresh();
    this.app.folderBoxSeen?.(record);
    return { box, record };
  }

  /** First send: a clone through a source connection when the folder is a connected repository, else an upload. */
  private async first(client: Sandscale, folder: vscode.WorkspaceFolder, key: string, box: FolderBox, out: Lines, cancelled: () => boolean = () => false): Promise<SyncResult> {
    const root = folder.uri.fsPath;
    const cloned = await this.tryClone(client, root, box, out).catch((e: unknown) => {
      if (e instanceof ApprovalPendingError) throw e;
      out.line(dim(`Clone not used: ${errorLine(e)}. Uploading instead.`));
      return undefined;
    });
    if (cloned) await this.state.update(this.manifestKey(key), cloned);
    return this.send(client, folder, key, box, out, cancelled);
  }

  /** Sends what differs since the last send and remembers it. */
  private async send(client: Sandscale, folder: vscode.WorkspaceFolder, key: string, box: FolderBox, out: Lines, cancelled: () => boolean = () => false): Promise<SyncResult> {
    const selection = await listFolder(folder.uri.fsPath, undefined, { exclude: readSettings().syncExclude, sendTokenFiles: sendTokenFiles(this.state, folder) });
    const before = this.state.get<Manifest>(this.manifestKey(key));
    const result = await syncFolder(client, folder.uri.fsPath, box, selection, out, {
      ...(before ? { before } : {}),
      keep: (m) => this.state.update(this.manifestKey(key), m),
      cancelled,
    });
    box.syncedAt = Date.now();
    if (readSettings().keepSandbox || this.state.get(key)) await this.state.update(key, box);
    return result;
  }

  /**
   * A clone at the local commit, as a manifest: the files git says are unchanged are in the sandbox
   * as they are here. What git says changed is left out of it, so the send that follows uploads it,
   * and a tracked file deleted here is deleted there.
   */
  private async tryClone(client: Sandscale, root: string, box: FolderBox, out: Lines): Promise<Manifest | undefined> {
    let remote: string;
    let head: string;
    try {
      remote = (await git(root, ['remote', 'get-url', 'origin'])).trim();
      head = (await git(root, ['rev-parse', 'HEAD'])).trim();
      // The folder is part of a larger repository: its paths are not the clone's.
      if ((await git(root, ['rev-parse', '--show-prefix'])).trim() !== '') return undefined;
    } catch {
      return undefined;
    }
    const repo = repoAddress(remote);
    if (!repo || !/^[0-9a-f]{40,64}$/.test(head)) return undefined;
    const sources = (await client.sandboxes.sources().catch(() => [])).filter((s) => s.enabled && s.serves && s.sandboxGit !== 'off');
    for (const source of sources) {
      const repos = await client.sandboxes.sourceRepositories(source.id).catch(() => [] as string[]);
      const match = repos.find((r) => r.toLowerCase() === repo || repo.endsWith(`/${r.toLowerCase()}`));
      if (!match) continue;
      const dir = match.split('/').pop() ?? 'repo';
      out.line(dim(`Cloning ${printable(match)} through the source connection ${printable(source.name)}...`));
      const region = box.region ? { region: box.region } : {};
      const res = await client.sandboxes.gitClone(box.id, match, { connectionId: source.id, dir, ...region });
      if (res.exitCode !== 0) throw new Error(printable(res.stderr.trim().split('\n').pop() || `git clone exit ${res.exitCode}`));
      box.workdir = `/workspace/${dir}`;
      const checkout = await client.sandboxes.run(box.id, ['git', 'checkout', '-q', head], { workdir: box.workdir, timeoutSeconds: 120, ...region });
      const manifest: Manifest = { boxId: box.id, workdir: box.workdir, files: Object.create(null) as Manifest['files'] };
      if (checkout.exitCode !== 0) {
        // The local commit is not on the server: the whole folder goes up over the clone.
        out.line(dim('The local commit is not pushed; uploading the folder over the clone.'));
        return manifest;
      }
      const list = (s: string) => s.split('\0').filter(Boolean);
      const changed = new Set(list(await git(root, ['diff', '--name-only', '--no-renames', '-z', 'HEAD'])));
      const here = new Map((await listFolder(root)).files.map((f): [string, Candidate] => [f.rel, f]));
      const gone: string[] = [];
      for (const rel of list(await git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']))) {
        const f = here.get(rel);
        if (f && !changed.has(rel)) manifest.files[rel] = [f.size, f.mtimeMs ?? 0];
        else if (!f && changed.has(rel) && !(await exists(path.join(root, rel)))) gone.push(rel);
      }
      for (const cmd of removeCommands(gone)) await client.sandboxes.run(box.id, ['sh', '-c', cmd], { workdir: box.workdir, timeoutSeconds: 120, ...region });
      return manifest;
    }
    return undefined;
  }

  /** A new sandbox for the folder (what the person chose), the folder sent to it and kept for Run here. */
  async newFromFolder(folder: vscode.WorkspaceFolder, options: CreateSandboxOptions, out: Lines): Promise<FolderBox> {
    const client = this.app.requireClient();
    const key = this.key(folder);
    const record = await startBox(client, { ...options, metadata: { ...options.metadata, started_from: 'vscode', folder: folder.name.slice(0, 60) } });
    this.project?.started(folder, record.id, valuesOf(options));
    const box: FolderBox = { id: record.id, workdir: '/workspace', syncedAt: 0, ...(record.region ? { region: record.region } : {}) };
    out.line(`Sandbox ${record.id} is ${record.status}.`);
    return this.locked(key, async () => {
      await this.state.update(key, box);
      await this.first(client, folder, key, box, out);
      this.app.tree.refresh();
      return box;
    });
  }

  /**
   * Sends what changed in the folder since the last send to a sandbox (a new link, when the folder
   * was not linked to it, sends everything), and deletes there what it sent before and is gone
   * here. Returns how many files changed there.
   */
  async syncTo(folder: vscode.WorkspaceFolder, target: { id: string; region?: string }, out: Lines): Promise<number> {
    const client = this.app.requireClient();
    const key = this.key(folder);
    return this.locked(key, async () => {
      const kept = this.state.get<FolderBox>(key);
      const box: FolderBox = kept && kept.id === target.id ? kept : { id: target.id, workdir: '/workspace', syncedAt: 0, ...(target.region ? { region: target.region } : {}) };
      const r = await this.send(client, folder, key, box, out);
      await this.state.update(key, box);
      if (r.sent + r.removed === 0) out.line('Nothing changed since the last send.');
      return r.sent + r.removed;
    });
  }

  /** The sandbox a folder is linked to (the last one sent to), if any. */
  linked(folder: vscode.WorkspaceFolder): FolderBox | undefined {
    return this.state.get<FolderBox>(this.key(folder));
  }

  /** The record of the open folder's sandbox, for the status bar; undefined when it has none or it ended. */
  async folderBox(client: Sandscale): Promise<Sandbox | undefined> {
    const active = vscode.window.activeTextEditor ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri) : undefined;
    const folder = active ?? vscode.workspace.workspaceFolders?.[0];
    const kept = folder && this.linked(folder);
    if (!kept) return undefined;
    try {
      return await client.sandboxes.get(kept.id, kept.region ? { region: kept.region } : {});
    } catch (e) {
      if (boxGone(e)) return undefined;
      throw e;
    }
  }

  /**
   * The client, after the sign-in the person's click asked for when they are signed out. The
   * sign-in address is asked first: when it cannot be reached this fails in one line and nothing opens.
   */
  async signedIn(): Promise<Sandscale> {
    if (!this.app.session.user) {
      await this.app.session.endpoints();
      await vscode.commands.executeCommand('sandscale.signIn', { forRun: true });
      if (!this.app.session.user) throw new NotSignedInError();
    }
    return this.app.requireClient();
  }

  /**
   * Runs a command and writes its output to `sink`; the caller writes the end. Throws only when the
   * command did not run (or its output was lost).
   */
  async execute(spec: RunSpec, sink: RunSink): Promise<RunOutcome> {
    if (!vscode.workspace.isTrusted) throw new Error('Run in Sandscale is off in an untrusted folder.');
    const started = Date.now();
    const abort = new AbortController();
    let kill: (() => Promise<unknown>) | undefined;
    let killed: Promise<unknown> | undefined;
    const stop = () => {
      if (abort.signal.aborted) return;
      killed = kill?.();
      abort.abort();
    };
    sink.onCancel = stop;
    const active: ActiveRun = { title: spec.title, command: spec.command, startedAt: started, stop };
    this.track(active, true);
    try {
      sink.line(`\x1b[1m$ ${printable(spec.command)}\x1b[0m`);
      const client = await this.signedIn();
      const outcome = (exitCode: number, more: Partial<RunOutcome> = {}): RunOutcome => ({ exitCode, client, durationMs: Date.now() - started, ...more });
      const cancelled = () => abort.signal.aborted;
      let ready: { box: FolderBox; record: Sandbox };
      try {
        ready = await this.prepare(client, spec.folder, spec.languageId, sink, spec, cancelled);
      } catch (e) {
        if (e instanceof Cancelled) return outcome(STOPPED, { stopped: true });
        throw e;
      }
      if (cancelled()) return outcome(STOPPED, { stopped: true });
      const { box, record } = ready;
      const region = box.region ? { region: box.region } : {};
      const idle = await this.idleSeconds(client, box.idleMinutes);
      const end = await this.lifetimes.hold(client, box, RUN_TIMEOUT_SECONDS + idle, endOf(record));
      if (end !== undefined && end - Date.now() < RUN_TIMEOUT_SECONDS * 1000 && end - Date.now() < idle * 1000) {
        sink.line(dim(`This sandbox ends in ${Math.max(1, Math.round((end - Date.now()) / 60_000))} min (the longest it may run); the next run after that starts a new one.`));
      }
      let lost = false;
      const released = this.duringRun?.(box, spec, (text, failed) => sink.line(failed ? `\x1b[33m${printable(text)}\x1b[0m` : dim(text)));
      try {
        const handle = await client.sandboxes.startCommand(box.id, ['sh', '-lc', spec.command], {
          workdir: spec.cwd ? `${box.workdir}/${spec.cwd}` : box.workdir,
          timeoutSeconds: RUN_TIMEOUT_SECONDS,
          ...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
          ...region,
        });
        const runId = handle.runId;
        kill = () => handle.kill();
        if (cancelled()) killed ??= kill();
        try {
          const done = await followRun(client, box, runId, { onOutput: (d, stream) => sink.write(d, stream), signal: abort.signal, ...this.followOptions });
          if (!done) {
            lost = true;
            sink.line(red('The output was interrupted; the command is still running in the sandbox. Its output is under Commands of the sandbox in the Sandscale view.'));
            return outcome(1, { runId, box });
          }
          if (typeof done.raw.error === 'string' && done.raw.error) sink.line(red(printable(done.raw.error)));
          if (done.timedOut) sink.line(red('The command reached its time limit.'));
          if (done.oomKilled) sink.line(red('The command ran out of memory.'));
          for (const n of notices(done.raw)) sink.line(dim(n));
          return outcome(done.exitCode ?? 1, { runId, box });
        } catch (e) {
          if (!(e instanceof Cancelled)) throw e;
          try {
            await withTimeout(killed ?? Promise.resolve(), 10_000);
          } catch {
            lost = true;
            sink.line(red('Sandscale did not confirm the stop; the command may run until its sandbox ends.'));
          }
          return outcome(STOPPED, { runId, box, stopped: true });
        }
      } finally {
        // A command that may still run keeps its ports, until its sandbox ends.
        if (!lost) released?.();
        if (lost) this.lifetimes.abandon(box);
        else void this.lifetimes.release(client, box, idle).then(() => this.app.refreshStatus());
      }
    } finally {
      this.track(active, false);
      this.app.tree.refresh();
      void this.app.refreshStatus();
    }
  }

  /**
   * Several commands of one job in the folder's sandbox: it is started and sent to like for a run,
   * kept while `work` goes on, and Stop Run aborts the signal. Undefined when it was stopped before
   * `work` began.
   */
  async inBox<T>(spec: Pick<RunSpec, 'folder' | 'command' | 'title' | 'languageId'>, sink: RunSink, work: (at: { client: Sandscale; box: FolderBox; signal: AbortSignal }) => Promise<T>): Promise<T | undefined> {
    if (!vscode.workspace.isTrusted) throw new Error('Run in Sandscale is off in an untrusted folder.');
    const abort = new AbortController();
    const stop = () => abort.abort();
    sink.onCancel = stop;
    const active: ActiveRun = { title: spec.title, command: spec.command, startedAt: Date.now(), stop };
    this.track(active, true);
    try {
      const client = await this.signedIn();
      const cancelled = () => abort.signal.aborted;
      const { box, record } = await this.prepare(client, spec.folder, spec.languageId, sink, {}, cancelled);
      if (cancelled()) return undefined;
      const idle = await this.idleSeconds(client);
      await this.lifetimes.hold(client, box, RUN_TIMEOUT_SECONDS + idle, endOf(record));
      try {
        return await work({ client, box, signal: abort.signal });
      } finally {
        void this.lifetimes.release(client, box, idle).then(() => this.app.refreshStatus());
      }
    } catch (e) {
      if (e instanceof Cancelled) return undefined;
      throw e;
    } finally {
      this.track(active, false);
      this.app.tree.refresh();
      void this.app.refreshStatus();
    }
  }

  private track(run: ActiveRun, on: boolean): void {
    if (on) this.runs.add(run);
    else this.runs.delete(run);
    void vscode.commands.executeCommand('setContext', 'sandscale.running', this.runs.size > 0);
  }

  /** Runs a command with its output in a terminal of its own; the terminal can run it again. */
  async runInTerminal(spec: RunSpec): Promise<number> {
    const term = this.openTerminal(spec.title);
    term.onRerun = () => void this.runTo(spec, term);
    return this.runTo(spec, term);
  }

  /** One run in a terminal, its end written; a failure is one line and exit code 1. */
  async runTo(spec: RunSpec, term: OutputTerminal): Promise<number> {
    const started = Date.now();
    try {
      await spec.before?.();
      const r = await this.execute(spec, term);
      term.end(r.exitCode, { took: took(r.durationMs), ...(r.stopped ? { stopped: true } : {}) });
      return r.exitCode;
    } catch (e) {
      this.app.log(explain(e).details);
      term.line(red(this.failure(e)));
      term.end(1, { took: took(Date.now() - started) });
      return 1;
    }
  }

  failure(e: unknown): string {
    let base = '';
    try {
      base = checkOrigin(readSettings().consoleUrl, 'sandscale.consoleUrl');
    } catch {
      // an invalid setting: the line has no link
    }
    return failureLine(e, base);
  }

  openTerminal(title: string): OutputTerminal {
    const term = new OutputTerminal();
    const t = vscode.window.createTerminal({ name: `Sandscale: ${printable(title)}`, pty: term, iconPath: new vscode.ThemeIcon('cloud') });
    t.show(true);
    return term;
  }
}

function notices(raw: Record<string, unknown>): string[] {
  return (Array.isArray(raw.notices) ? raw.notices : []).map((n) => String((n as { message?: unknown })?.message ?? '')).filter(Boolean).map(printable);
}

async function exists(file: string): Promise<boolean> {
  const fs = await import('node:fs/promises');
  return fs.lstat(file).then(
    () => true,
    () => false,
  );
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_r, reject) => (t = setTimeout(() => reject(new Error('timeout')), ms)))]).finally(() => clearTimeout(t));
}
