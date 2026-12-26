// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Sends a folder to a sandbox: everything once, then only what differs. A manifest says what this
// extension put in the sandbox (path, size, time and hash); a file that changed is sent again, one
// that is gone here is deleted there, and nothing the extension did not send is ever touched. The
// folder here is the source of truth: without a manifest for the sandbox everything goes up again.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ApprovalPendingError, type Sandscale, type WriteEntry } from '@sandscale/sdk';
import { bytes } from '../model';
import { shq, type Candidate, type Selection } from '../project';
import { safeEntry, splitForArchives, tarGz, type TarFile } from './tar';

/** What was sent of one file: size, modification time (ms) and the start of its SHA-256. */
export type Sent = [size: number, mtimeMs: number, hash?: string];

export interface Manifest {
  /** The sandbox this is about; another sandbox starts from nothing. */
  boxId: string;
  workdir: string;
  files: Record<string, Sent>;
}

export interface Plan {
  send: Candidate[];
  /** Paths the extension sent before and that are gone here. */
  remove: string[];
  /** Files whose time changed but not their content: only the manifest is updated. */
  touched: Candidate[];
}

/** An archive stays under this, whatever its content compresses to (the server takes 64 MiB). */
export const ARCHIVE_BYTES = 60 * 1024 * 1024;
/** Below either, one plain upload is faster than an archive and its link. */
const SMALL_FILES = 50;
const SMALL_BYTES = 2 * 1024 * 1024;
const PLAIN_BATCH = 8 * 1024 * 1024;
const REMOVE_BATCH = 200;

export function hashOf(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('base64url').slice(0, 22);
}

/** Compares the folder with what was sent. `hash` is asked only for a file whose size or time changed. */
export async function planSync(files: readonly Candidate[], sent: Record<string, Sent>, hash: (rel: string) => Promise<string | undefined>): Promise<Plan> {
  const plan: Plan = { send: [], remove: [], touched: [] };
  const here = new Set<string>();
  for (const f of files) {
    here.add(f.rel);
    const was = Object.hasOwn(sent, f.rel) ? sent[f.rel] : undefined;
    if (!was) plan.send.push(f);
    else if (was[0] === f.size && was[1] === f.mtimeMs) continue;
    else if (was[0] === f.size && was[2] && was[2] === (await hash(f.rel))) plan.touched.push(f);
    else plan.send.push(f);
  }
  for (const rel of Object.keys(sent)) if (!here.has(rel)) plan.remove.push(rel);
  return plan;
}

/**
 * The commands that delete files in the sandbox: exact names from the manifest, each quoted, after
 * "--", run in the folder's own directory. Never a pattern.
 */
export function removeCommands(rels: readonly string[], becomesFile: ReadonlySet<string> = new Set()): string[] {
  const safe = rels.filter(safeEntry);
  const out: string[] = [];
  for (let i = 0; i < safe.length; i += REMOVE_BATCH) out.push(`rm -f -- ${safe.slice(i, i + REMOVE_BATCH).map((r) => shq(`./${r}`)).join(' ')}`);
  // A directory whose files are gone and whose name is a file now: removed only when empty.
  const dirs = new Set<string>();
  for (const r of safe) {
    const segs = r.split('/');
    for (let n = segs.length - 1; n > 0; n--) {
      const dir = segs.slice(0, n).join('/');
      if ([...becomesFile].some((f) => dir === f || dir.startsWith(`${f}/`))) dirs.add(dir);
    }
  }
  const deepest = [...dirs].sort((a, b) => b.length - a.length);
  for (let i = 0; i < deepest.length; i += REMOVE_BATCH) out.push(`rmdir -- ${deepest.slice(i, i + REMOVE_BATCH).map((r) => shq(`./${r}`)).join(' ')} 2>/dev/null || true`);
  return out;
}

export interface Lines {
  line(text: string): void;
}

