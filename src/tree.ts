// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import * as vscode from 'vscode';
import { SandscaleError, type Sandbox, type Sandscale } from '@sandscale/sdk';
import { LISTENING } from './ports/detect';
import type { ForwardView } from './ports/forwards';
import { contextOf, liveLeases, liveSandboxes, present, type Node, type SectionName, type Workstation } from './model';

/** The sections shown at the top of the view; Snapshots, Templates and Vault sit under More. */
const TOP: SectionName[] = ['sandboxes', 'workspaces', 'workstations', 'leases', 'more'];
const UNDER_MORE: SectionName[] = ['snapshots', 'templates', 'vault'];
/** A section's answer is kept this long, so opening, closing and refreshing do not ask again. */
export const CACHE_MS = 20_000;

/** What the provider tells its owner: failures are logged and counted, never shown as tree items or toasts. */
export interface TreeHooks {
  onError?: (where: string, e: unknown) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Whether a failure is worth one more try: a timeout, a dropped connection, a busy or restarting server. */
export function retryable(e: unknown): boolean {
  if (!(e instanceof SandscaleError)) return e instanceof Error && /timed out|fetch failed|ECONN|network/i.test(e.message);
  return e.status === 0 || e.status === 429 || e.status >= 500 || e.code === 'request_timeout';
}

/** Whether a region said it does not serve this resource at all (nothing to show, nothing wrong). */
export function notServedThere(e: unknown): boolean {
  return e instanceof SandscaleError && (e.code === 'region_unsupported' || e.code === 'wrong_region' || e.status === 404 || e.status === 501);
}

/** The plain words for why a section could not load (never the API's own text). */
export function loadHint(e: unknown): string {
  if (e instanceof SandscaleError) {
    if (e.status === 401) return 'Your sign-in ended. Sign in again, then retry.';
    if (e.status === 403) return 'Your account may not see this here.';
    if (e.code === 'request_timeout' || e.status === 0) return 'Sandscale took too long to answer.';
    if (e.status >= 500) return 'Sandscale had a problem answering.';
  }
  return 'Sandscale did not answer.';
}

/** The region to ask for resources only one region serves (snapshots, templates): the US one when there are several. */
export async function usOnlyRegion(client: Sandscale): Promise<string | undefined> {
  try {
    const live = (await client.regions()).filter((r) => r.status === 'live' || r.status === '');
    if (live.length < 2) return undefined;
    return (live.find((r) => /^us/i.test(r.id)) ?? live[0])?.id;
  } catch {
    return undefined;
  }
}

/** The Sandscale view: sections read as the signed-in person, each when opened and on its own. */
export class ResourcesProvider implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  /** Live sandboxes from the last read, for the status bar and Run here. */
  lastSandboxCount = 0;
  /** Whether the last reads showed something running or changing, so a slow refresh is worth it. */
  live = false;
  /** Set by the project defaults: the offer to save what a sandbox was started with; never throws. */
  offerFor: (boxId: string) => Promise<Node[]> = async () => [];
  /** Set by the forwarded ports: what a sandbox's group shows. */
  portsOf: (boxId: string) => { forwards: ForwardView[]; listening: number[] } = () => ({ forwards: [], listening: [] });
  /** The groups shown, as the view knows them, so one can be read again on its own. */
  private readonly portGroups = new Map<string, Node>();
  private portsSoon?: ReturnType<typeof setTimeout>;
  private readonly portsDue = new Set<string>();
  private readonly cache = new Map<string, { at: number; nodes: Node[] }>();
  private readonly inflight = new Map<string, Promise<Node[]>>();
  private usRegion?: Promise<string | undefined>;

  constructor(
    private readonly client: () => Sandscale | undefined,
    private readonly hooks: TreeHooks = {},
  ) {}

  private now(): number {
    return this.hooks.now ? this.hooks.now() : Date.now();
  }

  /** Forgets what was read and asks the view to read again (a section, or everything). */
  refresh(node?: Node): void {
    if (!node) {
      this.cache.clear();
      this.usRegion = undefined;
    } else if (node.kind === 'section') this.cache.delete(node.section);
    this.changed.fire(node);
  }

  /** Reads a sandbox's forwarded ports again, a few times a second at most. */
  refreshPorts(boxId: string): void {
    this.portsDue.add(boxId);
    this.portsSoon ??= setTimeout(() => {
      delete this.portsSoon;
      for (const id of this.portsDue) {
        const node = this.portGroups.get(id);
        if (node) this.changed.fire(node);
      }
      this.portsDue.clear();
    }, 250);
  }

