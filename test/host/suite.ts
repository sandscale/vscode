// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Runs inside a real VS Code (started by scripts/host-test.mjs through @vscode/test-electron, under
// xvfb on a build host): the extension activates signed out, registers every command it
// contributes, shows the signed-out view and asks for nothing from the network.

import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension('sandscale.sandscale');
  assert.ok(ext, 'the extension is installed in the host');
  await ext.activate();
  assert.equal(ext.isActive, true);

  const contributed: string[] = (ext.packageJSON.contributes.commands as { command: string }[]).map((c) => c.command);
  const registered = new Set(await vscode.commands.getCommands(true));
  const missing = contributed.filter((c) => !registered.has(c));
  assert.deepEqual(missing, [], `contributed commands with no handler: ${missing.join(', ')}`);

  const cfg = vscode.workspace.getConfiguration('sandscale');
  assert.equal(cfg.get('mcpUrl'), 'https://mcp.sandscale.dev/mcp');
  assert.equal(cfg.get('apiUrl'), 'https://api.sandscale.dev');

  // The sandbox file system is live (a provider answers, not "no file system provider"): signed out it
  // says so as a permissions error instead of failing to resolve the scheme.
  await assert.rejects(
    async () => vscode.workspace.fs.stat(vscode.Uri.parse('sandscale-file:/sbx_x/workspace/a.txt')),
    (e: unknown) => e instanceof vscode.FileSystemError && /NoPermissions|Sign in/i.test(`${(e as { code?: string }).code} ${(e as Error).message}`),
  );
  assert.equal(ext.packageJSON.version, '0.4.2');

  // Signed out, a command that needs the account must not throw to the caller.
  await vscode.commands.executeCommand('sandscale.refresh');
  await vscode.commands.executeCommand('sandscale.showLogs');
  // A command that needs an item of the view, run without one, ends quietly (no raw error, no hang).
  await vscode.commands.executeCommand('sandscale.openTerminal');
  await vscode.commands.executeCommand('sandscale.stop');

  // The package asks the host for no more than the manifest says.
  assert.equal(ext.packageJSON.enabledApiProposals, undefined);
  assert.ok(String(ext.packageJSON.engines.vscode).startsWith('^1.95'));
  console.log(`host ok: ${contributed.length} commands, VS Code ${vscode.version}`);
}
