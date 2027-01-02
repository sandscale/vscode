// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Connects the folder's running box to this computer by itself: its declared services and the
// project's ports, each at a local port, with one status bar entry and no pop-ups beyond the one
// question asked the first time.

import * as vscode from 'vscode';
import type { Sandbox } from '@sandscale/sdk';
import type { App } from '../app';
import { guarded } from '../commands';
import { readProject } from '../defaults/read';
import { errorLine, type Node } from '../model';
import type { BoxRef, ForwardView } from './forwards';
import type { Ports } from './ui';
import { connectionString, DATABASE_TOOLS, describe, templateService, type Described, type ProjectServices } from './services';

/** The port policy's default bound of open exposures of one box. */
const MAX_PER_BOX = 8;
const ASKED = 'sandscale.connectServices.answer';
const SETTING = 'connectServices';

type Forward = ForwardView & { box: BoxRef };

export class Connector implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  /** Boxes already connected, or whose services a person disconnected: not connected again by itself. */
  private readonly done = new Set<string>();
  private busy = false;
  private readonly sub: vscode.Disposable;

  constructor(private readonly app: App, private readonly ports: Ports, private readonly state: vscode.Memento) {
    this.item = vscode.window.createStatusBarItem('sandscale.services', vscode.StatusBarAlignment.Left, 18);
    this.item.name = 'Sandscale services';
    this.item.command = 'sandscale.services';
    this.sub = ports.forwards.onDidChange(() => this.show());
  }

  private get connected(): Forward[] {
    return this.ports.forwards.all.filter((f) => f.service);
  }

  private show(): void {
    const all = this.connected;
    if (!all.length) return this.item.hide();
    const trouble = all.some((f) => f.state !== 'forwarding');
    this.item.text = `$(${trouble ? 'debug-disconnect' : 'plug'}) ${all.length === 1 ? `${all[0]?.service?.name} at ${all[0]?.localPort}` : `${all.length} services`}`;
    this.item.tooltip = `${all.map((f) => `${f.service?.name}: ${connectionString(f.service as Described, f.localPort)}${f.state === 'forwarding' ? '' : ` (${f.note ?? f.state})`}`).join('\n')}\nClick to copy, open or disconnect.`;
    this.item.show();
  }

  /** Whether to connect by itself; the first time, and only without a setting of their own, the person is asked. */
  private async allowed(count: number): Promise<boolean> {
    const config = vscode.workspace.getConfiguration('sandscale');
    const set = config.inspect<boolean>(SETTING);
    const value = set?.workspaceValue ?? set?.globalValue;
    if (value !== undefined) return value;
    const answer = this.state.get<boolean>(ASKED);
    if (answer !== undefined) return answer;
    const yes = 'Connect automatically';
    const choice = await vscode.window.showInformationMessage(
      `Sandscale: this folder's sandbox offers ${count === 1 ? 'a service' : `${count} services`}. Reach them at localhost on this computer (only you) whenever it runs?`,
      yes,
      'Not now',
    );
    if (choice === undefined) return false;
    await this.state.update(ASKED, choice === yes);
    return choice === yes;
  }

  /** The services to connect: declared by the box, by the project and by the box's template. */
  async servicesOf(box: Sandbox): Promise<Described[]> {
    const client = this.app.requireClient();
    const answer = await client.transport
      .request<{ services?: { name?: unknown; port?: unknown }[] }>({ method: 'GET', path: `/api/v1/sandbox/instances/${encodeURIComponent(box.id)}/services`, ...(box.region ? { region: box.region } : {}) })
      .catch(() => undefined);
    const declared = (answer?.services ?? []).flatMap((s) => (typeof s.port === 'number' && typeof s.name === 'string' ? [{ name: s.name.slice(0, 32), port: s.port }] : []));
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    let project: ProjectServices = { services: [], ignored: [] };
    // A repository's file speaks only in a trusted folder.
    if (root?.scheme === 'file' && vscode.workspace.isTrusted) project = (await readProject(root.fsPath))?.connect ?? project;
    const template = box.template ?? box.templateId;
    const t = templateService(template);
    const ports = [...new Set([...declared.map((s) => s.port), ...project.services.map((s) => s.port), ...(t ? [t.port] : [])])].filter((p) => !project.ignored.includes(p));
    return ports.slice(0, MAX_PER_BOX).map((p) => describe(p, [...project.services, ...declared], template));
  }

  /** Called when the folder's box is known to run. Quiet: what cannot be connected is a line in the log. */
  async folderBox(box: Sandbox): Promise<void> {
    if (box.status !== 'running' || this.busy || this.done.has(box.id)) return;
    this.busy = true;
    try {
      const services = await this.servicesOf(box);
      if (!services.length || !(await this.allowed(services.length))) return;
      this.done.add(box.id);
      await this.connect(box, services);
    } catch (e) {
      this.app.log(`Services of ${box.id} not connected: ${errorLine(e)}`);
    } finally {
      this.busy = false;
    }
  }

  async connect(box: Sandbox, services: Described[]): Promise<Forward[]> {
    const ref: BoxRef = { id: box.id, ...(box.name ? { name: box.name } : {}), ...(box.region ? { region: box.region } : {}) };
    for (const s of services) {
      try {
        await this.ports.forwards.connect(ref, s);
      } catch (e) {
        this.app.log(`${s.name} (port ${s.port}) is not connected: ${errorLine(e)}`);
      }
    }
    this.show();
    return this.connected.filter((f) => f.box.id === box.id);
  }

  async copy(f: Forward): Promise<void> {
    const text = f.service ? connectionString(f.service, f.localPort) : `http://localhost:${f.localPort}`;
    await vscode.env.clipboard.writeText(text);
    const vault = f.service?.vault;
    void vscode.window.setStatusBarMessage(`Sandscale: ${text} copied${vault ? `; the password is in Vault at ${vault.path}, field ${vault.field}` : ''}`, 8000);
  }

  /** Hands the connection to an installed database extension through its URI handler. */
  async openIn(f: Forward): Promise<void> {
    const tool = f.service && DATABASE_TOOLS[f.service.kind];
    if (!tool || !vscode.extensions.getExtension(tool.extension)) return this.copy(f);
    const link = tool.link(f.service as Described, f.localPort);
    await vscode.env.openExternal(vscode.Uri.from({ scheme: vscode.env.uriScheme, authority: tool.extension, path: link.path, query: link.query }));
  }

  /** The list behind the status bar entry. */
  async pick(): Promise<void> {
    const items = this.connected.flatMap((f) => {
      const s = f.service as Described;
      const tool = DATABASE_TOOLS[s.kind];
      const head = { label: s.name, kind: vscode.QuickPickItemKind.Separator };
      return [
        head,
        { label: '$(copy) Copy connection string', description: connectionString(s, f.localPort), run: () => this.copy(f) },
        ...(s.kind === 'http' || s.kind === 'https' ? [{ label: '$(globe) Open in browser', description: connectionString(s, f.localPort), run: () => this.browse(f) }] : []),
        ...(tool && vscode.extensions.getExtension(tool.extension) ? [{ label: `$(database) Open in ${tool.label}`, description: s.name, run: () => this.openIn(f) }] : []),
        { label: '$(close) Disconnect', description: s.name, run: () => this.ports.forwards.stop(f.id) },
      ];
    });
    if (!items.length) {
      void vscode.window.setStatusBarMessage('Sandscale: no service is connected', 5000);
      return;
    }
    const choice = await vscode.window.showQuickPick(items, { title: 'Services of your sandbox, on this computer' });
    await (choice as { run?: () => Promise<unknown> } | undefined)?.run?.();
  }

  private async browse(f: Forward): Promise<void> {
    await vscode.env.openExternal(await vscode.env.asExternalUri(vscode.Uri.parse(connectionString(f.service as Described, f.localPort))));
  }

  dispose(): void {
    this.sub.dispose();
    this.item.dispose();
  }
}

