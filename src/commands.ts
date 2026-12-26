// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ApprovalPendingError } from '@sandscale/sdk';
import { readSettings, type App } from './app';
import { fileUri, MAX_OPEN_BYTES, runUri } from './documents';
import { mcpHost } from './mcp';
import { DesktopCancelled } from './desktop';
import { bytes, explain, personRequiredText, present, type Node } from './model';
import { deviceSignIn, loopbackSignIn } from './oauth';
import { clientFor } from './signinpage';
import { NotSignedInError } from './session';
import { markRead } from './status';
import { SessionTerminal } from './terminal';
import { idOf } from './tree';
import { checkOrigin, safeLink } from './urls';

type Handler = (...args: never[]) => unknown;

/** Runs a command; a refusal or failure becomes one short message in plain words, with the details in the output. */
export function guarded(app: App, fn: (...args: never[]) => Promise<unknown>): Handler {
  return async (...args: never[]) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (e instanceof ApprovalPendingError) {
        const link = safeLink(e.consoleUrl);
        void vscode.window.showInformationMessage(`Sandscale is waiting for your approval: ${e.message}`, ...(e.consoleUrl ? ['Open approvals'] : [])).then((c) => (c && link ? vscode.env.openExternal(vscode.Uri.parse(link)) : undefined));
        return undefined;
      }
      if (e && typeof e === 'object' && (e as { code?: unknown }).code === 'elevation_required') {
        // A sensitive action: Sandscale wants the person re-verified, and the proof belongs to the one
        // request it is for. The editor has no re-verification flow, so it does not retry: the
        // person does this action in the console.
        void app.notify.error('elevation', 'Sandscale asks you to confirm it is you for this action, and the editor cannot do that check. Do this action in the console.', 'Open the console').then((c) => (c ? app.openConsole('/') : undefined));
        return undefined;
      }
      const personText = personRequiredText(e);
      if (personText) {
        void app.notify.error('person_required', personText, 'Sign in').then((c) => (c ? vscode.commands.executeCommand('sandscale.signIn') : undefined));
        return undefined;
      }
      if (e instanceof NotSignedInError) {
        void vscode.window.showWarningMessage(e.message, 'Sign in').then((c) => (c ? vscode.commands.executeCommand('sandscale.signIn') : undefined));
        return undefined;
      }
      if (e instanceof DesktopCancelled) return undefined;
      const x = explain(e);
      app.log(x.details);
      const buttons = [...(x.signIn ? ['Sign in'] : []), ...(x.billing ? ['Open billing'] : []), 'Show details'];
      // The message waits for the person's choice on its own: the command is already finished.
      void app.notify.error(x.key, x.text, ...buttons).then((choice) => {
        if (choice === 'Sign in') return vscode.commands.executeCommand('sandscale.signIn');
        if (choice === 'Open billing') return app.openConsole('/billing');
        if (choice === 'Show details') app.output.show(true);
        return undefined;
      });
      return undefined;
    }
  };
}

export function region(node: { region?: string }): { region?: string } {
  return node.region ? { region: node.region } : {};
}

export function nodeName(node: Node): string {
  return present(node).label;
}

export async function confirm(message: string, action: string, detail?: string): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(message, { modal: true, ...(detail ? { detail } : {}) }, action);
  return choice === action;
}

