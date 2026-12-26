// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Connecting Sandscale to an editor's agent: the MCP configuration and the rules or steering file
// each agent reads, vendored in agent-targets.json (generated from the same skill
// source as the Sandscale plugins). This module reads that file, decides where each file goes (inside the open
// folder, or under a known configuration folder of the person's home and nowhere else), computes
// what each file would hold, writes only after the person saw the diff and said yes, and keeps
// what it replaced so Undo puts every byte back. No vscode import: the commands are in ui.ts.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const DEFAULT_MCP_URL = 'https://mcp.sandscale.dev/mcp';
/** No file this writes into or keeps for Undo may be larger. */
export const MAX_FILE_BYTES = 1024 * 1024;

export type Scope = 'project' | 'user';
export type Merge = 'replace_file' | 'json_merge_key' | 'markdown_section';

export interface TargetFile {
  scope: Scope;
  path: string;
  kind: 'rules' | 'mcp_config' | 'steering' | 'instructions' | 'plugin' | 'skill';
  merge: Merge;
  json_key?: string;
  section_marker?: string;
  content: string;
}

export interface Target {
  id: string;
  name: string;
  verified_against: string;
  files: TargetFile[];
}

export interface SkillFolder {
  dir: string;
  files: { path: string; content: string }[];
}

export interface Probe {
  command?: string[];
  pattern?: string;
  path?: string;
}

export interface PluginStepSpec {
  title: string;
  run: string[];
  undo?: string[];
  undo_remove_dir?: string;
  undo_requires?: string;
  present: Probe;
}

export interface Bundle {
  scope: 'user';
  root: string;
  version: string;
  files: { path: string; content: string }[];
}

export interface PluginSpec {
  cli: string;
  published: boolean;
  brings: string;
  after: string;
  docs: string;
  steps: PluginStepSpec[];
  bundle?: Bundle;
}

export interface SkillsSpec {
  scope: Scope;
  root: string;
  docs: string;
  mcp: TargetFile;
}

/** How Sandscale is set up for one agent: its plugin, else its skills, else its rules (the generator's table). */
export interface AgentSetup {
  id: string;
  name: string;
  order: 'plugin' | 'skills' | 'rules';
  verified_against: string;
  plugin?: PluginSpec;
  skills?: SkillsSpec;
  rules_target?: string;
}

export interface AgentTargets {
  version: 1;
  source_digest: string;
  targets: Target[];
  /** Skill folders of the skills tier, and the tier of every agent (absent in an older file). */
  skills?: SkillFolder[];
  agents?: AgentSetup[];
}

export class ConnectError extends Error {}

const KINDS = new Set(['rules', 'mcp_config', 'steering', 'instructions', 'plugin', 'skill']);
/** A command word or argument: plain text only, so a command is never built from anything else. */
const PLAIN = /^[A-Za-z0-9_@./:=~+{}-]+$/;
const CLEAN_REL = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9_@.+ ~-]+(\/[A-Za-z0-9_@.+ ~-]+)*$/;
const MERGES = new Set(['replace_file', 'json_merge_key', 'markdown_section']);
// Shapes of credentials: a generated file must never carry one (the contract says no secret ever).
const SECRET_SHAPES = [/nia_[a-z0-9]+_[A-Za-z0-9]{20,}/, /ssmcp_[A-Za-z0-9]{16,}/, /gh[pousr]_[A-Za-z0-9]{30,}/, /sk-[A-Za-z0-9_-]{30,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /"(authorization|x-api-key|api[_-]?key|token|bearer)"\s*:/i];

/** Reads and checks agent-targets.json. Anything off refuses the whole file. */
export function parseTargets(text: string): AgentTargets {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ConnectError('agent-targets.json is not JSON');
  }
  const d = doc as Partial<AgentTargets>;
  if (!d || typeof d !== 'object' || d.version !== 1) throw new ConnectError('agent-targets.json is not version 1');
  if (typeof d.source_digest !== 'string' || !Array.isArray(d.targets)) throw new ConnectError('agent-targets.json has no source_digest or targets');
  const ids = new Set<string>();
  for (const t of d.targets) {
    if (!t || typeof t.id !== 'string' || !/^[a-z0-9_]{1,40}$/.test(t.id)) throw new ConnectError('a target has no valid id');
    if (ids.has(t.id)) throw new ConnectError(`target ${t.id} is listed twice`);
    ids.add(t.id);
    if (typeof t.name !== 'string' || !t.name || typeof t.verified_against !== 'string' || !Array.isArray(t.files)) throw new ConnectError(`target ${t.id} is incomplete`);
    // The generator lists an unchecked agent with no files (it is never written); a checked one has some.
    if (!t.files.length && isVerified(t)) throw new ConnectError(`target ${t.id} is checked but has no files`);
    for (const f of t.files) {
      const where = `${t.id} ${f?.path}`;
      if (!f || (f.scope !== 'project' && f.scope !== 'user')) throw new ConnectError(`${where}: scope is not project or user`);
      if (typeof f.path !== 'string' || !f.path) throw new ConnectError(`${t.id}: a file has no path`);
      if (!KINDS.has(f.kind) || !MERGES.has(f.merge)) throw new ConnectError(`${where}: unknown kind or merge`);
      if (typeof f.content !== 'string') throw new ConnectError(`${where}: no content`);
      if (f.merge === 'json_merge_key') {
        if (typeof f.json_key !== 'string' || !/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/.test(f.json_key)) throw new ConnectError(`${where}: json_key is not a dotted key`);
        try {
          JSON.parse(f.content);
        } catch {
          throw new ConnectError(`${where}: content is not JSON`);
        }
      }
      if (f.merge === 'markdown_section' && (typeof f.section_marker !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(f.section_marker))) throw new ConnectError(`${where}: section_marker is not valid`);
      for (const re of SECRET_SHAPES) if (re.test(f.content)) throw new ConnectError(`${where}: content holds something shaped like a credential`);
    }
  }
  const doc2 = d as AgentTargets;
  checkSetup(doc2);
  return doc2;
}

