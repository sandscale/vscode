// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What Run here in Sandscale sends and runs: which files of the folder go up (never key or
// environment files), which template fits the file's language, and the command that runs a file
// or a test. Pure functions plus local file reads; no network here.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Files never uploaded: environment files, keys and credentials, whatever the folder holds. */
const DENY: RegExp[] = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.envrc$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)\.(npmrc|pypirc|netrc|git-credentials|dockercfg)$/i,
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.aws\//i,
  /(^|\/)\.ssh\//i,
  /(^|\/)credentials(\.json)?$/i,
  /(^|\/)secrets?\.(json|ya?ml|toml)$/i,
  /\.tfstate(\.backup)?$/i,
  /(^|\/)terraform\.tfvars$/i,
];
/** Folders never walked when the folder is not a git repository. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'target', 'dist', 'build', '.next', '.gradle', '.idea', '.vscode-test', 'vendor', '.terraform']);

export const MAX_FILES = 5000;
export const MAX_BYTES = 100 * 1024 * 1024;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Whether a relative path (forward slashes) is a key or environment file that never goes up. */
export function denied(rel: string): boolean {
  return DENY.some((re) => re.test(rel));
}

export interface Candidate {
  rel: string;
  size: number;
  /** Modification time, ms (0 when unknown). */
  mtimeMs?: number;
}

export interface Selection {
  files: Candidate[];
  skippedSecret: string[];
  skippedLarge: string[];
  /** True when the caps cut the list short. */
  truncated: boolean;
}

