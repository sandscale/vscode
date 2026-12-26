// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The edit that puts project defaults into a devcontainer.json: only `customizations.sandscale`
// changes, and comments, order and indentation stay as the person wrote them. Text in, text out;
// showing it and writing it is in ui.ts.

import { applyEdits, createScanner, findNodeAtLocation, parseTree, SyntaxKind, type Edit, type Node } from 'jsonc-parser';
import type { ProjectDefaults } from './read';
import { own, parseJsonc, validate } from './read';

const BLOCK = ['customizations', 'sandscale'];
type Json = string | number | number[] | { [k: string]: Json };

/** The defaults as the file spells them, one path for each value so its neighbours stay as they are. */
function entries(v: ProjectDefaults): [string[], Json][] {
  const out: [string[], Json][] = [];
  if (v.template) out.push([['template'], v.template]);
  for (const k of ['vcpus', 'memoryMb', 'diskGb'] as const) if (v.size?.[k]) out.push([['size', k], v.size[k]]);
  if (v.network) out.push([['network'], v.network]);
  if (v.ports?.length) out.push([['ports'], v.ports]);
  if (v.idleMinutes) out.push([['idleMinutes'], v.idleMinutes]);
  for (const [k, value] of Object.entries(v.env ?? {})) out.push([['env', k], value]);
  for (const r of v.vault ?? []) out.push([['vault', r.name], `${r.path}#${r.field}`]);
  return out;
}

/** Which of the values the project does not say yet, or says differently. */
export function changes(now: ProjectDefaults, wanted: ProjectDefaults): string[] {
  const have = new Map(entries(now).map(([p, v]) => [p.join('.'), JSON.stringify(v)]));
  return entries(wanted).filter(([p, v]) => have.get(p.join('.')) !== JSON.stringify(v)).map(([p]) => p.join('.'));
}

interface Format {
  unit: string;
  eol: string;
}

function formatOf(text: string): Format {
  const unit = /^([ \t]+)["/{[]/m.exec(text)?.[1] ?? '  ';
  return { unit: unit.startsWith('\t') ? '\t' : unit.slice(0, 8), eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

function print(v: Json, indent: string, f: Format): string {
  if (Array.isArray(v)) return `[${v.map((x) => JSON.stringify(x)).join(', ')}]`;
  if (typeof v !== 'object') return JSON.stringify(v);
  const inner = indent + f.unit;
  return `{${f.eol}${Object.entries(v).map(([k, x]) => `${inner}${JSON.stringify(k)}: ${print(x, inner, f)}`).join(`,${f.eol}`)}${f.eol}${indent}}`;
}

/** Adds a property at the end of an object, after the comments that belong to the one before it. */
function append(text: string, object: Node, key: string, value: Json, f: Format): string {
  const lineStart = text.lastIndexOf('\n', object.offset) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart))?.[0] ?? '';
  const inner = indent + f.unit;
  const close = object.offset + object.length - 1;
  const last = object.children?.at(-1);
  const from = last ? last.offset + last.length : object.offset + 1;
  // What stands between the last property and the closing brace: a comma, comments, white space.
  const s = createScanner(text.slice(from, close));
  let comma = false;
  let end = from;
  for (let t = s.scan(); t !== SyntaxKind.EOF; t = s.scan()) {
    if (t === SyntaxKind.CommaToken) comma = true;
    if (t !== SyntaxKind.Trivia && t !== SyntaxKind.LineBreakTrivia) end = from + s.getTokenOffset() + s.getTokenLength();
  }
  const edits: Edit[] = [];
  if (last && !comma) edits.push({ offset: from, length: 0, content: ',' });
  const property = `${f.eol}${inner}${JSON.stringify(key)}: ${print(value, inner, f)}${comma ? ',' : ''}`;
  const rest = text.slice(end, close);
  // `{}` and `{ "a": 1 }` get their closing brace on a line of its own.
  edits.push(rest.includes('\n') ? { offset: end, length: 0, content: property } : { offset: end, length: rest.length, content: `${property}${f.eol}${indent}` });
  // Two edits at one place would swap: the comma goes with the property then.
  if (edits.length === 2 && end === from) return applyEdits(text, [{ ...(edits[1] as Edit), content: `,${edits[1]?.content}` }]);
  return applyEdits(text, edits);
}

function set(text: string, at: string[], value: Json, f: Format): string {
  const root = parseTree(text, [], { allowTrailingComma: true });
  if (root?.type !== 'object') throw new Error('devcontainer.json is not valid JSON. Correct it first.');
  let parent = root;
  for (let i = 0; i < at.length; i++) {
    const next = findNodeAtLocation(root, at.slice(0, i + 1));
    if (!next) {
      const missing = at.slice(i + 1).reduceRight<Json>((v, k) => ({ [k]: v }), value);
      return append(text, parent, at[i] as string, missing, f);
    }
    if (i === at.length - 1) return applyEdits(text, [{ offset: next.offset, length: next.length, content: print(value, '', f) }]);
    if (next.type !== 'object') throw new Error(`"${at.slice(0, i + 1).join('.')}" in devcontainer.json is not an object. Correct it first.`);
    parent = next;
  }
  return text;
}

/** Everything of the file but our block, to see that nothing else changed. */
function rest(json: unknown): string {
  const custom = own(json, 'customizations');
  const others = custom && typeof custom === 'object' ? Object.entries(custom).filter(([k]) => k !== 'sandscale') : [];
  return JSON.stringify([Object.entries(json as object).filter(([k]) => k !== 'customizations'), others]);
}

/** The file's text with the values set. Unknown keys of the block, and all else, are kept. */
export function propose(text: string, values: ProjectDefaults): string {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const before = text.slice(bom.length);
  const parsed = parseJsonc(before);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('devcontainer.json is not valid JSON. Correct it first.');
  const f = formatOf(before);
  const missing = new Set(changes(validate(own(own(parsed, 'customizations'), 'sandscale')).values, values));
  let after = before;
  for (const [at, value] of entries(values)) if (missing.has(at.join('.'))) after = set(after, [...BLOCK, ...at], value, f);
  // Read back: a file that repeats a key, say, would not mean what the diff seems to say.
  const again = parseJsonc(after);
  if (again === undefined || rest(again) !== rest(parsed) || changes(validate(own(own(again, 'customizations'), 'sandscale')).values, values).length) {
    throw new Error('devcontainer.json has a form that cannot be edited safely here. Copy the settings into it by hand.');
  }
  return bom + after;
}

/** The property to paste into a devcontainer.json by hand. */
export function snippet(values: ProjectDefaults): string {
  const f = { unit: '  ', eol: '\n' };
  const block: { [k: string]: Json } = {};
  for (const [[key, sub], v] of entries(values)) {
    if (sub === undefined) block[key as string] = v;
    else block[key as string] = { ...((block[key as string] as { [k: string]: Json } | undefined) ?? {}), [sub]: v };
  }
  return `"customizations": ${print({ sandscale: block }, '', f)}`;
}

/** Where the block starts in the text. */
export function blockOffset(text: string): number | undefined {
  const root = parseTree(text.replace(/^\uFEFF/, ' '), [], { allowTrailingComma: true });
  return root && findNodeAtLocation(root, BLOCK)?.parent?.offset;
}
