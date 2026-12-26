// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// How long the folder's sandbox lives. Sandscale gives a sandbox an end time, not an idle timeout:
// while a command runs the end is moved past the command's own time limit, and when the last one
// ended it is moved to sandscale.idleMinutes from then. So an unused sandbox ends by itself, and a
// running command is never cut off by that rule.

import type { Sandscale } from '@sandscale/sdk';

export interface Living {
  id: string;
  region?: string;
  /** Started by Run in Sandscale: its end time is ours to bring forward. */
  managed?: boolean;
}

interface Held {
  runs: number;
  /** The end time this extension set last (ms); another end time is someone else's choice. */
  end?: number;
}

/** When a sandbox ends (ms), from the record the server answers. */
export function endOf(box: { startedAt?: Date; timeoutSeconds?: number; raw?: Record<string, unknown> }): number | undefined {
  const raw = box.raw ?? {};
  if (typeof raw.expires_at === 'string') {
    const t = Date.parse(raw.expires_at);
    if (!Number.isNaN(t)) return t;
  }
  const ttl = box.timeoutSeconds ?? (typeof raw.ttl_seconds === 'number' ? raw.ttl_seconds : undefined);
  return box.startedAt && ttl ? box.startedAt.getTime() + ttl * 1000 : undefined;
}

export class Lifetimes {
  private readonly held = new Map<string, Held>();
  constructor(private readonly log: (line: string) => void = () => undefined) {}

  /** The sandbox has a command running for at most `seconds`: it ends no earlier than that. Answers when it ends. */
  async hold(client: Sandscale, box: Living, seconds: number, endsAt?: number): Promise<number | undefined> {
    const h = this.held.get(box.id) ?? { runs: 0 };
    h.runs++;
    this.held.set(box.id, h);
    if (endsAt !== undefined && endsAt >= Date.now() + seconds * 1000) return endsAt;
    try {
      const end = await this.set(client, box, seconds);
      if (end !== undefined) h.end = end;
      return end ?? endsAt;
    } catch (e) {
      this.log(`Lifetime of ${box.id} not extended: ${(e as { code?: string })?.code ?? 'no answer'}`);
      return endsAt;
    }
  }

  private async set(client: Sandscale, box: Living, seconds: number): Promise<number | undefined> {
    const region = box.region ? { region: box.region } : {};
    try {
      return (await client.sandboxes.setTimeout(box.id, seconds, region)).expiresAt?.getTime();
    } catch (e) {
      // Past the plan's longest session: as long as the server says is left.
      const err = e as { code?: string; details?: unknown };
      const left = err.code === 'timeout_exceeds_limit' && err.details && typeof err.details === 'object' ? Number((err.details as { max_timeout_seconds?: unknown }).max_timeout_seconds) : NaN;
      if (!Number.isInteger(left) || left < 1) throw e;
      return (await client.sandboxes.setTimeout(box.id, left, region)).expiresAt?.getTime();
    }
  }

  /** A command ended: with none left, a sandbox we started ends `idleSeconds` from now. */
  async release(client: Sandscale, box: Living, idleSeconds: number): Promise<void> {
    const h = this.held.get(box.id);
    if (!h) return;
    h.runs = Math.max(0, h.runs - 1);
    if (h.runs > 0 || !box.managed || h.end === undefined) return;
    try {
      const now = await client.sandboxes.get(box.id, box.region ? { region: box.region } : {});
      const end = endOf(now);
      // Someone else set another end time (the person, or another window that runs in it): keep it.
      if (h.runs > 0 || now.status !== 'running' || end === undefined || Math.abs(end - h.end) > 5000) return;
      if (end <= Date.now() + idleSeconds * 1000) return;
      h.end = await this.set(client, box, idleSeconds);
    } catch (e) {
      this.log(`Lifetime of ${box.id} not shortened: ${(e as { code?: string })?.code ?? 'no answer'}`);
    }
  }

  /** The command may still be running although we lost it: the end time stays as it is. */
  abandon(box: Living): void {
    const h = this.held.get(box.id);
    if (h) h.runs = Math.max(0, h.runs - 1);
  }
}