  /** Retries one section that did not load. */
  retry(section: SectionName): void {
    this.cache.delete(section);
    this.changed.fire({ kind: 'section', section });
  }

  getTreeItem(node: Node): vscode.TreeItem {
    try {
      const p = present(node);
      const state = !p.collapsible ? vscode.TreeItemCollapsibleState.None : node.kind === 'section' && node.section === 'sandboxes' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
      const item = new vscode.TreeItem(p.label, state);
      if (p.description) item.description = p.description;
      if (p.tooltip) item.tooltip = p.tooltip;
      item.iconPath = p.color ? new vscode.ThemeIcon(p.icon, new vscode.ThemeColor(p.color)) : new vscode.ThemeIcon(p.icon);
      item.contextValue = contextOf(node);
      if (node.kind === 'section') item.id = `section:${node.section}`;
      if (node.kind === 'group' && node.group === 'forwards') item.id = `forwards:${node.box.id}`;
      if (node.kind === 'forward') item.id = `forward:${node.forward.id}`;
      if (node.kind === 'sandbox' || node.kind === 'workspace' || node.kind === 'workstation' || node.kind === 'lease' || node.kind === 'snapshot' || node.kind === 'template') {
        item.id = `${node.kind}:${idOf(node)}`;
      }
      if (node.kind === 'file' && !node.entry.isDir) item.command = { command: 'sandscale.openFile', title: 'Open file', arguments: [node] };
      if (node.kind === 'command') item.command = { command: 'sandscale.showLogs', title: 'Show output', arguments: [node] };
      if (node.kind === 'process') item.command = { command: 'sandscale.processLogs', title: 'Show output', arguments: [node] };
      if (node.kind === 'leaserun') item.command = { command: 'sandscale.showLeaseRun', title: 'Show output', arguments: [node] };
      if (node.kind === 'message' && node.command) item.command = { command: node.command.command, title: node.command.title, arguments: node.command.args ?? [] };
      return item;
    } catch (e) {
      this.hooks.onError?.('item', e);
      return new vscode.TreeItem('Unavailable', vscode.TreeItemCollapsibleState.None);
    }
  }

  private portGroup(box: Sandbox): Node {
    const node: Node = { kind: 'group', group: 'forwards', box };
    this.portGroups.set(box.id, node);
    return node;
  }

  /** Where an item is, so the status bar can show the folder's sandbox. */
  getParent(node: Node): Node | undefined {
    if (node.kind === 'sandbox') return { kind: 'section', section: 'sandboxes' };
    if (node.kind === 'section' && UNDER_MORE.includes(node.section)) return { kind: 'section', section: 'more' };
    return undefined;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    try {
      const client = this.client();
      if (!client) return [];
      if (!node) return TOP.map((section) => ({ kind: 'section', section }));
      switch (node.kind) {
        case 'section':
          if (node.section === 'more') return UNDER_MORE.map((section) => ({ kind: 'section', section }));
          return await this.cached(node.section, () => this.section(client, node.section));
        case 'sandbox':
          return [
            { kind: 'group', group: 'files', box: node.box },
            this.portGroup(node.box),
            { kind: 'group', group: 'ports', box: node.box },
            { kind: 'group', group: 'commands', box: node.box },
            { kind: 'group', group: 'processes', box: node.box },
            ...(await this.offerFor(node.box.id)),
          ];
        case 'group':
          return await this.guard(`${node.group} of ${node.box.id}`, () => this.group(client, node), node);
        case 'file':
          return await this.guard('folder', async () => {
            const entries = await client.sandboxes.listFiles(node.box.id, node.entry.path, { region: node.box.region });
            return entries.length ? sortFiles(entries).map((entry) => ({ kind: 'file', box: node.box, entry }) as Node) : [{ kind: 'message', text: 'Empty folder' } as Node];
          }, node);
        case 'lease':
          return await this.guard('commands of a lease', async () => {
            const runs = await client.buildHosts.listRuns(node.lease.id, node.lease.region ? { region: node.lease.region } : {});
            return runs.length ? runs.slice(0, 25).map((run) => ({ kind: 'leaserun', lease: node.lease, run }) as Node) : [{ kind: 'message', text: 'No commands yet' } as Node];
          }, node);
        case 'vault':
          return node.folder ? await this.guard('vault', () => this.vaultChildren(client, node.mount, node.path), node) : [];
        default:
          return [];
      }
    } catch (e) {
      // Nothing here may throw: a view that cannot read says so quietly.
      this.hooks.onError?.('view', e);
      return [{ kind: 'message', text: "Couldn't load", detail: 'Select to try again.', error: true, command: { command: 'sandscale.refresh', title: 'Retry' } }];
    }
  }

