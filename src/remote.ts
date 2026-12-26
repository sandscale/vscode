// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Open a workspace (or a build host lease's host) in a new window over Remote SSH, with no manual
// SSH setup. The pieces are the server's: the workspace's SSH relay (GET .../workspaces/{id}/ssh,
// a WebSocket that only the workspace's owner opens, re-checked while it lasts), a 10-minute SSH
// certificate for a key made on this machine (POST .../ssh/certificate, or the lease's own), and
// the host key the workspace's agent published, which is pinned. The extension writes one managed
// block of ~/.ssh/config whose ProxyCommand runs a small relay script; the script reaches Sandscale
// only through this window (127.0.0.1, a per-window secret in a file only this user can read), so
// no Sandscale token is ever on disk.

import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import WebSocket from 'ws';
import type { Sandscale } from '@sandscale/sdk';
import type { App } from './app';
import { guarded } from './commands';
import { errorLine, type Node } from './model';
import { aliasFor, proxyCommand, upsertHost } from './sshconfig';

type Raw = Record<string, unknown>;

/** A host to connect to: a workspace, or the workspace of a lease's host with the lease's certificate. */
export interface Target {
  kind: 'workspace' | 'lease';
  /** The workspace's id (for a lease, its host's workspace). */
  workspaceId: string;
  /** The lease's id, for a lease. */
  leaseId?: string;
  name: string;
  region?: string;
}

/** The Remote SSH extensions of the editors this extension runs in. */
const REMOTE_SSH = ['ms-vscode-remote.remote-ssh', 'anysphere.remote-ssh', 'jeanp413.open-remote-ssh', 'codeium.windsurf-remote-openssh'];

/** The Remote SSH extension to offer in each editor: the editor's own, else Open Remote - SSH (Open VSX). */
export function remoteSshFor(appName: string): string {
  const n = appName.toLowerCase();
  if (n.includes('cursor')) return 'anysphere.remote-ssh';
  if (n.includes('windsurf')) return 'codeium.windsurf-remote-openssh';
  if (n.includes('vscodium') || n.includes('oss')) return 'jeanp413.open-remote-ssh';
  return 'ms-vscode-remote.remote-ssh';
}

/** The steps to open a host in a window by hand, when the extension cannot be installed from here. */
export function remoteSshSteps(appName: string, extensionId: string): string {
  return [
    '# Open a Sandscale workspace in a new window',
    '',
    `1. Open the Extensions view in ${appName} and install ${extensionId} (Remote SSH).`,
    '2. Run "Open in a New Window (Remote SSH)" on the workspace again. Sandscale then writes the host to ~/.ssh/config (after asking once) and opens it.',
    '',
    'You can use the workspace without Remote SSH: "Open Terminal in Workspace" runs ssh in a terminal of this window.',
    '',
  ].join('\n');
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout: 20_000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout))));
}

/** The first line of a broker request: the secret and the host. */
export interface BrokerRequest {
  secret: string;
  kind: string;
  id: string;
  region: string;
}

/** Whether a request carries the window's secret (constant time). */
export function secretMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The relay of this window: a TCP listener on 127.0.0.1 that takes a ProxyCommand's connection,
 * checks the secret, refreshes the certificate and carries the bytes to the workspace's SSH relay.
 */
export class SshBroker {
  private server?: Server;
  private secret = '';
  private readonly targets = new Map<string, Target>();
  private refresher?: ReturnType<typeof setInterval>;

  constructor(
    private readonly dir: string,
    private readonly client: () => Sandscale | undefined,
    private readonly certify: (client: Sandscale, t: Target) => Promise<unknown>,
    private readonly token: () => Promise<string>,
    private readonly log: (line: string) => void,
  ) {}

  get file(): string {
    return path.join(this.dir, 'relay.json');
  }

  /** Starts the listener once and writes its address and secret for the script (0600). */
  async start(): Promise<void> {
    if (this.server) return;
    this.secret = randomBytes(32).toString('base64url');
    const server = createServer((socket) => void this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    const port = (server.address() as { port: number }).port;
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.file, JSON.stringify({ port, secret: this.secret }), { mode: 0o600 });
    await fs.chmod(this.file, 0o600).catch(() => undefined);
    // Certificates last 10 minutes: keep the ones of hosts opened from here fresh for reconnects.
    this.refresher = setInterval(() => void this.refreshAll(), 4 * 60_000);
  }

  /** Remembers a host opened from this window (the relay serves only these). */
  allow(t: Target): void {
    this.targets.set(`${t.kind}:${t.kind === 'lease' ? t.leaseId : t.workspaceId}`, t);
  }

