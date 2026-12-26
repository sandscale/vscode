// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// From a project's defaults to a start: what Sandscale offers now, what the person must allow first,
// and the request. The file comes with the repository, so anything that opens a sandbox wider than
// the plain allowlist, or gives it the person's Vault secrets, waits for the person (fail closed).

import type { CreateSandboxOptions, Sandbox, Sandscale, VaultEnvRef } from '@sandscale/sdk';
import { hashOf } from '../run/sync';
import { secretWarning, type Choice, type LaunchOptions } from '../wizard';
import { networkName, type ProjectDefaults } from './read';

/** Where a value that was not chosen by the person came from, as the New sandbox steps show it. */
export const FROM = 'from devcontainer.json';

const MODES = ['default', 'none', 'allowlist', 'open_web'];
const same = (a: string, b: string | undefined) => networkName(a) === networkName(b ?? '');

/** Whether a network value names a preset (a named group of hosts) and not a mode. */
export function isPreset(network: string | undefined, lo?: LaunchOptions): boolean {
  return network !== undefined && !MODES.includes(networkName(network)) && !lo?.network?.options?.some((o) => o.value === network);
}

/** The preset names in Sandscale's answer, or undefined when it has none that can be read. */
export function presetNames(raw: unknown): string[] | undefined {
  const r = raw as Record<string, unknown> | undefined;
  const list = [r?.presets, r?.data].find(Array.isArray) as unknown[] | undefined;
  const names = list?.map((p) => (typeof p === 'string' ? p : (p as { name?: unknown } | null)?.name)).filter((n): n is string => typeof n === 'string');
  return names?.length ? names : undefined;
}

/** The defaults Sandscale can start with now; the others are left out with a line each. */
export function fit(v: ProjectDefaults, lo: LaunchOptions, presets?: readonly string[]): { values: ProjectDefaults; ignored: string[] } {
  const values: ProjectDefaults = { ...v };
  const ignored: string[] = [];
  if (v.template && lo.templates?.length) {
    const t = lo.templates.find((x) => x.id === v.template);
    if (!t?.startable) {
      delete values.template;
      ignored.push(`template ${v.template} ${t ? `cannot be started now${t.reason ? ` (${t.reason})` : ''}` : 'is not one Sandscale offers you'}`);
    }
  }
  if (v.size) {
    const size = { ...v.size };
    for (const [key, max, unit] of [['vcpus', lo.size?.max_cpu, 'vCPU'], ['memoryMb', lo.size?.max_mem_mb, 'MB'], ['diskGb', lo.size?.max_disk_mb && Math.floor(lo.size.max_disk_mb / 1024), 'GB']] as const) {
      if (max && (size[key] ?? 0) > max) {
        delete size[key];
        ignored.push(`size.${key} is more than you may use (${max} ${unit})`);
      }
    }
    if (Object.keys(size).length) values.size = size;
    else delete values.size;
  }
  if (v.network) {
    const o = lo.network?.options?.find((x) => same(v.network as string, x.value));
    const unknown = isPreset(v.network, lo) && presets && !presets.includes(v.network);
    if (o) values.network = o.value;
    if ((o && !o.available) || unknown) {
      delete values.network;
      ignored.push(`network ${v.network} ${o ? `is not available${o.reason ? ` (${o.reason})` : ''}` : 'is not one Sandscale offers you'}`);
    }
  }
  return { values, ignored };
}

/** What the person decides before a file of the repository gets it. */
export interface Consent {
  network?: string;
  vault?: VaultEnvRef[];
}

/** What in the defaults goes further than the person's own default (`mine`, when Sandscale told it). */
export function consentFor(v: ProjectDefaults, mine?: string): Consent | undefined {
  const c: Consent = {};
  if (v.network && !['none', 'allowlist'].includes(v.network) && !same(v.network, mine)) c.network = v.network;
  if (v.vault?.length) c.vault = v.vault;
  return Object.keys(c).length ? c : undefined;
}

/** Whether everything asked for is among the values the person used. */
export function covers(used: ProjectDefaults, c: Consent): boolean {
  const refs = new Set((used.vault ?? []).map((r) => JSON.stringify([r.name, r.path, r.field])));
  return (!c.network || same(c.network, used.network)) && (c.vault ?? []).every((r) => refs.has(JSON.stringify([r.name, r.path, r.field])));
}

export function consentKey(c: Consent): string {
  return hashOf(new TextEncoder().encode(JSON.stringify([networkName(c.network ?? ''), c.vault ?? []])));
}

