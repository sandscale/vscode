// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Terminals in the editor over Sandscale's interactive sessions API (a shell on a PTY that the
// sandbox keeps between calls): input is sent as it is typed, output read by long polling. The
// server decides whether the person may open one (exec permission, policy, host rules).

import * as vscode from 'vscode';
import type { Sandscale } from '@sandscale/sdk';
import { errorLine } from './model';

/** Keeps writes in order and sends what queued up while one was in flight in one call. */
export class InputQueue {
  private pending = '';
  private sending = false;

  constructor(private readonly send: (data: string) => Promise<unknown>, private readonly onError: (e: unknown) => void) {}

  push(data: string): void {
    this.pending += data;
    void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.sending || this.pending === '') return;
    this.sending = true;
    const data = this.pending;
    this.pending = '';
    try {
      await this.send(data);
    } catch (e) {
      this.onError(e);
    } finally {
      this.sending = false;
      if (this.pending !== '') void this.flush();
    }
  }
}

/** Normalizes output for the terminal: a bare LF moves to the start of the line too. */
export function toTerminal(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

export class SessionTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  private sessionId?: string;
  private closed = false;
  private readonly abort = new AbortController();
  private input?: InputQueue;

  constructor(
    private readonly client: Sandscale,
    private readonly boxId: string,
    private readonly region: string | undefined,
  ) {}

  open(dims: vscode.TerminalDimensions | undefined): void {
    void this.start(dims);
  }

  private async start(dims: vscode.TerminalDimensions | undefined): Promise<void> {
    try {
      const info = await this.client.sandboxes.startSession(this.boxId, {
        pty: true,
        ...(dims ? { rows: dims.rows, cols: dims.columns } : {}),
        ...(this.region ? { region: this.region } : {}),
      });
      this.sessionId = info.sessionId;
      this.input = new InputQueue(
        (data) => this.client.sandboxes.sendSessionInput(this.boxId, info.sessionId, data, { ...(this.region ? { region: this.region } : {}) }),
        (e) => this.writeEmitter.fire(`\r\n[Sandscale: ${errorLine(e)}]\r\n`),
      );
      await this.pump(info.sessionId);
    } catch (e) {
      if (!this.closed) {
        this.writeEmitter.fire(`[Sandscale: ${errorLine(e)}]\r\n`);
        this.closeEmitter.fire(1);
      }
    }
  }

  private async pump(sessionId: string): Promise<void> {
    let offset = 0;
    while (!this.closed) {
      const out = await this.client.sandboxes.readSession(this.boxId, sessionId, { offset, waitSeconds: 20, signal: this.abort.signal, ...(this.region ? { region: this.region } : {}) });
      if (out.stdout) this.writeEmitter.fire(out.stdout);
      if (out.stderr) this.writeEmitter.fire(out.stderr);
      offset = out.next;
      if (!out.session.running && !out.more) {
        const code = out.session.exitCode ?? 0;
        this.writeEmitter.fire(`\r\n[Session ended, exit code ${code}]\r\n`);
        this.closed = true;
        this.closeEmitter.fire(code);
        return;
      }
    }
  }

  handleInput(data: string): void {
    if (!this.closed) this.input?.push(data);
  }

  setDimensions(dims: vscode.TerminalDimensions): void {
    if (this.sessionId && !this.closed) void this.client.sandboxes.resizeSession(this.boxId, this.sessionId, dims.rows, dims.columns, { ...(this.region ? { region: this.region } : {}) }).catch(() => undefined);
  }

  close(): void {
    if (this.closed && !this.sessionId) return;
    this.closed = true;
    this.abort.abort();
    if (this.sessionId) void this.client.sandboxes.closeSession(this.boxId, this.sessionId, { ...(this.region ? { region: this.region } : {}) }).catch(() => undefined);
  }
}

/** A read-only terminal that shows a command's output as it arrives and its exit code. */
export class OutputTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  private buffer: string[] = [];
  private opened = false;
  private ended = false;
  private stopped = false;
  private cancel?: () => void;
  /** Set: once the run ended, "r" runs it again in this terminal. */
  onRerun?: () => void;
  /** Called once when the editor shows the terminal. */
  onOpen?: () => void;

  /** `task`: the editor runs this terminal for a task, which ends with the exit code by itself. */
  constructor(private readonly task = false) {}

  /** Called when the person closes the terminal or presses Ctrl+C; at once when they already did. */
  set onCancel(fn: (() => void) | undefined) {
    this.cancel = fn;
    if (this.stopped) fn?.();
  }

  private stop(): void {
    this.stopped = true;
    this.cancel?.();
  }

  open(): void {
    this.opened = true;
    for (const b of this.buffer) this.writeEmitter.fire(b);
    this.buffer = [];
    const first = this.onOpen;
    this.onOpen = undefined;
    first?.();
  }

  write(text: string): void {
    const t = toTerminal(text);
    if (this.opened) this.writeEmitter.fire(t);
    else this.buffer.push(t);
  }

  line(text: string): void {
    this.write(`${text}\n`);
  }

  /** Ends the run: the exit code line stays; the terminal closes on the next key (a task's ends now). */
  end(code: number, more: { took?: string; stopped?: boolean } = {}): void {
    this.ended = true;
    const time = more.took ? `\x1b[2m in ${more.took}\x1b[0m` : '';
    this.line(code === 0 ? `\x1b[32m[exit code 0]\x1b[0m${time}` : `\x1b[31m[${more.stopped ? 'stopped, ' : ''}exit code ${code}]\x1b[0m${time}`);
    if (this.task) {
      this.closeEmitter.fire(code);
      return;
    }
    this.line(`\x1b[2m${this.onRerun ? 'Press r to run again, any other key to close this terminal.' : 'Press any key to close this terminal.'}\x1b[0m`);
  }

  handleInput(data: string): void {
    if (this.ended) {
      if (this.task) return;
      if (this.onRerun && data.toLowerCase() === 'r') {
        this.ended = false;
        this.stopped = false;
        this.cancel = undefined;
        this.line('');
        this.onRerun();
        return;
      }
      this.closeEmitter.fire();
      return;
    }
    if (data === '\x03') this.stop();
  }

  close(): void {
    if (!this.ended) this.stop();
  }
}
