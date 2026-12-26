// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Finds describe, it and test calls in a JavaScript or TypeScript file by reading it once: comments,
// strings, templates and regular expressions are skipped, brackets say which test is in which suite.
// Nothing is evaluated. A name that is built at run time is kept by its fixed parts, or marked opaque.

import type { Found, Seg } from '../types';

const SUITES = new Set(['describe', 'suite', 'context', 'fdescribe', 'xdescribe']);
const TESTS = new Set(['it', 'test', 'specify', 'fit', 'xit', 'xtest']);
const MODIFIERS = new Set(['skip', 'only', 'concurrent', 'sequential', 'shuffle', 'todo', 'fails', 'failing', 'each', 'for', 'skipIf', 'runIf', 'describe']);
/** After these a slash starts a regular expression, not a division. */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'await', 'yield', 'instanceof']);
const IDENT = /[\p{ID_Continue}$]/u;
/** A file larger than this is not one a person reads as a list of tests. */
const MAX = 2 * 1024 * 1024;

/** Characters looked at so far for one file: a file made to be read again and again is given up on. */
let steps = 0;
function step(n = 1): void {
  steps += n;
  if (steps > 40_000_000) throw new Error('too much to read');
}

/** The end (exclusive) of a string that starts at `i`; undefined when its line ends first. */
function stringEnd(s: string, i: number): number | undefined {
  const q = s[i];
  for (let j = i + 1; j < s.length; j++) {
    step();
    const c = s[j];
    if (c === '\\') j++;
    else if (c === q) return j + 1;
    else if (c === '\n') return undefined;
  }
  return undefined;
}

/** The end (exclusive) of a template that starts at `i`, and the parts of its text. */
function templateEnd(s: string, i: number): { end: number; parts: string[] } {
  const parts: string[] = [];
  let from = i + 1;
  let j = i + 1;
  while (j < s.length) {
    step();
    const c = s[j];
    if (c === '\\') j += 2;
    else if (c === '`') {
      parts.push(s.slice(from, j));
      return { end: j + 1, parts };
    } else if (c === '$' && s[j + 1] === '{') {
      parts.push(s.slice(from, j));
      j = groupEnd(s, j + 1);
      from = j;
    } else j++;
  }
  parts.push(s.slice(from));
  return { end: s.length, parts };
}

function regexEnd(s: string, i: number): number | undefined {
  let set = false;
  for (let j = i + 1; j < s.length && s[j] !== '\n'; j++) {
    step();
    const c = s[j];
    if (c === '\\') j++;
    else if (c === '[') set = true;
    else if (c === ']') set = false;
    else if (c === '/' && !set) {
      j++;
      while (j < s.length && /[a-z]/.test(s[j] as string)) j++;
      return j;
    }
  }
  return undefined;
}

/** Whether a slash after what precedes `i` starts a regular expression. */
function regexHere(s: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(s[j] as string)) j--;
  if (j < 0) return true;
  const c = s[j] as string;
  if (!IDENT.test(c)) return !/[)\]}'"`]/.test(c);
  let k = j;
  while (k >= 0 && IDENT.test(s[k] as string)) k--;
  return BEFORE_REGEX.has(s.slice(k + 1, j + 1));
}

/** Past a comment, string, template or regular expression at `i`; `i` itself when none is there. */
function past(s: string, i: number): number {
  const c = s[i];
  if (c === '/' && s[i + 1] === '/') {
    const e = s.indexOf('\n', i);
    return e < 0 ? s.length : e;
  }
  if (c === '/' && s[i + 1] === '*') {
    const e = s.indexOf('*/', i + 2);
    step((e < 0 ? s.length : e) - i);
    return e < 0 ? s.length : e + 2;
  }
  if (c === '"' || c === "'") return stringEnd(s, i) ?? i + 1;
  if (c === '`') return templateEnd(s, i).end;
  if (c === '/' && regexHere(s, i)) return regexEnd(s, i) ?? i + 1;
  return i;
}

/** The end (exclusive) of the bracket group that opens at `i`. */
function groupEnd(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < s.length; ) {
    step();
    const n = past(s, j);
    if (n > j) {
      j = n;
      continue;
    }
    const c = s[j] as string;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return j + 1;
    j++;
  }
  return s.length;
}