  /** One section's nodes, kept for CACHE_MS and read once at a time. */
  private async cached(key: SectionName, load: () => Promise<Node[]>): Promise<Node[]> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.nodes;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = (async () => {
      try {
        const nodes = await this.withRetry(load);
        this.cache.set(key, { at: this.now(), nodes });
        return nodes;
      } catch (e) {
        this.hooks.onError?.(key, e);
        return [{ kind: 'message', text: "Couldn't load. Retry", detail: `${loadHint(e)} Select to retry.`, error: true, command: { command: 'sandscale.retrySection', title: 'Retry', args: [key] } }] as Node[];
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  /** A nested read: one try more, then a quiet line in place of the children. */
  private async guard(where: string, load: () => Promise<Node[]>, parent: Node): Promise<Node[]> {
    try {
      return await this.withRetry(load);
    } catch (e) {
      this.hooks.onError?.(where, e);
      return [{ kind: 'message', text: "Couldn't load. Retry", detail: `${loadHint(e)} Select to retry.`, error: true, command: { command: 'sandscale.refreshNode', title: 'Retry', args: [parent] } }];
    }
  }

  private async withRetry<T>(load: () => Promise<T>): Promise<T> {
    try {
      return await load();
    } catch (e) {
      if (!retryable(e)) throw e;
      await (this.hooks.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(800);
      return await load();
    }
  }

  /** What failed in some regions only, in plain words (their text stays in the log). */
  private regionNote(pages: { region?: string; error?: unknown }[], what: string): Node[] {
    const failed = pages.filter((p) => p.error && !notServedThere(p.error));
    for (const p of pages) if (p.error) this.hooks.onError?.(`${what} in ${p.region ?? 'a region'}`, p.error);
    if (!failed.length) return [];
    const names = failed.map((p) => p.region ?? 'one region').join(', ');
    return [{ kind: 'message', text: `Not all regions answered (${names}). Retry`, detail: 'The rest is shown. Select to retry.', error: true, command: { command: 'sandscale.refresh', title: 'Retry' } }];
  }

  private async section(client: Sandscale, section: SectionName): Promise<Node[]> {
    switch (section) {
      case 'sandboxes': {
        const result = await client.sandboxes.list({ limit: 100 });
        const boxes = liveSandboxes(result.data.filter((b) => b && typeof b === 'object'));
        this.lastSandboxCount = boxes.length;
        this.live = this.live || boxes.some((b) => b.status !== 'paused');
        const regions = new Set(boxes.map((b) => b.region).filter(Boolean));
        const out: Node[] = boxes.map((box) => ({ kind: 'sandbox', box, ...(regions.size > 1 && box.region ? { badge: box.region } : {}) }) as Node);
        out.push(...this.regionNote(result.pages, 'sandboxes'));
        return boxes.length ? out : [{ kind: 'message', text: 'No sandboxes yet. Start one', detail: 'A sandbox is a clean cloud computer that starts in seconds.', command: { command: 'sandscale.createSandbox', title: 'New sandbox' } }, ...out];
      }
      case 'workspaces': {
        const result = await client.workspaces.list({ limit: 100 });
        const list = result.data.filter((ws) => ws && typeof ws === 'object' && ws.status !== 'deleted');
        const out: Node[] = list.map((ws) => ({ kind: 'workspace', ws }) as Node);
        this.live = this.live || list.some((w) => w.status === 'starting' || w.status === 'running');
        out.push(...this.regionNote(result.pages, 'workspaces'));
        return list.length ? out : [{ kind: 'message', text: 'No workspaces. Create one', detail: 'A workspace is a computer in the cloud you develop in.', command: { command: 'sandscale.createWorkspace', title: 'New workspace' } }, ...out];
      }
      case 'workstations': {
        const result = (await client.api.sandbox.workstationList({})) as { workstations?: (Workstation | null)[] };
        const list = (result?.workstations ?? []).filter((s): s is Workstation => !!s && typeof s === 'object' && s.state !== 'deleted');
        this.live = this.live || list.some((s) => s.state === 'running');
        return list.length ? list.map((station) => ({ kind: 'workstation', station }) as Node) : [{ kind: 'message', text: 'No workstations. Create one', detail: 'A workstation is a cloud computer with a desktop that sleeps when idle.', command: { command: 'sandscale.createWorkstation', title: 'New workstation' } }];
      }
      case 'leases': {
        const result = await client.buildHosts.list({ scope: 'mine', limit: 100 });
        const list = liveLeases(result.data.filter((l) => l && typeof l === 'object'));
        const out: Node[] = list.map((lease) => ({ kind: 'lease', lease }) as Node);
        this.live = this.live || list.length > 0;
        out.push(...this.regionNote(result.pages, 'build hosts'));
        return list.length ? out : [{ kind: 'message', text: 'No build hosts. Start one', detail: 'A build host is a large machine you lease for heavy builds.', command: { command: 'sandscale.startLease', title: 'Start a build host' } }, ...out];
      }
      case 'snapshots': {
        // Snapshots are served in one region (the US one): ask only there, never every region.
        const region = await this.usOnly(client);
        const result = await client.snapshots.list({ limit: 100, ...(region ? { region } : {}) });
        const out: Node[] = result.data.filter(Boolean).map((snap) => ({ kind: 'snapshot', snap }) as Node);
        this.live = this.live || result.data.some((s) => s?.status === 'creating');
        for (const p of result.pages) if (p.error) this.hooks.onError?.('snapshots', p.error);
        return out.length ? out : [{ kind: 'message', text: 'No snapshots', detail: 'Take a snapshot of a running sandbox to keep its files and start from them later.' }];
      }
      case 'templates': {
        const region = await this.usOnly(client);
        const result = await client.templates.list(region ? { region } : {});
        const out: Node[] = result.data.filter((t) => t && !t.builtin).map((tpl) => ({ kind: 'template', tpl }) as Node);
        for (const p of result.pages) if (p.error) this.hooks.onError?.('templates', p.error);
        return out.length ? out : [{ kind: 'message', text: 'No templates of your own. Create one', detail: 'A template is a prepared starting point for sandboxes.', command: { command: 'sandscale.createTemplate', title: 'New template' } }];
      }
      case 'vault': {
        const raw = (await client.api.vault.mountsList({})) as Record<string, unknown>;
        const mounts = vaultMounts(raw ?? {});
        return mounts.length ? mounts.map((mount) => ({ kind: 'vault', mount, path: '', name: mount, folder: true }) as Node) : [{ kind: 'message', text: 'No Vault mounts you can read' }];
      }
      default:
        return [];
    }
  }

  private usOnly(client: Sandscale): Promise<string | undefined> {
    this.usRegion ??= usOnlyRegion(client);
    return this.usRegion;
  }

  private async group(client: Sandscale, node: Extract<Node, { kind: 'group' }>): Promise<Node[]> {
    const region = node.box.region;
    switch (node.group) {
      case 'files': {
        const entries = await client.sandboxes.listFiles(node.box.id, '/workspace', { region });
        return entries.length ? sortFiles(entries).map((entry) => ({ kind: 'file', box: node.box, entry }) as Node) : [{ kind: 'message', text: '/workspace is empty' }];
      }
      case 'forwards': {
        const { forwards, listening } = this.portsOf(node.box.id);
        const nodes: Node[] = [...forwards.map((forward) => ({ kind: 'forward', box: node.box, forward }) as Node), ...listening.map((port) => ({ kind: 'listening', box: node.box, port }) as Node)];
        return nodes.length ? nodes : [{ kind: 'message', text: 'Forward a port...', detail: 'Reach a server in this sandbox at localhost on this computer.', command: { command: 'sandscale.forwardPort', title: 'Forward a port', args: [node] } }];
      }
      case 'ports': {
        const [ports, links] = await Promise.all([client.sandboxes.listPorts(node.box.id, { region }), client.sandboxes.listPreviewLinks(node.box.id, { region }).catch(() => [])]);
        const open = ports.filter((p) => p.status === 'open');
        if (!open.length) return [{ kind: 'message', text: 'No ports are open', detail: 'Make a preview link for a port your app listens on.', command: { command: 'sandscale.exposePort', title: 'Make a preview link', args: [node] } }];
        return open.map((exposure) => {
          const link = links.find((l) => l.port === exposure.port && l.status === 'active');
          return (link ? { kind: 'port', box: node.box, exposure, link } : { kind: 'port', box: node.box, exposure }) as Node;
        });
      }
      case 'commands': {
        const commands = (await client.sandboxes.listCommands(node.box.id, { region })).filter((c) => c.command[2] !== LISTENING);
        return commands.length ? commands.slice(0, 25).map((command) => ({ kind: 'command', box: node.box, command }) as Node) : [{ kind: 'message', text: 'No commands yet' }];
      }
      case 'processes': {
        const procs = await client.sandboxes.listProcesses(node.box.id, { region });
        return procs.length ? procs.slice(0, 25).map((proc) => ({ kind: 'process', box: node.box, proc }) as Node) : [{ kind: 'message', text: 'No background processes' }];
      }
    }
  }

  private async vaultChildren(client: Sandscale, mount: string, path: string): Promise<Node[]> {
    const names = vaultNames(await listVaultNames(client, mount, path));
    const out: Node[] = names.map((n) => {
      const folder = n.endsWith('/');
      const name = folder ? n.slice(0, -1) : n;
      return { kind: 'vault', mount, path: path ? `${path}/${name}` : name, name, folder } as Node;
    });
    return out.length ? out : [{ kind: 'message', text: 'Empty' }];
  }
}

/** The mounts a Vault mounts listing names (Vault's answer: `data` keyed by `mount/`, or `mounts`). */
export function vaultMounts(raw: Record<string, unknown>): string[] {
  const data = (raw.data && typeof raw.data === 'object' ? raw.data : raw.mounts && typeof raw.mounts === 'object' ? raw.mounts : raw) as Record<string, unknown>;
  const skip = new Set(['request_id', 'lease_id', 'renewable', 'lease_duration', 'warnings', 'wrap_info', 'auth', 'mounts', 'data']);
  const out: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    const mount = key.replace(/\/$/, '');
    if (!mount || skip.has(mount)) continue;
    const type = value && typeof value === 'object' ? (value as Record<string, unknown>).type : undefined;
    // Secrets live in KV engines; others (system, identity, cubbyhole) hold no names to list.
    if (typeof type === 'string' && !type.startsWith('kv')) continue;
    // Names are listed through the KV version 2 route (`metadata/`); a version 1 mount has another.
    const options = value && typeof value === 'object' ? ((value as Record<string, unknown>).options as Record<string, unknown> | undefined) : undefined;
    if (options && String(options.version) === '1') continue;
    out.push(mount);
  }
  return out;
}

/**
 * The names under a path of a KV mount. The typed operation takes a non-empty path only, so the
 * mount's own top level is read through the same route with the SDK's transport (names only, as the
 * operation: `list=true`).
 */
export async function listVaultNames(client: Sandscale, mount: string, path: string): Promise<Record<string, unknown>> {
  if (path) return (await client.api.vault.secretNamesList({ mount, path })) as Record<string, unknown>;
  return await client.transport.request<Record<string, unknown>>({ method: 'GET', path: `/api/v1/vault/${encodeURIComponent(mount)}/metadata/`, query: { list: 'true' } });
}

/** The names a Vault list answers: `data.keys`, as Vault's own API does. Values are never read. */
export function vaultNames(raw: Record<string, unknown>): string[] {
  const data = raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : raw;
  const keys = data.keys;
  return Array.isArray(keys) ? keys.map(String).sort() : [];
}

function sortFiles<T extends { isDir: boolean; name: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
}

export function idOf(node: Node): string {
  try {
    return idOfNode(node);
  } catch {
    return '';
  }
}

function idOfNode(node: Node): string {
  if (!node || typeof node !== 'object') return '';
  switch (node.kind) {
    case 'sandbox':
      return node.box.id;
    case 'workspace':
      return node.ws.id;
    case 'workstation':
      return node.station.id ?? '';
    case 'lease':
      return node.lease.id;
    case 'command':
      return node.command.runId;
    case 'snapshot':
      return node.snap.id;
    case 'template':
      return node.tpl.id;
    case 'process':
      return node.proc.processId;
    case 'leaserun':
      return node.run.id;
    case 'vault':
      return `${node.mount}/${node.path}`;
    case 'file':
      return node.entry.path;
    default:
      return '';
  }
}