/** Applies the deny list and the caps to candidate files (sorted, relative, forward slashes). */
export function select(candidates: Candidate[]): Selection {
  const out: Selection = { files: [], skippedSecret: [], skippedLarge: [], truncated: false };
  let total = 0;
  for (const c of [...candidates].sort((a, b) => a.rel.localeCompare(b.rel))) {
    if (c.rel.split('/').some((seg) => seg === '..' || seg === '')) continue;
    if (denied(c.rel)) {
      out.skippedSecret.push(c.rel);
      continue;
    }
    if (c.size > MAX_FILE_BYTES) {
      out.skippedLarge.push(c.rel);
      continue;
    }
    if (out.files.length >= MAX_FILES || total + c.size > MAX_BYTES) {
      out.truncated = true;
      continue;
    }
    total += c.size;
    out.files.push(c);
  }
  return out;
}

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function walk(root: string, dir: string, out: Candidate[]): Promise<void> {
  if (out.length > MAX_FILES * 2) return;
  for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(root, rel, out);
    } else if (entry.isFile()) {
      const st = await fs.stat(path.join(root, rel));
      out.push({ rel, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
}

/**
 * The folder's files to upload: what git tracks plus untracked files it does not ignore in a git
 * repository, otherwise a walk that skips dependency and build folders. Links are not followed.
 */
export async function listFolder(root: string, only?: (rel: string) => boolean): Promise<Selection> {
  let rels: string[] | undefined;
  try {
    rels = (await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
  } catch {
    rels = undefined;
  }
  const candidates: Candidate[] = [];
  if (rels) {
    for (const rel of rels) {
      if (only && !only(rel)) continue;
      try {
        const st = await fs.lstat(path.join(root, rel));
        if (st.isFile()) candidates.push({ rel, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // deleted in the work tree
      }
    }
  } else {
    await walk(root, '', candidates);
  }
  return select(only ? candidates.filter((c) => only(c.rel)) : candidates);
}

/** A repository address as source connections list it: host/owner/name, lower case, no .git. */
export function repoAddress(remote: string): string | undefined {
  const r = remote.trim();
  let host = '';
  let p = '';
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(r);
  if (scp) {
    host = scp[1] ?? '';
    p = scp[2] ?? '';
  } else {
    try {
      const u = new URL(r);
      if (!['https:', 'ssh:', 'git:', 'http:'].includes(u.protocol)) return undefined;
      host = u.hostname;
      p = u.pathname;
    } catch {
      return undefined;
    }
  }
  const segs = p.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/').filter(Boolean);
  if (!host || segs.length < 2 || segs.some((s) => s === '.' || s === '..')) return undefined;
  return `${host}/${segs.join('/')}`.toLowerCase();
}

const TEMPLATES: Record<string, string> = {
  python: 'builtin:python',
  javascript: 'builtin:node',
  typescript: 'builtin:node',
  javascriptreact: 'builtin:node',
  typescriptreact: 'builtin:node',
  go: 'builtin:go',
  rust: 'builtin:rust',
  java: 'builtin:java',
  ruby: 'builtin:ruby',
  php: 'builtin:php',
  csharp: 'builtin:dotnet',
};

/** The built-in template for a language id (the server says whether it starts). */
export function templateFor(languageId: string | undefined, configured: string): string {
  if (configured) return configured;
  return (languageId && TEMPLATES[languageId]) || 'builtin:base';
}

/** Quotes one argument for sh. */
export function shq(s: string): string {
  return /^[A-Za-z0-9_./=:@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command that runs one file of the folder (relative path), by language and extension. */
export function runCommandFor(rel: string, languageId?: string): string | undefined {
  const f = shq(rel);
  const ext = path.posix.extname(rel).toLowerCase();
  const lang = languageId ?? '';
  if (lang === 'python' || ext === '.py') return `python3 ${f}`;
  if (lang === 'javascript' || ['.js', '.mjs', '.cjs'].includes(ext)) return `node ${f}`;
  if (lang === 'typescript' || ['.ts', '.mts', '.cts'].includes(ext)) return `npx --yes tsx ${f}`;
  if (lang === 'go' || ext === '.go') return `go run ${f}`;
  if (lang === 'shellscript' || ['.sh', '.bash'].includes(ext)) return `bash ${f}`;
  if (lang === 'ruby' || ext === '.rb') return `ruby ${f}`;
  if (lang === 'php' || ext === '.php') return `php ${f}`;
  if (lang === 'rust' || ext === '.rs') return 'cargo run';
  if (lang === 'java' || ext === '.java') return `java ${f}`;
  return undefined;
}

export type TestKind = 'go' | 'pytest' | 'vitest' | 'jest' | 'node';

/** Whether a relative path is a test file this extension knows how to run. */
export function testKindOf(rel: string, nodeRunner: 'vitest' | 'jest' | 'node' = 'node'): TestKind | undefined {
  const base = path.posix.basename(rel);
  if (/_test\.go$/.test(base)) return 'go';
  if (/^test_.*\.py$|_test\.py$/.test(base)) return 'pytest';
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return nodeRunner;
  return undefined;
}

/** Where a test run leaves its report in the sandbox (read back as test results). */
export const REPORT_PATH = '/tmp/sandscale-vscode-report';

/**
 * The command that runs a set of test files of one kind and the report it leaves: go test -json
 * prints its report (read from the run's output); the others write one to REPORT_PATH.
 */
export function testCommand(kind: TestKind, rels: string[]): { command: string; report: 'output' | 'file' } {
  const files = rels.map(shq).join(' ');
  switch (kind) {
    case 'go': {
      const pkgs = [...new Set(rels.map((r) => `./${path.posix.dirname(r)}`.replace(/^\.\/\.$/, '.')))].map(shq).join(' ');
      return { command: `go test -json ${pkgs}`, report: 'output' };
    }
    case 'pytest':
      return { command: `python3 -m pytest ${files} --junitxml=${REPORT_PATH}.xml`, report: 'file' };
    case 'vitest':
      return { command: `npx --yes vitest run ${files} --reporter=default --reporter=json --outputFile=${REPORT_PATH}.json`, report: 'file' };
    case 'jest':
      return { command: `npx --yes jest ${files} --json --outputFile=${REPORT_PATH}.json`, report: 'file' };
    case 'node':
      return { command: `node --test --test-reporter=spec --test-reporter=junit --test-reporter-destination=stdout --test-reporter-destination=${REPORT_PATH}.xml ${files}`, report: 'file' };
  }
}

/** The report file a test kind writes, for kinds that write one. */
export function reportFile(kind: TestKind): string | undefined {
  if (kind === 'pytest' || kind === 'node') return `${REPORT_PATH}.xml`;
  if (kind === 'vitest' || kind === 'jest') return `${REPORT_PATH}.json`;
  return undefined;
}

/** The node test runner a folder uses, from its package.json. */
export async function nodeRunnerOf(root: string): Promise<'vitest' | 'jest' | 'node'> {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string>; dependencies?: Record<string, string> };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.vitest) return 'vitest';
    if (deps.jest) return 'jest';
  } catch {
    // no package.json
  }
  return 'node';
}

/**
 * Which selected test files each failure belongs to: a failure naming a file is matched to the
 * file whose path ends with it (or the other way round); the rest are unattributed.
 */
export function assignFailures<F extends { file?: string }>(rels: string[], failures: F[]): { byFile: Map<string, F[]>; unattributed: F[] } {
  const byFile = new Map<string, F[]>();
  const unattributed: F[] = [];
  for (const f of failures) {
    const file = (f.file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    const hit = file ? rels.find((r) => r === file || r.endsWith(`/${file}`) || file.endsWith(`/${r}`)) : undefined;
    if (hit) byFile.set(hit, [...(byFile.get(hit) ?? []), f]);
    else unattributed.push(f);
  }
  return { byFile, unattributed };
}
