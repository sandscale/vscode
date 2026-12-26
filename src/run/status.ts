// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The folder's sandbox in the status bar: what state it is in and when it ends. Figures are the
// server's; what is worked out here from its start time and size says "about". No prices.

import type { Sandbox } from '@sandscale/sdk';
import { timeLeft } from '../model';
import { endOf } from './lifetime';
import { boxLine, took } from './runner';

export interface BoxStatus {
  /** After the account's text: "box running, 28 min left". */
  suffix: string;
  tooltip: string;
  /** When the text should be read again (ms from now): the last two minutes are worth saying on time. */
  again?: number;
}

const SOON = 2 * 60_000;

export function boxStatus(b: Sandbox, now = Date.now()): BoxStatus | undefined {
  if (!['running', 'paused', 'starting', 'pending', 'resuming', 'pausing', 'queued'].includes(b.status)) return undefined;
  const end = b.status === 'running' ? endOf(b) : undefined;
  const left = end !== undefined ? end - now : undefined;
  const lines = [`This folder's sandbox: ${boxLine(b)}, ${b.status}`];
  if (b.startedAt) lines.push(`Up about ${took(Math.max(60_000, now - b.startedAt.getTime())).replace(/ \d+ s$/, '')}${b.cpuCount ? `, about ${hours(((now - b.startedAt.getTime()) / 3_600_000) * b.cpuCount)} vCPU-hours if it ran all along` : ''}`);
  if (left !== undefined) lines.push(`Ends in ${left <= 0 ? 'a moment' : timeLeft(new Date(end as number), now).replace(' left', '')} unless something runs in it`);
  lines.push('Click to show it in the Sandscale view.');
  const soon = left !== undefined && left < SOON;
  return {
    suffix: soon ? `$(watch) box ends in ${left <= 0 ? 'a moment' : left < 60_000 ? 'under a minute' : '1 min'}` : `box ${b.status}${left !== undefined ? `, ${timeLeft(new Date(end as number), now)}` : ''}`,
    tooltip: lines.join('\n'),
    ...(left !== undefined && left > 0 ? { again: soon ? 30_000 : left - SOON + 1000 } : {}),
  };
}

function hours(n: number): string {
  return n < 0.1 ? 'under 0.1' : String(Math.round(n * 10) / 10);
}
