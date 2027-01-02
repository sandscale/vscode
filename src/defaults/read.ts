// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// How a project's sandboxes start, as the project says it: `customizations.sandscale` of its
// devcontainer.json. The file comes with the repository, so it is untrusted: only the keys below are
// taken, each checked, and nothing else in it (commands, features, mounts, variables) is read, run or
// sent. Sandscale checks every value again; what is checked here is for a plain message.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createScanner, parse, type ParseError, SyntaxKind } from 'jsonc-parser';
import type { VaultEnvRef } from '@sandscale/sdk';
import { projectServices, type ProjectServices } from '../ports/services';
import { secretWarning, vaultRef } from '../wizard';

export const MAX_PORTS = 32;
export const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 64;

export interface ProjectDefaults {
  template?: string;
  size?: { vcpus?: number; memoryMb?: number; diskGb?: number };
  /** `none`, `allowlist`, another mode Sandscale offers, or the name of a preset. */
  network?: string;
  ports?: number[];
  /** How long the folder's sandbox stays after the last run. */
  idleMinutes?: number;
  /** Plain variables of the sandbox. */
  env?: Record<string, string>;
  /** Vault secrets by reference; in the file `"NAME": "mount/path#field"`, as in a task. */
  vault?: VaultEnvRef[];
}

export interface ProjectFile {
  /** Relative to the folder, forward slashes. */
  rel: string;
  file: string;
  text: string;
  values: ProjectDefaults;
  /** What was left out and why, a line each. */
  ignored: string[];
  /** Why the whole file could not be used. */
  problem?: string;
  /** What `forwardPorts`, `portsAttributes` and `customizations.sandscale` name: where to connect. */
  connect?: ProjectServices;
  /** Other devcontainer.json files of the folder, which are not used. */
  others: string[];
}

export function validPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
}

/** The ports of a list, each once; anything that is not a port is left out. */
export function portsOf(v: unknown): number[] {
  return Array.isArray(v) ? [...new Set(v.slice(0, 1000).filter(validPort))].slice(0, MAX_PORTS) : [];
}

/** Whether brackets nest further than any real file does (the parser calls itself for each). */
function tooDeep(text: string): boolean {
  const s = createScanner(text, true);
  let depth = 0;
  for (let t = s.scan(); t !== SyntaxKind.EOF; t = s.scan()) {
    if (t === SyntaxKind.OpenBraceToken || t === SyntaxKind.OpenBracketToken) {
      if (++depth > MAX_DEPTH) return true;
    } else if (t === SyntaxKind.CloseBraceToken || t === SyntaxKind.CloseBracketToken) depth--;
  }
  return false;
}

/** JSON with comments and trailing commas (devcontainer.json is written so), or undefined. */
export function parseJsonc(text: string): unknown {
  const t = text.replace(/^\uFEFF/, '');
  if (tooDeep(t)) return undefined;
  const errors: ParseError[] = [];
  const v: unknown = parse(t, errors, { allowTrailingComma: true });
  return errors.length ? undefined : v;
}

