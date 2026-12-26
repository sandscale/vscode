// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Follows a started command's output live, through dropped connections, from the last piece that
// arrived. A connection that stays down does not end the command: the caller is told so.

import type { RunEnd, Sandscale } from '@sandscale/sdk';
import { Cancelled } from './sync';

export type OutputStream = 'stdout' | 'stderr';

export interface FollowOptions {
  onOutput: (data: string, stream: OutputStream) => void;
  signal: AbortSignal;
  /** Seconds between attempts once the connection dropped; the output resumes where it stopped. */
  delays?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

/** Whether a failure is the connection's (try again), not the server's answer. */
export function connectionLost(e: unknown): boolean {
  const err = (e && typeof e === 'object' ? e : {}) as { status?: unknown; name?: unknown };
  if (typeof err.status !== 'number') return e instanceof TypeError || err.name === 'AbortError';
  return err.status === 0 || err.status >= 500;
}

/** The end of the run, or undefined when its output could not be followed to the end (it still runs). */
export async function followRun(client: Sandscale, box: { id: string; region?: string }, runId: string, o: FollowOptions): Promise<RunEnd | undefined> {
  const delays = o.delays ?? [1, 2, 4, 8, 15, 30];
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const region = box.region ? { region: box.region } : {};
  let next: number | undefined;
  let end: RunEnd | undefined;
  let failed = 0;
  for (;;) {
    try {
      for await (const chunk of client.sandboxes.logs(box.id, runId, { ...region, signal: o.signal, ...(next !== undefined ? { fromChunk: next } : {}), onDone: (d) => (end = d) })) {
        next = chunk.chunkIndex + 1;
        failed = 0;
        o.onOutput(chunk.data, chunk.stream);
      }
      if (o.signal.aborted) throw new Cancelled();
      if (end && end.exitCode !== undefined) return end;
      const raw = await client.sandboxes.getRun(runId, region);
      if (typeof raw.exit_code === 'number') return { runId, status: String(raw.status ?? ''), exitCode: raw.exit_code, oomKilled: raw.oom_killed === true, timedOut: raw.timed_out === true, raw };
      if (end) return end;
    } catch (e) {
      if (o.signal.aborted) throw new Cancelled();
      if (!connectionLost(e)) throw e;
    }
    const wait = delays[failed++];
    if (wait === undefined) return undefined;
    await sleep(wait * 1000);
    if (o.signal.aborted) throw new Cancelled();
  }
}