function bad(m: string): never {
  throw new ConnectError(`agent-targets.json: ${m}`);
}

function checkSetup(d: AgentTargets): void {

  const tooSecret = (text: string) => SECRET_SHAPES.some((re) => re.test(text));
  const skillDirs = new Set<string>();
  for (const f of d.skills ?? []) {
    if (!f || typeof f.dir !== 'string' || !/^sandscale-[a-z0-9-]{1,60}$/.test(f.dir) || !Array.isArray(f.files) || !f.files.length) bad('a skill folder is not sandscale-<name>');
    skillDirs.add(f.dir);
    for (const x of f.files) if (typeof x?.path !== 'string' || !CLEAN_REL.test(x.path) || typeof x.content !== 'string' || tooSecret(x.content)) bad(`skill ${f.dir}: a file is not valid`);
  }
  const ids = new Set<string>();
  const targetIds = new Set(d.targets.map((t) => t.id));
  for (const a of d.agents ?? []) {
    if (!a || typeof a.id !== 'string' || !/^[a-z][a-z0-9_]{1,31}$/.test(a.id) || ids.has(a.id)) bad('an agent has no valid id');
    ids.add(a.id);
    if (typeof a.name !== 'string' || !a.name || !['plugin', 'skills', 'rules'].includes(a.order)) bad(`agent ${a.id} is incomplete`);
    if (a.rules_target !== undefined && !targetIds.has(a.rules_target)) bad(`agent ${a.id}: rules target ${a.rules_target} does not exist`);
    if (a.order === 'plugin') {
      const p = a.plugin;
      if (!p || typeof p.cli !== 'string' || !PLAIN.test(p.cli) || !Array.isArray(p.steps) || !p.steps.length || typeof p.published !== 'boolean') bad(`agent ${a.id}: no plugin`);
      for (const st of p.steps) {
        for (const argv of [st.run, st.undo ?? [], st.present?.command ?? []]) for (const w of argv) if (typeof w !== 'string' || !PLAIN.test(w)) bad(`agent ${a.id}: a command is not plain text`);
        if (!Array.isArray(st.run) || !st.run.length || typeof st.title !== 'string') bad(`agent ${a.id}: a step has no command`);
        if (!st.undo?.length && !st.undo_remove_dir) bad(`agent ${a.id}: step ${st.title} cannot be undone`);
        if (st.present?.command?.length && typeof st.present.pattern === 'string') {
          try {
            new RegExp(st.present.pattern, 'i');
          } catch {
            bad(`agent ${a.id}: a probe pattern is not a regular expression`);
          }
        }
      }
      const b = p.bundle;
      if (b) {
        if (b.scope !== 'user' || typeof b.root !== 'string' || !CLEAN_REL.test(b.root) || !Array.isArray(b.files) || !b.files.length) bad(`agent ${a.id}: bundle is not valid`);
        for (const x of b.files) if (typeof x?.path !== 'string' || !CLEAN_REL.test(x.path) || typeof x.content !== 'string' || tooSecret(x.content)) bad(`agent ${a.id}: a bundle file is not valid`);
      }
    }
    if (a.order === 'skills') {
      const k = a.skills;
      if (!k || (k.scope !== 'project' && k.scope !== 'user') || typeof k.root !== 'string' || !CLEAN_REL.test(k.root) || !k.mcp || k.mcp.kind !== 'mcp_config') bad(`agent ${a.id}: no skills setup`);
      if (!skillDirs.size) bad(`agent ${a.id}: no skill folders`);
    }
  }
}

