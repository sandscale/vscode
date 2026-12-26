// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The command that runs what a person picked, for each runner. Names come from the repository: each
// is escaped for the runner's pattern and quoted for the shell. What cannot be picked by name runs
// with its file, and the step says so.

import * as path from 'node:path';
import { shq, type TestKind } from '../project';
import { segPattern, type CaseResult, type Picked, type Seg } from './types';

/** One command of a box: picks that one run of the runner can take together. */
export interface Step {
  /** The whole command line for `sh -lc`. */
  command: string;
  /** The same without the report's options, to show. */
  show: string;
  /** The report it leaves in the sandbox; undefined: the report is its output (go). */
  report?: string;
  picks: Picked[];
  /** Files that run whole although only some of their tests were picked. */
  coarse: string[];
}

export const KIND_NAMES: Record<TestKind, string> = { go: 'go test', pytest: 'pytest', vitest: 'Vitest', jest: 'Jest', node: 'node --test' };
const RUNNERS: Record<TestKind, string> = {
  go: 'go test {tests}',
  pytest: 'python3 -m pytest {tests}',
  vitest: 'npx --yes vitest run {tests}',
  jest: 'npx --yes jest {tests}',
  node: 'node --test {tests}',
};
/** What a command template says it runs. */
const NAMED: Record<TestKind, RegExp> = { go: /\bgo test\b/, pytest: /\b(pytest|py\.test)\b/, vitest: /\bvitest\b/, jest: /\bjest\b/, node: /\bnode\b.*--test\b/ };
/** A single argument of a program is at most 128 KiB; `sh -lc` takes the command as one. */
const MAX_LINE = 60_000;

/**
 * The runner's command with `{tests}` where the picks go: the sandscale.tests.command setting, unless
 * it names another runner (a folder can hold tests of several).
 */
export function runnerTemplate(kind: TestKind, configured: string): string {
  const own = configured.trim();
  if (!own) return RUNNERS[kind];
  const others = (Object.keys(NAMED) as TestKind[]).filter((k) => k !== kind && NAMED[k].test(own));
  if (others.length && !NAMED[kind].test(own)) return RUNNERS[kind];
  return own.includes('{tests}') ? own : `${own} {tests}`;
}

/** node --test tells no file and no line in its own reports, so it is given a small reporter: one JSON line for each event. */
const NODE_REPORTER = `data:text/javascript,${encodeURIComponent(
  `export default async function*(s){for await(const{type:t,data:d}of s)if(/^test:(start|pass|fail)$/.test(t)){const e=d.details&&d.details.error;yield JSON.stringify({t:t.slice(5),n:d.name,l:d.nesting,f:d.file,k:d.skip,o:d.todo,y:d.details&&d.details.type,m:d.details&&d.details.duration_ms,e:e&&(c=>({m:String(c.message),s:String(c.stack),a:v(c.actual),x:v(c.expected)}))(e.cause||e)})+"\\n"}}function v(x){return x===undefined?undefined:typeof x=="string"?x:JSON.stringify(x)}`,
)}`;

/** A file as an argument that cannot be read as an option. */
const file = (rel: string) => shq(`./${rel}`);
const dirOf = (rel: string) => path.posix.dirname(rel);
const pkgOf = (rel: string) => (dirOf(rel) === '.' ? '.' : `./${dirOf(rel)}`);

/** The pattern of one picked test or suite, over the full name the runner builds. */
function fullName(kind: TestKind, name: { segs: Seg[]; suite: boolean }): string {
  if (kind === 'go') return name.segs.map((s) => `^${segPattern(s)}$`).join('/');
  // Vitest 5 joins with " > ", everything else with a space; Vitest 1 puts a space first.
  const between = kind === 'node' ? ' ' : '(?: > | )';
  const start = kind === 'node' ? '^' : '^ ?';
  return `${start}${name.segs.map(segPattern).join(between)}${name.suite ? (kind === 'node' ? '( |$)' : '(?: > | |$)') : '$'}`;
}

/** Arguments for `{tests}` of each command, with the picks it covers. */
function* selections(kind: TestKind, picks: readonly Picked[]): Generator<{ args: string[]; picks: Picked[] }> {
  const whole = picks.filter((p) => !p.names);
  const named = picks.filter((p) => p.names);
  const chunks = function* (list: Picked[], argsOf: (p: Picked) => string[]) {
    let at: { args: string[]; picks: Picked[] } = { args: [], picks: [] };
    let size = 0;
    for (const p of list) {
      const args = argsOf(p);
      const n = args.join(' ').length + 1;
      if (at.picks.length && size + n > MAX_LINE) {
        yield at;
        at = { args: [], picks: [] };
        size = 0;
      }
      at.picks.push(p);
      at.args.push(...args.filter((a) => !at.args.includes(a)));
      size += n;
    }
    if (at.picks.length) yield at;
  };
  if (kind === 'pytest') {
    // Node ids name each test exactly, so files and tests go together.
    yield* chunks([...picks], (p) => (p.names ? p.names.map((n) => shq([`./${p.rel}`, ...n.segs.map((s) => s.name)].join('::'))) : [file(p.rel)]));
    return;
  }
  const target = (p: Picked) => (kind === 'go' ? shq(pkgOf(p.rel)) : file(p.rel));
  yield* chunks(whole, (p) => [target(p)]);
  // One pattern over the files of the picks. The same name in another of these files runs too; its
  // result is not asked for and not shown.
  for (const c of chunks(named, (p) => [target(p), ...(p.names ?? []).map((n) => fullName(kind, n))])) {
    const patterns = [...new Set(c.picks.flatMap((p) => (p.names ?? []).map((n) => fullName(kind, n))))].join('|');
    const files = [...new Set(c.picks.map(target))];
    const filter = kind === 'go' ? ['-run', shq(patterns)] : kind === 'node' ? [`--test-name-pattern=${shq(patterns)}`] : ['-t', shq(patterns)];
    yield { args: kind === 'vitest' ? [...files, ...filter] : [...filter, ...files], picks: c.picks };
  }
}

