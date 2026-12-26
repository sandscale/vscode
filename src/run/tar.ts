// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The archive a folder goes up in: a tar of regular files and their directories, gzipped. Links,
// devices and names that leave the folder are never written. Long and non-ASCII names use PAX records.

import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const gz = promisify(gzip);
const BLOCK = 512;

export interface TarFile {
  /** Relative path, forward slashes. */
  path: string;
  data: Uint8Array;
  /** Permission bits (default 0644). */
  mode?: number;
  mtimeMs?: number;
}

/** Whether a relative path may be an entry: no absolute path, no "..", ".", empty segment, NUL or line break. */
export function safeEntry(p: string): boolean {
  if (p === '' || p.length > 4096 || /[\0\r\n]/.test(p) || p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) return false;
  return !p.split('/').some((s) => s === '' || s === '.' || s === '..');
}

function octal(n: number, width: number): string {
  return `${Math.max(0, Math.floor(n)).toString(8).padStart(width - 1, '0')}\0`;
}

function header(name: Buffer, size: number, mode: number, mtime: number, type: '0' | '5' | 'x'): Buffer {
  const h = Buffer.alloc(BLOCK);
  name.copy(h, 0, 0, 100);
  h.write(octal(mode & 0o777, 8), 100, 'latin1');
  h.write(octal(0, 8), 108, 'latin1');
  h.write(octal(0, 8), 116, 'latin1');
  h.write(octal(size, 12), 124, 'latin1');
  h.write(octal(mtime, 12), 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

function padding(size: number): Buffer {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

/** One PAX record: "<length> key=value\n", the length counting itself. */
export function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let len = rest + String(rest).length;
  if (rest + String(len).length !== len) len = rest + String(len).length;
  return Buffer.from(`${len} ${key}=${value}\n`);
}

function entry(name: string, data: Uint8Array, mode: number, mtime: number, type: '0' | '5'): Buffer[] {
  const full = type === '5' ? `${name}/` : name;
  const raw = Buffer.from(full);
  const out: Buffer[] = [];
  // eslint-disable-next-line no-control-regex
  if (raw.length > 100 || /[^\x20-\x7e]/.test(full)) {
    const rec = paxRecord('path', full);
    out.push(header(Buffer.from('PaxHeader'), rec.length, 0o644, mtime, 'x'), rec, padding(rec.length));
  }
  out.push(header(raw, data.length, mode, mtime, type), Buffer.from(data.buffer, data.byteOffset, data.byteLength), padding(data.length));
  return out;
}

/** The bytes a file takes in an archive at most, its headers included (before compression). */
export function entryCost(p: string, size: number): number {
  return 3 * BLOCK + Buffer.byteLength(p) + BLOCK + size + BLOCK;
}

/** A tar of the files, their parent directories first. A path that is not a plain relative one is an error. */
export function tar(files: readonly TarFile[]): Buffer {
  const parts: Buffer[] = [];
  const dirs = new Set<string>();
  for (const f of files) {
    if (!safeEntry(f.path)) throw new Error(`Not a path inside the folder: ${JSON.stringify(f.path.slice(0, 200))}`);
    const mtime = Math.floor((f.mtimeMs ?? 0) / 1000);
    const segs = f.path.split('/');
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      parts.push(...entry(dir, new Uint8Array(0), 0o755, mtime, '5'));
    }
    parts.push(...entry(f.path, f.data, f.mode ?? 0o644, mtime, '0'));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(parts);
}

export async function tarGz(files: readonly TarFile[]): Promise<Uint8Array> {
  return new Uint8Array(await gz(tar(files), { level: 6 }));
}

/**
 * Splits files into groups that each stay under `max` bytes as an archive even if nothing
 * compresses. A single file above it gets a group of its own.
 */
export function splitForArchives<T extends { rel: string; size: number }>(files: readonly T[], max: number): T[][] {
  const out: T[][] = [];
  let group: T[] = [];
  let bytes = 2 * BLOCK;
  for (const f of files) {
    const cost = entryCost(f.rel, f.size);
    if (group.length && bytes + cost > max) {
      out.push(group);
      group = [];
      bytes = 2 * BLOCK;
    }
    group.push(f);
    bytes += cost;
  }
  if (group.length) out.push(group);
  return out;
}
