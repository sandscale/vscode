// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// How many boxes a run gets and which files each of them takes.

import * as path from 'node:path';
import type { TestKind } from '../project';

export const MAX_SHARDS = 16;
const FILES_PER_SHARD = 8;
const MAX_AUTO = 8;

/** The sandscale.tests.shards setting: "auto" or a number from 1 to 16; anything else is auto. */
export function shardsSetting(v: unknown): 'auto' | number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_SHARDS) : 'auto';
}

/** What a run asks for: one box for about eight test files, never more boxes than parts to give them. */
export function wantedShards(setting: 'auto' | number, files: number, units: number): number {
  const n = setting === 'auto' ? Math.min(MAX_AUTO, Math.ceil(files / FILES_PER_SHARD)) : setting;
  return Math.max(1, Math.min(n, units));
}

export interface Weighed {
  rel: string;
  bytes: number;
}

/** The part that stays together: a file, or for go its package (which builds and reports as one). */
export const unitOf = (kind: TestKind, rel: string) => (kind === 'go' ? path.posix.dirname(rel) : rel);

/**
 * Deals the files over the boxes: longest first, each to the box with the least to do. A file with no
 * time from an earlier run counts by its size, at the pace of the files that have one.
 */
export function balance(kind: TestKind, files: readonly Weighed[], shards: number, times: Readonly<Record<string, number>> = {}): string[][] {
  const units = new Map<string, { rels: string[]; bytes: number }>();
  for (const f of files) {
    const u = units.get(unitOf(kind, f.rel)) ?? { rels: [], bytes: 0 };
    u.rels.push(f.rel);
    u.bytes += Math.max(1, f.bytes);
    units.set(unitOf(kind, f.rel), u);
  }
  const known = [...units].filter(([k]) => Object.hasOwn(times, k));
  const ms = known.reduce((n, [k]) => n + (times[k] as number), 0);
  const bytes = known.reduce((n, [, u]) => n + u.bytes, 0);
  const pace = ms > 0 && bytes > 0 ? ms / bytes : 1;
  const parts = [...units]
    .map(([k, u]) => ({ k, rels: u.rels, cost: Object.hasOwn(times, k) ? Math.max(1, times[k] as number) : u.bytes * pace }))
    .sort((a, b) => b.cost - a.cost || (a.k < b.k ? -1 : 1));
  const n = Math.max(1, Math.min(shards, parts.length));
  const boxes = Array.from({ length: n }, () => ({ rels: [] as string[], cost: 0 }));
  for (const p of parts) {
    const least = boxes.reduce((a, b) => (b.cost < a.cost ? b : a));
    least.rels.push(...p.rels);
    least.cost += p.cost;
  }
  return boxes.map((b) => b.rels.sort());
}
