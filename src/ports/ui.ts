// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Forwarded ports in the editor's own surfaces: the "Forwarded ports" group of a sandbox, one status
// bar hint for a port nobody forwarded yet, and the commands of both. (The built-in Ports view takes
// entries from extensions only through a proposed API, which this extension does not use.)

import * as vscode from 'vscode';
import type { PreviewLink, Sandbox } from '@sandscale/sdk';
import type { App } from '../app';
import { guarded, region } from '../commands';
import { timeLeft, type Node } from '../model';
import { boxGone, type Runner } from '../run/runner';
import { endOf } from '../run/lifetime';
import { stepInput, stepPick } from '../steps';
import { safeLink } from '../urls';
import { declaredPorts, MAX_PORTS } from './declared';
import { Detector, worthSaying } from './detect';
import { Forwards, type BoxRef, type ForwardView } from './forwards';
import { connectionString } from './services';

const boxRef = (b: Sandbox): BoxRef => ({ id: b.id, ...(b.name ? { name: b.name } : {}), ...(b.region ? { region: b.region } : {}) });
const local = (f: ForwardView) => `http://localhost:${f.localPort}`;

export class Ports implements vscode.Disposable {
  readonly forwards: Forwards;
  readonly detector: Detector;
  private readonly hint: vscode.StatusBarItem;
  private readonly terminals = new Map<vscode.Terminal, () => void>();
  private readonly processes = new Set<() => void>();
  private readonly subs: vscode.Disposable[];

  constructor(private readonly app: App) {
    this.forwards = new Forwards({ client: () => app.client(), token: () => app.session.token(), log: (l) => app.log(l) });
    this.detector = new Detector({ client: () => app.client(), onChange: (id) => this.show(id), focused: () => vscode.window.state.focused });
    this.hint = vscode.window.createStatusBarItem('sandscale.ports', vscode.StatusBarAlignment.Left, 19);
    this.hint.name = 'Sandscale port';
    this.subs = [
      this.hint,
      this.forwards.onDidChange((id) => this.show(id)),
      vscode.window.onDidCloseTerminal((t) => {
        this.terminals.get(t)?.();
        this.terminals.delete(t);
      }),
    ];
    app.tree.portsOf = (id) => ({ forwards: this.forwards.of(id), listening: this.unforwarded(id) });
  }

  private unforwarded(id: string): number[] {
    const there = new Set(this.forwards.of(id).map((f) => f.port));
    return this.detector.of(id).filter((p) => !there.has(p));
  }

  private show(boxId: string): void {
    this.app.tree.refreshPorts(boxId);
    const open = this.detector.found.flatMap(({ box }) => this.unforwarded(box.id).filter(worthSaying).map((port) => ({ box, port })));
    const first = open[0];
    if (!first) {
      this.hint.hide();
      return;
    }
    this.hint.text = open.length === 1 ? `$(plug) ${first.port} is open in the box` : `$(plug) ${first.port} and ${open.length - 1} more are open in the box`;
    this.hint.tooltip = `A program in ${first.box.name || 'the sandbox'} listens on ${open.map((o) => o.port).join(', ')}. Click to reach ${open.length === 1 ? 'it' : 'one'} at localhost on this computer.`;
    this.hint.command = { command: 'sandscale.forwardPort', title: 'Forward', arguments: open.length === 1 ? [{ kind: 'listening', box: first.box, port: first.port }] : [{ kind: 'boxref', box: first.box }] };
    this.hint.show();
  }

  /** A run in the sandbox: its declared ports are forwarded while it runs, others are looked for. */
  duringRun(box: BoxRef, root: string, own: readonly number[], line: (text: string, failed?: boolean) => void): () => void {
    let over = false;
    let release: (() => void) | undefined;
    const looking = this.detector.hold(box);
    void declaredPorts(root).then((declared) => {
      if (!over) release = this.forwards.hold(box, [...new Set([...own, ...declared])].slice(0, MAX_PORTS), line);
    });
    return () => {
      over = true;
      looking();
      release?.();
    };
  }

  /** A terminal of this window in a sandbox: ports are looked for until it closes. */
  duringTerminal(t: vscode.Terminal, box: BoxRef): void {
    this.terminals.set(t, this.detector.hold(box));
  }

  /** A background process this window started: ports are looked for while it runs. */
  duringProcess(box: BoxRef, processId: string): void {
    const release = this.detector.hold(box);
    const t = setInterval(() => {
      const client = this.app.client();
      if (!client) return;
      client.sandboxes.listProcesses(box.id, region(box)).then(
        (all) => all.some((p) => p.processId === processId && p.state === 'running') || end(),
        (e) => boxGone(e) && end(),
      );
    }, 60_000);
    t.unref();
    const end = () => {
      clearInterval(t);
      this.processes.delete(end);
      release();
    };
    this.processes.add(end);
  }

  async close(): Promise<void> {
    for (const end of [...this.processes]) end();
    this.detector.dispose();
    await this.forwards.close();
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    void this.close();
  }
}

async function pickBox(app: App): Promise<BoxRef | undefined> {
  const client = app.requireClient();
  const [all, own] = await Promise.all([client.sandboxes.list({ limit: 100 }), app.folderBox?.(client).catch(() => undefined)]);
  const live = all.data.filter((b) => b.status === 'running');
  if (!live.length) throw new Error('No sandbox is running. Start your server with Run in Sandscale first.');
  live.sort((a, b) => Number(b.id === own?.id) - Number(a.id === own?.id));
  if (live.length === 1) return boxRef(live[0] as Sandbox);
  const r = await stepPick<Sandbox>({
    title: 'Forward a port of a sandbox',
    placeholder: 'Which sandbox?',
    items: live.map((b) => ({ label: app.tree.getTreeItem({ kind: 'sandbox', box: b }).label as string, description: [b.id === own?.id ? "this folder's sandbox" : '', timeLeft(endOf(b) ? new Date(endOf(b) as number) : undefined, Date.now())].filter(Boolean).join(', '), value: b, available: true })),
  });
  return r && r !== 'back' ? boxRef(r.value) : undefined;
}

