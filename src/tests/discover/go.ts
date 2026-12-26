// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Finds the test functions of a Go test file. Subtests (t.Run) are known only from a run.

import type { Found } from '../types';
import { lines } from './js';

export function discoverGo(text: string): Found[] {
  const src = text.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|`[^`]*(?:`|$)|"(?:\\.|[^"\\\n])*"/g, (m) => m.replace(/[^\n]/g, ' '));
  const lineOf = lines(src);
  const out: Found[] = [];
  // As go test does it: Test alone, or followed by anything but a lower case letter.
  for (const m of src.matchAll(/^func[ \t]+((?:Test|Fuzz)(?!\p{Ll})[\p{L}\p{N}_]*)[ \t]*\([ \t]*(?:[\p{L}\p{N}_]+[ \t]+)?\*[ \t]*(?:[\p{L}\p{N}_]+\.)?[TF][ \t]*,?[ \t]*\)|^func[ \t]+(Example(?!\p{Ll})[\p{L}\p{N}_]*)[ \t]*\([ \t]*\)/gmu)) {
    const name = m[1] ?? m[2];
    if (name && !out.some((f) => f.name === name)) out.push({ kind: 'test', name, line: lineOf(m.index), children: [] });
  }
  return out;
}