/** The defaults without what the person did not allow. */
export function without(v: ProjectDefaults, c: Consent): ProjectDefaults {
  const out = { ...v };
  if (c.network) delete out.network;
  if (c.vault) delete out.vault;
  return out;
}

/** The part of a create request the defaults make. */
export function startOptions(v: ProjectDefaults): CreateSandboxOptions {
  return {
    ...(v.template ? { template: v.template } : {}),
    ...(v.size?.vcpus ? { cpuCount: v.size.vcpus } : {}),
    ...(v.size?.memoryMb ? { memoryMb: v.size.memoryMb } : {}),
    ...(v.size?.diskGb ? { diskMb: v.size.diskGb * 1024 } : {}),
    ...(v.network ? { network: v.network } : {}),
    ...(v.env ? { env: v.env } : {}),
    ...(v.vault?.length ? { vaultEnv: v.vault } : {}),
  };
}

/** What a sandbox was started with, as defaults to save. Variables that look like secrets are not among them. */
export function valuesOf(o: CreateSandboxOptions): ProjectDefaults {
  const size = { ...(o.cpuCount ? { vcpus: o.cpuCount } : {}), ...(o.memoryMb ? { memoryMb: o.memoryMb } : {}), ...(o.diskMb && o.diskMb >= 1024 ? { diskGb: Math.round(o.diskMb / 1024) } : {}) };
  const env = Object.fromEntries(Object.entries(o.env ?? {}).filter(([k]) => !secretWarning(k)));
  return {
    ...(o.template ? { template: o.template } : {}),
    ...(Object.keys(size).length ? { size } : {}),
    ...(o.network ? { network: networkName(o.network) } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(o.vaultEnv?.length ? { vault: o.vaultEnv } : {}),
  };
}

/** "node, 4 vCPU, 4 GB, network allowlist": defaults in one line. Values of variables are not in it. */
export function describe(v: ProjectDefaults): string {
  const n = (k: number, what: string) => (k ? `${k} ${what}${k === 1 ? '' : 's'}` : '');
  const gb = v.size?.memoryMb && (v.size.memoryMb >= 1024 ? `${Math.round((v.size.memoryMb / 1024) * 10) / 10} GB` : `${v.size.memoryMb} MB`);
  return [
    v.template?.replace(/^builtin:/, ''),
    v.size?.vcpus && `${v.size.vcpus} vCPU`,
    gb,
    v.size?.diskGb && `${v.size.diskGb} GB disk`,
    v.network && `network ${networkName(v.network)}`,
    v.idleMinutes && `ends ${v.idleMinutes} min after the last run`,
    v.ports?.length && `port${v.ports.length === 1 ? '' : 's'} ${v.ports.join(', ')}`,
    n(Object.keys(v.env ?? {}).length, 'variable'),
    n(v.vault?.length ?? 0, 'Vault secret'),
  ].filter(Boolean).join(', ');
}

/** The choices with the project's value among them, marked with where it comes from. */
export function marked<T>(items: Choice<T>[], value: T | undefined, label: string): Choice<T>[] {
  if (value === undefined || !items.length) return items;
  if (!items.some((i) => i.value === value)) return [{ label, description: FROM, value, available: true }, ...items];
  return items.map((i) => (i.value === value && i.available ? { ...i, description: [FROM, i.description].filter(Boolean).join(' · ') } : i));
}

/** Starts a sandbox; `network` may name a preset, which the SDK's own create has no field for. */
export async function startBox(client: Sandscale, o: CreateSandboxOptions): Promise<Sandbox> {
  if (!isPreset(o.network)) return client.sandboxes.create(o);
  const region = o.region ? { region: o.region } : {};
  const raw = (await client.api.sandbox.create({
    ...(o.template ? { template_id: o.template } : {}),
    ...(o.cpuCount ? { cpu_count: o.cpuCount } : {}),
    ...(o.memoryMb ? { mem_mb: o.memoryMb } : {}),
    ...(o.diskMb ? { disk_mb: o.diskMb } : {}),
    ...(o.timeoutSeconds ? { ttl_seconds: o.timeoutSeconds } : {}),
    ...(o.name ? { name: o.name } : {}),
    ...(o.env ? { env: o.env } : {}),
    ...(o.vaultEnv?.length ? { vault_env: o.vaultEnv } : {}),
    ...(o.metadata ? { metadata: o.metadata } : {}),
    network: 'allowlist',
    network_presets: [o.network as string],
    ...region,
  })) as { id?: unknown };
  return client.sandboxes.get(String(raw.id), region);
}