  private async refreshAll(): Promise<void> {
    const client = this.client();
    if (!client) return;
    for (const t of this.targets.values()) await this.certify(client, t).catch((e: unknown) => this.log(`ssh certificate for ${t.name}: ${errorLine(e)}`));
  }

  async accept(socket: Socket): Promise<void> {
    socket.setNoDelay(true);
    let head = Buffer.alloc(0);
    const first = await new Promise<{ line: string; rest: Buffer } | undefined>((resolve) => {
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const nl = head.indexOf(10);
        if (nl >= 0) {
          socket.off('data', onData);
          socket.pause();
          resolve({ line: head.subarray(0, nl).toString('utf8'), rest: head.subarray(nl + 1) });
        } else if (head.length > 4096) {
          socket.off('data', onData);
          resolve(undefined);
        }
      };
      socket.on('data', onData);
      socket.once('close', () => resolve(undefined));
      setTimeout(() => resolve(undefined), 10_000);
    });
    const refuse = (message: string) => {
      socket.end(`ERR ${message.replace(/[\r\n]+/g, ' ')}\n`);
    };
    if (!first) return refuse('no request');
    let req: Partial<BrokerRequest>;
    try {
      req = JSON.parse(first.line) as Partial<BrokerRequest>;
    } catch {
      return refuse('not a request');
    }
    if (!secretMatches(this.secret, req.secret)) {
      this.log('ssh relay: a connection without this window\'s secret was refused');
      return refuse('refused');
    }
    const target = this.targets.get(`${req.kind}:${req.id}`);
    if (!target) return refuse('this host was not opened from this editor window; open it from the Sandscale view');
    const client = this.client();
    if (!client) return refuse('sign in to Sandscale in the editor first');
    let ws: WebSocket;
    try {
      await this.certify(client, target);
      ws = await openRelay(client, target, await this.token());
    } catch (e) {
      return refuse(errorLine(e));
    }
    socket.write('OK\n');
    if (first.rest.length) ws.send(first.rest);
    socket.on('data', (d: Buffer) => ws.send(d));
    socket.resume();
    ws.on('message', (data: WebSocket.RawData) => socket.write(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
    ws.on('close', (_code, reason) => {
      if (reason.length) this.log(`ssh relay for ${target.name} closed: ${reason.toString('utf8')}`);
      socket.end();
    });
    ws.on('error', () => socket.destroy());
    socket.on('close', () => ws.close());
    socket.on('error', () => ws.close());
  }

  dispose(): void {
    if (this.refresher) clearInterval(this.refresher);
    this.server?.close();
    void fs.rm(this.file, { force: true });
  }
}

/** Opens the workspace's SSH relay WebSocket as the signed-in person. */
export async function openRelay(client: Sandscale, t: Target, token: string): Promise<WebSocket> {
  const transport = client.transport;
  const origin = await transport.originFor(t.region);
  const url = new URL(`${origin}/api/v1/orgs/${encodeURIComponent(transport.requireOrg())}/workspaces/${encodeURIComponent(t.workspaceId)}/ssh`);
  const forwarded = transport.forwardedRegion(t.region);
  if (forwarded) url.searchParams.set('region', forwarded);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}`, 'X-Keystone-Client': 'sandscale-vscode' }, handshakeTimeout: 20_000, followRedirects: false });
    ws.binaryType = 'nodebuffer';
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString('utf8')));
      res.on('end', () => {
        let message = `Sandscale refused the connection (HTTP ${res.statusCode})`;
        try {
          const e = (JSON.parse(body) as { error?: { message?: string; code?: string } }).error;
          if (e?.message) message = `${e.message}${e.code ? ` (${e.code})` : ''}`;
        } catch {
          // keep the status line
        }
        reject(new Error(message));
      });
    });
    ws.once('error', (e) => reject(e));
  });
}

/** The host key as `type base64` when it is a public key of a kind ssh accepts, else undefined. */
export function validHostKey(raw: string): string | undefined {
  const two = raw.trim().split(' ').slice(0, 2).join(' ');
  return /^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]+$/.test(two) ? two : undefined;
}

export interface PollOptions {
  /** Longest wait, default 90 seconds. */
  timeoutMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Runs the polling under a progress display; `cancelled` says whether the person closed it. */
  wait?: <T>(run: (cancelled: () => boolean) => Promise<T>) => PromiseLike<T>;
}

/**
 * A running workspace publishes its SSH host key when its agent has connected, which can be a minute
 * after it shows as running. Reads once; if the key is not there yet, shows progress and reads again
 * every few seconds until it is, the person cancels, or the time is up (then says what to do).
 */
export async function pollHostKey(read: () => Promise<string | undefined>, o: PollOptions = {}): Promise<string> {
  const first = await read();
  if (first) return first;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = now() + (o.timeoutMs ?? 90_000);
  const loop = async (cancelled: () => boolean): Promise<string> => {
    while (now() < end && !cancelled()) {
      await sleep(o.intervalMs ?? 3000);
      const k = await read();
      if (k) return k;
    }
    if (cancelled()) throw new Error('Cancelled.');
    throw new Error("The workspace is running, but it has not sent its SSH key yet. This usually clears within a minute of a start. Try again in a moment; if it keeps failing, restart the workspace (an old workspace agent may not support SSH).");
  };
  return o.wait ? Promise.resolve(o.wait(loop)) : loop(() => false);
}

export class RemoteOpener {
  readonly broker: SshBroker;
  private readonly root: string;

  constructor(private readonly app: App) {
    this.root = path.join(app.context.globalStorageUri.fsPath, 'ssh');
    this.broker = new SshBroker(this.root, () => app.client(), (c, t) => this.certify(c, t), () => app.session.token(), (l) => app.log(l));
  }

  private keyDir(t: Target): string {
    return path.join(this.root, t.workspaceId.replace(/[^A-Za-z0-9_-]/g, ''));
  }

  /** The key of this host, made on first use with ssh-keygen; it never leaves this machine. */
  private async key(t: Target): Promise<{ priv: string; pub: string; cert: string }> {
    const dir = this.keyDir(t);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const priv = path.join(dir, 'id_ed25519');
    try {
      await fs.access(priv);
    } catch {
      await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'sandscale-vscode', '-f', priv]);
    }
    return { priv, pub: `${priv}.pub`, cert: `${priv}-cert.pub` };
  }

  /** Gets a fresh certificate for the host's key and writes it next to the key. Returns the Linux user. */
  async certify(client: Sandscale, t: Target): Promise<string> {
    const k = await this.key(t);
    const publicKey = (await fs.readFile(k.pub, 'utf8')).trim();
    const region = t.region ? { region: t.region } : {};
    let certificate: string;
    let principals: string[];
    if (t.kind === 'lease' && t.leaseId) {
      const c = await client.buildHosts.sshCertificate(t.leaseId, publicKey, region);
      certificate = c.certificate;
      principals = c.principals;
    } else {
      const raw = await client.transport.request<Raw>({
        method: 'POST',
        path: `/api/v1/orgs/${encodeURIComponent(client.transport.requireOrg())}/workspaces/${encodeURIComponent(t.workspaceId)}/ssh/certificate`,
        json: { public_key: publicKey },
        ...region,
      });
      certificate = String(raw.certificate ?? '');
      principals = Array.isArray(raw.principals) ? raw.principals.map(String) : [];
    }
    if (!certificate.includes('-cert-v01@openssh.com')) throw new Error('Sandscale answered no SSH certificate');
    await fs.writeFile(k.cert, `${certificate.trim()}\n`, { mode: 0o600 });
    return principals[0] ?? '';
  }

  /** The editor's Remote SSH extension, if one is installed. */
  remoteSshInstalled(): boolean {
    return REMOTE_SSH.some((id) => vscode.extensions.getExtension(id) !== undefined);
  }

  /** Offers to install Remote SSH, or shows the exact steps for this editor. */
  async offerRemoteSsh(): Promise<void> {
    const id = remoteSshFor(vscode.env.appName);
    const choice = await vscode.window.showWarningMessage(
      `Opening a workspace in this window needs a Remote SSH extension, and ${vscode.env.appName} has none installed.`,
      'Install Remote SSH',
      'Show the Steps',
    );
    if (choice === 'Install Remote SSH') {
      try {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', id);
      } catch {
        await vscode.commands.executeCommand('workbench.extensions.search', `@id:${id}`);
      }
    } else if (choice === 'Show the Steps') {
      const doc = await vscode.workspace.openTextDocument({
        language: 'markdown',
        content: remoteSshSteps(vscode.env.appName, id),
      });
      await vscode.window.showTextDocument(doc);
    }
  }

  /**
   * Gets the host's key and certificate and writes its entry to ~/.ssh/config (asking once before the
   * first change of that file). Returns the alias, the Linux user and, for a workspace, its folder.
   */
  async prepare(t: Target): Promise<{ alias: string; user: string; folder: string } | undefined> {
    const client = this.app.requireClient();
    const region = t.region ? { region: t.region } : {};
    const readKey = async (): Promise<string | undefined> => {
      try {
        const agent = await client.transport.request<Raw>({
          method: 'GET',
          path: `/api/v1/orgs/${encodeURIComponent(client.transport.requireOrg())}/workspaces/${encodeURIComponent(t.workspaceId)}/agent`,
          ...region,
        });
        return validHostKey(typeof agent?.ssh_host_key === 'string' ? agent.ssh_host_key : '');
      } catch (e) {
        // No agent record yet (404) is "not ready", not a failure.
        if (e && typeof e === 'object' && (e as { status?: unknown }).status === 404) return undefined;
        throw e;
      }
    };
    const hostKey = await pollHostKey(readKey, {
      wait: (run) =>
        vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Waiting for ${t.name} to be ready for SSH`, cancellable: true }, (_p, token) => run(() => token.isCancellationRequested)),
    });
    const user = await this.certify(client, t);
    if (!user) throw new Error('Sandscale gave no user for the certificate.');
    const alias = aliasFor(t.kind === 'lease' ? 'lease' : 'ws', t.name, t.workspaceId);
    const k = await this.key(t);
    const knownHosts = path.join(this.keyDir(t), 'known_hosts');
    await fs.writeFile(knownHosts, `${alias} ${hostKey}\n`, { mode: 0o600 });
    await this.broker.start();
    this.broker.allow(t);
    const script = vscode.Uri.joinPath(this.app.context.extensionUri, 'dist', 'sshproxy.js').fsPath;
    const command = proxyCommand(process.platform, process.execPath, script, this.broker.file, t.kind, t.kind === 'lease' ? (t.leaseId ?? '') : t.workspaceId, t.region ?? '');
    const configPath = path.join(os.homedir(), '.ssh', 'config');
    let current = '';
    try {
      current = await fs.readFile(configPath, 'utf8');
    } catch {
      current = '';
    }
    const next = upsertHost(current, { alias, user, identityFile: k.priv, certificateFile: k.cert, knownHostsFile: knownHosts, proxyCommand: command });
    if (next !== current) {
      const first = !current.includes('# >>> sandscale');
      if (first) {
        const ok = await vscode.window.showInformationMessage(
          `Add Sandscale hosts to ${configPath}?`,
          { modal: true, detail: 'The extension adds one block, between Sandscale marker lines, and changes only that block. A copy of the file as it is now is saved next to it.' },
          'Add',
        );
        if (ok !== 'Add') return undefined;
        if (current) await fs.writeFile(`${configPath}.sandscale-backup-${Date.now()}`, current, { mode: 0o600 });
      }
      await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
      await fs.writeFile(configPath, next, { mode: 0o600 });
    }
    const folder = t.kind === 'workspace' ? await this.folderOf(client, t) : `/home/${user}`;
    return { alias, user, folder };
  }

  /** Opens the host in a new window over Remote SSH. */
  async open(t: Target): Promise<void> {
    if (!this.remoteSshInstalled()) {
      await this.offerRemoteSsh();
      return;
    }
    const p = await this.prepare(t);
    if (!p) return;
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(`vscode-remote://ssh-remote+${p.alias}${p.folder}`), { forceNewWindow: true });
  }

  /** A terminal in this window that is a shell on the host (ssh through the same entry; no Remote SSH extension needed). */
  async terminal(t: Target): Promise<void> {
    const p = await this.prepare(t);
    if (!p) return;
    const term = vscode.window.createTerminal({ name: `Sandscale: ${t.name}`, shellPath: 'ssh', shellArgs: [p.alias], iconPath: new vscode.ThemeIcon('remote-explorer') });
    term.show();
  }

  private async folderOf(client: Sandscale, t: Target): Promise<string> {
    try {
      const info = await client.workspaces.connectInfo(t.workspaceId, t.region ? { region: t.region } : {});
      if (info.folder && info.folder.startsWith('/')) return info.folder;
    } catch {
      // the home folder below
    }
    return '/';
  }

  dispose(): void {
    this.broker.dispose();
  }
}

export function targetOf(node: Node): Target | undefined {
  if (node.kind === 'workspace') return { kind: 'workspace', workspaceId: node.ws.id, name: node.ws.name || node.ws.id, ...(node.ws.region ? { region: node.ws.region } : {}) };
  if (node.kind === 'lease' && node.lease.workspaceId)
    return { kind: 'lease', workspaceId: node.lease.workspaceId, leaseId: node.lease.id, name: node.lease.purpose || node.lease.id, ...(node.lease.region ? { region: node.lease.region } : {}) };
  return undefined;
}

export function registerRemote(app: App): vscode.Disposable[] {
  const opener = new RemoteOpener(app);
  return [
    opener,
    vscode.commands.registerCommand(
      'sandscale.workspaceTerminal',
      guarded(app, async (node: Node) => {
        const t = targetOf(node);
        if (!t) return;
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Opening a terminal in ${t.name}` }, () => opener.terminal(t));
      }),
    ),
    vscode.commands.registerCommand(
      'sandscale.openRemote',
      guarded(app, async (node: Node) => {
        const t = targetOf(node);
        if (!t) return;
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Opening ${t.name} over Remote SSH` }, () => opener.open(t));
      }),
    ),
  ];
}