/** The commands for these picks. `base` is a path in the sandbox that no other run uses. */
export function stepsFor(kind: TestKind, picks: readonly Picked[], base: string, configured = ''): Step[] {
  const coarse = new Set<string>();
  const exact = picks.map((p): Picked => {
    const tooMany = (p.names ?? []).reduce((n, x) => n + x.segs.reduce((m, s) => m + s.name.length * 2 + 12, 0), 0) > MAX_LINE / 2;
    const unknown = p.names?.some((n) => n.segs.some((s) => s.opaque || (kind === 'pytest' && /[\n\r]/.test(s.name))));
    if (!p.names || (!tooMany && !unknown)) return p;
    coarse.add(p.rel);
    return { rel: p.rel };
  });
  const template = runnerTemplate(kind, configured);
  const fill = (args: string[]) => template.split('{tests}').join(args.join(' '));
  return [...selections(kind, exact)].map(({ args, picks: covered }, i) => {
    const report = kind === 'go' ? undefined : `${base}-${i}.${kind === 'pytest' ? 'xml' : 'json'}`;
    const flags: Record<TestKind, string[]> = {
      go: ['-json'],
      pytest: [`--junitxml=${report}`, '-o', 'junit_family=xunit1', '--continue-on-collection-errors'],
      vitest: ['--reporter=default', '--reporter=json', `--outputFile=${report}`],
      jest: ['--json', `--outputFile=${report}`, '--runTestsByPath'],
      node: ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${shq(NODE_REPORTER)}`, `--test-reporter-destination=${report}`],
    };
    return {
      command: fill([...flags[kind], ...args]),
      show: fill(args),
      ...(report ? { report } : {}),
      picks: covered,
      coarse: covered.map((p) => p.rel).filter((r) => coarse.has(r)),
    };
  });
}

/** The command that lists a project's tests without running them, and how; undefined: the runner has none. */
export function listStep(kind: TestKind, rels: readonly string[], base: string, configured = ''): Step | undefined {
  if (kind === 'node') return undefined;
  const picks = rels.map((rel) => ({ rel }));
  const [step] = stepsFor(kind, picks, base, configured);
  if (!step) return undefined;
  const template = runnerTemplate(kind, configured);
  const fill = (args: string) => template.split('{tests}').join(args);
  if (kind === 'pytest') {
    const line = fill('--collect-only -q');
    return { command: line, show: line, picks, coarse: [] };
  }
  if (kind === 'go') {
    const line = fill(`-list ${shq('.*')} ./...`);
    return { command: line, show: line, picks, coarse: [] };
  }
  // A pattern no name matches: the files load, every test is reported with its real name, none runs.
  // (vitest list and jest --listTests give "pair %i and %i" or only files.)
  const none = `-t ${shq('(?!)')}`;
  const report = step.report as string;
  const flags = kind === 'vitest' ? `--reporter=json --outputFile=${report}` : `--json --outputFile=${report}`;
  return { command: fill(`${flags} ${none}`), show: fill(none), report, picks, coarse: [] };
}

/** The tests `pytest --collect-only -q` printed. */
export function collected(output: string): { file: string; path: string[] }[] {
  const out: { file: string; path: string[] }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const cut = line.indexOf('[');
    const head = cut < 0 ? line : line.slice(0, cut);
    const [rel, ...names] = head.split('::');
    if (!rel || !names.length || !rel.endsWith('.py') || /\s/.test(names.join(''))) continue;
    if (cut >= 0) names[names.length - 1] += line.slice(cut);
    out.push({ file: rel, path: names });
  }
  return out;
}

/** The tests `go test -list` printed: names, then "ok  package  0.01s" for the package they are of. */
export function listedGo(output: string, module: string, rels: readonly string[]): CaseResult[] {
  const out: CaseResult[] = [];
  let names: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (/^(Test|Example|Fuzz)\w*$/.test(line)) names.push(line);
    const done = /^ok\s+(\S+)/.exec(line);
    if (!done) continue;
    const pkg = done[1] as string;
    const dir = pkg === module ? '.' : module && pkg.startsWith(`${module}/`) ? pkg.slice(module.length + 1) : rels.map(dirOf).find((d) => pkg.endsWith(`/${d}`));
    if (dir) out.push(...names.map((n): CaseResult => ({ file: dir, path: [n], status: 'skipped' })));
    names = [];
  }
  return out;
}