async function pickPort(ports: Ports, box: BoxRef): Promise<number | undefined> {
  const title = `Forward a port of ${box.name || 'the sandbox'}`;
  const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Sandscale: looking for open ports' }, () => ports.detector.look(box).catch(() => [] as number[]));
  if (found.length) {
    const there = new Map(ports.forwards.of(box.id).map((f) => [f.port, f]));
    const r = await stepPick<number>({
      title,
      active: found.find((p) => !there.has(p)) ?? 0,
      placeholder: 'Reached at localhost on this computer, by you only',
      items: [
        ...found.map((p) => {
          const f = there.get(p);
          return { label: `$(plug) ${p}`, description: f ? `already at localhost:${f.localPort}` : 'open in the sandbox', value: p, available: !f, ...(f ? { reason: `already at localhost:${f.localPort}` } : {}) };
        }),
        { label: '$(edit) Another port...', value: 0, available: true },
      ],
    });
    if (!r || r === 'back') return undefined;
    if (r.value) return r.value;
  }
  const typed = await stepInput({
    title,
    prompt: found.length ? 'The port your server listens on in the sandbox' : 'No server is listening in the sandbox yet. Which port will yours use?',
    placeholder: '3000',
    validate: (v) => (/^\d{1,5}$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 65535 ? undefined : 'A port number from 1 to 65535'),
  });
  return typed && typed !== 'back' ? Number(typed.value) : undefined;
}

export function registerPorts(app: App, runner: Runner): { ports: Ports; disposables: vscode.Disposable[] } {
  const ports = new Ports(app);
  runner.duringRun = (box, spec, line) => ports.duringRun(box, spec.folder.uri.fsPath, spec.ports ?? [], line);
  app.processStarted = (b, id) => ports.duringProcess(b, id);
  app.terminalOpened = (t, b) => ports.duringTerminal(t, b);
  const reg = (id: string, fn: (...args: never[]) => Promise<unknown>) => vscode.commands.registerCommand(id, guarded(app, fn));
  const say = (text: string) => void vscode.window.setStatusBarMessage(`Sandscale: ${text}`, 5000);
  const entry = (node: Node | undefined) => (node?.kind === 'forward' ? ports.forwards.get(node.forward.id) : undefined);

  const disposables = [
    ports,
    reg('sandscale.forwardPort', async (node?: Node | { kind: 'boxref'; box: BoxRef }) => {
      app.requireClient();
      const at = node && 'box' in node && node.box ? node.box : undefined;
      const box: BoxRef | undefined = at ? { id: at.id, ...(at.name ? { name: at.name } : {}), ...(at.region ? { region: at.region } : {}) } : await pickBox(app);
      if (!box) return;
      const port = node?.kind === 'listening' ? node.port : node?.kind === 'port' ? node.exposure.port : await pickPort(ports, box);
      if (!port) return;
      const f = await ports.forwards.forward(box, port);
      say(`port ${port} of the sandbox is at localhost:${f.localPort}`);
    }),
    reg('sandscale.openForward', async (node: Node) => {
      const f = entry(node);
      // Through the editor, so that it also works when this extension runs on a remote computer.
      if (f) await vscode.env.openExternal(await vscode.env.asExternalUri(vscode.Uri.parse(local(f))));
    }),
    reg('sandscale.copyForward', async (node: Node) => {
      const f = entry(node);
      if (!f) return;
      const text = f.service ? connectionString(f.service, f.localPort) : local(f);
      await vscode.env.clipboard.writeText(text);
      say(`${text} copied`);
    }),
    reg('sandscale.stopForward', async (node: Node) => {
      const f = entry(node);
      if (!f) return;
      await ports.forwards.stop(f.id);
      say(`port ${f.port} is no longer forwarded`);
    }),
    reg('sandscale.shareForward', async (node: Node) => {
      const f = entry(node);
      if (!f) return;
      const client = app.requireClient();
      const at = region(f.box);
      const offered = await client.sandboxes.previewVisibilities(f.box.id, at);
      let visibility: 'team' | 'public' = 'team';
      if (offered.includes('public')) {
        const r = await stepPick<'team' | 'public'>({
          title: `Share port ${f.port}`,
          placeholder: 'Who may open the link? It ends in an hour.',
          items: [
            { label: 'Team', description: 'members of your organization, signed in', value: 'team', available: true },
            { label: 'Public', description: 'anyone with the link, without signing in', value: 'public', available: true },
          ],
        });
        if (!r || r === 'back') return;
        visibility = r.value;
      }
      const there = (await client.sandboxes.listPreviewLinks(f.box.id, at).catch(() => [] as PreviewLink[])).find((l) => l.status === 'active' && l.visibility === visibility && (l.exposureId ? l.exposureId === f.exposureId : l.port === f.port));
      const made = there ?? (await client.sandboxes.createPreviewLink(f.box.id, f.exposureId, { visibility, ...at }));
      const link = safeLink(made.url);
      if (!link) throw new Error('Sandscale gave a link this editor will not use.');
      await vscode.env.clipboard.writeText(link);
      app.tree.refreshPorts(f.box.id);
      const left = timeLeft(made.expiresAt, Date.now());
      say(`${visibility} link for port ${f.port} copied${left ? `, ${left}` : ''}`);
    }),
  ];
  return { ports, disposables };
}