/** An object's own property: a `__proto__` in the file gives it none. */
export function own(o: unknown, k: string): unknown {
  return o && typeof o === 'object' && !Array.isArray(o) && Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const whole = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/;
const NETWORK = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** One spelling: launch options call the open web mode `full`, the API and the site `open_web`. */
export const networkName = (n: string): string => (n === 'full' ? 'open_web' : n);

/** The values of a `customizations.sandscale` object that can be used, and a line for each that cannot. */
export function validate(block: unknown): { values: ProjectDefaults; ignored: string[] } {
  const values: ProjectDefaults = {};
  const ignored: string[] = [];
  const no = (key: string, why: string) => void ignored.push(`${key} ${why}`);
  if (block === undefined) return { values, ignored };
  if (!isObject(block)) return { values, ignored: ['customizations.sandscale is not an object'] };

  const template = own(block, 'template');
  if (typeof template === 'string' && NAME.test(template)) values.template = template;
  else if (template !== undefined) no('template', 'is not the name of a template');

  const size = own(block, 'size');
  if (isObject(size)) {
    const s: NonNullable<ProjectDefaults['size']> = {};
    for (const [key, max] of [['vcpus', 1024], ['memoryMb', 16 * 1024 * 1024], ['diskGb', 1024 * 1024]] as const) {
      const v = own(size, key);
      if (whole(v, 1, max)) s[key] = v;
      else if (v !== undefined) no(`size.${key}`, 'is not a whole number');
    }
    if (Object.keys(s).length) values.size = s;
  } else if (size !== undefined) no('size', 'is not { "vcpus", "memoryMb", "diskGb" }');

  const network = own(block, 'network');
  // `default` is the person's own default: what happens without the key.
  if (network !== 'default' && typeof network === 'string' && NETWORK.test(network)) values.network = networkName(network);
  else if (network !== undefined && network !== 'default') no('network', 'is not the name of a network setting');

  const ports = own(block, 'ports');
  const good = portsOf(ports);
  if (good.length) values.ports = good;
  if (ports !== undefined && (!Array.isArray(ports) || ports.length > MAX_PORTS || !ports.every(validPort))) no('ports', `takes at most ${MAX_PORTS} numbers from 1 to 65535; the rest is left out`);

  const idle = own(block, 'idleMinutes');
  if (whole(idle, 5, 1440)) values.idleMinutes = idle;
  else if (idle !== undefined) no('idleMinutes', 'is not a whole number from 5 to 1440');

  const env = own(block, 'env');
  if (isObject(env)) {
    const e: Record<string, string> = {};
    for (const name of Object.keys(env).slice(0, 100)) {
      const v = env[name];
      if (!VARIABLE.test(name) || name === '__proto__' || typeof v !== 'string' || v.length > 4096 || v.includes('\0')) no('env', 'has an entry that is not a plain variable');
      else if (secretWarning(name)) no(`env.${name}`, 'looks like a secret; keep it in Vault and name it under "vault"');
      else e[name] = v;
    }
    if (Object.keys(e).length) values.env = e;
  } else if (env !== undefined) no('env', 'is not { "NAME": "value" }');

  const vault = own(block, 'vault');
  if (isObject(vault)) {
    const refs: VaultEnvRef[] = [];
    for (const name of Object.keys(vault).slice(0, 50)) {
      const v = vault[name];
      const m = typeof v === 'string' && v.length <= 512 ? /^([^#\s\p{C}]+)#([^#\s\p{C}]+)$/u.exec(v) : null;
      const ref = m ? vaultRef(name, m[1] as string, m[2] as string) : '';
      if (typeof ref === 'string') no('vault', 'has an entry that is not "NAME": "mount/path#field"');
      else refs.push(ref);
    }
    if (refs.length) values.vault = refs.sort((a, b) => (a.name < b.name ? -1 : 1));
  } else if (vault !== undefined) no('vault', 'is not { "NAME": "mount/path#field" }');

  return { values, ignored: [...new Set(ignored)] };
}

/** Where the Dev Container specification looks, in its order. */
async function places(root: string): Promise<string[]> {
  const dir = '.devcontainer';
  const below = await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
  const folders = below.filter((d) => d.isDirectory()).map((d) => d.name).sort().slice(0, 50);
  return [path.join(dir, 'devcontainer.json'), '.devcontainer.json', ...folders.map((f) => path.join(dir, f, 'devcontainer.json'))];
}

/** The folder's devcontainer.json (the first the specification names) and what it says for Sandscale. */
export async function readProject(root: string): Promise<ProjectFile | undefined> {
  const found: string[] = [];
  for (const p of await places(root)) {
    if (await fs.lstat(path.join(root, p)).then(() => true, () => false)) found.push(p);
  }
  const first = found[0];
  if (first === undefined) return undefined;
  const file = path.join(root, first);
  // Shown to the person: a folder's name may hold control characters.
  const slash = (p: string) => p.split(path.sep).join('/').replace(/\p{C}/gu, '?');
  const out: ProjectFile = { rel: slash(first), file, text: '', values: {}, ignored: [], others: found.slice(1).map(slash) };
  try {
    // The file itself and its directory: a link could name a file outside the folder.
    if ((await fs.realpath(file)) !== path.join(await fs.realpath(root), first)) return { ...out, problem: 'it is a link' };
    const st = await fs.lstat(file);
    if (!st.isFile()) return { ...out, problem: 'it is not a file' };
    if (st.size > MAX_BYTES) return { ...out, problem: 'it is larger than 256 KB' };
    // Read strictly: bytes that are not UTF-8 would be lost when the file is written back.
    out.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await fs.readFile(file));
  } catch {
    return { ...out, problem: 'it could not be read as UTF-8 text' };
  }
  const json = parseJsonc(out.text);
  if (!isObject(json)) return { ...out, problem: 'it is not valid JSON' };
  return { ...out, connect: projectServices(json), ...validate(own(own(json, 'customizations'), 'sandscale')) };
}
