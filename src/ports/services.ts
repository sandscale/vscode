// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What a box offers: the services Sandscale and the project's devcontainer.json name, what a port
// usually is, the address of one without a password, and the database extensions that take a
// connection through their own public URI handler.

export type ServiceKind = 'postgres' | 'mysql' | 'redis' | 'mongodb' | 'http' | 'https' | 'tcp';
const KINDS: readonly string[] = ['postgres', 'mysql', 'redis', 'mongodb', 'http', 'https', 'tcp'];

/** One service of a box: the shape templates, devcontainer.json and the clients share. */
export interface Service {
  name?: string;
  port: number;
  kind?: ServiceKind;
  user?: string;
  database?: string;
  /** A reference to a Sandscale Vault value, never the value. */
  vault?: { path: string; field: string };
}

export type Described = Service & { name: string; kind: ServiceKind };

export interface ProjectServices {
  services: Service[];
  /** `onAutoForward: ignore`: never connected by itself. */
  ignored: number[];
}

const port = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const IDENT = /^[A-Za-z0-9_.-]{1,63}$/;

/** `forwardPorts`, `portsAttributes` and `customizations.sandscale` of a parsed devcontainer.json. */
export function projectServices(doc: unknown): ProjectServices {
  const d = record(doc);
  const byPort = new Map<number, Service>();
  const add = (s: Service) => byPort.set(s.port, { ...byPort.get(s.port), ...s });
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, 64) : []);
  for (const p of list(d.forwardPorts)) {
    if (port(p)) add({ port: p });
    else if (typeof p === 'string') {
      const m = /^([A-Za-z0-9_.-]+):(\d{1,5})$/.exec(p);
      if (m && port(Number(m[2]))) add({ port: Number(m[2]), ...(NAME.test(m[1] as string) && m[1] !== 'localhost' ? { name: m[1] as string } : {}) });
    }
  }
  const own = record(record(d.customizations).sandscale);
  for (const p of list(own.ports)) if (port(p)) add({ port: p });
  for (const raw of list(own.services)) {
    const s = record(raw);
    if (!port(s.port)) continue;
    const vault = record(s.vault);
    add({
      port: s.port,
      ...(typeof s.name === 'string' && NAME.test(s.name) ? { name: s.name } : {}),
      ...(typeof s.kind === 'string' && KINDS.includes(s.kind) ? { kind: s.kind as ServiceKind } : {}),
      ...(typeof s.user === 'string' && IDENT.test(s.user) ? { user: s.user } : {}),
      ...(typeof s.database === 'string' && IDENT.test(s.database) ? { database: s.database } : {}),
      ...(typeof vault.path === 'string' && typeof vault.field === 'string' ? { vault: { path: vault.path.slice(0, 256), field: vault.field.slice(0, 128) } } : {}),
    });
  }
  const ignored: number[] = [];
  for (const [key, raw] of Object.entries(record(d.portsAttributes))) {
    const p = Number(key);
    if (!port(p)) continue;
    const a = record(raw);
    if (a.onAutoForward === 'ignore') {
      ignored.push(p);
      byPort.delete(p);
      continue;
    }
    const s = byPort.get(p);
    if (!s) continue;
    const label = typeof a.label === 'string' ? a.label.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z]+|-+$/g, '').slice(0, 32) : '';
    if (!s.name && label) s.name = label;
    if (!s.kind && (a.protocol === 'http' || a.protocol === 'https')) s.kind = a.protocol;
  }
  return { services: [...byPort.values()], ignored };
}

const KIND_BY_PORT: Readonly<Record<number, ServiceKind>> = { 5432: 'postgres', 3306: 'mysql', 6379: 'redis', 27017: 'mongodb', 443: 'https', 8443: 'https', 80: 'http', 3000: 'http', 3001: 'http', 4000: 'http', 4200: 'http', 5000: 'http', 5173: 'http', 8000: 'http', 8080: 'http', 8888: 'http' };
/** What the built-in service templates start with: no password over loopback. */
const TEMPLATES: Readonly<Record<string, Described>> = {
  'builtin:postgres': { name: 'postgres', port: 5432, kind: 'postgres', user: 'postgres', database: 'postgres' },
  'builtin:go-postgres': { name: 'postgres', port: 5432, kind: 'postgres', user: 'postgres', database: 'postgres' },
  'builtin:mysql': { name: 'mysql', port: 3306, kind: 'mysql', user: 'root', database: 'test' },
  'builtin:redis': { name: 'redis', port: 6379, kind: 'redis' },
};

export const templateService = (template: string | undefined): Described | undefined => (template ? TEMPLATES[template] : undefined);

/** A port with its kind and name: what was declared wins over the template and the port number. */
export function describe(p: number, declared: readonly Service[], template?: string): Described {
  const merged: Service = { port: p };
  const t = templateService(template);
  for (const s of [...(t && t.port === p ? [t] : []), ...declared.filter((d) => d.port === p)]) Object.assign(merged, s);
  const byName = KINDS.find((k) => k !== 'tcp' && merged.name?.toLowerCase().includes(k)) as ServiceKind | undefined;
  const kind = merged.kind ?? byName ?? KIND_BY_PORT[p] ?? 'tcp';
  return { ...merged, kind, name: merged.name ?? (kind === 'tcp' || kind === 'http' || kind === 'https' ? `port ${p}` : kind) };
}

/** The connection string on this computer, without a password. */
export function connectionString(s: { kind: ServiceKind; user?: string; database?: string }, localPort: number): string {
  const at = `127.0.0.1:${localPort}`;
  const user = s.user ? `${encodeURIComponent(s.user)}@` : '';
  const db = s.database ? `/${encodeURIComponent(s.database)}` : '';
  switch (s.kind) {
    case 'postgres':
      return `postgresql://${user}${at}${db}`;
    case 'mysql':
      return `mysql://${user}${at}${db}`;
    case 'redis':
      return `redis://${user}${at}`;
    case 'mongodb':
      return `mongodb://${user}${at}${db}`;
    case 'https':
      return `https://localhost:${localPort}`;
    case 'http':
      return `http://localhost:${localPort}`;
    default:
      return `localhost:${localPort}`;
  }
}

export interface DatabaseTool {
  /** The extension that must be installed. */
  extension: string;
  label: string;
  /** Its URI handler's path and query; never a password. */
  link(s: Described, localPort: number): { path: string; query: string };
}

const q = (v: Record<string, string | undefined>) =>
  Object.entries(v)
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, x]) => `${k}=${encodeURIComponent(x)}`)
    .join('&');

/** Extensions that document a way to receive a connection. Others get the string on the clipboard. */
export const DATABASE_TOOLS: Partial<Record<ServiceKind, DatabaseTool>> = {
  postgres: {
    extension: 'ms-ossdata.vscode-pgsql',
    label: 'PostgreSQL (Microsoft)',
    link: (s, localPort) => ({ path: '/connect', query: q({ server: '127.0.0.1', port: String(localPort), user: s.user, database: s.database, profileName: `Sandscale ${s.name}` }) }),
  },
  mongodb: {
    extension: 'mongodb.mongodb-vscode',
    label: 'MongoDB for VS Code',
    link: (s, localPort) => ({ path: '/mdb.connectWithURI', query: q({ connectionString: connectionString(s, localPort) }) }),
  },
};
