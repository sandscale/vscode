// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import * as vscode from 'vscode';
import type { Sandscale } from '@sandscale/sdk';
import { makeClient } from './client';
import { Session } from './session';
import { ResourcesProvider } from './tree';
import { checkOrigin } from './urls';
import { readNotices, statusText, signedOutStatus, toastWorthy, markRead, type Notice } from './status';
import { errorLine, explain, type Node } from './model';

export interface Settings {
  apiUrl: string;
  signInUrl: string;
  consoleUrl: string;
  mcpUrl: string;
  desktopUrl: string;
  desktopBrowser: 'auto' | 'simple' | 'external';
  region: string;
  template: string;
  keepSandbox: boolean;
  refreshSeconds: number;
}

export function readSettings(): Settings {
  const c = vscode.workspace.getConfiguration('sandscale');
  return {
    apiUrl: c.get<string>('apiUrl', 'https://api.sandscale.dev'),
    signInUrl: c.get<string>('signInUrl', 'https://auth.sandscale.dev'),
    consoleUrl: c.get<string>('consoleUrl', 'https://cloud.sandscale.dev'),
    mcpUrl: c.get<string>('mcpUrl', 'https://mcp.sandscale.dev/mcp'),
    desktopUrl: c.get<string>('desktopUrl', 'https://desktop.sandscale.dev'),
    desktopBrowser: c.get<'auto' | 'simple' | 'external'>('desktopBrowser', 'auto'),
    region: c.get<string>('region', ''),
    template: c.get<string>('template', ''),
    keepSandbox: c.get<boolean>('keepSandbox', true),
    refreshSeconds: Math.max(15, c.get<number>('refreshSeconds', 60)),
  };
}

/**
 * Error toasts, at most one of each kind a minute: the same failure repeating (a slow section, a
 * lost connection) is logged each time and announced once. Inline messages in the view come first.
 */
export class Notifier {
  private readonly last = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Shows an error message with buttons, or nothing when this kind was shown within a minute. */
  async error(key: string, text: string, ...buttons: string[]): Promise<string | undefined> {
    const t = this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < 60_000) return undefined;
    this.last.set(key, t);
    return vscode.window.showErrorMessage(`Sandscale: ${text}`, ...buttons);
  }
}

/** The extension's state: the session, the SDK client and the views that read through it. */
export class App implements vscode.Disposable {
  readonly session: Session;
  readonly tree: ResourcesProvider;
  readonly notify = new Notifier();
  /** The view, once registered, so a slow refresh can tell whether anyone is looking. */
  treeView?: vscode.TreeView<Node>;
  readonly statusItem: vscode.StatusBarItem;
  readonly output: vscode.OutputChannel;
  private clientCache?: Sandscale;
  /** Set by the MCP provider: tells the editor the offered servers changed. */
  mcpChanged?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private notices: Notice[] = [];
  private readonly seen = new Set<string>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    readonly context: vscode.ExtensionContext,
    readonly version: string,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  ) {
    this.output = vscode.window.createOutputChannel('Sandscale');
    this.session = new Session(context.secrets, context.globalState, () => checkOrigin(readSettings().signInUrl, 'sandscale.signInUrl'), fetchImpl);
    this.tree = new ResourcesProvider(() => this.client(), { onError: (where, e) => this.log(`${where}: ${explain(e).details}`) });
    this.statusItem = vscode.window.createStatusBarItem('sandscale.status', vscode.StatusBarAlignment.Left, 20);
    this.statusItem.name = 'Sandscale';
    this.statusItem.command = 'sandscale.resources.focus';
    this.disposables.push(
      this.output,
      this.statusItem,
      this.session.onDidChange(() => this.onSessionChanged()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sandscale')) {
          this.clientCache = undefined;
          this.schedule();
          this.refreshAll();
        }
      }),
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) void this.refreshStatus();
      }),
    );
  }

  /** The SDK client while signed in; undefined when signed out or the settings are invalid. */
  client(): Sandscale | undefined {
    if (!this.session.user) return undefined;
    if (!this.clientCache) {
      try {
        this.clientCache = makeClient(this.session, { apiUrl: readSettings().apiUrl }, this.version, this.fetchImpl);
      } catch (e) {
        this.log(`Settings: ${errorLine(e)}`);
        return undefined;
      }
    }
    return this.clientCache;
  }

  /** The client, or a message to sign in. */
  requireClient(): Sandscale {
    const c = this.client();
    if (!c) throw new Error('Sign in to Sandscale first.');
    return c;
  }

  log(line: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${line}`);
  }

  async start(): Promise<void> {
    await this.onSessionChanged();
  }

  private async onSessionChanged(): Promise<void> {
    this.clientCache = undefined;
    const signedIn = this.session.user !== undefined;
    await vscode.commands.executeCommand('setContext', 'sandscale.signedIn', signedIn);
    this.tree.refresh();
    if (signedIn) {
      this.statusItem.command = 'sandscale.resources.focus';
      this.statusItem.text = '$(cloud) Sandscale';
      this.statusItem.tooltip = `Signed in as ${this.session.user?.email ?? ''}. Click to open the Sandscale view.`;
      this.statusItem.show();
      this.schedule();
      void this.refreshStatus();
    } else {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      const s = signedOutStatus();
      this.statusItem.command = 'sandscale.signIn';
      this.statusItem.text = s.text;
      this.statusItem.tooltip = s.tooltip;
      this.statusItem.show();
    }
  }

  private schedule(): void {
    if (this.timer) clearInterval(this.timer);
    if (!this.session.user) return;
    // A slow refresh, only while the window has focus and the view is open: the status line always,
    // the view's sections only when something in them is running or changing.
    this.timer = setInterval(() => {
      if (!vscode.window.state.focused) return;
      void this.refreshStatus();
      if (this.treeView?.visible !== false && this.tree.live) {
        this.tree.live = false;
        this.tree.refresh();
      }
    }, readSettings().refreshSeconds * 1000);
  }

  refreshAll(): void {
    if (!this.session.user) return;
    this.tree.refresh();
    void this.refreshStatus();
  }

  get unreadNotices(): Notice[] {
    return this.notices;
  }

  async refreshStatus(): Promise<void> {
    const client = this.client();
    if (!client) return;
    try {
      const [caps, notices] = await Promise.all([client.capabilities(), readNotices(client).catch(() => this.notices)]);
      this.notices = notices;
      const s = statusText(caps, notices.length);
      this.statusItem.text = s.text;
      this.statusItem.tooltip = `${s.tooltip}\nSigned in as ${this.session.user?.email ?? ''}`;
      for (const n of toastWorthy(notices, this.seen)) void this.toast(client, n);
      for (const n of notices) this.seen.add(n.id);
    } catch (e) {
      this.statusItem.text = '$(cloud) Sandscale $(warning)';
      this.statusItem.tooltip = `Sandscale: ${errorLine(e)}`;
    }
  }

  private async toast(client: Sandscale, n: Notice): Promise<void> {
    const open = n.link ? 'Open' : undefined;
    const choice = await vscode.window.showInformationMessage(`Sandscale: ${n.title}`, ...(open ? [open] : []), 'Dismiss');
    if (choice === 'Open' && n.link) await this.openConsole(n.link);
    if (choice) await markRead(client, n.id).catch(() => undefined);
  }

  async openConsole(path: string): Promise<void> {
    const base = checkOrigin(readSettings().consoleUrl, 'sandscale.consoleUrl');
    await vscode.env.openExternal(vscode.Uri.parse(`${base}${path.startsWith('/') ? path : `/${path}`}`));
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}
