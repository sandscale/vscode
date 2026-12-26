// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Gives the editor's AI the Sandscale MCP server in one click. In VS Code (and editors with its MCP
// API) the extension offers the server through an MCP server definition provider; the editor then
// signs in to it with OAuth on its own (Sandscale's MCP sign-in, never this extension's token).
// In Cursor and Windsurf, which read a JSON file, the server's entry is added to that file after
// the person confirms. No token is ever written: the editor signs in when it first connects.

import * as os from 'node:os';
import * as path from 'node:path';

export type McpHost = 'vscode-api' | 'cursor' | 'windsurf' | 'none';

/** Which way this editor takes an MCP server. */
export function mcpHost(appName: string, hasApi: boolean): McpHost {
  const name = appName.toLowerCase();
  if (name.includes('cursor')) return 'cursor';
  if (name.includes('windsurf')) return 'windsurf';
  return hasApi ? 'vscode-api' : 'none';
}

/** The configuration file of an editor that reads one, in the person's home folder. */
export function mcpConfigPath(host: 'cursor' | 'windsurf', home = os.homedir()): string {
  return host === 'cursor' ? path.join(home, '.cursor', 'mcp.json') : path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
}

/** The server entry as each editor's file spells it. */
export function mcpEntry(host: 'cursor' | 'windsurf', url: string): Record<string, string> {
  return host === 'cursor' ? { url } : { serverUrl: url };
}

export type MergeResult =
  | { kind: 'added' | 'unchanged'; text: string }
  | { kind: 'conflict'; existing: unknown }
  | { kind: 'unreadable'; reason: string };

/**
 * Adds `mcpServers.sandscale` to an editor's MCP file, keeping everything else. A file that is
 * not plain JSON (comments, trailing commas) or holds a different `sandscale` entry is left
 * alone: the person decides.
 */
export function mergeMcpConfig(existingText: string | undefined, entry: Record<string, string>): MergeResult {
  let doc: Record<string, unknown> = {};
  if (existingText !== undefined && existingText.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingText);
    } catch {
      return { kind: 'unreadable', reason: 'the file is not plain JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'unreadable', reason: 'the file is not a JSON object' };
    doc = parsed as Record<string, unknown>;
  }
  const servers = doc.mcpServers ?? {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return { kind: 'unreadable', reason: '"mcpServers" is not an object' };
  const current = (servers as Record<string, unknown>).sandscale;
  if (current !== undefined) {
    if (JSON.stringify(current) === JSON.stringify(entry)) return { kind: 'unchanged', text: existingText ?? '' };
    return { kind: 'conflict', existing: current };
  }
  const next = { ...doc, mcpServers: { ...(servers as Record<string, unknown>), sandscale: entry } };
  return { kind: 'added', text: `${JSON.stringify(next, null, 2)}\n` };
}

/** The snippet to show when the file cannot be changed here. */
export function mcpSnippet(host: 'cursor' | 'windsurf', url: string): string {
  return JSON.stringify({ mcpServers: { sandscale: mcpEntry(host, url) } }, null, 2);
}
