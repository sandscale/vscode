// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What "Open in VS Code..." offers: the workspaces and running sandboxes of the signed-in person as
// rows of a list. Plain functions over what the server answered; the list itself is in ui.ts.

import type { Sandbox, Sandscale, Workspace } from '@sandscale/sdk';
import { errorLine, present } from '../model';
import type { Target } from '../remote';
import { connectionLost } from '../run/follow';

/** What picking a row does. */
export type Action = { do: 'open'; target: Target } | { do: 'start'; target: Target & { kind: 'workspace' } } | { do: 'signIn' } | { do: 'nothing'; why: string };

export interface Row {
  label: string;
  description?: string;
  action: Action;
}

/** The editor's name as people say it. */
export function editorName(appName: string): string {
  return appName.replace(/^Visual Studio Code/, 'VS Code').replace(/ - /g, ' ').trim() || 'VS Code';
}

export interface Found {
  workspaces: Workspace[];
  sandboxes: Sandbox[];
  /** Why a region's sandboxes take no SSH, in the server's words, by region ('' when it has none). */
  regionRefused?: Map<string, string>;
  /** Why one sandbox takes none, learned when it was picked. */
  refused?: Map<string, string>;
}

export function rowsOf(f: Found): Row[] {
  const rows: Row[] = [];
  const workspace = (w: Workspace, what: 'open' | 'start'): Row => ({
    label: `$(remote-explorer) ${present({ kind: 'workspace', ws: w }).label}`,
    description: what === 'open' ? 'workspace · running' : 'workspace · stopped, starts when you open it',
    action: { do: what, target: { kind: 'workspace', workspaceId: w.id, name: present({ kind: 'workspace', ws: w }).label, ...(w.region ? { region: w.region } : {}) } },
  });
  rows.push(...f.workspaces.filter((w) => w.status === 'running').map((w) => workspace(w, 'open')));
  rows.push(...f.workspaces.filter((w) => w.status === 'stopped').map((w) => workspace(w, 'start')));
  for (const b of f.sandboxes) {
    if (b.status !== 'running') continue;
    const p = present({ kind: 'sandbox', box: b });
    const why = f.refused?.get(b.id) ?? f.regionRefused?.get(b.region ?? '');
    rows.push({
      label: `${why ? '$(circle-slash)' : '$(vm)'} ${p.label}`,
      description: why ? `sandbox · not available: ${why}` : `sandbox · ${p.description}`,
      action: why ? { do: 'nothing', why } : { do: 'open', target: { kind: 'sandbox', sandboxId: b.id, name: p.label, ...(b.region ? { region: b.region } : {}) } },
    });
  }
  return rows.length ? rows : [note('No workspace, and no sandbox is running', 'Create one in the Sandscale view.')];
}

/** The one row of a list that has nothing to open. */
export function note(label: string, why = ''): Row {
  return { label: `$(info) ${label}`, ...(why ? { description: why } : {}), action: { do: 'nothing', why: why || label } };
}

export function failureRow(e: unknown): Row {
  return connectionLost(e) ? note('Sandscale is not reachable', 'Everything on this computer works as always.') : note(errorLine(e));
}

/** Reads the lists and, per region with a sandbox, whether SSH into sandboxes is on. Fails only when neither list came. */
export async function find(client: Sandscale, signal: AbortSignal, log: (line: string) => void): Promise<Found> {
  const [ws, boxes] = await Promise.allSettled([client.workspaces.list({ signal }), client.sandboxes.list({ limit: 100, signal })]);
  if (ws.status === 'rejected' && boxes.status === 'rejected') throw boxes.reason;
  for (const r of [ws, boxes]) if (r.status === 'rejected') log(`Open in VS Code: a list could not be read: ${errorLine(r.reason)}`);
  const sandboxes = boxes.status === 'fulfilled' ? boxes.value.data.filter((b) => b.status === 'running') : [];
  const regionRefused = new Map<string, string>();
  await Promise.all(
    [...new Set(sandboxes.map((b) => b.region ?? ''))].map(async (region) => {
      const o = await client.call<{ features?: { ssh?: { available: boolean; code?: string; reason?: string } } }>('sandbox_launch_options', {}, { signal, ...(region ? { region } : {}) }).catch(() => undefined);
      const ssh = o?.features?.ssh;
      if (ssh && !ssh.available) regionRefused.set(region, ssh.reason || ssh.code || 'SSH into sandboxes is off');
    }),
  );
  return { workspaces: ws.status === 'fulfilled' ? ws.value.data : [], sandboxes, regionRefused };
}

const REFUSALS = new Set(['ssh_disabled', 'policy_denied', 'ssh_unsupported', 'ssh_unavailable', 'instance_not_running', 'instance_paused']);

/** Why this sandbox takes no SSH, when the failure says so: shown in the list, not as an error. */
export function sshRefusal(e: unknown): string | undefined {
  const x = (e && typeof e === 'object' ? e : {}) as { code?: unknown; message?: unknown };
  return typeof x.code === 'string' && REFUSALS.has(x.code) ? String(x.message || x.code) : undefined;
}
