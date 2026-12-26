// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

/** One part of a test's name: a suite, a class or the test itself. */
export interface Seg {
  name: string;
  /** The name is built at run time: its fixed parts, with anything between them. */
  parts?: string[];
  /** pytest: the name alone, or with a parameter set in brackets after it. */
  params?: boolean;
  /** The name cannot be known from the source: such a test runs with its file. */
  opaque?: boolean;
}

/** A suite or test found in a file without running anything. */
export interface Found extends Seg {
  kind: 'suite' | 'test';
  /** Line in the file, from 0. */
  line: number;
  /** One declaration, several tests (each, parametrize): the run says which. */
  dynamic?: boolean;
  skip?: boolean;
  only?: boolean;
  children: Found[];
}

/** What a person picked of one file: all of it, or tests and suites by name. */
export interface Picked {
  /** The file, relative to its folder, forward slashes. */
  rel: string;
  /** Undefined: the whole file. */
  names?: { segs: Seg[]; suite: boolean }[];
}

export type Status = 'passed' | 'failed' | 'errored' | 'skipped';

/** A file of the folder and a line in it, from 1. */
export interface At {
  file: string;
  line: number;
}

export interface CaseResult {
  /** The file as the report names it, relative to the folder; go names the package's directory. */
  file: string;
  /** Suites and the test's name, outermost first. */
  path: string[];
  status: Status;
  ms?: number;
  message?: string;
  expected?: string;
  actual?: string;
  at?: At;
}

export interface FileResult {
  ms?: number;
  error?: string;
  at?: At;
  /** It ended before all its tests ran: what it said last. */
  cut?: string;
}

export interface Report {
  cases: CaseResult[];
  /** By file (go: directory): how long it took, and why it did not run at all. */
  files: Map<string, FileResult>;
}

const SPECIAL = /[\\^$.*+?()[\]{}|]/g;
export const escapeRegex = (s: string): string => s.replace(SPECIAL, '\\$&');

/** The regular expression source of a name, for a runner's filter. */
export function segPattern(s: Seg): string {
  if (s.params) return `${escapeRegex(s.name)}(?:\\[[\\s\\S]*\\])?`;
  return (s.parts ?? [s.name]).map(escapeRegex).join('[\\s\\S]*?');
}

/** Whether a name a runner reported is this part. Never by regular expression: the names are the repository's. */
export function segMatches(s: Seg, name: string): boolean {
  if (s.opaque) return false;
  if (s.name === name) return true;
  if (s.params) return name.startsWith(`${s.name}[`);
  const parts = s.parts;
  if (!parts) return false;
  const first = parts[0] ?? '';
  const last = parts.at(-1) ?? '';
  if (parts.length < 2 || !name.startsWith(first) || !name.endsWith(last) || name.length < first.length + last.length) return false;
  let at = first.length;
  for (const p of parts.slice(1, -1)) {
    const i = name.indexOf(p, at);
    if (i < 0) return false;
    at = i + p.length;
  }
  return at <= name.length - last.length;
}