/** A target is written only when the generator checked it against the agent's documentation. */
export function isVerified(t: Target): boolean {
  const v = t.verified_against.trim().toLowerCase();
  return v !== '' && !v.startsWith('unverified');
}

/** The fixture of the tests stands in for the real file; it never ships. */
export function isFixture(doc: AgentTargets): boolean {
  return doc.source_digest === 'fixture';
}

// Configuration folders of the person's home a user-scope file may go into, and nothing else
// there (never ~/.ssh, ~/.aws, a shell profile...).
export const USER_ROOTS: readonly string[] = ['.cursor', '.codeium', '.windsurf', '.kiro', '.gemini', '.antigravity', '.trae', '.trae-cn', '.vscode', '.config/goose', '.config/devin', '.config/zed', '.cline', '.roo', '.copilot'];
// Never inside these, even in the open folder.
const PROJECT_DENIED = ['.git', 'node_modules'];

export interface Bases {
  /** The open folder; project-scope files are refused without one. */
  folder?: string;
  home: string;
}

function isInside(base: string, p: string): boolean {
  const rel = path.relative(base, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * The absolute path of a target file, or a ConnectError: relative only, no `..`, no backslash or
 * drive letter, inside the folder (project) or a known configuration folder of the home (user),
 * and no symbolic link on the way that leads outside, nor the file itself a link.
 */
export async function resolveTargetPath(f: Pick<TargetFile, 'scope' | 'path'>, bases: Bases): Promise<string> {
  const p = f.path;
  if (path.posix.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.includes('\\') || p.includes('\0')) throw new ConnectError(`${p}: not a relative path`);
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) throw new ConnectError(`${p}: not a plain relative path`);
  let base: string;
  if (f.scope === 'project') {
    if (!bases.folder) throw new ConnectError(`${p}: open a folder first`);
    if (PROJECT_DENIED.includes(parts[0])) throw new ConnectError(`${p}: not a place for a configuration file`);
    base = bases.folder;
  } else {
    const root = USER_ROOTS.find((r) => p.startsWith(`${r}/`));
    if (!root) throw new ConnectError(`${p}: not one of the configuration folders Sandscale writes to in your home`);
    base = bases.home;
  }
  const abs = path.join(base, ...parts);
  if (!isInside(base, abs)) throw new ConnectError(`${p}: outside ${f.scope === 'project' ? 'the folder' : 'your home'}`);
  // The nearest folder that exists, followed through links, must still be inside the base.
  const realBase = await fs.realpath(base);
  let probe = path.dirname(abs);
  for (;;) {
    try {
      const real = await fs.realpath(probe);
      if (real !== realBase && !isInside(realBase, real)) throw new ConnectError(`${p}: a link leads outside ${f.scope === 'project' ? 'the folder' : 'your home'}`);
      break;
    } catch (e) {
      if (e instanceof ConnectError) throw e;
      const up = path.dirname(probe);
      if (up === probe) break;
      probe = up;
    }
  }
  try {
    const st = await fs.lstat(abs);
    if (st.isSymbolicLink()) throw new ConnectError(`${p}: is a link; left as it is`);
    if (!st.isFile()) throw new ConnectError(`${p}: is not a file`);
  } catch (e) {
    if (e instanceof ConnectError) throw e;
  }
  return abs;
}

/** The `<!-- marker:begin -->` and `<!-- marker:end -->` lines of a section. */
export function markers(marker: string): [string, string] {
  return [`<!-- ${marker}:begin -->`, `<!-- ${marker}:end -->`];
}

function eol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Puts `body` between the markers: replaces what is between them when the file has them once, in
 * order; adds the section at the end otherwise. Everything outside the markers stays byte for byte.
 */
export function mergeMarkdownSection(existing: string | undefined, marker: string, body: string): string {
  const [begin, end] = markers(marker);
  const nl = existing ? eol(existing) : '\n';
  const inner = body.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n').join(nl);
  const block = `${begin}${nl}${inner}${nl}${end}`;
  if (!existing) return `${block}${nl}`;
  const b = existing.indexOf(begin);
  const e = existing.indexOf(end);
  const count = (s: string) => existing.split(s).length - 1;
  if (b === -1 && e === -1) {
    const sep = existing.endsWith(nl) ? nl : nl + nl;
    return `${existing}${existing.trim() === '' ? '' : sep}${block}${nl}`;
  }
  if (b === -1 || e === -1 || e < b || count(begin) !== 1 || count(end) !== 1) throw new ConnectError(`the ${marker} section markers are broken (one is missing, repeated or out of order): fix or remove them by hand`);
  return existing.slice(0, b) + block + existing.slice(e + end.length);
}

function indentOf(text: string): string | number {
  const m = /\n([ \t]+)\S/.exec(text);
  return m ? m[1] : 2;
}

/**
 * Sets the dotted key to the value, creating the objects on the way and touching nothing else.
 * A file that is not plain JSON (comments, trailing commas) is refused: the person adds the entry.
 */
export function mergeJsonKey(existing: string | undefined, dottedKey: string, valueText: string): string {
  const value: unknown = JSON.parse(valueText);
  let doc: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new ConnectError('the file is not plain JSON (comments or trailing commas?): add the entry by hand');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ConnectError('the file is not a JSON object');
    doc = parsed as Record<string, unknown>;
  }
  const keys = dottedKey.split('.');
  let at: Record<string, unknown> = doc;
  for (const k of keys.slice(0, -1)) {
    const next = at[k];
    if (next === undefined) at[k] = {};
    else if (!next || typeof next !== 'object' || Array.isArray(next)) throw new ConnectError(`"${k}" in the file is not an object`);
    at = at[k] as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (existing !== undefined && JSON.stringify(at[last]) === JSON.stringify(value)) return existing;
  at[last] = value;
  const nl = existing ? eol(existing) : '\n';
  const out = JSON.stringify(doc, null, existing ? indentOf(existing) : 2).split('\n').join(nl);
  return `${out}${nl}`;
}

export function mergeFile(existing: string | undefined, f: TargetFile): string {
  switch (f.merge) {
    case 'replace_file':
      return f.content;
    case 'json_merge_key':
      return mergeJsonKey(existing, f.json_key ?? '', f.content);
    case 'markdown_section':
      return mergeMarkdownSection(existing, f.section_marker ?? '', f.content);
  }
}

/** The configured MCP address in place of Sandscale's own, for a self-hosted Sandscale. */
export function withMcpUrl(f: TargetFile, mcpUrl: string): TargetFile {
  if (mcpUrl === DEFAULT_MCP_URL || !f.content.includes(DEFAULT_MCP_URL)) return f;
  if (f.merge === 'json_merge_key' || f.kind === 'mcp_config') return { ...f, content: f.content.split(DEFAULT_MCP_URL).join(JSON.stringify(mcpUrl).slice(1, -1)) };
  return { ...f, content: f.content.split(DEFAULT_MCP_URL).join(mcpUrl) };
}

export function sha256(b: Buffer | string): string {
  return createHash('sha256').update(b).digest('hex');
}

export interface PlannedFile {
  abs: string;
  /** The path as the target names it, for messages. */
  display: string;
  scope: Scope;
  kind: TargetFile['kind'];
  /** The bytes there now; undefined when there is no file. */
  before?: Buffer;
  after: string;
  changed: boolean;
  /** Ids of the targets this file is part of. */
  targets: string[];
}

async function readIfAny(abs: string): Promise<Buffer | undefined> {
  try {
    const b = await fs.readFile(abs);
    if (b.length > MAX_FILE_BYTES) throw new ConnectError(`${abs}: larger than ${MAX_FILE_BYTES} bytes; left as it is`);
    return b;
  } catch (e) {
    if (e instanceof ConnectError) throw e;
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * What connecting these targets would write. Refuses an unverified target, a path outside the
 * allowed places and a file it cannot merge into, before anything is written. Two targets naming
 * the same file are merged into it one after the other.
 */
export async function planTargets(targets: Target[], bases: Bases, mcpUrl = DEFAULT_MCP_URL): Promise<PlannedFile[]> {
  const out = new Map<string, PlannedFile>();
  for (const t of targets) {
    if (!isVerified(t)) throw new ConnectError(`${t.name} is not checked against its documentation yet (${t.verified_against}); nothing was written`);
    for (const raw of t.files) {
      const f = withMcpUrl(raw, mcpUrl);
      const abs = await resolveTargetPath(f, bases);
      let p = out.get(abs);
      if (!p) {
        const before = await readIfAny(abs);
        p = { abs, display: f.scope === 'user' ? `~/${f.path}` : f.path, scope: f.scope, kind: f.kind, before, after: before?.toString('utf8') ?? '', changed: false, targets: [] };
        if (before === undefined) p.after = '';
        out.set(abs, p);
      }
      let merged: string;
      try {
        merged = mergeFile(p.before === undefined && !p.targets.length ? undefined : p.after, f);
      } catch (e) {
        throw new ConnectError(`${p.display}: ${(e as Error).message}`);
      }
      p.after = merged;
      p.targets.push(t.id);
    }
  }
  for (const p of out.values()) p.changed = p.before === undefined || !p.before.equals(Buffer.from(p.after, 'utf8'));
  return [...out.values()];
}

/** What Undo needs: every file as it was, and what was written. */
export interface UndoRecord {
  at: string;
  label: string;
  files: { abs: string; display: string; existed: boolean; before?: string; mode?: number; written: string }[];
  createdDirs: string[];
}

/**
 * Writes the planned files that change. Before the first write every file is read again: if one
 * changed since the diff was shown, nothing is written. Each file is written to a temporary file
 * beside it and renamed over it, keeping its mode.
 */
export async function applyPlan(plan: PlannedFile[], label: string, now = new Date()): Promise<UndoRecord> {
  const todo = plan.filter((p) => p.changed);
  for (const p of todo) {
    const current = await readIfAny(p.abs);
    const same = current === undefined ? p.before === undefined : p.before !== undefined && current.equals(p.before);
    if (!same) throw new ConnectError(`${p.display} changed since the diff was shown; nothing was written`);
  }
  const record: UndoRecord = { at: now.toISOString(), label, files: [], createdDirs: [] };
  for (const p of todo) {
    const dir = path.dirname(p.abs);
    const made = await fs.mkdir(dir, { recursive: true });
    if (made) {
      // mkdir names the first folder it created; every folder from there down is new.
      for (let d = dir; ; d = path.dirname(d)) {
        record.createdDirs.push(d);
        if (d === made || path.dirname(d) === d) break;
      }
    }
    let mode: number | undefined;
    if (p.before !== undefined) mode = (await fs.stat(p.abs)).mode & 0o7777;
    await writeAtomic(p.abs, Buffer.from(p.after, 'utf8'), mode ?? (p.scope === 'user' ? 0o600 : 0o644));
    record.files.push({ abs: p.abs, display: p.display, existed: p.before !== undefined, before: p.before?.toString('base64'), mode, written: sha256(p.after) });
  }
  return record;
}

async function writeAtomic(abs: string, data: Buffer, mode: number): Promise<void> {
  const tmp = `${abs}.sandscale-${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(tmp, data, { mode, flag: 'wx' });
  try {
    await fs.chmod(tmp, mode);
    await fs.rename(tmp, abs);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

export interface UndoResult {
  restored: string[];
  removed: string[];
  /** Files changed since Sandscale wrote them, left as they are unless forced. */
  skipped: string[];
}

/**
 * Puts every file back as it was: the bytes and mode of a file that existed, and removes a file
 * this created (and the folders it created, when empty). A file changed since it was written is
 * left as it is unless `force`. Nothing that existed before connecting is removed.
 */
export async function undoRecord(record: UndoRecord, force = false): Promise<UndoResult> {
  const result: UndoResult = { restored: [], removed: [], skipped: [] };
  for (const f of record.files) {
    const current = await readIfAny(f.abs).catch(() => undefined);
    if (!force && (current === undefined || sha256(current) !== f.written)) {
      result.skipped.push(f.display);
      continue;
    }
    if (f.existed) {
      await writeAtomic(f.abs, Buffer.from(f.before ?? '', 'base64'), f.mode ?? 0o644);
      result.restored.push(f.display);
    } else {
      await fs.rm(f.abs, { force: true });
      result.removed.push(f.display);
    }
  }
  if (!result.skipped.length) {
    // Deepest first, so a folder empties before its parent is tried.
    for (const d of [...record.createdDirs].sort((a, b) => b.length - a.length)) {
      try {
        await fs.rmdir(d);
      } catch {
        // Not empty (something else was put there) or already gone: left as it is.
      }
    }
  }
  return result;
}

/** Every name in a text that looks like a Sandscale tool (`sandbox_run`, `sandscale_search`...). */
export function toolNamesIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`|\b((?:sandbox|sandscale|workspace|workstation|vault|computer|support|build|lease|spend|objects?|bucket)_[a-z0-9_]+)\b/g)) out.add(m[1] ?? m[2]);
  return [...out];
}
