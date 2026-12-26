// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What Run here in Sandscale sends and runs: which files of the folder go up (never key or
// environment files), which template fits the file's language, and the command that runs a file
// or a test. Pure functions plus local file reads; no network here.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { IgnoreRules, expandBraces } from './run/ignore';

/**
 * Files never uploaded: environment files, keys and credentials, whatever the folder holds. A floor:
 * no setting, ignore file or "!" pattern takes a file off this list. .env.example, .env.sample and
 * .env.template are templates of the real thing and go up.
 */
const DENY: RegExp[] = [
  /(^|\/)\.env($|\.(?!(example|sample|template)$))/i,
  /\.env$/i,
  /(^|\/)[^/]*\.env\.(local|development|dev|test|testing|staging|stage|production|prod|secret|secrets|private|backup|bak|old)$/i,
  /(^|\/)\.envrc$/i,
  /\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)\.(npmrc|pypirc|netrc|git-credentials|dockercfg|vault-token|pgpass|my\.cnf|boto|terraformrc|htpasswd|s3cfg)$/i,
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.(aws|ssh|gnupg)\//i,
  /(^|\/)\.kube\/config$/i,
  /(^|\/)kubeconfig(\.[^/]*)?$|\.kubeconfig$/i,
  /(^|\/)\.config\/gcloud\//i,
  /(^|\/)(application_default_credentials\.json|gcloud[^/]*(credentials|key)[^/]*\.json|(access_tokens|credentials)\.db)$/i,
  /(^|\/)service[-_]?account[^/]*\.json$/i,
  /(^|\/)credentials(\.json|\.toml|\.tfrc\.json)?$/i,
  /(^|\/)(application-)?secrets?\.(json|ya?ml|toml)$/i,
  /(^|\/)application-secrets\.[^/]+$/i,
  /\.tfstate(\.backup)?$/i,
  /\.tfvars(\.json)?$/i,
];
/** Folders never walked when the folder is not a git repository. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'target', 'dist', 'build', '.next', '.gradle', '.idea', '.vscode-test', 'vendor', '.terraform']);

const hashBytes = (b: Uint8Array) => createHash('sha256').update(b).digest('base64url').slice(0, 22);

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
  /** Permission bits. */
  mode?: number;
}

/** Why a file of the folder stays here although it is not a key file and not too large. */
export type LeftOutBy = 'git' | 'sandscaleignore' | 'setting' | 'folder';

export interface LeftOut {
  /** The path; a directory ends with a slash. */
  rel: string;
  by: LeftOutBy;
}

/** A package manager's config that holds a token or password: it stays here unless the person sends it. */
export const TOKEN_FILES = new Set(['.yarnrc.yml', '.yarnrc']);
export interface TokenFile {
  rel: string;
  /** Hash of the content, so a changed file is a new question. */
  hash: string;
}

