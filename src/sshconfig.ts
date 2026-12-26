// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The SSH configuration the extension writes for Remote SSH: one managed block in ~/.ssh/config
// (only that block is ever changed; the rest of the file stays byte for byte), one host per
// workspace, sandbox or lease host, pinned to the host key Sandscale published, with a key that never
// leaves this machine and a short-lived certificate. Pure functions; the writing is in remote.ts.

export const BEGIN = '# >>> sandscale (managed by the Sandscale extension, do not edit) >>>';
export const END = '# <<< sandscale (managed by the Sandscale extension, do not edit) <<<';

export interface HostEntry {
  alias: string;
  user: string;
  identityFile: string;
  certificateFile: string;
  knownHostsFile: string;
  proxyCommand: string;
}

/**
 * A host alias from a name: lower case letters, digits and dashes, prefixed `sandscale-`. A sandbox's
 * carries the start of its id too: names of sandboxes come back often.
 */
export function aliasFor(kind: 'ws' | 'lease' | 'box', name: string, id: string): string {
  const clean = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (kind === 'box') return ['sandscale-box', clean, id.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12)].filter(Boolean).join('-');
  return `sandscale-${kind}-${clean || id.toLowerCase().replace(/[^a-z0-9-]+/g, '').slice(0, 24)}`;
}

/** Quotes a path for ssh_config: double quotes, and % doubled (ssh expands % tokens). */
export function sshQuote(value: string): string {
  if (/["\r\n]/.test(value)) throw new Error('a path with a double quote or a line break cannot be written to the SSH configuration');
  return `"${value.replace(/%/g, '%%')}"`;
}

export function renderHost(e: HostEntry): string {
  if (!/^sandscale-[a-z0-9-]+$/.test(e.alias)) throw new Error(`not a Sandscale host alias: ${e.alias}`);
  if (!/^[a-z_][a-z0-9_.-]*$/i.test(e.user)) throw new Error('the user name is not a plain Linux user name');
  return [
    `Host ${e.alias}`,
    `  HostName ${e.alias}`,
    `  User ${e.user}`,
    `  IdentityFile ${sshQuote(e.identityFile)}`,
    `  CertificateFile ${sshQuote(e.certificateFile)}`,
    '  IdentitiesOnly yes',
    `  UserKnownHostsFile ${sshQuote(e.knownHostsFile)}`,
    '  StrictHostKeyChecking yes',
    '  ForwardAgent no',
    '  ServerAliveInterval 30',
    `  ProxyCommand ${e.proxyCommand.replace(/%/g, '%%')}`,
  ].join('\n');
}

/** The hosts already in the managed block, by alias. */
export function parseBlock(config: string): Map<string, string> {
  const hosts = new Map<string, string>();
  const start = config.indexOf(BEGIN);
  const end = config.indexOf(END);
  if (start < 0 || end < start) return hosts;
  const body = config.slice(start + BEGIN.length, end);
  for (const chunk of body.split(/\n(?=Host )/)) {
    const m = /^\s*Host (\S+)/.exec(chunk);
    if (m?.[1]) hosts.set(m[1], chunk.trim());
  }
  return hosts;
}

function renderBlock(hosts: Map<string, string>): string {
  return [BEGIN, ...[...hosts.values()].map((h) => `${h}\n`), END].join('\n');
}

/** The configuration without these hosts of the managed block; everything else unchanged. */
export function removeHosts(config: string, aliases: readonly string[]): string {
  const hosts = parseBlock(config);
  if (!aliases.filter((a) => hosts.delete(a)).length) return config;
  return `${config.slice(0, config.indexOf(BEGIN))}${renderBlock(hosts)}${config.slice(config.indexOf(END) + END.length)}`;
}

/**
 * The configuration with `entry` set in the managed block (added, or replacing the host of the same
 * alias), everything outside the block unchanged. A file with a broken block (an end without a
 * start, or two starts) is refused rather than guessed at.
 */
export function upsertHost(config: string, entry: HostEntry): string {
  const begins = config.split(BEGIN).length - 1;
  const ends = config.split(END).length - 1;
  if (begins !== ends || begins > 1) throw new Error('~/.ssh/config has a damaged Sandscale block; remove it and try again');
  const hosts = parseBlock(config);
  hosts.set(entry.alias, renderHost(entry));
  const block = renderBlock(hosts);
  if (begins === 0) {
    const sep = config === '' || config.endsWith('\n\n') ? '' : config.endsWith('\n') ? '\n' : '\n\n';
    return `${config}${sep}${block}\n`;
  }
  const start = config.indexOf(BEGIN);
  const end = config.indexOf(END) + END.length;
  return `${config.slice(0, start)}${block}${config.slice(end)}`;
}

/** The ProxyCommand that runs the extension's relay script with the editor's own runtime. */
export function proxyCommand(platform: NodeJS.Platform, runtime: string, script: string, broker: string, kind: 'workspace' | 'lease' | 'sandbox', id: string, region: string): string {
  for (const v of [runtime, script, broker]) if (/["\r\n]/.test(v)) throw new Error('a path with a double quote or a line break cannot be used in a ProxyCommand');
  if (!/^[A-Za-z0-9_-]+$/.test(id) || !/^[A-Za-z0-9_-]*$/.test(region)) throw new Error('not a Sandscale id');
  const args = `"${script}" "${broker}" ${kind} ${id} ${region || '-'}`;
  // The editor's runtime is Electron: ELECTRON_RUN_AS_NODE makes it run the script as Node.js.
  if (platform === 'win32') return `cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "${runtime}" ${args}"`;
  return `env ELECTRON_RUN_AS_NODE=1 "${runtime}" ${args}`;
}
