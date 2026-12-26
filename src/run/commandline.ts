// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Command lines of tasks and launch configurations, as they run in the sandbox. A task is the
// person's own command and runs exactly as it is written; what this extension adds to it (a file
// name, an argument of a list) is quoted. Pure functions; the files they read are treated as untrusted.

import * as path from 'node:path';
import type { VaultEnvRef } from '@sandscale/sdk';
import { shq } from '../project';
import { secretWarning, vaultRef } from '../wizard';
import { printable } from './sync';

/** An argument as tasks.json gives it: text, or text with the quoting it asks for. */
export type TaskArg = string | { value: string; quoting: number | string };

/** One argument of a shell task the way the editor's own shell would get it. */
export function taskArg(a: TaskArg): string {
  if (typeof a === 'string') return /\s/.test(a) && !/^(["']).*\1$/s.test(a) ? shq(a) : a;
  // vscode.ShellQuoting: Escape 1, Strong 2, Weak 3. Weak lets the shell fill in variables.
  if (a.quoting === 3 || a.quoting === 'weak') return `"${a.value.replace(/(["\\`])/g, '\\$1')}"`;
  return shq(a.value);
}

export interface ShellLike {
  commandLine?: string | undefined;
  command?: TaskArg | undefined;
  args?: readonly TaskArg[] | undefined;
}

/** The command line of a shell task, or undefined when it has none. */
export function shellLine(e: ShellLike): string | undefined {
  if (typeof e.commandLine === 'string' && e.commandLine.trim()) return e.commandLine;
  if (e.command === undefined) return undefined;
  const cmd = typeof e.command === 'string' ? e.command : taskArg(e.command);
  if (!cmd.trim()) return undefined;
  return [cmd, ...(e.args ?? []).map(taskArg)].join(' ');
}

export interface Where {
  /** The folder here, and the file open now. */
  root: string;
  file?: string;
  /** Where the folder is in the sandbox: what stands for ${workspaceFolder} there. */
  workdir: string;
}

/** A path here as a relative one of the folder; undefined when it is outside. */
export function inside(root: string, p: string): string | undefined {
  const rel = path.relative(root, path.isAbsolute(p) ? p : path.join(root, p)).split(path.sep).join('/');
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return undefined;
  return rel;
}

/**
 * Fills in the variables of tasks.json that mean something in the sandbox. The others (inputs,
 * environment variables and settings of this computer) are refused by name: their value never
 * leaves this computer, and a line with a hole in it is not run.
 */
