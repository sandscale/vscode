// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The status bar item (plan, vCPU-hours left, running boxes) and the person's inbox notices.
// Every figure is the server's (capabilities and GET /api/v1/me/notifications); nothing is
// computed here except how it is written.

import type { Capabilities, Sandscale } from '@sandscale/sdk';

export interface Notice {
  id: string;
  kind: string;
  title: string;
  body?: string;
  /** A console path ("/approvals/<id>"), never an address. */
  link?: string;
  createdAt: string;
  read: boolean;
}

/** Reads the person's unread notices, newest first (the account's inbox, the console's bell). */
export async function readNotices(client: Sandscale, limit = 20): Promise<Notice[]> {
  const raw = await client.transport.request<{ notifications?: Record<string, unknown>[] }>({
    method: 'GET',
    path: '/api/v1/me/notifications',
    query: { unread: true, active: true, limit },
  });
  return (Array.isArray(raw?.notifications) ? raw.notifications : []).filter((r): r is Record<string, unknown> => !!r && typeof r === 'object').map(toNotice).filter((n) => n.id !== '');
}

export function toNotice(r: Record<string, unknown>): Notice {
  if (!r || typeof r !== 'object') return { id: '', kind: '', title: '', createdAt: '', read: false };
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const link = s(r.link);
  const n: Notice = { id: s(r.id), kind: s(r.kind), title: s(r.title), createdAt: s(r.created_at), read: r.read_at !== undefined && r.read_at !== null };
  if (s(r.body)) n.body = s(r.body);
  // Only a console path is followed; anything else is shown as text.
  if (/^\/[A-Za-z0-9/_.?=&%-]*$/.test(link) && !link.startsWith('//')) n.link = link;
  return n;
}

/** Marks a notice read once the person opened it. */
export async function markRead(client: Sandscale, id: string): Promise<void> {
  await client.transport.request({ method: 'POST', path: `/api/v1/me/notifications/${encodeURIComponent(id)}/read` });
}

export interface StatusText {
  text: string;
  tooltip: string;
}

/** What the status bar says before sign-in. */
export function signedOutStatus(): StatusText {
  return { text: '$(cloud) Sandscale: Sign in', tooltip: 'Sign in to Sandscale to see your sandboxes and workspaces here.' };
}

/** "1,340" for 1340.4, "42.5" for 42.5: hours in the words people use. */
export function hoursText(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 100) return Math.round(n).toLocaleString('en-US');
  return String(Math.round(n * 10) / 10);
}

/** The status bar line, "Sandscale: 2 running, 1,340 h left", and its tooltip with the plan and the details. */
export function statusText(caps: Capabilities, unread: number): StatusText {
  const plan = caps?.plan?.name || caps?.plan?.code || 'Sandscale';
  const parts: string[] = [];
  const tip = [`Plan: ${plan}`];
  const running = caps?.limits?.runningBoxes;
  if (running !== undefined) {
    parts.push(`${running} running`);
    tip.push(`Running sandboxes: ${running}${caps.limits.maxConcurrentBoxes !== undefined ? ` of ${caps.limits.maxConcurrentBoxes}` : ''}`);
  }
  const u = caps?.usage;
  if (u?.available) {
    if (u.vcpuHoursIncluded === 'unlimited') {
      parts.push(`${hoursText(u.vcpuHoursUsed)} h used`);
      tip.push(`vCPU-hours used: ${hoursText(u.vcpuHoursUsed)} (no cap)`);
    } else {
      const left = u.vcpuHoursRemaining ?? Math.max(0, u.vcpuHoursIncluded - u.vcpuHoursUsed);
      parts.push(`${hoursText(left)} h left`);
      tip.push(`vCPU-hours: ${hoursText(u.vcpuHoursUsed)} used of ${hoursText(u.vcpuHoursIncluded)}${u.resetsAt ? `, resets ${u.resetsAt.slice(0, 10)}` : ''}`);
    }
    if (u.dailyCapReached) tip.push(`Daily cap reached${u.retryAt ? ` until ${u.retryAt}` : ''}`);
  } else if (u) {
    tip.push(`Usage: ${u.reason}`);
  }
  if (unread > 0) {
    parts.push(`$(bell-dot) ${unread}`);
    tip.push(`${unread} unread notice${unread === 1 ? '' : 's'}`);
  }
  if (caps?.cannotStart) tip.push(`New sandboxes: ${caps.cannotStart.reason}`);
  tip.push('Click to open the Sandscale view.');
  return { text: `$(cloud) Sandscale${parts.length ? `: ${parts.join(', ')}` : ''}`, tooltip: tip.join('\n') };
}

/**
 * Notices to raise as a toast now: new since the last look, and only kinds a person acts on soon.
 * Everything else waits quietly behind the bell in the status bar.
 */
export function toastWorthy(notices: Notice[], seen: ReadonlySet<string>): Notice[] {
  const urgent = /(ending|ended|expir|finished|failed|approval|spend_cap|limit|suspend|payment)/;
  return notices.filter((n) => !seen.has(n.id) && urgent.test(n.kind)).slice(0, 3);
}
