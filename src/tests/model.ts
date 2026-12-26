// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The tree of the Test Explorer: folder, file, suite, test. What the source says is there at once;
// what only a run knows (the rows of a table, a parametrized test) is added below its declaration.

import * as path from 'node:path';
import * as vscode from 'vscode';
import type { TestKind } from '../project';
import { printable } from '../run/sync';
import { segMatches, type Found, type Picked, type Seg } from './types';

/** Tests kept for one file that only runs know. */
const MAX_LEARNED = 5000;
const MAX_DEPTH = 40;

export interface FileMeta {
  type: 'file';
  folder: vscode.WorkspaceFolder;
  rel: string;
  kind: TestKind;
  /** What the source declares; undefined: not read yet. */
  found?: Found[];
  learned: number;
}
export interface CaseMeta {
  type: 'case';
  seg: Seg;
  kind: 'suite' | 'test';
  /** One declaration, several tests. */
  dynamic: boolean;
  /** One test (or suite) of a dynamic declaration: its item is below the declaration's. */
  instance: boolean;
  /** Known from a run, not from the source. */
  learned: boolean;
}
export type Meta = { type: 'folder'; folder: vscode.WorkspaceFolder } | FileMeta | CaseMeta;

const safeId = (s: string) => s.replaceAll('%', '%25').replaceAll(':', '%3a');

export class TestTree {
  private readonly metas = new WeakMap<vscode.TestItem, Meta>();

  constructor(private readonly ctrl: vscode.TestController) {}

  meta(item: vscode.TestItem): Meta | undefined {
    return this.metas.get(item);
  }

  file(item: vscode.TestItem): FileMeta | undefined {
    const m = this.metas.get(item);
    return m?.type === 'file' ? m : undefined;
  }

  folderItem(folder: vscode.WorkspaceFolder): vscode.TestItem {
    const id = `folder:${folder.uri.toString()}`;
    const old = this.ctrl.items.get(id);
    if (old) return old;
    const item = this.ctrl.createTestItem(id, folder.name, folder.uri);
    this.metas.set(item, { type: 'folder', folder });
    this.ctrl.items.add(item);
    return item;
  }

  fileItem(parent: vscode.TestItem, folder: vscode.WorkspaceFolder, uri: vscode.Uri, rel: string, kind: TestKind): vscode.TestItem {
    const id = uri.toString();
    const old = parent.children.get(id);
    if (old && this.file(old)?.kind === kind) return old;
    const item = this.ctrl.createTestItem(id, printable(rel), uri);
    item.canResolveChildren = true;
    this.metas.set(item, { type: 'file', folder, rel, kind, learned: 0 });
    parent.children.add(item);
    return item;
  }

  /** Every file item, or those of one folder. */
  files(folder?: vscode.WorkspaceFolder): vscode.TestItem[] {
    const out: vscode.TestItem[] = [];
    this.ctrl.items.forEach((f) => {
      if (!folder || f.id === `folder:${folder.uri.toString()}`) f.children.forEach((c) => out.push(c));
    });
    return out;
  }

  fileOf(item: vscode.TestItem): vscode.TestItem | undefined {
    let at: vscode.TestItem | undefined = item;
    while (at && !this.file(at)) at = at.parent;
    return at;
  }

  /** What the source of a file declares now. Items that are still there stay the same items. */
  apply(file: vscode.TestItem, found: Found[]): void {
    const m = this.file(file);
    if (!m) return;
    m.found = found;
    this.level(file, file, found, false);
  }

  private level(file: vscode.TestItem, parent: vscode.TestItem, found: readonly Found[], hide: boolean): void {
    const keep = new Set<string>();
    if (!hide)
      for (const f of found) {
        const item = this.child(file, parent, f, f.kind, { dynamic: f.dynamic === true, learned: false, instance: false });
        // Two tests with one name are one item: runners tell them apart no better.
        if (keep.has(item.id)) continue;
        keep.add(item.id);
        item.range = new vscode.Range(f.line, 0, f.line, 0);
        const rows = f.dynamic ? this.rows(item) : [];
        this.level(file, item, f.children, rows.length > 0);
        for (const row of rows) {
          if (!segMatches(f, (this.metas.get(row) as CaseMeta).seg.name)) continue;
          row.range = item.range;
          this.level(file, row, f.children, false);
        }
      }
    const gone: string[] = [];
    parent.children.forEach((c) => {
      const m = this.metas.get(c);
      if (!keep.has(c.id) && !(m?.type === 'case' && m.learned)) gone.push(c.id);
    });
    for (const id of gone) parent.children.delete(id);
  }

  private rows(item: vscode.TestItem): vscode.TestItem[] {
    const out: vscode.TestItem[] = [];
    item.children.forEach((c) => {
      const m = this.metas.get(c);
      if (m?.type === 'case' && m.instance) out.push(c);
    });
    return out;
  }