export function registerServices(app: App, ports: Ports, state: vscode.Memento): { connector: Connector; disposables: vscode.Disposable[] } {
  const connector = new Connector(app, ports, state);
  app.folderBoxSeen = (box) => void connector.folderBox(box);
  const reg = (id: string, fn: (...args: never[]) => Promise<unknown>) => vscode.commands.registerCommand(id, guarded(app, fn));
  const entry = (node: Node | undefined) => (node?.kind === 'forward' ? ports.forwards.get(node.forward.id) : undefined);
  return {
    connector,
    disposables: [
      connector,
      reg('sandscale.services', () => connector.pick()),
      reg('sandscale.connectBox', async (node?: Node) => {
        const box = node && 'box' in node ? (node.box as Sandbox) : await app.folderBox?.(app.requireClient());
        if (!box) throw new Error('This folder has no running sandbox. Start one with Run in Sandscale, or pick a sandbox in the view.');
        const services = await connector.servicesOf(box);
        if (!services.length) throw new Error('This sandbox declares no service. Use Forward a Port, or add forwardPorts to devcontainer.json.');
        await connector.connect(box, services);
        await connector.pick();
      }),
      reg('sandscale.openDatabase', async (node: Node) => {
        const f = entry(node);
        if (f) await connector.openIn(f);
      }),
    ],
  };
}