/** White space and comments. */
function blank(s: string, i: number): number {
  for (;;) {
    while (i < s.length && /\s/.test(s[i] as string)) i++;
    if (s[i] !== '/' || (s[i + 1] !== '/' && s[i + 1] !== '*')) return i;
    i = past(s, i);
  }
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' };
/** The value of a string's or template's text. */
function cooked(text: string): string {
  return text.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (_m, a?: string, b?: string, c?: string, d?: string) => {
    const hex = a ?? b ?? c;
    if (hex) {
      const n = Number.parseInt(hex, 16);
      return n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
    return ESCAPES[d ?? ''] ?? d ?? '';
  });
}

/** The fixed text around what `each` puts in a title: %s and the like, $name and $name.path. */
function eachParts(text: string): string[] {
  const out = [''];
  text.split(/(%[sdifjop#$%]|\$[\w$]+(?:\.[\w$]+)*|\$#)/).forEach((p, i) => {
    if (i % 2 === 0 || p === '%%') out[out.length - 1] += p === '%%' ? '%' : p;
    else out.push('');
  });
  return out;
}

const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}...` : s);

/** The name given as the first argument at `i`. */
function nameAt(s: string, i: number, each: boolean): Seg {
  const c = s[i];
  if (c === '"' || c === "'" || c === '`') {
    let end: number;
    let parts: string[];
    if (c === '`') ({ end, parts } = templateEnd(s, i));
    else {
      end = stringEnd(s, i) ?? i + 1;
      parts = [s.slice(i + 1, end - 1)];
    }
    const texts = parts.map(cooked);
    const next = s[blank(s, end)];
    const whole = next === ',' || next === ')' || next === undefined;
    const name = clip((texts.join('${...}') + (whole ? '' : '...')).replaceAll('\0', ''));
    if (texts.some((t) => t.includes('\0'))) return { name, opaque: true };
    const fixed = each ? texts.flatMap(eachParts) : texts;
    if (!whole) fixed.push('');
    return fixed.length === 1 && name === fixed[0] ? { name } : { name, parts: fixed };
  }
  let j = i;
  while (j < s.length && s[j] !== ',' && s[j] !== ')' && s[j] !== '\n') {
    const n = past(s, j);
    j = n > j ? n : '([{'.includes(s[j] as string) ? groupEnd(s, j) : j + 1;
  }
  return { name: `(${clip(s.slice(i, j).trim())})`, opaque: true };
}

interface Call extends Seg {
  kind: 'suite' | 'test';
  each: boolean;
  skip: boolean;
  only: boolean;
  /** After its opening bracket. */
  body: number;
}

/** A describe, it or test call whose first word ends at `i`. */
function callAt(s: string, word: string, i: number): Call | undefined {
  let kind: Call['kind'] = SUITES.has(word) ? 'suite' : 'test';
  let each = false;
  let skip = word.startsWith('x');
  let only = word === 'fit' || word === 'fdescribe';
  let j = blank(s, i);
  while (s[j] === '.') {
    j = blank(s, j + 1);
    let k = j;
    while (k < s.length && IDENT.test(s[k] as string)) k++;
    const m = s.slice(j, k);
    if (!MODIFIERS.has(m)) return undefined;
    if (m === 'describe') kind = 'suite';
    if (m === 'skip' || m === 'todo') skip = true;
    if (m === 'only') only = true;
    j = blank(s, k);
    if (m === 'each' || m === 'for') {
      each = true;
      if (s[j] === '<') j = blank(s, s.indexOf('>', j) + 1 || s.length);
      if (s[j] === '`') j = blank(s, templateEnd(s, j).end);
      else if (s[j] === '(') j = blank(s, groupEnd(s, j));
      else return undefined;
    } else if (m === 'skipIf' || m === 'runIf') {
      if (s[j] !== '(') return undefined;
      j = blank(s, groupEnd(s, j));
    }
  }
  if (s[j] !== '(') return undefined;
  const first = blank(s, j + 1);
  if (s[first] === ')' || s[first] === undefined) return undefined;
  return { ...nameAt(s, first, each), kind, each, skip, only, body: j + 1 };
}

export function discoverJs(text: string): Found[] {
  if (text.length > MAX) return [];
  steps = 0;
  try {
    return read(text);
  } catch {
    return []; // nested too deep or made to be slow: the file is still there to run as a whole
  }
}

function read(text: string): Found[] {
  const roots: Found[] = [];
  const lineOf = lines(text);
  /** One entry per open bracket; a suite's holds the suite. */
  const open: (Found | undefined)[] = [];
  let i = 0;
  while (i < text.length) {
    step();
    const n = past(text, i);
    if (n > i) {
      i = n;
      continue;
    }
    const c = text[i] as string;
    if (IDENT.test(c)) {
      const from = i;
      while (i < text.length && IDENT.test(text[i] as string)) i++;
      const word = text.slice(from, i);
      if (!SUITES.has(word) && !TESTS.has(word)) continue;
      const before = text.slice(Math.max(0, from - 40), from).trimEnd();
      if (/(^|[^.])\.$|[#@]$|(^|[^\w$])(function|class|const|let|var|import|new)$/.test(before)) continue;
      const call = callAt(text, word, i);
      if (!call) continue;
      const { body, each, skip, only, ...seg } = call;
      const found: Found = { ...seg, line: lineOf(from), children: [], ...(each || seg.parts || seg.opaque ? { dynamic: true } : {}), ...(skip ? { skip } : {}), ...(only ? { only } : {}) };
      let up = open.length - 1;
      while (up >= 0 && !open[up]) up--;
      const parent = open[up];
      const siblings = parent ? parent.children : roots;
      // A test in a test is not one of its own; the same name twice cannot be told apart.
      const twin = siblings.find((f) => f.name === found.name && f.kind === found.kind);
      const kept = twin ?? found;
      if (!twin && parent?.kind !== 'test') siblings.push(found);
      open.push(kept);
      i = body;
      continue;
    }
    if ('([{'.includes(c)) open.push(undefined);
    else if (')]}'.includes(c)) open.pop();
    i++;
  }
  return roots;
}

/** Line numbers (from 0) of growing offsets. */
export function lines(text: string): (offset: number) => number {
  let at = 0;
  let line = 0;
  return (offset) => {
    if (offset < at) [at, line] = [0, 0];
    for (; at < offset; at++) if (text.charCodeAt(at) === 10) line++;
    return line;
  };
}