  private child(file: vscode.TestItem, parent: vscode.TestItem, seg: Seg, kind: 'suite' | 'test', how: { dynamic: boolean; learned: boolean; instance: boolean }): vscode.TestItem {
    // A row can have the very name of its declaration, so it is a letter of its own.
    const id = `${parent.id}::${how.instance ? 'r' : kind === 'suite' ? 's' : 't'}:${safeId(seg.name)}`;
    const old = parent.children.get(id);
    const was = old && this.metas.get(old);
    if (old && was?.type === 'case') {
      // The source tells more than a run did.
      if (!how.learned) this.metas.set(old, { type: 'case', seg: bare(seg), kind, ...how });
      return old;
    }
    const item = this.ctrl.createTestItem(id, printable(seg.name) || '(no name)', file.uri);
    this.metas.set(item, { type: 'case', seg: bare(seg), kind, ...how });
    if (how.learned) (this.file(file) as FileMeta).learned++;
    parent.children.add(item);
    return item;
  }

  /** The item of a test a report names, made when only the run knows it. */
  place(file: vscode.TestItem, names: readonly string[]): vscode.TestItem | undefined {
    const m = this.file(file);
    if (!m || !names.length || names.length > MAX_DEPTH) return undefined;
    let parent = file;
    let level: readonly Found[] = m.found ?? [];
    let line: vscode.Range | undefined;
    for (const [i, name] of names.entries()) {
      const last = i === names.length - 1;
      const fits = level.filter((f) => f.name === name && !(f.kind === 'suite' && last && level.length > 1));
      const f = fits[0] ?? level.find((x) => segMatches(x, name) && (last || x.kind === 'suite' || x.children.length > 0)) ?? level.find((x) => segMatches(x, name));
      if (f) line = new vscode.Range(f.line, 0, f.line, 0);
      const kind = f?.kind ?? (last ? 'test' : 'suite');
      if (m.learned >= MAX_LEARNED && !f) return undefined;
      let item: vscode.TestItem | undefined;
      if (f) {
        item = this.child(file, parent, f, kind, { dynamic: f.dynamic === true, learned: false, instance: false });
        if (f.dynamic && f.name !== name) {
          const first = this.rows(item).length === 0;
          const row = this.child(file, item, { name }, kind, { dynamic: false, learned: true, instance: true });
          // The rows take the place of what the declaration shows until one is known.
          if (first) this.level(file, item, [], true);
          item = row;
          this.level(file, row, f.children, false);
        }
      } else {
        for (const k of ['t', 's']) item ??= parent.children.get(`${parent.id}::${k}:${safeId(name)}`);
        item ??= this.child(file, parent, { name }, kind, { dynamic: false, learned: true, instance: false });
      }
      if (!item.range && line) item.range = line;
      parent = item;
      level = f?.children ?? [];
    }
    return parent;
  }

  /** Takes out what earlier runs added and a run of the whole file no longer has. */
  prune(file: vscode.TestItem, seen: ReadonlySet<vscode.TestItem>): void {
    const m = this.file(file);
    if (!m) return;
    const visit = (parent: vscode.TestItem): boolean => {
      const gone: string[] = [];
      let any = false;
      parent.children.forEach((c) => {
        const kept = visit(c) || seen.has(c);
        const meta = this.metas.get(c);
        if (!kept && meta?.type === 'case' && meta.learned) gone.push(c.id);
        any ||= kept;
      });
      for (const id of gone) {
        parent.children.delete(id);
        m.learned--;
      }
      return any;
    };
    visit(file);
    if (m.found) this.apply(file, m.found);
  }

  /** The names that pick an item in its file; empty for the file itself. */
  segs(item: vscode.TestItem): Seg[] {
    const out: Seg[] = [];
    let at: vscode.TestItem | undefined = item;
    while (at) {
      const m = this.metas.get(at);
      if (m?.type !== 'case') break;
      out.unshift(m.seg);
      at = m.instance ? at.parent?.parent : at.parent;
    }
    return out;
  }

  /** The tests at the ends of the tree below an item (itself, when it has none). */
  leaves(item: vscode.TestItem): vscode.TestItem[] {
    if (item.children.size === 0) return [item];
    const out: vscode.TestItem[] = [];
    item.children.forEach((c) => out.push(...this.leaves(c)));
    return out;
  }

  /** What is left of an item without the excluded ones: itself when nothing below it is. */
  without(item: vscode.TestItem, excluded: ReadonlySet<string>): vscode.TestItem[] {
    if (excluded.has(item.id)) return [];
    const parts: vscode.TestItem[] = [];
    let whole = true;
    item.children.forEach((c) => {
      const left = this.without(c, excluded);
      if (left.length !== 1 || left[0] !== c) whole = false;
      parts.push(...left);
    });
    return whole ? [item] : parts;
  }

  /** The pick of these items of one file (the file itself, or tests of it). */
  picked(file: vscode.TestItem, items: readonly vscode.TestItem[]): Picked {
    const rel = (this.file(file) as FileMeta).rel;
    if (items.includes(file)) return { rel };
    return { rel, names: items.map((i) => ({ segs: this.segs(i), suite: (this.metas.get(i) as CaseMeta).kind === 'suite' })) };
  }
}

const bare = (s: Seg): Seg => ({ name: s.name, ...(s.parts ? { parts: s.parts } : {}), ...(s.params ? { params: true } : {}), ...(s.opaque ? { opaque: true } : {}) });

export const relOf = (folder: vscode.WorkspaceFolder, uri: vscode.Uri) => path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
