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
import { registerRunHere, Runner } from './run';
import { registerRemote } from './remote';
import { registerConnect } from './connect/ui';

let app: App | undefined;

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

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const version = String(context.extension.packageJSON.version ?? '0.0.0');
  app = new App(context, version);
  const treeView = vscode.window.createTreeView('sandscale.resources', { treeDataProvider: app.tree, showCollapseAll: true });
  app.treeView = treeView;
  const documents = new SandboxDocuments(() => app?.client());
  const runner = new Runner(app);
  const a = app;
  a.folderBox = (client) => runner.folderBox(client);
  context.subscriptions.push(
    app,
    treeView,
    // A sandbox's files are a file system of the editor: open, edit and save back, create, rename, delete.
    vscode.workspace.registerFileSystemProvider(FILE_SCHEME, new SandboxFileSystem(() => a.client(), () => a.tree.refresh()), { isCaseSensitive: true }),
    vscode.workspace.registerTextDocumentContentProvider(RUN_SCHEME, documents),
    ...registerCommands(app),
    ...registerActions(app, runner),
    ...registerRunHere(app, runner),
    ...registerRemote(app),
    ...registerConnect(context, { mcpUrl: () => checkOrigin(readSettings().mcpUrl, 'sandscale.mcpUrl', true), log: (line) => app?.log(line) }),
  );
  registerMcpProvider(context, app);
  await app.start();
}

export function deactivate(): void {
  app = undefined;
}
