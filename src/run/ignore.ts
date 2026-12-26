// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// .gitignore rules for a folder that is not a git repository, .sandscaleignore files (the same
// syntax) and the sandscale.sync.exclude setting. These rules can only leave files out: the key and
// environment file list of project.ts is decided apart from them, and no "!" pattern reaches it.
// Follows gitignore(5): later rules win over earlier ones, a deeper file over a shallower one, and
// nothing inside an ignored directory is looked at again.

/** One character test of a segment: a literal, any character, or a class. "*" is null. */
type Token = ((c: string) => boolean) | null;

interface Rule {
  negate: boolean;
  dirOnly: boolean;
  /** Path segments to match; '**' is any number of directories. */
  segs: ('**' | Token[])[];
}

const MAX_PATTERN = 1024;
const MAX_RULES = 10_000;

const CLASSES: Record<string, RegExp> = {
  alnum: /[A-Za-z0-9]/,
  alpha: /[A-Za-z]/,
  blank: /[ \t]/,
  digit: /[0-9]/,
  lower: /[a-z]/,
  upper: /[A-Z]/,
  space: /\s/,
  xdigit: /[A-Fa-f0-9]/,
  punct: /[!-/:-@[-`{-~]/,
};

/** One path segment of a pattern as character tests; undefined when it is not a pattern. */
function segment(p: string): Token[] | undefined {
  const chars = [...p];
  const out: Token[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i] as string;
    if (c === '\\') {
      const lit = chars[++i];
      if (lit === undefined) return undefined;
      out.push((x) => x === lit);
    } else if (c === '*') {
      if (out.at(-1) !== null) out.push(null);
    } else if (c === '?') out.push(() => true);
    else if (c === '[') {
      let j = i + 1;
      const neg = chars[j] === '!' || chars[j] === '^';
      if (neg) j++;
      const tests: ((x: string) => boolean)[] = [];
      for (let first = true; j < chars.length && (first || chars[j] !== ']'); j++, first = false) {
        const named = chars[j] === '[' ? /^\[:([a-z]+):\]/.exec(chars.slice(j, j + 12).join('')) : null;
        if (named) {
          const cls = CLASSES[named[1] as string];
          if (!cls) return undefined;
          tests.push((x) => cls.test(x));
          j += named[0].length - 1;
          continue;
        }
        if (chars[j] === '\\') j++;
        const from = chars[j];
        if (from === undefined) return undefined;
        if (chars[j + 1] === '-' && chars[j + 2] !== undefined && chars[j + 2] !== ']') {
          j += 2;
          if (chars[j] === '\\') j++;
          const to = chars[j];
          if (to === undefined) return undefined;
          tests.push((x) => x >= from && x <= to);
        } else tests.push((x) => x === from);
      }
      if (j >= chars.length) return undefined;
      out.push((x) => tests.some((t) => t(x)) !== neg);
      i = j;
    } else out.push((x) => x === c);
  }
  return out;
}

/** Matches a list against a pattern with stars, going back only to the last star (never exponential). */
function glob<P, T>(pat: readonly P[], items: readonly T[], isStar: (p: P) => boolean, one: (p: P, t: T) => boolean): boolean {
  let p = 0;
  let i = 0;
  let star = -1;
  let mark = 0;
  while (i < items.length) {
    if (p < pat.length && isStar(pat[p] as P)) {
      star = p++;
      mark = i;
    } else if (p < pat.length && one(pat[p] as P, items[i] as T)) {
      p++;
      i++;
    } else if (star >= 0) {
      p = star + 1;
      i = ++mark;
    } else return false;
  }
  while (p < pat.length && isStar(pat[p] as P)) p++;
  return p === pat.length;
}

function matches(rule: Rule, segs: readonly string[]): boolean {
  // "dir/**" is what is inside dir, not dir itself.
  if (rule.segs.at(-1) === '**' && rule.segs.length > 1 && !rule.segs.slice(0, -1).every((s) => s === '**')) {
    if (segs.length < 2) return false;
    for (let n = 1; n < segs.length; n++) if (seg(rule.segs.slice(0, -1), segs.slice(0, n))) return true;
    return false;
  }
  return seg(rule.segs, segs);
}

function seg(pat: Rule['segs'], segs: readonly string[]): boolean {
  return glob(
    pat,
    segs,
    (p) => p === '**',
    (p, s) => glob(p as Token[], [...s], (t) => t === null, (t, c) => (t as (c: string) => boolean)(c)),
  );
}

/** One line of an ignore file as a rule, or undefined for a blank, a comment or a pattern that is not one. */
export function parseRule(line: string): Rule | undefined {
  let p = line.replace(/\r$/, '');
  if (p === '' || p.startsWith('#') || p.length > MAX_PATTERN) return undefined;
  // Trailing spaces are dropped unless escaped.
  while (p.endsWith(' ') && !/(^|[^\\])(\\\\)*\\ $/.test(p)) p = p.slice(0, -1);
  let negate = false;
  if (p.startsWith('!')) {
    negate = true;
    p = p.slice(1);
  }
  let dirOnly = false;
  if (p.endsWith('/')) {
    dirOnly = true;
    p = p.slice(0, -1);
  }
  if (p === '') return undefined;
  const anchored = p.includes('/');
  if (p.startsWith('/')) p = p.slice(1);
  const segs: Rule['segs'] = anchored ? [] : ['**'];
  for (const s of p.split('/')) {
    if (s === '**' && anchored) {
      segs.push('**');
      continue;
    }
    const tokens = segment(s);
    if (!tokens) return undefined;
    segs.push(tokens);
  }
  return { negate, dirOnly, segs };
}

/** The rules of every ignore file added, asked for one path at a time. */
export class IgnoreRules {
  private readonly byDir = new Map<string, Rule[]>();
  private readonly decided = new Map<string, boolean>();
  private count = 0;

  /** Adds an ignore file's text; `dir` is its directory ("" for the folder itself). */
  add(dir: string, text: string): void {
    const rules: Rule[] = this.byDir.get(dir) ?? [];
    for (const line of text.replace(/^\uFEFF/, '').split('\n')) {
      const r = this.count < MAX_RULES ? parseRule(line) : undefined;
      if (!r) continue;
      rules.push(r);
      this.count++;
    }
    if (rules.length) this.byDir.set(dir, rules);
    this.decided.clear();
  }

  get empty(): boolean {
    return this.count === 0;
  }

  /** Whether the path itself is ignored, its parent directories left aside. */
  private own(rel: string, isDir: boolean): boolean {
    const segs = rel.split('/');
    for (let depth = segs.length - 1; depth >= 0; depth--) {
      const dir = segs.slice(0, depth).join('/');
      const rules = this.byDir.get(dir);
      if (!rules) continue;
      const sub = segs.slice(depth);
      for (let i = rules.length - 1; i >= 0; i--) {
        const r = rules[i] as Rule;
        if (r.dirOnly && !isDir) continue;
        if (matches(r, sub)) return !r.negate;
      }
    }
    return false;
  }

  /** Whether a path (or a directory it is in) is ignored. */
  ignores(rel: string, isDir = false): boolean {
    const slash = rel.lastIndexOf('/');
    if (slash > 0) {
      const parent = rel.slice(0, slash);
      let up = this.decided.get(parent);
      if (up === undefined) {
        up = this.ignores(parent, true);
        this.decided.set(parent, up);
      }
      if (up) return true;
    }
    return this.own(rel, isDir);
  }
}

/** Expands {a,b} of a glob, so a VS Code glob works as an ignore pattern; at most 256 patterns come out of one. */
export function expandBraces(glob: string): string[] {
  if (glob.length > MAX_PATTERN) return [glob];
  let list = [glob];
  for (;;) {
    let more = false;
    const next: string[] = [];
    for (const g of list) {
      const m = /\{([^{}]*)\}/.exec(g);
      if (!m) next.push(g);
      else {
        more = true;
        for (const alt of (m[1] as string).split(',')) if (next.length < 256) next.push(g.slice(0, m.index) + alt + g.slice(m.index + m[0].length));
      }
      if (next.length >= 256) break;
    }
    list = next;
    if (!more) return list;
  }
}