export function registerCommands(app: App): vscode.Disposable[] {
  const reg = (id: string, fn: (...args: never[]) => Promise<unknown>) => vscode.commands.registerCommand(id, guarded(app, fn));
  const done = (text: string) => {
    void vscode.window.setStatusBarMessage(`Sandscale: ${text}`, 4000);
    app.refreshAll();
  };

  return [
    reg('sandscale.signIn', async (why?: { forRun?: boolean }) => {
      const d = await app.session.endpoints();
      // In a remote window the browser cannot reach this machine's loopback: use a code.
      if (vscode.env.remoteName) {
        await vscode.commands.executeCommand('sandscale.signInWithCode');
        return;
      }
      const tokens = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Signing in to Sandscale in your browser', cancellable: true },
        (_p, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          return loopbackSignIn(d, { openBrowser: (url) => Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url, true))), signal: abort.signal, client: clientFor(vscode.env.appName) });
        },
      );
      const user = await app.session.adopt(tokens);
      app.refreshAll();
      // A run asked for it: it goes on, and its output is what the person wants to see.
      if (why?.forRun) return;
      void vscode.window.showInformationMessage(`Sandscale: signed in as ${user.email}.`, 'New sandbox').then((c) => (c ? vscode.commands.executeCommand('sandscale.createSandbox') : undefined));
    }),
    reg('sandscale.signInWithCode', async () => {
      const d = await app.session.endpoints();
      const tokens = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Signing in to Sandscale', cancellable: true },
        (progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          return deviceSignIn(d, {
            signal: abort.signal,
            show: (code) => {
              progress.report({ message: `Enter the code ${code.userCode} at ${code.verificationUri}` });
              void vscode.env.clipboard.writeText(code.userCode);
              void vscode.window
                .showInformationMessage(`Your Sandscale sign-in code is ${code.userCode} (copied). Enter it on the page that opens.`, 'Open the Page')
                .then((choice) => {
                  if (choice) void vscode.env.openExternal(vscode.Uri.parse(code.verificationUriComplete ?? code.verificationUri, true));
                });
            },
          });
        },
      );
      const user = await app.session.adopt(tokens);
      app.refreshAll();
      void vscode.window.showInformationMessage(`Sandscale: signed in as ${user.email}.`, 'New sandbox').then((c) => (c ? vscode.commands.executeCommand('sandscale.createSandbox') : undefined));
    }),
    reg('sandscale.signOut', async () => {
      await app.session.signOut();
      void vscode.window.setStatusBarMessage('Sandscale: signed out', 4000);
    }),
    reg('sandscale.refresh', async () => app.refreshAll()),
    reg('sandscale.retrySection', async (section: string) => app.tree.retry(section as never)),
    reg('sandscale.refreshNode', async (node: Node) => app.tree.refresh(node)),
    reg('sandscale.stop', async (node: Node) => {
      const client = app.requireClient();
      const name = nodeName(node);
      switch (node.kind) {
        case 'sandbox':
          if (!(await confirm(`Stop the sandbox ${name}?`, 'Stop', 'The sandbox ends and its disk is removed. Take a snapshot first to keep /workspace.'))) return;
          await client.sandboxes.stop(node.box.id, region(node.box));
          return done(`stopped ${name}`);
        case 'workspace':
          await client.workspaces.stop(node.ws.id, region(node.ws));
          return done(`stopping ${name}`);
        case 'workstation':
          if (!(await confirm(`Stop the workstation ${name}?`, 'Stop', 'It stops without keeping its memory; its disk is kept.'))) return;
          await client.api.sandbox.workstationStop({ id: node.station.id ?? '' });
          return done(`stopping ${name}`);
        case 'lease':
          if (!(await confirm(`Release the build host lease ${name}?`, 'Release', 'The host is wiped and returned to its pool.'))) return;
          await client.buildHosts.stop(node.lease.id, region(node.lease));
          return done(`released ${name}`);
        default:
          return undefined;
      }
    }),
    reg('sandscale.start', async (node: Node) => {
      const client = app.requireClient();
      if (node.kind === 'workspace') {
        await client.workspaces.start(node.ws.id, region(node.ws));
        return done(`starting ${nodeName(node)}`);
      }
      if (node.kind === 'workstation') {
        await client.api.sandbox.workstationWake({ id: node.station.id ?? '' });
        return done(`starting ${nodeName(node)}`);
      }
      return undefined;
    }),
    reg('sandscale.pause', async (node: Node) => {
      const client = app.requireClient();
      if (node.kind === 'sandbox') {
        await client.sandboxes.pause(node.box.id, region(node.box));
        return done(`paused ${nodeName(node)}`);
      }
      if (node.kind === 'workstation') {
        await client.api.sandbox.workstationSleep({ id: node.station.id ?? '' });
        return done(`${nodeName(node)} goes to sleep`);
      }
      return undefined;
    }),
    reg('sandscale.resume', async (node: Node) => {
      const client = app.requireClient();
      if (node.kind === 'sandbox') {
        await client.sandboxes.resume(node.box.id, region(node.box));
        return done(`resumed ${nodeName(node)}`);
      }
      if (node.kind === 'workstation') {
        await client.api.sandbox.workstationWake({ id: node.station.id ?? '' });
        return done(`waking ${nodeName(node)}`);
      }
      return undefined;
    }),
    reg('sandscale.fork', async (node: Node) => {
      if (node.kind !== 'sandbox') return;
      const client = app.requireClient();
      const answer = await vscode.window.showInputBox({
        title: `Fork ${nodeName(node)}`,
        prompt: 'How many copies? Each is a sandbox of its own with a copy of the memory and disk.',
        value: '1',
        validateInput: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 64 ? undefined : 'A number from 1 to 64 (the server sets the limit)'),
      });
      if (!answer) return;
      const fork = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Forking ${nodeName(node)}` }, () =>
        client.sandboxes.fork(node.box.id, { count: Number(answer), ...region(node.box) }),
      );
      for (const n of fork.notices) app.log(`fork ${fork.id}: ${n.message}`);
      done(`fork ${fork.status}: ${fork.started} of ${fork.requested} started`);
    }),
    reg('sandscale.snapshot', async (node: Node) => {
      if (node.kind !== 'sandbox') return;
      const client = app.requireClient();
      const label = await vscode.window.showInputBox({ title: `Snapshot of ${nodeName(node)}`, prompt: 'A label for the snapshot of /workspace (optional)' });
      if (label === undefined) return;
      const snap = await client.sandboxes.snapshot(node.box.id, { ...(label ? { label } : {}), ...region(node.box) });
      done(`snapshot ${snap.id} ${snap.status}`);
    }),
    reg('sandscale.openTerminal', async (node: Node) => {
      if (node.kind !== 'sandbox') return;
      const client = app.requireClient();
      const pty = new SessionTerminal(client, node.box.id, node.box.region);
      const terminal = vscode.window.createTerminal({ name: `Sandscale: ${nodeName(node)}`, pty, iconPath: new vscode.ThemeIcon('vm') });
      app.terminalOpened?.(terminal, node.box);
      terminal.show();
    }),
    reg('sandscale.showLogs', async (node: Node) => {
      if (node.kind !== 'command') return;
      const doc = await vscode.workspace.openTextDocument(runUri(node.command.runId, node.box.id, node.box.region));
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    reg('sandscale.openFile', async (node: Node) => {
      if (node.kind !== 'file') return;
      if (node.entry.size !== undefined && node.entry.size > MAX_OPEN_BYTES) {
        throw new Error(`${node.entry.name} is ${bytes(node.entry.size)}, too large to open here. Use Save a Copy.`);
      }
      const doc = await vscode.workspace.openTextDocument(fileUri(node.box.id, node.entry.path, node.box.region));
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    reg('sandscale.downloadFile', async (node: Node) => {
      if (node.kind !== 'file') return;
      const client = app.requireClient();
      const target = await vscode.window.showSaveDialog({ title: `Save a copy of ${node.entry.name}`, defaultUri: vscode.Uri.file(path.join(os.homedir(), node.entry.name)) });
      if (!target) return;
      const data = await client.sandboxes.readFile(node.box.id, node.entry.path, region(node.box));
      await fs.writeFile(target.fsPath, data);
      done(`saved ${node.entry.name} (${bytes(data.byteLength)})`);
    }),
    reg('sandscale.exposePort', async (node: Node) => {
      const box = node.kind === 'group' || node.kind === 'sandbox' || node.kind === 'port' ? node.box : undefined;
      if (!box) return;
      const client = app.requireClient();
      const port = await vscode.window.showInputBox({
        title: 'Make a preview link',
        prompt: 'The port your app listens on in the sandbox',
        ...(node.kind === 'port' ? { value: String(node.exposure.port) } : {}),
        validateInput: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535 ? undefined : 'A port number'),
      });
      if (!port) return;
      const visibility = await vscode.window.showQuickPick(
        [
          { label: 'team', description: 'People of your organization, signed in' },
          { label: 'public', description: 'Anyone with the link (if your organization allows it)' },
        ],
        { title: 'Who may open the link' },
      );
      if (!visibility) return;
      const url = await client.sandboxes.previewUrl(box.id, Number(port), { visibility: visibility.label as 'team' | 'public', ...region(box) });
      const link = safeLink(url);
      done(`preview link for port ${port}`);
      if (link) {
        const choice = await vscode.window.showInformationMessage(`Preview link for port ${port}: ${link}`, 'Open', 'Copy');
        if (choice === 'Open') await vscode.env.openExternal(vscode.Uri.parse(link, true));
        if (choice === 'Copy') await vscode.env.clipboard.writeText(link);
      }
    }),
    reg('sandscale.openPreview', async (node: Node) => {
      if (node.kind !== 'port' || !node.link) return;
      const link = safeLink(node.link.url);
      if (link) await vscode.env.openExternal(vscode.Uri.parse(link, true));
    }),
    reg('sandscale.revokePreview', async (node: Node) => {
      if (node.kind !== 'port' || !node.link) return;
      if (!(await confirm(`Revoke the preview link of port ${node.exposure.port}?`, 'Revoke', 'Everyone who has the link loses access.'))) return;
      await app.requireClient().sandboxes.revokePreviewLink(node.box.id, node.link.id, region(node.box));
      done('preview link revoked');
    }),
    reg('sandscale.copyId', async (node: Node) => {
      await vscode.env.clipboard.writeText(idOf(node));
      void vscode.window.setStatusBarMessage('Sandscale: ID copied', 3000);
    }),
    reg('sandscale.openInConsole', async (node: Node) => {
      const paths: Partial<Record<Node['kind'], string>> = { sandbox: '/sandboxes/', workspace: '/workspaces/', workstation: '/workstations/', lease: '/build-hosts/leases/' };
      const prefix = paths[node.kind];
      if (prefix) await app.openConsole(`${prefix}${encodeURIComponent(idOf(node))}`);
    }),
    reg('sandscale.renewLease', async (node: Node) => {
      if (node.kind !== 'lease') return;
      const minutes = await vscode.window.showInputBox({
        title: `Add time to ${nodeName(node)}`,
        prompt: 'Minutes from now (the pool and your plan set the maximum)',
        value: '60',
        validateInput: (v) => (/^\d+$/.test(v) && Number(v) >= 1 ? undefined : 'A number of minutes'),
      });
      if (!minutes) return;
      await app.requireClient().buildHosts.renew(node.lease.id, Number(minutes) * 60, region(node.lease));
      done(`lease renewed for ${minutes} minutes`);
    }),
    reg('sandscale.showAccount', async () => {
      const client = app.requireClient();
      const caps = await client.capabilities();
      const items: vscode.QuickPickItem[] = [
        { label: `Plan: ${caps.plan.name || caps.plan.code}`, description: app.session.user?.email ?? '' },
        caps.usage.available
          ? {
              label: `vCPU-hours: ${Math.round(caps.usage.vcpuHoursUsed * 10) / 10} used`,
              description: caps.usage.vcpuHoursIncluded === 'unlimited' ? 'no cap' : `of ${caps.usage.vcpuHoursIncluded}${caps.usage.resetsAt ? `, resets ${caps.usage.resetsAt.slice(0, 10)}` : ''}`,
            }
          : { label: 'vCPU-hours', description: caps.usage.reason },
        { label: `Running boxes: ${caps.limits.runningBoxes ?? 0}`, description: caps.limits.maxConcurrentBoxes !== undefined ? `of ${caps.limits.maxConcurrentBoxes}` : '' },
        { label: 'Notices', description: `${app.unreadNotices.length} unread` },
        { label: 'Open Billing in the console' },
      ];
      const pick = await vscode.window.showQuickPick(items, { title: 'Sandscale' });
      if (pick?.label === 'Notices') return vscode.commands.executeCommand('sandscale.showInbox');
      if (pick?.label === 'Open Billing in the console') await app.openConsole('/billing');
      return undefined;
    }),
    reg('sandscale.showInbox', async () => {
      const client = app.requireClient();
      await app.refreshStatus();
      const notices = app.unreadNotices;
      if (!notices.length) {
        void vscode.window.showInformationMessage('Sandscale: no unread notices.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        notices.map((n) => ({ label: n.title, description: n.createdAt.slice(0, 16).replace('T', ' '), detail: n.body, notice: n })),
        { title: 'Sandscale notices', matchOnDetail: true },
      );
      if (!pick) return;
      if (pick.notice.link) await app.openConsole(pick.notice.link);
      await markRead(client, pick.notice.id).catch(() => undefined);
      void app.refreshStatus();
    }),
    reg('sandscale.registerMcp', async () => registerMcp(app)),
  ];
}

/** One click: offers the Sandscale MCP server to this editor's AI. */
export async function registerMcp(app: App): Promise<void> {
  const url = checkOrigin(readSettings().mcpUrl, 'sandscale.mcpUrl', true);
  const lm = (vscode as unknown as { lm?: { registerMcpServerDefinitionProvider?: unknown } }).lm;
  const host = mcpHost(vscode.env.appName, typeof lm?.registerMcpServerDefinitionProvider === 'function');
  if (host === 'vscode-api') {
    await app.context.globalState.update('sandscale.mcpOffered', true);
    app.mcpChanged?.();
    void vscode.window.showInformationMessage(
      'Sandscale is now offered to your editor\'s AI as an MCP server. Start it from the MCP servers list; it asks you to sign in to Sandscale the first time.',
    );
    return;
  }
  if (host === 'none') {
    await vscode.env.clipboard.writeText(JSON.stringify({ servers: { sandscale: { type: 'http', url } } }, null, 2));
    void vscode.window.showInformationMessage('This editor has no MCP API. The server entry is copied: add it to your editor\'s MCP configuration.');
    return;
  }
  // Cursor and Windsurf take their MCP configuration from a file: the connect flow writes it from
  // agent-targets.json, with the diff, one question and Undo, and only once the editor's target is
  // checked against its documentation (never a path of our own guessing).
  await vscode.commands.executeCommand('sandscale.connectAgent');
}
