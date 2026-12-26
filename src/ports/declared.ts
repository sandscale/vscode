// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The ports a project says its servers use: `ports` of a sandscale task or launch configuration, and
// `customizations.sandscale.ports` of devcontainer.json. Workspace files are untrusted, so only
// whole numbers from 1 to 65535 are taken, at most 32, and nothing else is read from here.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const MAX_PORTS = 32;
const MAX_BYTES = 256 * 1024;
const PLACES = [path.join('.devcontainer', 'devcontainer.json'), '.devcontainer.json'];

export function validPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
}

/** The ports of a list, each once; anything that is not a port is left out. */
export function portsOf(v: unknown): number[] {
  return Array.isArray(v) ? [...new Set(v.slice(0, 1000).filter(validPort))].slice(0, MAX_PORTS) : [];
}

/** JSON with comments and trailing commas (devcontainer.json is written so), or undefined. */
export function parseJsonc(text: string): unknown {
  const out: string[] = [];
  /** Where the last comma is, while nothing but white space came after it. */
  let comma = -1;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const from = i;
    const c = text[i++] as string;
    if (c === '/' && text[i] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i] === '*') {
      const end = text.indexOf('*/', i + 1);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '"') {
      while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i++;
    }
    if ((c === '}' || c === ']') && comma >= 0) out[comma] = '';
    if (!/\s/.test(c)) comma = c === ',' ? out.length : -1;
    out.push(text.slice(from, i));
  }
  try {
    return JSON.parse(out.join('').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

/** The ports devcontainer.json declares for Sandscale; none when there is no such file or it cannot be read. */
export async function declaredPorts(root: string): Promise<number[]> {
  for (const p of PLACES) {
    const file = path.join(root, p);
    try {
      // The file itself and its directory: a link could name a file outside the folder.
      if ((await fs.realpath(file)) !== path.join(await fs.realpath(root), p)) continue;
      const st = await fs.lstat(file);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      const own = (o: unknown, k: string): unknown => (o && typeof o === 'object' && Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined);
      return portsOf(own(own(own(parseJsonc(await fs.readFile(file, 'utf8')), 'customizations'), 'sandscale'), 'ports'));
    } catch {
      // no such file here
    }
  }
  return [];
}
