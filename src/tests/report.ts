// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Reads the reports the runners write: every test with its result, time, message and failing line.
// (Sandscale's own test results answer only the failures.) A report is output of the repository's
// code: nothing in it is trusted, and a path outside the folder is dropped.

import * as path from 'node:path';
import type { TestKind } from '../project';
import type { At, FileResult, Report } from './types';

export interface Where {
  /** The folder in the sandbox. */
  workdir: string;
  /** The files that were run, relative to it. */
  rels: readonly string[];
}

const MAX_MESSAGE = 16_000;

// eslint-disable-next-line no-control-regex
export const plain = (s: string) => s.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
const clip = (s: string) => (s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE)}\n...` : s);
const text = (v: unknown): string => (typeof v === 'string' ? plain(v) : '');
const time = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** A path of the sandbox as one of the folder; undefined outside it and in its dependencies. */
export function toRel(p: string, workdir: string): string | undefined {
  let f = p.replace(/^file:\/\//, '');
  if (f !== p) {
    try {
      f = decodeURIComponent(f);
    } catch {
      return undefined;
    }
  }
  const rel = path.posix.normalize(path.posix.isAbsolute(f) ? path.posix.relative(workdir, f) : f);
  return rel === '.' || rel === '..' || rel.startsWith('../') || rel.startsWith('/') || rel.includes('\0') || /(^|\/)node_modules\//.test(rel) ? undefined : rel;
}

/** The first line of a stack that is in the folder. */
export function stackLine(stack: string, workdir: string): At | undefined {
  for (const line of stack.split('\n').slice(0, 400)) {
    const at = line.indexOf(`${workdir}/`);
    const m = at < 0 ? undefined : /^([^\n]+?):(\d+)(?::\d+)?\)?\s*$/.exec(line.slice(at, at + 2000));
    const encoded = at > 0 && line.slice(0, at).endsWith('file://');
    const file = m && toRel((encoded ? 'file://' : '') + (m[1] as string), workdir);
    if (m && file) return { file, line: Number(m[2]) };
  }
  return undefined;
}

/** What an assertion's own words say was expected and what came. */
function values(message: string): { expected?: string; actual?: string } {
  const head = message.split('\n', 40);
  const jest = /^\s*Expected: (.+)$/m.exec(head.join('\n'));
  const got = /^\s*Received: (.+)$/m.exec(head.join('\n'));
  if (jest && got) return { expected: jest[1] as string, actual: got[1] as string };
  for (const l of head) {
    const line = l.trim();
    const vitest = /^(?:AssertionError: )?expected (.+?) to (?:be|equal|deeply equal|strictly equal) ([^]+?)(?: \/\/ .*)?$/.exec(line.slice(0, 2000));
    if (vitest && !line.includes('\u2026')) return { actual: vitest[1] as string, expected: vitest[2] as string };
    const py = /^assert (.+) == (.+)$/.exec(line.slice(0, 2000)) ?? /^AssertionError: (.+) != (.+)$/.exec(line.slice(0, 2000));
    if (py && !/ (==|!=) /.test(py[1] as string)) return { actual: py[1] as string, expected: py[2] as string };
  }
  return {};
}

function record(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const show = (v: unknown): string | undefined => (v === undefined ? undefined : clip(plain(typeof v === 'string' ? v : (JSON.stringify(v, null, 2) ?? String(v)))));

/** Jest's JSON, which Vitest writes too. */
function jestReport(source: string, w: Where): Report {
  const out: Report = { cases: [], files: new Map() };
  for (const f of list(record(JSON.parse(source)).testResults).map(record)) {
    const file = toRel(text(f.name), w.workdir);
    if (!file) continue;
    const results = list(f.assertionResults).map(record);
    const from = time(f.startTime);
    const to = time(f.endTime);
    const entry: FileResult = from !== undefined && to !== undefined && to >= from ? { ms: to - from } : {};
    if (!results.length && f.status === 'failed') {
      entry.error = clip(text(f.message).trim() || 'The file did not load.');
      const at = stackLine(entry.error, w.workdir) ?? jestFrame(entry.error, w.workdir);
      if (at) entry.at = at;
    }
    out.files.set(file, entry);
    for (const a of results) {
      const messages = list(a.failureMessages).map(text);
      const matcher = record(record(list(a.failureDetails)[0]).matcherResult);
      const message = messages.join('\n\n');
      const status = a.status === 'passed' ? 'passed' : a.status === 'failed' ? 'failed' : 'skipped';
      const said = status === 'failed' ? values(message) : {};
      const expected = 'expected' in matcher ? show(matcher.expected) : said.expected;
      const actual = 'actual' in matcher ? show(matcher.actual) : said.actual;
      const at = status === 'failed' ? messages.map((m) => stackLine(m, w.workdir)).find(Boolean) : undefined;
      const ms = time(a.duration);
      out.cases.push({
        file,
        path: [...list(a.ancestorTitles).map(text), text(a.title)],
        status,
        ...(ms !== undefined ? { ms } : {}),
        ...(status === 'failed' ? { message: clip(withoutFrames(message, w.workdir)) } : {}),
        ...(expected !== undefined && actual !== undefined ? { expected, actual } : {}),
        ...(at ? { at } : {}),
      });
    }
  }
  return out;
}

/** Jest names the file of a load error relative to the folder. */
function jestFrame(message: string, workdir: string): At | undefined {
  for (const line of message.split('\n').filter((l) => /^\s+at /.test(l))) {
    const m = /([^\s()]+):(\d+):\d+\)?$/.exec(line.slice(0, 1000));
    const file = m && toRel(m[1] as string, workdir);
    if (m && file && !file.startsWith('node:')) return { file, line: Number(m[2]) };
  }
  return undefined;
}

/** A message without the stack lines of the runner itself. */
function withoutFrames(message: string, workdir: string): string {
  return message
    .split('\n')
    .filter((l) => !/^\s+at /.test(l) || (l.includes(`${workdir}/`) && !l.includes('/node_modules/')))
    .join('\n')
    .trim();
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string) =>
  s.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(\w+));/g, (all, hex?: string, dec?: string, name?: string) => {
    const n = hex ? Number.parseInt(hex, 16) : dec ? Number(dec) : NaN;
    if (!Number.isNaN(n)) return n <= 0x10ffff ? String.fromCodePoint(n) : '';
    return ENTITIES[name ?? ''] ?? all;
  });
const ATTRS = '((?:\\s+[\\w:.-]+="[^"]*")*)';
function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const m of s.matchAll(/([\w:.-]+)="([^"]*)"/g)) out[m[1] as string] = plain(unescape(m[2] as string));
  return out;
}

/** The file a report means: of the ones run, by the end of its path. */
function among(rels: readonly string[], name: string): string | undefined {
  if (rels.includes(name)) return name;
  const hits = rels.filter((r) => r.endsWith(`/${name}`));
  return hits.length === 1 ? hits[0] : undefined;
}

/** pytest's junit_family=xunit1, which names each test's file. */
function pytestReport(source: string, w: Where): Report {
  const out: Report = { cases: [], files: new Map() };
  for (const chunk of source.split('<testcase').slice(1)) {
    const m = new RegExp(`^${ATTRS}\\s*/?>`).exec(chunk);
    if (!m) continue;
    const a = attrs(m[1] ?? '');
    const named = toRel(a.file ?? '', w.workdir);
    if (!named) continue;
    const file = among(w.rels, named) ?? named;
    const prefix = file === named ? '' : file.slice(0, -named.length);
    const seconds = Number(a.time);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : undefined;
    const inside = chunk.slice(m[0].length);
    const part = new RegExp(`<(failure|error|skipped)\\b${ATTRS}\\s*/?>`).exec(inside.slice(0, Math.max(0, inside.indexOf('</testcase>'))));
    const rest = part ? inside.slice(part.index + part[0].length) : '';
    const body = part && !part[0].endsWith('/>') ? plain(unescape(rest.slice(0, Math.max(0, rest.indexOf(`</${part[1]}>`))))) : '';
    const said = part ? (attrs(part[2] ?? '').message ?? '') : '';
    const at = part && part[1] !== 'skipped' ? pytestLine(body, w.workdir, named, prefix) : undefined;
    const seen = out.files.get(file) ?? { ms: 0 };
    out.files.set(file, seen);
    if (part?.[1] === 'error' && said === 'collection failure') {
      seen.error = clip(body.trim());
      if (at) seen.at = at;
      continue;
    }
    seen.ms = (seen.ms ?? 0) + (ms ?? 0);
    // "pkg.tests.test_api.TestLogin": what follows the module are the classes.
    const module = named.replace(/\.py$/, '').replaceAll('/', '.');
    const cls = a.classname ?? '';
    const classes = cls === module || !cls.startsWith(`${module}.`) ? [] : cls.slice(module.length + 1).split('.');
    const status = !part ? 'passed' : part[1] === 'failure' ? 'failed' : part[1] === 'error' ? 'errored' : 'skipped';
    out.cases.push({
      file,
      path: [...classes, a.name ?? ''],
      status,
      ...(ms !== undefined ? { ms } : {}),
      ...(part && status !== 'skipped' ? { message: clip([said, body.trim()].filter(Boolean).join('\n\n')), ...(status === 'failed' ? values(said) : {}) } : {}),
      ...(at ? { at } : {}),
    });
  }
  return out;
}

/** "tests/test_api.py:12: AssertionError": the last such line of the test's file, else of the folder. */
function pytestLine(body: string, workdir: string, named: string, prefix: string): At | undefined {
  let own: At | undefined;
  let other: At | undefined;
  for (const m of body.matchAll(/^(\S[^\n:]*):(\d+):(?: |$)/gm)) {
    const file = toRel(m[1] as string, workdir);
    if (!file) continue;
    const at = { file: prefix + file, line: Number(m[2]) };
    if (file === named) own = at;
    other = at;
  }
  return own ?? other;
}

/** The lines of our own node --test reporter (see command.ts). */
function nodeReport(source: string, w: Where): Report {
  const out: Report = { cases: [], files: new Map() };
  const stacks = new Map<string, string[]>();
  for (const line of source.split('\n')) {
    let e: Record<string, unknown>;
    try {
      e = record(JSON.parse(line));
    } catch {
      continue;
    }
    const file = toRel(text(e.f), w.workdir);
    const depth = Number(e.l);
    const name = text(e.n);
    if (!file || !Number.isInteger(depth) || depth < 0 || depth > 200) continue;
    const stack = stacks.get(file) ?? [];
    stacks.set(file, stack);
    if (e.t === 'start') {
      stack.length = Math.min(stack.length, depth);
      stack[depth] = name;
      continue;
    }
    const entry = out.files.get(file) ?? { ms: 0 };
    out.files.set(file, entry);
    const ms = time(e.m);
    if (depth === 0) entry.ms = (entry.ms ?? 0) + (ms ?? 0);
    if (e.y === 'suite') continue;
    const err = record(e.e);
    // A file that did not load is reported as one failed test with the file's own name.
    if (depth === 0 && toRel(name, w.workdir) === file) {
      if (e.t === 'fail') entry.error = 'The file did not load, or ended with an error; see the output.';
      continue;
    }
    const status = e.k || e.o ? 'skipped' : e.t === 'pass' ? 'passed' : 'failed';
    const stackText = text(err.s);
    const at = status === 'failed' ? stackLine(stackText, w.workdir) : undefined;
    out.cases.push({
      file,
      path: [...stack.slice(0, depth), name],
      status,
      ...(ms !== undefined ? { ms } : {}),
      ...(status === 'failed' ? { message: clip(withoutFrames(stackText === 'undefined' ? text(err.m) : stackText, w.workdir)) } : {}),
      ...(status === 'failed' && typeof err.a === 'string' && typeof err.x === 'string' ? { actual: clip(text(err.a)), expected: clip(text(err.x)) } : {}),
      ...(at ? { at } : {}),
    });
  }
  return out;
}

/** What go test -json printed. `module` is the module path of the folder's go.mod. */
export function goReport(source: string, w: Where, module = ''): Report {
  const out: Report = { cases: [], files: new Map() };
  const dirs = [...new Set(w.rels.map((r) => path.posix.dirname(r)))].sort((a, b) => b.length - a.length);
  const dirOf = (pkg: string): string | undefined => {
    const bare = pkg.split(' ')[0] as string;
    if (module && (bare === module || bare.startsWith(`${module}/`))) return bare.slice(module.length + 1) || '.';
    return dirs.find((d) => d !== '.' && bare.endsWith(`/${d}`)) ?? (dirs.includes('.') ? '.' : undefined);
  };
  const said = new Map<string, { all: string[]; errors: string[] }>();
  const built = new Map<string, string[]>();
  for (const line of source.split('\n')) {
    if (!line.startsWith('{')) continue;
    let e: Record<string, unknown>;
    try {
      e = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (e.Action === 'build-output') {
      const k = text(e.ImportPath);
      built.set(k, [...(built.get(k) ?? []), text(e.Output)]);
      continue;
    }
    const pkg = text(e.Package);
    const dir = pkg ? dirOf(pkg) : undefined;
    if (dir === undefined) continue;
    const test = typeof e.Test === 'string' ? plain(e.Test) : undefined;
    const key = `${pkg}\n${test ?? ''}`;
    const lines = said.get(key) ?? { all: [], errors: [] };
    said.set(key, lines);
    if (e.Action === 'output') {
      const o = text(e.Output);
      if (/^\s*(=== |--- (PASS|FAIL|SKIP): |PASS$|FAIL(\s|$)|ok\s)/.test(o)) continue;
      lines.all.push(o);
      if (e.OutputType === 'error') lines.errors.push(o);
      continue;
    }
    if (e.Action !== 'pass' && e.Action !== 'fail' && e.Action !== 'skip') continue;
    const seconds = time(e.Elapsed);
    const ms = seconds === undefined ? undefined : seconds * 1000;
    if (test === undefined) {
      const entry: FileResult = ms === undefined ? {} : { ms };
      if (e.Action === 'fail') {
        const reason = (built.get(text(e.FailedBuild)) ?? lines.all).join('').trim();
        if (reason) entry.error = clip(reason);
        const at = goLine(reason, dir, w.workdir);
        if (at) entry.at = at;
        const cut = [...said].filter(([k]) => k.startsWith(`${pkg}\n`)).flatMap(([, l]) => l.all).find((l) => /^(panic: |fatal error: |signal: |exit status (?!1\s))/.test(l));
        if (cut) entry.cut = cut.trim().slice(0, 500);
      }
      out.files.set(dir, entry);
      continue;
    }
    const failed = e.Action === 'fail';
    const all = lines.all.join('');
    const at = failed ? (goLine(lines.errors.join(''), dir, w.workdir) ?? goLine(failing(all), dir, w.workdir) ?? goLine(all, dir, w.workdir)) : undefined;
    out.cases.push({
      file: dir,
      path: test.split('/'),
      status: failed ? 'failed' : e.Action === 'pass' ? 'passed' : 'skipped',
      ...(ms !== undefined ? { ms } : {}),
      ...(failed ? { message: clip(dedent(all).trim() || 'The test failed.'), ...goValues(all) } : {}),
      ...(at ? { at } : {}),
    });
  }
  return out;
}

const dedent = (s: string) => s.replace(/^ {4}/gm, '');

/**
 * The part of a test's output to look for its failure in, for go before 1.27, which does not say what is an
 * error and what t.Log wrote: the panic, else the first message that reads like a failure, else the last one.
 */
function failing(output: string): string {
  const panic = output.search(/^panic: /m);
  if (panic >= 0) return output.slice(panic);
  const messages = output.split(/^(?=[ \t]*[^\s:][^:\n]*\.go:\d+:)/m).filter((m) => /^[ \t]*[^\s:][^:\n]*\.go:\d+:/.test(m));
  return messages.find((m) => /\b(want(ed)?|expect(ed)?|got|Error Trace)\b/i.test(m)) ?? messages.at(-1) ?? '';
}

/** "calc_test.go:17: message" of a test, "calc/calc_test.go:5:31: message" of a build, or a panic's stack. */
function goLine(output: string, dir: string, workdir: string): At | undefined {
  const m = /^[ \t]*([^\s:][^:\n]*\.go):(\d+):/m.exec(output);
  if (m) {
    const name = (m[1] as string).replace(/^\.\//, '');
    const file = toRel(name.includes('/') || dir === '.' ? name : `${dir}/${name}`, workdir);
    if (file) return { file, line: Number(m[2]) };
  }
  for (const l of output.split('\n').slice(0, 400)) {
    const f = /^\s+(\/.*\.go):(\d+)(?: \+0x[0-9a-f]+)?$/.exec(l.slice(0, 2000));
    const file = f && toRel(f[1] as string, workdir);
    if (f && file) return { file, line: Number(f[2]) };
  }
  return undefined;
}

/** "Add(1, 1) = 2, want 3" and "got 2, want 3", the usual way to say it. */
function goValues(output: string): { expected?: string; actual?: string } {
  const lines = output.split('\n').filter((l) => /\bwant\b/.test(l) && l.length < 2000);
  const m = lines.length === 1 ? /(?:\bgot[ :=]+|= )([^\n]+?)[,;] want(?:ed)?[ :=]+([^\n]+?)\s*$/.exec(lines[0] as string) : null;
  return m ? { actual: m[1] as string, expected: m[2] as string } : {};
}

/** The report of one step. Throws when it is not one. */
export function parseReport(kind: TestKind, source: string, w: Where, module = ''): Report {
  switch (kind) {
    case 'go':
      return goReport(source, w, module);
    case 'pytest':
      return pytestReport(source, w);
    case 'node':
      return nodeReport(source, w);
    default:
      return jestReport(source, w);
  }
}
