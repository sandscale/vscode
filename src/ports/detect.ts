// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Which ports the programs in a sandbox listen on. Asked with one short command in the sandbox, only
// while a run, a process or a terminal of this window is active there, and never more often than
// every five seconds. What is found is offered, never forwarded by itself.

import type { Sandscale } from '@sandscale/sdk';
import { boxGone } from '../run/runner';
import type { BoxRef } from './forwards';

/** `ss` where there is one, else the kernel's own tables. */
export const LISTENING = 'ss -ltnH 2>/dev/null || cat /proc/net/tcp /proc/net/tcp6 2>/dev/null';
/** SSH, the sandbox's own package, network and git relays, and its desktop. */
const SYSTEM = new Set([22, 4873, 4874, 4875, 3389, 5900, 5901]);
/** Where the kernel picks ports for clients: a program that listens there rarely means to be opened. */
const EPHEMERAL = [32768, 60999] as const;
/** The addresses Sandscale can reach: the sandbox's own loopback. */
const LOCAL = new Set(['*', '0.0.0.0', '127.0.0.1', '[::]', '::', '[::1]', '::1', '[::ffff:127.0.0.1]', '[::ffff:0.0.0.0]']);
const LOCAL_HEX = new Set(['00000000', '0100007F', '0'.repeat(32), `${'0'.repeat(24)}01000000`, `${'0'.repeat(16)}FFFF00000100007F`, `${'0'.repeat(16)}FFFF000000000000`]);

/** The ports in the answer of `LISTENING`, sorted; the sandbox's own ones are left out. */
export function parseListening(text: string): number[] {
  const out = new Set<number>();
  for (const line of text.slice(0, 256 * 1024).split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f[0] === 'LISTEN') {
      const at = /^(.*):(\d{1,5})$/.exec(f[3] ?? '');
      if (at && LOCAL.has((at[1] as string).replace(/%\w+$/, ''))) out.add(Number(at[2]));
    } else if (/^\d+:$/.test(f[0] ?? '') && f[3] === '0A') {
      const [host = '', port = ''] = (f[1] ?? '').split(':');
      if (LOCAL_HEX.has(host) && /^[0-9A-F]{4}$/.test(port)) out.add(parseInt(port, 16));
    }
  }
  return [...out].filter((p) => p >= 1 && p <= 65535 && !SYSTEM.has(p)).sort((a, b) => a - b).slice(0, 64);
}

/** Whether a found port is worth a hint. */
export function worthSaying(port: number): boolean {
  return port < EPHEMERAL[0] || port > EPHEMERAL[1];
}

interface Watched {
  box: BoxRef;
  holds: number;
  ports: number[];
  timer?: ReturnType<typeof setTimeout>;
  /** Looks since the last change: the less changes, the slower. */
  quiet: number;
}

export interface DetectorDeps {
  client: () => Sandscale | undefined;
  onChange: (boxId: string) => void;
  /** Whether anyone could see the answer (the window has focus). */
  focused: () => boolean;
  /** First look, then between looks, then once nothing has changed for a minute. */
  delays?: readonly [number, number, number];
}

export class Detector {
  private readonly boxes = new Map<string, Watched>();
  private over = false;

  constructor(private readonly deps: DetectorDeps) {}

  of(boxId: string): number[] {
    return this.boxes.get(boxId)?.ports ?? [];
  }

  /** The sandboxes with something found. */
  get found(): { box: BoxRef; ports: number[] }[] {
    return [...this.boxes.values()].filter((w) => w.ports.length).map((w) => ({ box: w.box, ports: w.ports }));
  }

  /** Something of this window is active in the sandbox, until the answer is called. */
  hold(box: BoxRef): () => void {
    let w = this.boxes.get(box.id);
    if (!w) this.boxes.set(box.id, (w = { box, holds: 0, ports: [], quiet: 0 }));
    w.holds++;
    w.quiet = 0;
    if (!w.timer) this.next(w, (this.deps.delays ?? [3000, 5000, 15_000])[0]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--(w as Watched).holds === 0) this.forget(w as Watched);
    };
  }

  private forget(w: Watched): void {
    if (this.boxes.get(w.box.id) !== w) return;
    if (w.timer) clearTimeout(w.timer);
    this.boxes.delete(w.box.id);
    if (w.ports.length) this.deps.onChange(w.box.id);
  }

  private next(w: Watched, ms: number): void {
    w.timer = setTimeout(() => void this.turn(w), ms);
    w.timer.unref();
  }

  private async turn(w: Watched): Promise<void> {
    const [, often, rarely] = this.deps.delays ?? [3000, 5000, 15_000];
    if (this.deps.focused()) {
      try {
        const ports = await this.look(w.box);
        if (this.boxes.get(w.box.id) !== w || this.over) return;
        const same = ports.join() === w.ports.join();
        w.quiet = same ? w.quiet + 1 : 0;
        w.ports = ports;
        if (!same) this.deps.onChange(w.box.id);
      } catch (e) {
        if (boxGone(e)) {
          this.forget(w);
          return;
        }
        w.quiet++; // not reachable: nothing to say, asked again later
      }
    }
    if (this.boxes.get(w.box.id) === w && !this.over) this.next(w, w.quiet < 12 ? often : rarely);
  }

  /** The ports listened on now. */
  async look(box: BoxRef): Promise<number[]> {
    const client = this.deps.client();
    if (!client) return [];
    const r = await client.sandboxes.run(box.id, ['sh', '-c', LISTENING], { timeoutSeconds: 10, ...(box.region ? { region: box.region } : {}) });
    return parseListening(r.stdout);
  }

  dispose(): void {
    this.over = true;
    for (const w of this.boxes.values()) if (w.timer) clearTimeout(w.timer);
    this.boxes.clear();
  }
}
