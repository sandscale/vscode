// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What the Sandscale view shows, without vscode: the nodes, their labels and which actions each
// offers. An action offered here is only a button: the server decides whether it runs.

import type { CommandInfo, FileEntry, Lease, LeaseRun, PortExposure, PreviewLink, ProcessInfo, Sandbox, Snapshot, Template, Workspace } from '@sandscale/sdk';

import type { ForwardView } from './ports/forwards';
import { connectionString } from './ports/services';

export type SectionName = 'sandboxes' | 'workspaces' | 'workstations' | 'leases' | 'more' | 'snapshots' | 'templates' | 'vault';

/** A workstation as the API lists it (snake case, as answered). */
export interface Workstation {
  id?: string;
  name?: string;
  state?: string;
  state_reason?: string;
  cpu_count?: number;
  mem_mb?: number;
  sleeps_at?: string;
  instance_id?: string;
  region?: string;
}

export type Node =
  | { kind: 'section'; section: SectionName }
  | { kind: 'sandbox'; box: Sandbox; badge?: string }
  | { kind: 'workspace'; ws: Workspace }
  | { kind: 'workstation'; station: Workstation }
  | { kind: 'lease'; lease: Lease }
  | { kind: 'snapshot'; snap: Snapshot }
  | { kind: 'template'; tpl: Template }
  | { kind: 'vault'; mount: string; path: string; name: string; folder: boolean }
  | { kind: 'process'; box: Sandbox; proc: ProcessInfo }
  | { kind: 'leaserun'; lease: Lease; run: LeaseRun }
  | { kind: 'group'; group: 'files' | 'ports' | 'forwards' | 'commands' | 'processes'; box: Sandbox }
  | { kind: 'file'; box: Sandbox; entry: FileEntry }
  | { kind: 'port'; box: Sandbox; exposure: PortExposure; link?: PreviewLink }
  | { kind: 'forward'; box: Sandbox; forward: ForwardView }
  | { kind: 'listening'; box: Sandbox; port: number }
  | { kind: 'command'; box: Sandbox; command: CommandInfo }
  | { kind: 'message'; text: string; detail?: string; error?: boolean; command?: { command: string; title: string; args?: unknown[] } };

export const SECTION_LABELS: Record<SectionName, string> = {
  sandboxes: 'Sandboxes',
  workspaces: 'Workspaces',
  workstations: 'Workstations',
  leases: 'Build hosts',
  more: 'More',
  snapshots: 'Snapshots',
  templates: 'Templates',
  vault: 'Vault',
};

const LIVE_SANDBOX = new Set(['running', 'starting', 'pending', 'paused', 'pausing', 'resuming', 'queued']);

/** Sandboxes worth listing: live ones (ended ones are the console's history). */
export function liveSandboxes(boxes: Sandbox[]): Sandbox[] {
  return boxes.filter((b) => LIVE_SANDBOX.has(b.status));
}

/** Leases worth listing: not ended. */
export function liveLeases(leases: Lease[]): Lease[] {
  return leases.filter((l) => !['ended', 'expired', 'released', 'killed', 'failed', 'denied', 'cancelled'].includes(l.state));
}

/** The words after which a snapshot may be restored or a template used: ready. */
const READY = new Set(['ready', 'succeeded', 'active']);

/**
 * The space-separated actions a node offers (the view's `viewItem`). An action listed here is only
 * a button: the server still decides whether it runs, and each destructive one asks first.
 */
export function contextOf(node: Node): string {
  try {
    return contextOfNode(node);
  } catch {
    return '';
  }
}

