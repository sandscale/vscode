// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Finds pytest and unittest tests in a Python file by its indentation: test functions, and test
// methods of Test classes and TestCase classes. Nothing is evaluated.

import type { Found } from '../types';

/** The source with strings and comments blanked, every line break kept. */
function code(text: string): string {
  return text.replace(/("""|''')[\s\S]*?(?:(?<!\\)\1|$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));
}

export function discoverPy(text: string): Found[] {
  const roots: Found[] = [];
  /** The blocks the line is in: a test class, or something tests are not looked for in. */
  const open: { indent: number; suite?: Found }[] = [];
  let decorators = '';
  let brackets = 0;
  code(text)
    .split(/\r?\n/)
    .forEach((raw, line) => {
      const l = raw.trim();
      if (brackets > 0 || !l) {
        if (l && decorators) decorators += ` ${l}`;
        brackets = Math.max(0, brackets + depth(l));
        return;
      }
      brackets = Math.max(0, depth(l));
      const indent = raw.replaceAll('\t', '        ').search(/\S/);
      while (open.length && (open.at(-1)?.indent ?? 0) >= indent) open.pop();
      if (l.startsWith('@')) {
        decorators += ` ${l}`;
        return;
      }
      const marks = decorators;
      decorators = '';
      const at = open.at(-1);
      const siblings = at ? at.suite?.children : roots;
      const cls = /^class\s+(\w+)\s*(?:\(([^)]*)\)?)?/.exec(l);
      if (cls) {
        const name = cls[1] as string;
        const suite: Found | undefined = siblings && (/^Test/.test(name) || /TestCase\b/.test(cls[2] ?? '')) ? { kind: 'suite', name, line, children: [] } : undefined;
        if (suite && /\bskip\b/.test(marks)) suite.skip = true;
        if (suite && siblings) add(siblings, suite);
        open.push({ indent, ...(suite ? { suite } : {}) });
        return;
      }
      const def = /^(?:async\s+)?def\s+(\w+)/.exec(l);
      if (!def) {
        // if and try blocks hold tests too; other blocks do not.
        if (/:\s*$/.test(l) && !/^(if|elif|else|try|except|finally|with)\b/.test(l)) open.push({ indent });
        return;
      }
      const name = def[1] as string;
      open.push({ indent });
      if (!siblings || !/^test/.test(name) || /@(\w+\.)*fixture\b/.test(marks)) return;
      const many = /\bparametrize\b/.test(marks);
      add(siblings, { kind: 'test', name, line, children: [], ...(many ? { dynamic: true, params: true } : {}), ...(/\bmark\.skip\b|\bunittest\.skip\b/.test(marks) ? { skip: true } : {}) });
    });
  const drop = (list: Found[]): Found[] => list.filter((f) => f.kind === 'test' || (f.children = drop(f.children)).length > 0);
  return drop(roots);
}

/** A later definition of the same name replaces the earlier one, as in Python. */
function add(list: Found[], f: Found): void {
  const i = list.findIndex((x) => x.name === f.name);
  if (i >= 0) list.splice(i, 1);
  list.push(f);
}

const depth = (l: string) => (l.match(/[([{]/g)?.length ?? 0) - (l.match(/[)\]}]/g)?.length ?? 0);