/** Whether such a config holds a token or password of its own (a "${NAME}" reference does not count). */
export function holdsToken(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*[#;]/.test(line)) continue;
    const m = /^\s*["']?[^\n]*?(?:authtoken|authident|password|_auth)["']?\s*[:=]\s*(\S.*)$/i.exec(line);
    if (!m) continue;
    const value = (m[1] ?? '').trim().replace(/^["']|["']$/g, '');
    if (value !== '' && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return true;
  }
  return false;
}

export interface Selection {
  files: Candidate[];
  /** Token files held back (.yarnrc.yml with a token), unless the person sent them. */
  withToken: TokenFile[];
  skippedSecret: string[];
  skippedLarge: string[];
  /** True when the caps cut the list short. */
  truncated: boolean;
  /** The files the caps cut off. */
  overCap: string[];
  /** Ignored files and directories (the first MAX_LISTED). */
  ignored: LeftOut[];
}

/** How many ignored names are kept to show. */
const MAX_LISTED = 2000;

/** Applies the deny list and the caps to candidate files (sorted, relative, forward slashes). */
export function select(candidates: Candidate[]): Selection {
  const out: Selection = { files: [], withToken: [], skippedSecret: [], skippedLarge: [], truncated: false, overCap: [], ignored: [] };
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
      out.overCap.push(c.rel);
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

interface Walk {
  out: Candidate[];
  rules: IgnoreRules;
  ignored: LeftOut[];
}

/** The first bytes of an ignore file (a larger one is cut: it is not a list anyone wrote). */
async function readIgnore(file: string): Promise<string | undefined> {
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.size > 1024 * 1024) return undefined;
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

async function walk(root: string, dir: string, w: Walk): Promise<void> {
  if (w.out.length > MAX_FILES * 2) return;
  const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
  if (entries.some((e) => e.name === '.gitignore')) {
    const text = await readIgnore(path.join(root, dir, '.gitignore'));
    if (text !== undefined) w.rules.add(dir, text);
  }
  for (const entry of entries) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        if (entry.name !== '.git') w.ignored.push({ rel: `${rel}/`, by: 'folder' });
      } else if (w.rules.ignores(rel, true)) w.ignored.push({ rel: `${rel}/`, by: 'git' });
      else await walk(root, rel, w);
    } else if (entry.isFile()) {
      if (w.rules.ignores(rel)) {
        w.ignored.push({ rel, by: 'git' });
        continue;
      }
      const st = await fs.stat(path.join(root, rel)).catch(() => undefined);
      if (st) w.out.push({ rel, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 });
    }
  }
}

export interface ListOptions {
  /** Globs of the sandscale.sync.exclude setting. */
  exclude?: readonly string[];
  /** Also list what git ignores, to show it (a second git call). */
  explain?: boolean;
  /** Whether the person sent the token files that were held back (see TOKEN_FILES). Without it they stay. */
  sendTokenFiles?: (files: TokenFile[]) => boolean;
}

/**
 * The folder's files to upload: what git tracks plus untracked files it does not ignore in a git
 * repository, otherwise a walk that follows the .gitignore files and skips dependency and build
 * folders. .sandscaleignore files and the sandscale.sync.exclude setting leave out more. Links are
 * not followed.
 */
export async function listFolder(root: string, only?: (rel: string) => boolean, options: ListOptions = {}): Promise<Selection> {
  let rels: string[] | undefined;
  try {
    rels = (await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
  } catch {
    rels = undefined;
  }
  let candidates: Candidate[] = [];
  let ignored: LeftOut[] = [];
  if (rels) {
    for (const rel of new Set(rels)) {
      if (only && !only(rel)) continue;
      try {
        const st = await fs.lstat(path.join(root, rel));
        if (st.isFile()) candidates.push({ rel, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 });
      } catch {
        // deleted in the work tree
      }
    }
    if (options.explain) {
      const names = await git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).catch(() => '');
      ignored = names.split('\0').filter(Boolean).map((rel) => ({ rel, by: 'git' as const }));
    }
  } else {
    const w: Walk = { out: candidates, rules: new IgnoreRules(), ignored };
    await walk(root, '', w);
  }
  if (only) candidates = candidates.filter((c) => only(c.rel));
  // What only Sandscale leaves out: these rules never bring anything back.
  const own = new IgnoreRules();
  for (const c of candidates.filter((x) => path.posix.basename(x.rel) === '.sandscaleignore')) {
    const text = await readIgnore(path.join(root, c.rel));
    if (text !== undefined) own.add(path.posix.dirname(c.rel) === '.' ? '' : path.posix.dirname(c.rel), text);
  }
  const setting = new IgnoreRules();
  setting.add('', (options.exclude ?? []).filter((g) => typeof g === 'string').flatMap(expandBraces).join('\n'));
  const secret = ignored.filter((i) => denied(i.rel)).map((i) => i.rel);
  if (!own.empty || !setting.empty) {
    candidates = candidates.filter((c) => {
      if (denied(c.rel)) return true;
      const by = own.ignores(c.rel) ? ('sandscaleignore' as const) : setting.ignores(c.rel) ? ('setting' as const) : undefined;
      if (by) ignored.push({ rel: c.rel, by });
      return !by;
    });
  }
  const out = select(candidates);
  await holdTokenFiles(root, out, options);
  // A key file git ignores too is named as a key file: that is the reason that never changes.
  out.skippedSecret.push(...secret.filter((s) => !out.skippedSecret.includes(s)));
  out.ignored = ignored.filter((i) => !denied(i.rel)).slice(0, MAX_LISTED);
  return out;
}

/** Takes the token files out of the selection unless the person sent them. */
async function holdTokenFiles(root: string, out: Selection, options: ListOptions): Promise<void> {
  const held: TokenFile[] = [];
  const kept: Candidate[] = [];
  for (const f of out.files) {
    if (!TOKEN_FILES.has(path.posix.basename(f.rel))) {
      kept.push(f);
      continue;
    }
    const data = f.size > 1024 * 1024 ? undefined : await fs.readFile(path.join(root, f.rel)).catch(() => undefined);
    // Too large to read, or unreadable: kept back, as a token file is.
    if (data !== undefined && !holdsToken(data.toString('utf8'))) kept.push(f);
    else held.push({ rel: f.rel, hash: hashBytes(data ?? Buffer.from(String(f.size))) });
  }
  if (!held.length) return;
  if (options.sendTokenFiles?.(held)) return;
  out.files = kept;
  out.withToken = held;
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
