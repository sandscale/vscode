// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The choices of the create flows, without vscode: what the server offers (from its own answers),
// how the person's answers become a create request, and what is refused before asking. The server
// still decides every limit; nothing here computes a price or a limit of its own.

import type { CreateSandboxOptions, Sandscale, VaultEnvRef } from '@sandscale/sdk';

export interface BoxAnswers {
  template: string;
  /** 0 means the template's or server's default. */
  cpu: number;
  memMb: number;
  /** 0 means the included disk. */
  diskMb?: number;
  network: string;
  /** Seconds; 0 means the server's default. */
  timeoutSeconds: number;
  name?: string;
  env: Record<string, string>;
  vaultEnv: VaultEnvRef[];
  region?: string;
  /** The person asked to save these as the project's defaults too. */
  saveDefaults?: boolean;
}

/** The request a set of answers makes. Zero or empty answers are left out so the server's defaults apply. */
export function boxOptions(a: BoxAnswers): CreateSandboxOptions {
  const o: CreateSandboxOptions = { template: a.template, metadata: { started_from: 'vscode' } };
  if (a.cpu > 0) o.cpuCount = a.cpu;
  if (a.memMb > 0) o.memoryMb = a.memMb;
  if (a.diskMb && a.diskMb > 0) o.diskMb = a.diskMb;
  // Also `none`: left out, the person's own default applies, which may be wider.
  if (a.network) o.network = a.network;
  if (a.timeoutSeconds > 0) o.timeoutSeconds = a.timeoutSeconds;
  if (a.name) o.name = a.name;
  if (Object.keys(a.env).length) o.env = a.env;
  if (a.vaultEnv.length) o.vaultEnv = a.vaultEnv;
  if (a.region) o.region = a.region;
  return o;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Names that usually hold a secret: such a value belongs in Vault, not in an input box. */
const SECRETISH = /(secret|token|passw|passwd|api_?key|private|credential|auth)/i;

/** Parses `NAME=value`; a message when it is not one. */
export function parseEnvLine(line: string): { name: string; value: string } | string {
  const i = line.indexOf('=');
  if (i < 1) return 'Write it as NAME=value';
  const name = line.slice(0, i).trim();
  if (!ENV_NAME.test(name)) return 'A name is letters, digits and underscores, not starting with a digit';
  return { name, value: line.slice(i + 1) };
}

/** A warning for an environment variable that looks like it holds a secret (so the person can use Vault instead). */
export function secretWarning(name: string): string | undefined {
  return SECRETISH.test(name) ? `${name} looks like a secret. Choose a Vault secret for it instead of typing the value here.` : undefined;
}

/** What `GET /sandbox/launch-options` answers: every choice is one the server admits now. */
export type LaunchOptions = Awaited<ReturnType<Sandscale['api']['sandbox']['launchOptions']>>;
export type WorkstationLaunchOptions = Awaited<ReturnType<Sandscale['api']['sandbox']['workstationLaunchOptions']>>;

export interface Choice<T> {
  label: string;
  description?: string;
  value: T;
  /** False: shown with the server's reason, and refused when picked. */
  available: boolean;
  reason?: string;
}

/** The vCPU counts the server offers, its default first and marked. */
export function cpuChoices(size: { cpu_choices?: number[]; default_cpu?: number } | undefined): Choice<number>[] {
  const list = size?.cpu_choices ?? [];
  const def = size?.default_cpu;
  const ordered = def !== undefined && list.includes(def) ? [def, ...list.filter((c) => c !== def)] : list;
  return ordered.map((c) => ({
    label: `${c} vCPU${c === def ? ' (default)' : ''}`,
    description: `counts ${c} vCPU-hour${c === 1 ? '' : 's'} for each hour it runs`,
    value: c,
    available: true,
  }));
}

/** The memory sizes the server offers (MiB), its default first and marked. */
export function memChoices(size: { mem_mb_choices?: number[]; default_mem_mb?: number } | undefined): Choice<number>[] {
  const list = size?.mem_mb_choices ?? [];
  const def = size?.default_mem_mb;
  const ordered = def !== undefined && list.includes(def) ? [def, ...list.filter((c) => c !== def)] : list;
  return ordered.map((m) => ({ label: `${m >= 1024 ? `${Math.round((m / 1024) * 10) / 10} GB` : `${m} MB`}${m === def ? ' (default)' : ''}`, value: m, available: true }));
}

/** The /workspace disk sizes with what the server says each costs (vCPU-hours per hour). */
export function diskChoices(size: LaunchOptions['size'] | undefined): Choice<number>[] {
  const costs = new Map<number, number | undefined>((size?.disk_costs ?? []).map((d) => [d.disk_mb ?? 0, d.vcpu_hours_per_hour]));
  return (size?.disk_mb_choices ?? []).map((mb) => {
    const c = costs.get(mb);
    const included = size?.included_disk_mb !== undefined && mb <= size.included_disk_mb;
    return {
      label: `${mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`}${included ? ' (included)' : ''}`,
      ...(c !== undefined ? { description: `${c} vCPU-hours per hour` } : {}),
      value: mb,
      available: true,
    };
  });
}

/** The network modes of the launch options, with the reason of those not available. */
export function networkChoices(options: { default?: string; options?: { available: boolean; description?: string; label: string; reason?: string; value: string }[] } | undefined): Choice<string>[] {
  const list = options?.options ?? [];
  return list.map((o) => ({
    label: `${o.label}${o.value === options?.default ? ' (default)' : ''}`,
    ...(o.available ? (o.description ? { description: o.description } : {}) : { description: `not available: ${o.reason ?? ''}` }),
    value: o.value,
    available: o.available,
    ...(o.reason ? { reason: o.reason } : {}),
  }));
}

/** The lifetimes the server offers (seconds), its default first and marked. */
export function ttlChoices(ttl: LaunchOptions['ttl'] | undefined): Choice<number>[] {
  const list = ttl?.choices ?? [];
  const def = ttl?.default_seconds;
  const out = list.filter((c) => c.seconds !== undefined).map((c) => ({ label: `${c.label ?? `${c.seconds} s`}${c.seconds === def ? ' (default)' : ''}`, value: c.seconds as number, available: true }));
  return out.sort((a, b) => (a.value === def ? -1 : b.value === def ? 1 : a.value - b.value));
}

/** The templates of the launch options the person may start from now. */
export function templateChoices(templates: LaunchOptions['templates'] | undefined): Choice<string>[] {
  return (templates ?? []).map((t) => ({
    label: t.id,
    description: t.startable ? [t.description, t.cpu_count ? `${t.cpu_count} vCPU` : '', t.mem_mb ? `${t.mem_mb} MB` : ''].filter(Boolean).join(' · ') : `not available: ${t.reason ?? ''}`,
    value: t.id,
    available: t.startable,
    ...(t.reason ? { reason: t.reason } : {}),
  }));
}

/** Minutes the person typed to seconds, within what the server's answer says is the most. */
export function minutesToSeconds(text: string, maxSeconds?: number): number | string {
  if (!/^\d+$/.test(text)) return 'A whole number of minutes';
  const s = Number(text) * 60;
  if (s < 60) return 'At least one minute';
  if (maxSeconds !== undefined && s > maxSeconds) return `At most ${Math.floor(maxSeconds / 60)} minutes (the plan's limit)`;
  return s;
}

/** A vault reference: variable NAME gets `field` of the secret at `path` (mount/path). */
export function vaultRef(name: string, secretPath: string, field: string): VaultEnvRef | string {
  if (!ENV_NAME.test(name)) return 'A variable name is letters, digits and underscores';
  if (!secretPath.includes('/')) return 'The secret path is mount/path';
  if (!field.trim()) return 'The field name is needed';
  return { name, path: secretPath, field } as VaultEnvRef;
}

/** Template and workstation names the server accepts: 2 to 64 lowercase letters, digits or hyphens. */
export function validTemplateName(name: string): string | undefined {
  return /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/.test(name) ? undefined : '2 to 64 lowercase letters, digits or hyphens';
}

/** A semver for a template build; the next patch of the last one, or 0.1.0. */
export function nextVersion(last?: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(last ?? '');
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : '0.1.0';
}

/** What a lease run's state words mean: finished when the host reported an end. */
export function runFinished(state: string): boolean {
  return ['completed', 'succeeded', 'failed', 'cancelled', 'canceled', 'timed_out', 'killed', 'error'].includes(state);
}
