// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// A sandbox's files as a file system of the editor (sandscale-file:/<box>/<path>?region=): open,
// edit and save back to the box, create, rename and delete. Everything goes through the Sandscale
// API as the signed-in person; the server's permissions and DLP apply. A save checks the file's
// modification time first, so it never silently overwrites a change made in the box meanwhile.

import * as vscode from 'vscode';
import type { Sandscale } from '@sandscale/sdk';
import { SandscaleError } from '@sandscale/sdk';
import { bytes, errorLine } from './model';

export const FILE_SCHEME = 'sandscale-file';
/** Files larger than this are not opened or saved in the editor (Save a Copy and Upload instead). */
export const MAX_EDIT_BYTES = 4 * 1024 * 1024;

export function fileUri(boxId: string, filePath: string, region?: string): vscode.Uri {
  const p = filePath.startsWith('/') ? filePath : `/${filePath}`;
  return vscode.Uri.from({ scheme: FILE_SCHEME, path: `/${boxId}${p}`, query: region ? `region=${encodeURIComponent(region)}` : '' });
}

/** Splits sandscale-file:/<box>/<path> into the box and the absolute path in it. */
export function parseFileUri(uri: { path: string; query: string }): { boxId: string; path: string; region?: string } {
  const m = /^\/([^/]+)(\/.*)?$/.exec(uri.path);
  if (!m) throw new Error('not a Sandscale file');
  const region = new URLSearchParams(uri.query).get('region') ?? undefined;
  return { boxId: m[1] ?? '', path: m[2] ?? '/', ...(region ? { region } : {}) };
}

/** The directory part of an absolute path in a box ("/workspace/a/b.txt" gives "/workspace/a"). */
export function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

/** A name for a new file or folder: no slash, not empty, not a dot segment. */
export function validName(name: string): string | undefined {
  if (!name.trim()) return 'A name is needed';
  if (name.includes('/') || name.includes('\0')) return 'A name has no slash; make folders one at a time';
  if (name === '.' || name === '..') return 'Not a dot name';
  if (name.length > 255) return 'At most 255 characters';
  return undefined;
}

export class SandboxFileSystem implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  /** `changed` runs after a write, a rename or a delete, so the view can refresh. */
  constructor(
    private readonly client: () => Sandscale | undefined,
    private readonly changed: () => void = () => undefined,
  ) {}

  private sdk(): Sandscale {
    const c = this.client();
    if (!c) throw vscode.FileSystemError.NoPermissions('Sign in to Sandscale to use this file.');
    return c;
  }

  private target(uri: vscode.Uri): { boxId: string; path: string; opts: { region?: string } } {
    const f = parseFileUri(uri);
    return { boxId: f.boxId, path: f.path, opts: f.region ? { region: f.region } : {} };
  }

  private fail(e: unknown, uri: vscode.Uri): never {
    if (e instanceof vscode.FileSystemError) throw e;
    if (e instanceof SandscaleError) {
      if (e.status === 404 || e.code === 'file_not_found' || e.code === 'not_found') throw vscode.FileSystemError.FileNotFound(uri);
      if (e.status === 403 || e.status === 401) throw vscode.FileSystemError.NoPermissions(errorLine(e));
      if (e.code === 'file_exists' || e.status === 409) throw vscode.FileSystemError.FileExists(uri);
    }
    throw vscode.FileSystemError.Unavailable(errorLine(e));
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const t = this.target(uri);
    if (t.path === '/') return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    try {
      const s = await this.sdk().sandboxes.stat(t.boxId, t.path, t.opts);
      const mtime = s.modifiedAt?.getTime() ?? 0;
      return { type: s.type === 'dir' ? vscode.FileType.Directory : s.type === 'symlink' ? vscode.FileType.SymbolicLink : vscode.FileType.File, ctime: mtime, mtime, size: s.size };
    } catch (e) {
      return this.fail(e, uri);
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const t = this.target(uri);
    try {
      const entries = await this.sdk().sandboxes.listFiles(t.boxId, t.path, t.opts);
      return entries.map((e): [string, vscode.FileType] => [e.name, e.isDir ? vscode.FileType.Directory : vscode.FileType.File]);
    } catch (e) {
      return this.fail(e, uri);
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const t = this.target(uri);
    try {
      await this.sdk().sandboxes.makeDir(t.boxId, t.path, t.opts);
      this.emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
      this.changed();
    } catch (e) {
      this.fail(e, uri);
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const t = this.target(uri);
    try {
      const sdk = this.sdk();
      const info = await sdk.sandboxes.stat(t.boxId, t.path, t.opts);
      if (info.size > MAX_EDIT_BYTES) throw vscode.FileSystemError.Unavailable(`${t.path} is ${bytes(info.size)}, too large to open here. Use Save a Copy.`);
      return await sdk.sandboxes.readFile(t.boxId, t.path, t.opts);
    } catch (e) {
      return this.fail(e, uri);
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    const t = this.target(uri);
    if (content.byteLength > MAX_EDIT_BYTES) throw vscode.FileSystemError.Unavailable(`${bytes(content.byteLength)} is too large to save here. Use Upload.`);
    try {
      const sdk = this.sdk();
      let mode: string | undefined;
      let exists = true;
      try {
        mode = (await sdk.sandboxes.stat(t.boxId, t.path, t.opts)).mode;
      } catch (e) {
        if (e instanceof SandscaleError && (e.code === 'file_not_found' || e.status === 404)) exists = false;
        else throw e;
      }
      if (!exists && !options.create) throw vscode.FileSystemError.FileNotFound(uri);
      if (exists && options.create && !options.overwrite) throw vscode.FileSystemError.FileExists(uri);
      if (!exists) await sdk.sandboxes.makeDir(t.boxId, dirOf(t.path), t.opts);
      await sdk.sandboxes.writeFile(t.boxId, t.path, content, { ...t.opts, ...(mode ? { mode } : {}) });
      this.emitter.fire([{ type: exists ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
      this.changed();
    } catch (e) {
      this.fail(e, uri);
    }
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    const t = this.target(uri);
    try {
      await this.sdk().sandboxes.remove(t.boxId, t.path, { ...t.opts, recursive: options.recursive });
      this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
      this.changed();
    } catch (e) {
      this.fail(e, uri);
    }
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    const from = this.target(oldUri);
    const to = this.target(newUri);
    if (from.boxId !== to.boxId) throw vscode.FileSystemError.NoPermissions('A file moves within one sandbox only.');
    try {
      await this.sdk().sandboxes.rename(from.boxId, from.path, to.path, { ...from.opts, overwrite: options.overwrite });
      this.emitter.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri },
      ]);
      this.changed();
    } catch (e) {
      this.fail(e, oldUri);
    }
  }
}
