// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Which editor this extension runs in, from what the editor says about itself: vscode.env.appName
// (the product's nameLong), vscode.env.uriScheme (its urlProtocol) and vscode.env.appHost. The
// name decides; the URI scheme is the second signal when the name says nothing we know. An editor
// neither names is "unknown": the connect command then asks which agent to connect and writes
// nothing on its own.

export type HostId = 'antigravity' | 'kiro' | 'trae' | 'windsurf' | 'cursor' | 'vscodium' | 'vscode';

export interface HostInfo {
  appName: string;
  uriScheme: string;
  appHost?: string;
}

export interface Host {
  id: HostId | 'unknown';
  name: string;
  /** What recognized it: the app name, the URI scheme, or nothing. */
  by: 'name' | 'scheme' | 'none';
  /** True in a browser (VS Code for the Web, OpenVSCode Server, code-server). */
  web: boolean;
}

interface Known {
  id: HostId;
  name: string;
  names: RegExp[];
  schemes: RegExp[];
}

// Order matters only for names that could contain another's (none today). Forks are checked
// before VS Code so a fork whose name mentions VS Code is still the fork.
export const KNOWN_HOSTS: readonly Known[] = [
  { id: 'antigravity', name: 'Antigravity', names: [/^(google )?antigravity\b/i], schemes: [/^antigravity(-ide)?$/] },
  { id: 'kiro', name: 'Kiro', names: [/^kiro\b/i], schemes: [/^kiro$/] },
  { id: 'trae', name: 'Trae', names: [/^trae\b/i], schemes: [/^trae(-cn)?$/] },
  { id: 'windsurf', name: 'Windsurf', names: [/^windsurf\b/i], schemes: [/^windsurf(-next)?$/] },
  { id: 'cursor', name: 'Cursor', names: [/^cursor\b/i], schemes: [/^cursor(-nightly)?$/] },
  { id: 'vscodium', name: 'VSCodium', names: [/^vscodium\b/i], schemes: [/^vscodium(-insiders)?$/] },
  // VS Code, its Insiders build, and Code OSS builds of it (OpenVSCode Server, code-server).
  { id: 'vscode', name: 'VS Code', names: [/^visual studio code\b/i, /^code - oss\b/i, /^openvscode server\b/i], schemes: [/^vscode(-insiders|-exploration)?$/, /^code-oss$/, /^openvscode-server$/] },
];

export function detectHost(info: HostInfo): Host {
  const name = (info.appName ?? '').trim();
  const scheme = (info.uriScheme ?? '').trim().toLowerCase();
  const web = (info.appHost ?? 'desktop') !== 'desktop';
  for (const k of KNOWN_HOSTS) if (k.names.some((re) => re.test(name))) return { id: k.id, name: k.name, by: 'name', web };
  for (const k of KNOWN_HOSTS) if (k.schemes.some((re) => re.test(scheme))) return { id: k.id, name: k.name, by: 'scheme', web };
  return { id: 'unknown', name: name || 'this editor', by: 'none', web };
}
