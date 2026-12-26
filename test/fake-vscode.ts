// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The parts of the `vscode` module the tested code touches, for unit tests under node --test.

/* eslint-disable @typescript-eslint/no-explicit-any */

export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) };
  };
  fire(e: T): void {
    for (const l of this.listeners) l(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

export class ThemeIcon {
  constructor(
    readonly id: string,
    readonly color?: ThemeColor,
  ) {}
}

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class TreeItem {
  description?: string;
  tooltip?: string;
  iconPath?: unknown;
  contextValue?: string;
  id?: string;
  command?: unknown;
  constructor(
    readonly label: string,
    readonly collapsibleState: TreeItemCollapsibleState,
  ) {}
}

export class Uri {
  constructor(
    readonly scheme: string,
    readonly path: string,
    readonly query: string,
  ) {}
  static from(c: { scheme: string; path: string; query?: string }): Uri {
    return new Uri(c.scheme, c.path, c.query ?? '');
  }
  static file(path: string): Uri {
    return new Uri('file', path, '');
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(base.scheme, [base.path.replace(/\/$/, ''), ...parts].join('/'), base.query);
  }
  get fsPath(): string {
    return this.path;
  }
  static parse(s: string): Uri {
    const u = new URL(s);
    return new Uri(u.protocol.replace(/:$/, ''), u.pathname, u.search.replace(/^\?/, ''));
  }
  toString(): string {
    return `${this.scheme}:${this.path}${this.query ? `?${this.query}` : ''}`;
  }
}

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(a: number | Position, b: number | Position, c = 0, d = 0) {
    this.start = typeof a === 'number' ? new Position(a, b as number) : a;
    this.end = typeof b === 'number' ? new Position(c, d) : b;
  }
}

export class Location {
  constructor(
    readonly uri: Uri,
    readonly range: Position,
  ) {}
}

export class TestMessage {
  location?: Location;
  expectedOutput?: string;
  actualOutput?: string;
  constructor(readonly message: string) {}
  static diff(message: string, expected: string, actual: string): TestMessage {
    return Object.assign(new TestMessage(message), { expectedOutput: expected, actualOutput: actual });
  }
}

export enum TestRunProfileKind {
  Run = 1,
  Debug = 2,
  Coverage = 3,
}
export class TestRunRequest {
  constructor(
    readonly include?: TestItem[],
    readonly exclude?: TestItem[],
    readonly profile?: unknown,
  ) {}
}
export class CancellationTokenSource {
  private readonly emitter = new EventEmitter<void>();
  readonly token = { isCancellationRequested: false, onCancellationRequested: this.emitter.event };
  cancel(): void {
    this.token.isCancellationRequested = true;
    this.emitter.fire();
  }
}

export class TestItems {
  private readonly map = new Map<string, TestItem>();
  constructor(private readonly owner?: TestItem) {}
  get size(): number {
    return this.map.size;
  }
  get(id: string): TestItem | undefined {
    return this.map.get(id);
  }
  add(i: TestItem): void {
    i.parent = this.owner;
    this.map.set(i.id, i);
  }
  delete(id: string): void {
    const i = this.map.get(id);
    if (i) i.parent = undefined;
    this.map.delete(id);
  }
  forEach(fn: (i: TestItem) => void): void {
    for (const i of [...this.map.values()]) fn(i);
  }
}
export class TestItem {
  parent?: TestItem;
  description?: string;
  canResolveChildren = false;
  range?: Range;
  readonly children = new TestItems(this);
  constructor(
    readonly id: string,
    public label: string,
    readonly uri?: Uri,
  ) {}
}
/** One run as the explorer would show it: the last mark of each item and all output. */
export class TestRun {
  output = '';
  ended = false;
  readonly started_: string[] = [];
  readonly marks = new Map<string, { state: string; ms?: number; messages: TestMessage[] }>();
  private set(state: string, i: TestItem, m?: TestMessage | TestMessage[], ms?: number): void {
    if (this.ended) throw new Error(`${state} after the end of the run`);
    this.marks.set(i.id, { state, messages: m ? (Array.isArray(m) ? m : [m]) : [], ...(ms !== undefined ? { ms } : {}) });
  }
  enqueued(i: TestItem): void {
    this.set('enqueued', i);
  }
  started(i: TestItem): void {
    this.set('started', i);
  }
  skipped(i: TestItem): void {
    this.set('skipped', i);
  }
  passed(i: TestItem, ms?: number): void {
    this.set('passed', i, undefined, ms);
  }
  failed(i: TestItem, m: TestMessage | TestMessage[], ms?: number): void {
    this.set('failed', i, m, ms);
  }
  errored(i: TestItem, m: TestMessage | TestMessage[], ms?: number): void {
    this.set('errored', i, m, ms);
  }
  appendOutput(s: string): void {
    this.output += s;
  }
  end(): void {
    this.ended = true;
  }
}
export const tests = {
  createTestController(id: string, label: string) {
    const profiles: { label: string; run: (r: TestRunRequest, t: unknown) => unknown; isDefault: boolean }[] = [];
    const runs: TestRun[] = [];
    return {
      id,
      label,
      items: new TestItems(),
      profiles,
      runs,
      createTestItem: (i: string, l: string, uri?: Uri) => new TestItem(i, l, uri),
      createRunProfile: (l: string, _k: number, run: (r: TestRunRequest, t: unknown) => unknown, isDefault = false) => {
        profiles.push({ label: l, run, isDefault });
        return { dispose() {} };
      },
      createTestRun: () => {
        const r = new TestRun();
        runs.push(r);
        return r;
      },
      dispose() {},
    };
  },
};

/** Messages shown to the person: a test that nothing pops up reads this. */
export const shown: string[] = [];

export const window = {
  state: { focused: true },
  showInformationMessage: async (...m: unknown[]) => void shown.push(String(m[0])),
  showWarningMessage: async (...m: unknown[]) => void shown.push(String(m[0])),
  showErrorMessage: async (...m: unknown[]) => void shown.push(String(m[0])),
};

export const workspace = {} as any;
export const commands = {} as any;
export const env = {} as any;

export const tasks = {} as any;
export const debug = {} as any;
export const extensions = {} as any;

export class ShellExecution {
  commandLine?: string;
  command?: unknown;
  args?: unknown[];
  options?: any;
  constructor(line: unknown, b?: any, c?: any) {
    if (Array.isArray(b)) [this.command, this.args, this.options] = [line, b, c];
    else [this.commandLine, this.options] = [line as string, b];
  }
}
export class ProcessExecution {
  constructor(
    readonly process: string,
    readonly args: string[] = [],
  ) {}
}
export class CustomExecution {
  constructor(readonly callback: (def?: unknown) => Promise<unknown>) {}
}
export class Task {
  detail?: string;
  group?: unknown;
  constructor(
    public definition: any,
    readonly scope: any,
    public name: string,
    public source: string,
    public execution?: unknown,
    public problemMatchers: string[] = [],
  ) {}
}
export class DebugAdapterInlineImplementation {
  constructor(readonly implementation: unknown) {}
}

export enum FileType {
  Unknown = 0,
  File = 1,
  Directory = 2,
  SymbolicLink = 64,
}
export enum FileChangeType {
  Changed = 1,
  Created = 2,
  Deleted = 3,
}
export class Disposable {
  constructor(private readonly fn: () => void) {}
  dispose(): void {
    this.fn();
  }
}
export class FileSystemError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'FileSystemError';
  }
  static FileNotFound(m?: unknown): FileSystemError {
    return new FileSystemError(String((m as { path?: string })?.path ?? m ?? 'not found'), 'FileNotFound');
  }
  static FileExists(m?: unknown): FileSystemError {
    return new FileSystemError(String((m as { path?: string })?.path ?? m ?? 'exists'), 'FileExists');
  }
  static NoPermissions(m?: unknown): FileSystemError {
    return new FileSystemError(String(m ?? 'no permissions'), 'NoPermissions');
  }
  static Unavailable(m?: unknown): FileSystemError {
    return new FileSystemError(String(m ?? 'unavailable'), 'Unavailable');
  }
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}
export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}
export const QuickInputButtons = { Back: {} };
