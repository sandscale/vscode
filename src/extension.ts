// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Sandscale for VS Code and the editors built on it (Cursor, Windsurf, VSCodium). Untrusted client
// code: every call goes through the Sandscale SDK to the API as the signed-in person, and the
// server decides what runs. No telemetry is sent from here.

import * as vscode from 'vscode';
import { App, readSettings } from './app';
import { registerCommands } from './commands';
import { registerActions } from './actions';
import { RUN_SCHEME, SandboxDocuments } from './documents';
import { FILE_SCHEME, SandboxFileSystem } from './fs';
import { checkOrigin } from './urls';
import { registerRunHere, Runner, tests } from './run';
import { registerRemote, RemoteOpener } from './remote';
import { registerOpen } from './open/ui';
import { registerDefaults } from './defaults/ui';
import { registerPorts, type Ports } from './ports/ui';
import { registerServices } from './ports/connect';
import { registerConnect } from './connect/ui';

let app: App | undefined;
let ports: Ports | undefined;

interface McpApi {
  registerMcpServerDefinitionProvider(id: string, provider: unknown): vscode.Disposable;
}

/** Offers the Sandscale MCP server through VS Code's MCP API, once the person asked for it. */
function registerMcpProvider(context: vscode.ExtensionContext, a: App): void {
  const api = vscode as unknown as {
    lm?: McpApi;
    McpHttpServerDefinition?: new (label: string, uri: vscode.Uri, headers?: Record<string, string>, version?: string) => unknown;
  };
  if (typeof api.lm?.registerMcpServerDefinitionProvider !== 'function' || !api.McpHttpServerDefinition) return;
  const Definition = api.McpHttpServerDefinition;
  const changed = new vscode.EventEmitter<void>();
  a.mcpChanged = () => changed.fire();
  context.subscriptions.push(
    changed,
    api.lm.registerMcpServerDefinitionProvider('sandscale.mcp', {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () => {
        if (!context.globalState.get<boolean>('sandscale.mcpOffered')) return [];
        try {
          return [new Definition('Sandscale', vscode.Uri.parse(checkOrigin(readSettings().mcpUrl, 'sandscale.mcpUrl', true)), undefined, context.extension.packageJSON.version)];
        } catch {
          return [];
        }
      },
    }),
  );
}

export async function activate(context: vscode.ExtensionContext): Promise<unknown> {
  const version = String(context.extension.packageJSON.version ?? '0.0.0');
  app = new App(context, version);
  const treeView = vscode.window.createTreeView('sandscale.resources', { treeDataProvider: app.tree, showCollapseAll: true });
  app.treeView = treeView;
  const documents = new SandboxDocuments(() => app?.client());
  const runner = new Runner(app);
  const a = app;
  const opener = new RemoteOpener(app);
  a.folderBox = (client) => runner.folderBox(client);
  const forwarded = registerPorts(app, runner);
  ports = forwarded.ports;
  const defaults = registerDefaults(app, runner);
  context.subscriptions.push(
    app,
    ...forwarded.disposables,
    ...registerServices(app, forwarded.ports, context.globalState).disposables,
    treeView,
    // A sandbox's files are a file system of the editor: open, edit and save back, create, rename, delete.
    vscode.workspace.registerFileSystemProvider(FILE_SCHEME, new SandboxFileSystem(() => a.client(), () => a.tree.refresh()), { isCaseSensitive: true }),
    vscode.workspace.registerTextDocumentContentProvider(RUN_SCHEME, documents),
    ...registerCommands(app),
    ...defaults.disposables,
    ...registerActions(app, runner, defaults.project),
    ...registerRunHere(app, runner),
    ...registerRemote(app, opener),
    registerOpen(app, opener),
    ...registerConnect(context, { mcpUrl: () => checkOrigin(readSettings().mcpUrl, 'sandscale.mcpUrl', true), log: (line) => app?.log(line) }),
  );
  registerMcpProvider(context, app);
  await app.start();
  // The tests of this extension look at its Test Explorer; nobody else gets anything.
  return context.extensionMode === vscode.ExtensionMode.Test ? { tests, deactivate } : undefined;
}

/** The editor waits a few seconds for this: ports this window opened are closed on the server too,
 * and the copies of a parallel test run are stopped. */
export async function deactivate(): Promise<void> {
  const p = ports;
  ports = undefined;
  await Promise.all([p?.close(), tests?.close()]);
  app = undefined;
}