export function fillIn(text: string, w: Where): string {
  return text.replace(/\$\{([^}]{0,200})\}/g, (whole, name: string) => {
    const rel = w.file ? inside(w.root, w.file) : undefined;
    const file = () => {
      if (rel === undefined) throw new Error(`This uses ${whole}: open a file of the folder first.`);
      return rel;
    };
    const plain = (v: string) => {
      // The value goes into the person's own line, maybe inside quotes: only a name no shell reads anything into.
      if (/["'`$\\;&|<>(){}[\]*?!#~\n\r]/.test(v)) throw new Error(`${printable(v)} has characters a command line gives a meaning to. Rename the file, or run it with Run File in Sandscale.`);
      return v;
    };
    const { posix } = path;
    switch (name === `workspaceFolder:${path.basename(w.root)}` ? 'workspaceFolder' : name) {
      case 'workspaceFolder':
      case 'workspaceRoot':
      case 'cwd':
        return w.workdir;
      case 'workspaceFolderBasename':
        return plain(path.basename(w.root));
      case 'file':
        return plain(`${w.workdir}/${file()}`);
      case 'relativeFile':
        return plain(file());
      case 'relativeFileDirname':
        return plain(posix.dirname(file()));
      case 'fileDirname':
        return plain(posix.join(w.workdir, posix.dirname(file())));
      case 'fileBasename':
        return plain(posix.basename(file()));
      case 'fileBasenameNoExtension':
        return plain(posix.basename(file(), posix.extname(file())));
      case 'fileExtname':
        return plain(posix.extname(file()));
      case 'pathSeparator':
      case '/':
        return '/';
      default:
        // A shell's own ${NAME} is left to the shell in the sandbox.
        if (/^[A-Za-z_][A-Za-z0-9_]*([-+=?%#:/].*)?$/.test(name) && !/^(env|config|command|input|workspaceFolder):/.test(name) && !KNOWN.has(name)) return whole;
        throw new Error(`This uses ${printable(whole)}, which only this editor can fill in. Write the value in the command, or use a task of type sandscale.`);
    }
  });
}

const KNOWN = new Set(['lineNumber', 'columnNumber', 'selectedText', 'execPath', 'defaultBuildTask', 'fileWorkspaceFolder', 'fileWorkspaceFolderBasename', 'fileDirnameBasename', 'userHome', 'extensionInstallFolder']);

/** A directory of a task or launch configuration as one of the folder in the sandbox; "" is the folder. */
export function cwdOf(cwd: unknown, root: string): string {
  if (cwd === undefined || cwd === null || cwd === '') return '';
  if (typeof cwd !== 'string') throw new Error('cwd is not a path.');
  const p = cwd.replace(/^\$\{(workspaceFolder(:[^}]*)?|workspaceRoot)\}[\\/]?/, '');
  const rel = /\$\{/.test(p) ? undefined : inside(root, p === '' ? '.' : p);
  // eslint-disable-next-line no-control-regex
  if (rel === undefined || /[\x00-\x1f]/.test(rel)) throw new Error('cwd must be a directory of this folder.');
  return rel;
}

export interface EnvParts {
  env: Record<string, string>;
  /** Variables that look like a secret: named, never sent. */
  refused: string[];
}

/** Plain variables of a task. One that looks like it holds a secret is not sent. */
export function envOf(env: unknown): EnvParts {
  const out: EnvParts = { env: {}, refused: [] };
  if (!env || typeof env !== 'object' || Array.isArray(env)) return out;
  for (const [name, value] of Object.entries(env as Record<string, unknown>).slice(0, 100)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')) continue;
    if (secretWarning(name) || /\$\{(env|config|input|command):/.test(String(value))) out.refused.push(name);
    else out.env[name] = String(value);
  }
  return out;
}

/** `vault` of a task: { "NAME": "mount/path#field" }, references only. */
export function vaultOf(vault: unknown): VaultEnvRef[] {
  if (vault === undefined) return [];
  if (!vault || typeof vault !== 'object' || Array.isArray(vault)) throw new Error('vault is { "NAME": "mount/path#field" }: a Vault secret by its name, never its value.');
  return Object.entries(vault as Record<string, unknown>)
    .slice(0, 50)
    .map(([name, at]) => {
      const m = typeof at === 'string' ? /^([^#\s]+)#([^#\s]+)$/.exec(at) : null;
      const ref = m ? vaultRef(name, m[1] as string, m[2] as string) : 'vault is { "NAME": "mount/path#field" }: a Vault secret by its name, never its value.';
      if (typeof ref === 'string') throw new Error(ref);
      return ref;
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The line that tells about variables that stayed here. */
export function refusedLine(names: readonly string[]): string | undefined {
  return names.length ? `Not sent (looks like a secret, or is a value of this computer): ${names.map(printable).join(', ')}. Keep it in Sandscale Vault and name it under "vault".` : undefined;
}

/** The scripts of a package.json, by name, and the command that runs one. */
export function npmScripts(packageJson: string, lock: 'npm' | 'pnpm' | 'yarn' | 'bun' = 'npm'): { name: string; command: string }[] {
  try {
    const scripts = (JSON.parse(packageJson) as { scripts?: unknown }).scripts;
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return [];
    return Object.entries(scripts as Record<string, unknown>)
      .filter(([name, v]) => typeof v === 'string' && name !== '' && name.length <= 100 && printable(name) === name && !name.startsWith('-'))
      .slice(0, 100)
      .map(([name]) => ({ name, command: `${lock} run ${shq(name)}` }));
  } catch {
    return [];
  }
}

/** The targets of a Makefile a person would type: plain names, no patterns, files with a dot or variables. */
export function makeTargets(makefile: string): string[] {
  const out = new Set<string>();
  for (const line of makefile.split('\n')) {
    const m = /^([A-Za-z0-9][A-Za-z0-9_/ -]{0,200}?)\s*::?(?![=:])/.exec(line);
    if (!m) continue;
    for (const t of (m[1] as string).split(/\s+/)) if (/^[A-Za-z0-9][A-Za-z0-9_/-]*$/.test(t) && out.size < 100) out.add(t);
  }
  return [...out];
}