function contextOfNode(node: Node): string {
  if (!node || typeof node !== 'object' || typeof (node as { kind?: unknown }).kind !== 'string') return '';
  const a: string[] = [node.kind];
  switch (node.kind) {
    case 'section':
      a.push(
        {
          sandboxes: 'newbox newboxfolder',
          workspaces: 'newws',
          workstations: 'newst',
          leases: 'newlease',
          more: '',
          snapshots: '',
          templates: 'newtpl',
          vault: 'addsecret',
        }[node.section],
      );
      break;
    case 'sandbox': {
      const s = node.box.status;
      a.push('id', 'console');
      if (s === 'running') a.push('terminal', 'stop', 'fork', 'snapshot', 'extend', 'sync', 'explorer', 'newproc', 'tplfrombox', 'remotebox');
      if (s === 'running' && node.box.suspend?.canPause !== false) a.push('pause');
      if (s === 'paused' && node.box.suspend?.canResume !== false) a.push('resume');
      if (s === 'paused' || s === 'starting' || s === 'pending' || s === 'queued') a.push('stop');
      break;
    }
    case 'workspace': {
      const s = node.ws.status;
      a.push('id', 'console');
      if (s === 'running') a.push('stop', 'remote', 'wsterminal');
      if (s === 'stopped' || s === 'failed') a.push('start');
      if (s !== 'deleting' && s !== 'deleted') a.push('editws', 'deletews');
      break;
    }
    case 'workstation': {
      const s = node.station.state;
      a.push('id', 'console');
      if (s === 'running') a.push('pause', 'stop', 'desktop');
      if (s === 'sleeping') a.push('resume', 'stop', 'desktop');
      if (s === 'stopped') a.push('start');
      if (s !== 'deleted') a.push('deletest');
      break;
    }
    case 'lease': {
      a.push('id', 'console');
      if (node.lease.state === 'active') a.push('stop', 'renew', 'runlease');
      if (node.lease.state === 'active' && node.lease.workspaceId && node.lease.host?.ready) a.push('remote');
      if (node.lease.state === 'pending') a.push('stop');
      break;
    }
    case 'leaserun':
      a.push('id');
      break;
    case 'snapshot':
      a.push('id', 'deletesnap');
      if (READY.has(node.snap.status)) a.push('restore', 'tplfromsnap');
      else a.push('retrysnap');
      break;
    case 'template':
      a.push('id');
      if (!node.tpl.builtin) a.push('tplstatus', 'tplrebuild', 'deletetpl');
      break;
    case 'vault':
      if (node.folder) a.push('addsecret');
      else a.push('updatesecret', 'deletesecret');
      break;
    case 'group':
      if (node.group === 'ports') a.push('ports');
      if (node.group === 'forwards') a.push('forwards');
      if (node.group === 'files') a.push('dir', 'upload', 'newfile', 'newfolder');
      if (node.group === 'processes') a.push('newproc');
      break;
    case 'file':
      if (node.entry.isDir) a.push('dir', 'upload', 'newfile', 'newfolder', 'rename', 'deletefile');
      else a.push('file', 'rename', 'deletefile');
      break;
    case 'forward':
      a.push('forwarded');
      if (node.forward.service && node.forward.service.kind !== 'http' && node.forward.service.kind !== 'https') a.push('database');
      break;
    case 'listening':
      a.push('listening');
      break;
    case 'port':
      a.push('closeport');
      if (node.link && node.link.status === 'active') a.push('previewlink', 'copylink');
      else a.push('makelink');
      break;
    case 'process':
      a.push('id', 'proclogs');
      if (node.proc.state === 'running') a.push('killproc');
      break;
    case 'command':
      a.push('id');
      break;
    default:
      break;
  }
  return [...new Set(a.join(' ').split(' ').filter(Boolean))].join(' ');
}