/** A name as it may be written to a terminal: no control characters, so a file cannot drive it. */
export function printable(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?').slice(0, 300);
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function names(list: readonly string[], n = 5): string {
  return `${list.slice(0, n).map(printable).join(', ')}${list.length > n ? `, and ${list.length - n} more` : ''}`;
}

/** What stays here, in one line each: named so the person can see the rule work. */
export function leftOutLines(s: Selection): string[] {
  const out: string[] = [];
  if (s.skippedSecret.length) out.push(yellow(`Not uploaded (key or environment files): ${names(s.skippedSecret)}`));
  if (s.withToken.length) out.push(dim(`Not uploaded (holds a token): ${names(s.withToken.map((t) => t.rel))}. "Sandscale: Choose What To Do With .yarnrc.yml" sends it, or keep the token in Vault.`));
  if (s.skippedLarge.length) out.push(yellow(`Not uploaded (over 20 MB): ${names(s.skippedLarge)}`));
  if (s.truncated) out.push(yellow(`The folder is larger than 5000 files or 100 MB; ${plural(s.overCap.length, 'file')} not uploaded.`));
  return out;
}

export interface Target {
  id: string;
  region?: string;
  workdir: string;
}

export interface SyncResult {
  sent: number;
  removed: number;
}

export interface SyncOptions {
  /** What was sent before, if anything. */
  before?: Manifest;
  /** Keeps the manifest, also when the send stopped half way: it is always what is in the sandbox. */
  keep: (m: Manifest) => PromiseLike<void> | void;
  cancelled?: () => boolean;
}

/** Sends what differs between the folder and the sandbox, and says so in at most a few lines. */
export async function syncFolder(client: Sandscale, root: string, box: Target, selection: Selection, out: Lines, options: SyncOptions): Promise<SyncResult> {
  const { before } = options;
  const known = before && before.boxId === box.id && before.workdir === box.workdir ? before : undefined;
  const manifest: Manifest = { boxId: box.id, workdir: box.workdir, files: Object.assign(Object.create(null), known?.files) };
  try {
    return await send(client, root, box, selection, out, manifest, known !== undefined, options.cancelled ?? (() => false));
  } finally {
    await options.keep(manifest);
  }
}

async function send(client: Sandscale, root: string, box: Target, selection: Selection, out: Lines, manifest: Manifest, known: boolean, cancelled: () => boolean): Promise<SyncResult> {
  const read = async (rel: string) => new Uint8Array(await fs.readFile(path.join(root, rel)));
  // A name with a line break or the like cannot go into a command or a list safely: it stays here.
  const odd = selection.files.filter((f) => !safeEntry(f.rel)).map((f) => f.rel);
  if (odd.length && !known) out.line(yellow(`Not uploaded (the name has characters that are not supported): ${names(odd)}`));
  const plan = await planSync(selection.files.filter((f) => safeEntry(f.rel)), manifest.files, async (rel) => {
    try {
      return hashOf(await read(rel));
    } catch {
      return undefined;
    }
  });
  const stop = () => {
    if (cancelled()) throw new Cancelled();
  };
  if (!known) for (const l of leftOutLines(selection)) out.line(l);
  for (const f of plan.touched) manifest.files[f.rel] = [f.size, f.mtimeMs ?? 0, manifest.files[f.rel]?.[2]];
  const region = box.region ? { region: box.region } : {};

  if (plan.remove.length) {
    stop();
    for (const cmd of removeCommands(plan.remove, new Set(plan.send.map((f) => f.rel)))) {
      const r = await client.sandboxes.run(box.id, ['sh', '-c', cmd], { workdir: box.workdir, timeoutSeconds: 120, ...region });
      if (r.exitCode !== 0) throw new Error(`Files deleted here could not be deleted in the sandbox (exit ${r.exitCode}).`);
    }
    for (const rel of plan.remove) delete manifest.files[rel];
    out.line(dim(`Deleted ${plural(plan.remove.length, 'file')} in the sandbox that ${plan.remove.length === 1 ? 'is' : 'are'} gone here.`));
  }

  let sent = 0;
  let sentBytes = 0;
  const put = async (files: readonly Candidate[], way: (entries: TarFile[]) => Promise<string[]>) => {
    stop();
    const entries: TarFile[] = [];
    for (const f of files) {
      try {
        entries.push({ path: f.rel, data: await read(f.rel), mode: f.mode ?? 0o644, mtimeMs: f.mtimeMs ?? 0 });
      } catch {
        // Deleted since the folder was listed: the next send sees it gone.
      }
    }
    if (!entries.length) return;
    const refused = new Set(await way(entries));
    if (refused.size) out.line(yellow(`Sandscale left out (its own rules): ${names([...refused])}`));
    const at = new Map(files.map((f) => [f.rel, f]));
    for (const e of entries) {
      if (!refused.has(e.path)) {
        sent++;
        sentBytes += e.data.length;
      }
      manifest.files[e.path] = [e.data.length, at.get(e.path)?.mtimeMs ?? 0, hashOf(e.data)];
    }
  };
  const plain = async (files: readonly Candidate[]) => {
    for (const group of splitForArchives(files, PLAIN_BATCH)) {
      await put(group, async (entries) => {
        await client.sandboxes.writeFiles(box.id, entries.map((e): WriteEntry => ({ path: e.path, data: e.data, mode: (e.mode ?? 0o644).toString(8).padStart(4, '0') })), { dir: box.workdir, ...region });
        return [];
      });
    }
  };

  // The server applies an archive's .gitignore files to that archive, and git may track a file they
  // name: they go up on their own, last, so what was chosen here is what arrives.
  const isIgnoreFile = (f: Candidate) => path.posix.basename(f.rel) === '.gitignore';
  const rest = plan.send.filter((f) => !isIgnoreFile(f));
  const ignores = plan.send.filter(isIgnoreFile);
  const total = rest.reduce((n, f) => n + f.size, 0);
  if (rest.length < SMALL_FILES || total < SMALL_BYTES) await plain(rest);
  else {
    let links = true;
    for (const group of splitForArchives(rest, ARCHIVE_BYTES)) {
      if (!links) {
        await plain(group);
        continue;
      }
      try {
        await put(group, (entries) => sendArchive(client, box, entries));
      } catch (e) {
        if (e instanceof Cancelled || e instanceof ApprovalPendingError) throw e;
        links = false;
        out.line(dim('The fast upload is not available here; sending the files the plain way.'));
        await plain(group);
      }
    }
  }
  await plain(ignores);
  if (sent) out.line(dim(`Uploaded ${plural(sent, 'file')} (${bytes(sentBytes)}) to ${box.workdir}.`));
  return { sent, removed: plan.remove.length };
}

export class Cancelled extends Error {
  constructor() {
    super('Stopped.');
    this.name = 'Cancelled';
  }
}

/**
 * One archive through a single-use upload link; once more with a new link when the transfer broke.
 * The link is a credential: it is never written anywhere, errors included. Answers what the server
 * left out by its own rules.
 */
async function sendArchive(client: Sandscale, box: Target, entries: TarFile[]): Promise<string[]> {
  const data = await tarGz(entries);
  const region = box.region ? { region: box.region } : {};
  for (let attempt = 1; ; attempt++) {
    const link = await client.sandboxes.uploadLink(box.id, { kind: 'archive', dir: box.workdir, ...region });
    try {
      const r = await client.sandboxes.fillUploadLink(link, data, region);
      const skipped = r.project?.skipped_paths;
      return Array.isArray(skipped) ? skipped.map((s) => String((s as { path?: unknown })?.path ?? '')).filter(Boolean) : [];
    } catch {
      if (attempt >= 2) throw new Error('The upload link did not take the archive.');
    }
  }
}
