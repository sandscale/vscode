// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The extra boxes of a parallel test run: copies of the folder's sandbox, each stopped when its
// share is done, whatever happened. They are started with a short lifetime that this window keeps
// moving, so a box this window cannot stop (it crashed, the connection is gone) ends by itself.
//
// Why not the SDK's parallel.shardTests: it answers when all shards ended, with the end of their
// output, gives the copies no lifetime of their own and leaves them running when its wait is over.

import { randomUUID } from 'node:crypto';
import type { Sandscale } from '@sandscale/sdk';
import { connectionLost } from '../run/follow';
import { boxGone, type FolderBox } from '../run/runner';

/** How long a copy lives without a word from this window. */
export const LEASE_SECONDS = 600;
const SEPARATE_WAIT_MS = 120_000;
/** The sandbox's host has no room for a copy: the server's advice is a snapshot. */
const NO_ROOM = new Set(['provisioner_unavailable', 'fork_host_memory_busy']);

export interface CopyOptions {
  count: number;
  signal: AbortSignal;
  line: (text: string) => void;
  /** Plain words for a refusal. */
  words: (e: unknown) => string;
}

interface Extra {
  client: Sandscale;
  region?: string;
  renew: ReturnType<typeof setInterval>;
}

export class ExtraBoxes {
  private readonly extras = new Map<string, Extra>();
  /** Pauses between attempts to stop a box (tests make them short). */
  pauses: readonly number[] = [500, 2000];
  poll = 1000;

  /** The boxes that are this window's to stop. */
  get open(): string[] {
    return [...this.extras.keys()];
  }

  private own(client: Sandscale, id: string, region?: string): string {
    if (this.extras.has(id)) return id;
    const at = region ? { region } : {};
    const renew = setInterval(() => void client.sandboxes.setTimeout(id, LEASE_SECONDS, at).catch(() => undefined), (LEASE_SECONDS / 3) * 1000);
    renew.unref?.();
    this.extras.set(id, { client, renew, ...at });
    return id;
  }

  /** Up to `count` running copies of the box; fewer, and a line that says why, when there is no room. */
  async copies(client: Sandscale, box: FolderBox, o: CopyOptions): Promise<{ ids: string[]; separate: boolean }> {
    const region = box.region ? { region: box.region } : {};
    // Known before, so a fork whose answer is lost can be told from someone else's.
    const before = await client.sandboxes.listForks(box.id, { limit: 50, ...region }).catch(() => undefined);
    try {
      const fork = await client.sandboxes.fork(box.id, { count: o.count, timeoutSeconds: LEASE_SECONDS, ...region });
      const made = fork.children.filter((c) => c.id);
      for (const c of made) this.own(client, c.id, box.region);
      const good = (c: (typeof made)[number]) => !c.error && c.status === 'running';
      await this.stopAll(made.filter((c) => !good(c)).map((c) => c.id));
      return { ids: made.filter(good).map((c) => c.id), separate: false };
    } catch (e) {
      const code = (e as { code?: unknown } | undefined)?.code;
      if (typeof code !== 'string' || !NO_ROOM.has(code)) {
        if (connectionLost(e)) await this.lost(client, box, o.count, before?.data.map((f) => f.id));
        o.line(o.words(e));
        return { ids: [], separate: false };
      }
    }
    if (o.signal.aborted) return { ids: [], separate: false };
    o.line("The sandbox's host has no room for copies now. Starting separate boxes from a snapshot of the folder.");
    try {
      return { ids: await this.separate(client, box, o), separate: true };
    } catch (e) {
      if (!o.signal.aborted) o.line(o.words(e));
      return { ids: [], separate: true };
    }
  }

  /** The answer to a fork was lost: what it started is found and stopped. */
  private async lost(client: Sandscale, box: FolderBox, count: number, before: string[] | undefined): Promise<void> {
    if (!before) return;
    const region = box.region ? { region: box.region } : {};
    const now = await client.sandboxes.listForks(box.id, { limit: 50, ...region }).catch(() => undefined);
    const mine = (now?.data ?? []).filter((f) => !before.includes(f.id) && f.requested === count);
    await Promise.all(mine.flatMap((f) => f.children).filter((c) => c.id).map((c) => this.stop(this.own(client, c.id, box.region))));
  }

  private async separate(client: Sandscale, box: FolderBox, o: CopyOptions): Promise<string[]> {
    const region = box.region ? { region: box.region } : {};
    const record = await client.sandboxes.get(box.id, region);
    const network = typeof record.raw.network === 'string' && record.raw.network !== 'none' ? record.raw.network : undefined;
    const snap = await client.sandboxes.snapshot(box.id, { label: 'parallel tests', waitTimeoutSeconds: SEPARATE_WAIT_MS / 1000, signal: o.signal, ...region });
    try {
      const ids = new Set<string>();
      try {
        let batch = await client.parallel.createMany({
          snapshotId: snap.id,
          count: o.count,
          timeoutSeconds: LEASE_SECONDS,
          idempotencyKey: randomUUID(),
          ...(record.cpuCount ? { cpuCount: record.cpuCount } : {}),
          ...(record.memoryMb ? { memoryMb: record.memoryMb } : {}),
          ...(network ? { network } : {}),
          metadata: { started_from: 'vscode' },
          ...region,
        });
        const end = Date.now() + SEPARATE_WAIT_MS;
        for (;;) {
          for (const id of batch.sandboxIds) ids.add(this.own(client, id, box.region));
          if (!batch.waiting || Date.now() > end || o.signal.aborted) break;
          await new Promise((r) => setTimeout(r, this.poll));
          batch = await client.parallel.batch(batch.batchId, region);
        }
        // What still waits for room is taken back, so it does not start after the run.
        await Promise.all(batch.starts.filter((s) => s.state === 'queued').map((s) => client.api.sandbox.queueDelete({ entryID: s.id, confirm: true, ...region }).catch(() => undefined)));
        return [...ids];
      } catch (e) {
        await this.stopAll([...ids]);
        throw e;
      }
    } finally {
      await client.snapshots.delete(snap.id, region).catch(() => undefined);
    }
  }

  /** Stops one of the boxes; false when Sandscale did not confirm it (it then ends by itself). */
  async stop(id: string): Promise<boolean> {
    const x = this.extras.get(id);
    if (!x) return true;
    clearInterval(x.renew);
    for (let i = 0; ; i++) {
      try {
        await x.client.sandboxes.stop(id, x.region ? { region: x.region } : {});
        break;
      } catch (e) {
        if (boxGone(e)) break;
        const wait = this.pauses[i];
        if (wait === undefined) {
          this.extras.delete(id);
          return false;
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    this.extras.delete(id);
    return true;
  }

  async stopAll(ids: readonly string[] = this.open): Promise<boolean> {
    return (await Promise.all(ids.map((id) => this.stop(id)))).every(Boolean);
  }
}