function age(from: Date | undefined, now: number): string {
  if (!from) return '';
  const s = Math.max(0, Math.round((now - from.getTime()) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 90 * 60) return `${Math.round(s / 60)}m`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function size(cpu?: number, memMb?: number): string {
  const parts: string[] = [];
  if (cpu) parts.push(`${cpu} vCPU`);
  if (memMb) parts.push(memMb >= 1024 ? `${Math.round((memMb / 1024) * 10) / 10} GB` : `${memMb} MB`);
  return parts.join(', ');
}

export interface Presentation {
  label: string;
  description?: string;
  tooltip?: string;
  icon: string;
  /** The ThemeColor of the icon, when it says something (running, failed). */
  color?: string;
  collapsible: boolean;
}

/** An ID shortened to its first eight characters, enough to tell two apart. */
export function shortId(id: string | undefined): string {
  return (id ?? '').replace(/^[a-z]+_/, '').slice(0, 8);
}

/** "48 min left", "3 h left" for an end time; empty when there is none or it has passed. */
export function timeLeft(end: Date | undefined, now: number): string {
  if (!end || Number.isNaN(end.getTime())) return '';
  const m = Math.round((end.getTime() - now) / 60000);
  if (m <= 0) return 'ending';
  if (m < 90) return `${m} min left`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h left`;
  return `${Math.round(m / 1440)} d left`;
}

const GREY = 'disabledForeground';
const GREEN = 'testing.iconPassed';
const RED = 'testing.iconFailed';

/** Icon and color of a state word: running green, paused and stopped grey, starting a spinner, errors red. */
export function stateLook(state: string | undefined, idleIcon: string): { icon: string; color?: string } {
  switch (state) {
    case 'running':
    case 'active':
    case 'ready':
      return { icon: idleIcon, color: GREEN };
    case 'starting':
    case 'pending':
    case 'queued':
    case 'resuming':
    case 'pausing':
    case 'creating':
    case 'building':
    case 'stopping':
    case 'waking':
      return { icon: 'loading~spin' };
    case 'paused':
    case 'sleeping':
    case 'stopped':
      return { icon: state === 'paused' ? 'debug-pause' : idleIcon, color: GREY };
    case 'failed':
    case 'error':
    case 'denied':
      return { icon: 'error', color: RED };
    default:
      return { icon: idleIcon, ...(state ? { color: GREY } : {}) };
  }
}

export function present(node: Node, now = Date.now()): Presentation {
  try {
    return presentNode(node, now);
  } catch {
    // A shape the readers did not expect is shown as an unavailable item, never as an error.
    return { label: 'Unavailable', icon: 'question', collapsible: false };
  }
}

function presentNode(node: Node, now: number): Presentation {
  if (!node || typeof node !== 'object' || typeof (node as { kind?: unknown }).kind !== 'string') {
    return { label: 'Unavailable', icon: 'question', collapsible: false };
  }
  switch (node.kind) {
    case 'section':
      return {
        label: SECTION_LABELS[node.section],
        icon: { sandboxes: 'vm', workspaces: 'remote-explorer', workstations: 'device-desktop', leases: 'server', more: 'ellipsis', snapshots: 'archive', templates: 'package', vault: 'key' }[node.section],
        collapsible: true,
      };
    case 'sandbox': {
      const b = node.box;
      const name = b.name || b.metadata?.name || '';
      const label = name || `${(b.template ?? b.templateId ?? 'Sandbox').replace(/^builtin:/, '')} ${shortId(b.id)}`.trim();
      const rawEnd = typeof b.raw?.expires_at === 'string' ? new Date(b.raw.expires_at) : undefined;
      const ttl = b.timeoutSeconds ?? (typeof b.raw?.ttl_seconds === 'number' ? b.raw.ttl_seconds : undefined);
      const left = b.status === 'running' ? timeLeft(rawEnd ?? (b.startedAt && ttl ? new Date(b.startedAt.getTime() + ttl * 1000) : undefined), now) : '';
      const look = stateLook(b.status, 'vm-running');
      return {
        label,
        description: [b.status, size(b.cpuCount, b.memoryMb), left, node.badge].filter(Boolean).join(' · '),
        tooltip: [
          `${name || 'Sandbox'} (${b.id})`,
          `Status: ${b.status}${b.statusReason ? ` (${b.statusReason})` : ''}`,
          `Template: ${b.template ?? b.templateId ?? 'unknown'}`,
          size(b.cpuCount, b.memoryMb) ? `Size: ${size(b.cpuCount, b.memoryMb)}` : '',
          b.region ? `Region: ${b.region}` : '',
          b.startedAt ? `Started ${age(b.startedAt, now)} ago` : '',
          left ? `Ends: ${left.replace(' left', '')} from now` : '',
          b.suspend?.reason ?? '',
        ]
          .filter(Boolean)
          .join('\n'),
        icon: look.icon,
        ...(look.color ? { color: look.color } : {}),
        collapsible: b.status === 'running',
      };
    }
    case 'workspace': {
      const w = node.ws;
      const look = stateLook(w.status, 'remote-explorer');
      return {
        label: w.name || `Workspace ${shortId(w.id)}`,
        description: [w.status, w.health && w.health !== 'healthy' ? w.health : ''].filter(Boolean).join(' · '),
        tooltip: [`${w.name || 'Workspace'} (${w.id})`, `Status: ${w.status}`, w.health ? `Health: ${w.health}` : '', w.region ? `Region: ${w.region}` : ''].filter(Boolean).join('\n'),
        icon: look.icon,
        ...(look.color ? { color: look.color } : {}),
        collapsible: false,
      };
    }
    case 'workstation': {
      const s = node.station;
      const look = stateLook(s.state, 'device-desktop');
      const sleeps = s.sleeps_at ? timeLeft(new Date(s.sleeps_at), now).replace(' left', '') : '';
      return {
        label: s.name || `Workstation ${shortId(s.id)}`,
        description: [s.state, size(s.cpu_count, s.mem_mb), s.state === 'running' && sleeps && sleeps !== 'ending' ? `sleeps in ${sleeps}` : ''].filter(Boolean).join(' · '),
        tooltip: [`${s.name || 'Workstation'} (${s.id ?? ''})`, `State: ${s.state ?? 'unknown'}${s.state_reason ? ` (${s.state_reason})` : ''}`, size(s.cpu_count, s.mem_mb) ? `Size: ${size(s.cpu_count, s.mem_mb)}` : '', s.region ? `Region: ${s.region}` : '', s.sleeps_at ? `Sleeps at ${s.sleeps_at}` : ''].filter(Boolean).join('\n'),
        icon: look.icon,
        ...(look.color ? { color: look.color } : {}),
        collapsible: false,
      };
    }
    case 'lease': {
      const l = node.lease;
      const left = l.state === 'active' ? timeLeft(l.expiresAt, now) : '';
      const look = stateLook(l.state, 'server');
      return {
        label: l.purpose || l.repo || `Build host ${shortId(l.id)}`,
        description: [l.state, l.size ? `${l.size.cpuCores} vCPU` : '', left].filter(Boolean).join(' · '),
        tooltip: [`Build host lease ${l.id}`, `Pool: ${l.poolId}`, `State: ${l.state}`, l.host ? `Host: ${l.host.status}` : '', l.size ? `Size: ${l.size.name} (${l.size.cpuCores} vCPU, ${l.size.memoryGb} GB)` : '', l.region ? `Region: ${l.region}` : '', l.endReason ? `Ended: ${l.endReason}` : ''].filter(Boolean).join('\n'),
        icon: look.icon,
        ...(look.color ? { color: look.color } : {}),
        collapsible: l.state === 'active',
      };
    }
    case 'leaserun': {
      const r = node.run;
      const line = r.command.length > 60 ? `${r.command.slice(0, 59)}…` : r.command;
      return {
        label: line || r.id,
        description: r.exitCode !== undefined ? `exit ${r.exitCode}` : r.state,
        tooltip: `Run ${r.id}\n${r.command}`,
        icon: r.exitCode === undefined ? 'loading~spin' : r.exitCode === 0 ? 'pass' : 'error',
        color: r.exitCode === undefined ? undefined : r.exitCode === 0 ? 'testing.iconPassed' : 'testing.iconFailed',
        collapsible: false,
      };
    }
    case 'snapshot': {
      const sn = node.snap;
      const look = stateLook(sn.status, 'archive');
      const stuck = sn.status === 'creating' && sn.createdAt && now - sn.createdAt.getTime() > 15 * 60_000;
      return {
        label: sn.label || `Snapshot ${shortId(sn.id)}`,
        description: [sn.status, sn.sizeBytes ? bytes(sn.sizeBytes) : ''].filter(Boolean).join(' · '),
        tooltip: [
          `Snapshot ${sn.id}`,
          `Of sandbox ${sn.instanceId}`,
          `Status: ${sn.status}`,
          sn.createdAt ? `Taken ${age(sn.createdAt, now)} ago` : '',
          sn.expiresAt ? `Expires ${sn.expiresAt.toISOString().slice(0, 10)}` : '',
          sn.status === 'failed' ? `It failed${sn.failure ? `: ${sn.failure}` : '. Sandscale gave no reason'}. Retry takes a new snapshot of the same sandbox; Delete removes this one.` : '',
          stuck ? 'It has been creating for a long while. Delete it, or retry to take a new snapshot.' : '',
        ]
          .filter(Boolean)
          .join('\n'),
        icon: look.icon === 'archive' && sn.status !== 'ready' ? 'archive' : look.icon,
        ...(look.color ? { color: look.color } : {}),
        collapsible: false,
      };
    }
    case 'template': {
      const t = node.tpl;
      return {
        label: t.name || t.id,
        description: [t.version, t.status, size(t.cpuCount, t.memSizeMb), t.region].filter(Boolean).join(' · '),
        tooltip: `Template ${t.id}${t.image ? `\nImage ${t.image}` : ''}${t.snapshotId ? `\nFrom snapshot ${t.snapshotId}` : ''}`,
        icon: 'package',
        color: t.status === 'failed' ? 'testing.iconFailed' : t.status === 'ready' ? 'testing.iconPassed' : undefined,
        collapsible: false,
      };
    }
    case 'vault':
      return {
        label: node.name,
        description: node.folder ? undefined : 'secret',
        tooltip: `${node.mount}/${node.path}\nNames only: values are never shown or typed here.`,
        icon: node.folder ? 'folder' : 'key',
        collapsible: node.folder,
      };
    case 'process': {
      const p = node.proc;
      const line = p.command.length > 60 ? `${p.command.slice(0, 59)}…` : p.command;
      return {
        label: line || p.processId,
        description: p.exitCode !== undefined ? `exit ${p.exitCode}` : p.state,
        tooltip: `Process ${p.processId}${p.pid ? ` (pid ${p.pid})` : ''}\n${p.command}${p.lastLine ? `\nLast line: ${p.lastLine}` : ''}`,
        icon: p.state === 'running' ? 'loading~spin' : p.exitCode === 0 ? 'pass' : 'error',
        collapsible: false,
      };
    }
    case 'group':
      return {
        label: { files: 'Files', ports: 'Ports and previews', forwards: 'Forwarded ports', commands: 'Commands', processes: 'Processes' }[node.group],
        icon: { files: 'folder', ports: 'plug', forwards: 'arrow-swap', commands: 'history', processes: 'pulse' }[node.group],
        collapsible: true,
      };
    case 'file':
      return {
        label: node.entry.name,
        description: node.entry.isDir ? undefined : node.entry.size !== undefined ? bytes(node.entry.size) : undefined,
        tooltip: node.entry.path,
        icon: node.entry.isDir ? 'folder' : 'file',
        collapsible: node.entry.isDir,
      };
    case 'forward': {
      const f = node.forward;
      const users = f.connections === 1 ? '1 connection' : `${f.connections} connections`;
      const look = { forwarding: { icon: 'plug', color: 'testing.iconPassed' }, reconnecting: { icon: 'debug-disconnect', color: 'disabledForeground' }, paused: { icon: 'debug-pause', color: 'disabledForeground' }, error: { icon: 'warning', color: 'testing.iconFailed' } }[f.state];
      return {
        label: f.service ? `${f.service.name}  localhost:${f.localPort}` : `${f.port} -> localhost:${f.localPort}`,
        description: f.note ?? (f.connections ? users : 'forwarding'),
        tooltip: `${f.service ? `${connectionString(f.service, f.localPort)}\n` : ''}Port ${f.port} of the sandbox is at localhost:${f.localPort}, for programs on this computer only.${f.shared ? ' Carried by another window or the Sandscale CLI.' : ''}\n${f.note ? `${f.note[0]?.toUpperCase()}${f.note.slice(1)}. ` : ''}${users} now.`,
        ...look,
        collapsible: false,
      };
    }
    case 'listening':
      return { label: String(node.port), description: 'open in the box, not forwarded', tooltip: `A program in the sandbox listens on ${node.port}. Forward it to reach it at localhost on this computer.`, icon: 'circle-outline', collapsible: false };
    case 'port':
      return {
        label: `Port ${node.exposure.port}`,
        description: node.link ? `${node.link.visibility} preview link` : node.exposure.status,
        tooltip: node.link ? node.link.url : `Exposed to you through Sandscale (${node.exposure.status})`,
        icon: node.link ? 'globe' : 'plug',
        collapsible: false,
      };
    case 'command': {
      const c = node.command;
      const line = c.command.length >= 3 && c.command[0] === 'sh' && /^-l?c$/.test(c.command[1] ?? '') ? (c.command[2] ?? '') : c.command.join(' ');
      return {
        label: line.length > 60 ? `${line.slice(0, 59)}…` : line || c.runId,
        description: c.exitCode !== undefined ? `exit ${c.exitCode}` : c.status,
        tooltip: `Run ${c.runId}\n${line}`,
        icon: c.exitCode === undefined ? 'loading~spin' : c.exitCode === 0 ? 'pass' : 'error',
        color: c.exitCode === undefined ? undefined : c.exitCode === 0 ? 'testing.iconPassed' : 'testing.iconFailed',
        collapsible: false,
      };
    }
    case 'message':
      return { label: node.text, tooltip: node.detail ?? node.text, icon: node.command ? (node.error ? 'refresh' : 'add') : node.error ? 'warning' : 'info', collapsible: false };
  }
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  if (n < 1024 * 1024 * 1024) return `${Math.round(n / (1024 * 102.4)) / 10} MB`;
  return `${Math.round(n / (1024 * 1024 * 102.4)) / 10} GB`;
}

/** The one line to show for a refusal or failure: the server's message, never a stack or a token. */
export function errorLine(e: unknown): string {
  if (e && typeof e === 'object') {
    const err = e as { message?: unknown; code?: unknown };
    const message = typeof err.message === 'string' ? err.message : '';
    const code = typeof err.code === 'string' ? err.code : '';
    if (message) return redactTickets(code && !message.includes(code) ? `${message} (${code})` : message);
    if (code) return code;
  }
  return 'Sandscale did not answer.';
}

/**
 * Text with no URL fragment and no desktop ticket in it. An error that quotes the address a ticket
 * was handed over in (a browser's refusal, say) must not carry the ticket into a log or a message.
 */
export function redactTickets(text: string): string {
  return text
    .replace(/keystone-ticket\.[A-Za-z0-9_-]+/g, 'keystone-ticket.[removed]')
    .replace(/\b((?:https?|wss?):\/\/[^\s#"'<>)]*)#[^\s"'<>)]*/g, '$1#[removed]')
    .replace(/([#&?])t=[A-Za-z0-9_-]{16,}/g, '$1t=[removed]');
}

/** The one message for a refusal that needs the person in their own sign-in, or undefined for any other error. */
export function personRequiredText(e: unknown): string | undefined {
  const code = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return code === 'person_required'
    ? 'Sandscale: this needs you, signed in as yourself in this editor. An API key or an agent cannot open a desktop or take control. Sign in with your own account and try again.'
    : undefined;
}

/** What to tell the person about a failure: plain words and what to do next, never a JavaScript message. */
export interface Explained {
  text: string;
  /** One key per kind of failure, so the same one is not announced again within a minute. */
  key: string;
  /** Where the technical details are: the output, with the request id. */
  details: string;
  signIn?: boolean;
  billing?: boolean;
}

export function explain(e: unknown): Explained {
  const err = (e && typeof e === 'object' ? e : {}) as { message?: unknown; code?: unknown; status?: unknown; requestId?: unknown; name?: unknown };
  const status = typeof err.status === 'number' ? err.status : undefined;
  const code = typeof err.code === 'string' ? err.code : '';
  const message = typeof err.message === 'string' ? redactTickets(err.message) : '';
  const rid = typeof err.requestId === 'string' && err.requestId ? ` Request id ${err.requestId}.` : '';
  const details = `${err.name ?? 'Error'}${code ? ` ${code}` : ''}${status !== undefined ? ` (${status})` : ''}: ${message}${rid}`;
  if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError) {
    return { text: 'Sandscale could not do that. Select an item in the Sandscale view and use its menu, then try again.', key: 'internal', details };
  }
  if (code === 'request_timeout' || (status === 0 && /timed out/i.test(message))) return { text: 'Sandscale took too long to answer. Try again in a moment.', key: 'timeout', details };
  if (status === 0) return { text: 'Sandscale could not be reached. Check your connection and try again.', key: 'network', details };
  if (status === 401) return { text: 'Your sign-in ended. Sign in again to continue.', key: 'signin', details, signIn: true };
  if (status === 402 || code === 'quota_exceeded' || code === 'concurrency_limit' || (status === 429 && /limit/i.test(code))) {
    return { text: `${message || 'A plan limit was reached.'} Stop something you no longer need, or change your plan in the console.`, key: code || 'limit', details, billing: true };
  }
  if (status !== undefined && status >= 500) return { text: 'Sandscale had a problem answering. Try again in a moment.', key: 'server', details };
  if (message) return { text: message, key: code || 'error', details };
  return { text: 'Sandscale did not answer. Try again in a moment.', key: 'unknown', details };
}
