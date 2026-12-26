// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Open a workspace, a sandbox or a build host lease's host in a new window over Remote SSH, with no
// manual SSH setup. The pieces are the server's: the SSH relay (GET .../workspaces/{id}/ssh or
// .../sandbox/instances/{id}/ssh/connect, a WebSocket re-checked while it lasts), a short-lived SSH
// certificate for a key made on this machine (POST .../ssh/certificate, or the lease's own), and
// the host key Sandscale answers, which is pinned. The extension writes one managed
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
import type WebSocket from 'ws';
import { openSocket } from './websocket';
import { carry } from './ports/forward';
import type { Sandscale } from '@sandscale/sdk';
import type { App } from './app';
import { guarded } from './commands';
import { errorLine, present, type Node } from './model';
import { boxGone } from './run/runner';
import { aliasFor, parseBlock, proxyCommand, removeHosts, upsertHost } from './sshconfig';

type Raw = Record<string, unknown>;

/** A host to connect to: a workspace, a sandbox, or the workspace of a lease's host with the lease's certificate. */
export type Target = { name: string; region?: string } & (
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'lease'; workspaceId: string; leaseId: string }
  | { kind: 'sandbox'; sandboxId: string }
);

/** The id the relay knows a host by. */
export function hostId(t: Target): string {
  return t.kind === 'sandbox' ? t.sandboxId : t.kind === 'lease' ? t.leaseId : t.workspaceId;
}

/** The subprotocol of a sandbox's SSH relay. */
export const SANDBOX_SSH = 'keystone-ssh.v1';
/** A sandbox's host entry is dropped from the SSH configuration once it was not used for this long. */
const STALE_MS = 24 * 3_600_000;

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
    '# Open a Sandscale workspace or sandbox in a new window',
    '',
    `1. Open the Extensions view in ${appName} and install ${extensionId} (Remote SSH).`,
    '2. Run "Sandscale: Open in VS Code..." again. Sandscale then writes the host to ~/.ssh/config (after asking once) and opens it.',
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

  /** One file per window: a second window must not take over the hosts of the first. */
  get file(): string {
    return path.join(this.dir, `relay-${process.pid}.json`);
  }

  /** Removes the files of windows that are gone without having cleaned up. */
  private async sweep(): Promise<void> {
    for (const f of await fs.readdir(this.dir).catch(() => [] as string[])) {
      const pid = Number(/^relay-(\d+)\.json$/.exec(f)?.[1]);
      if (!pid || pid === process.pid) continue;
      try {
        process.kill(pid, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') await fs.rm(path.join(this.dir, f), { force: true });
      }
    }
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
    await this.sweep();
    await fs.writeFile(this.file, JSON.stringify({ port, secret: this.secret }), { mode: 0o600 });
    await fs.chmod(this.file, 0o600).catch(() => undefined);
    // Certificates last minutes: keep the ones of hosts opened from here fresh for reconnects.
    this.refresher = setInterval(() => void this.refreshAll(), 4 * 60_000);
    this.refresher.unref();
  }

  /** Remembers a host opened from this window (the relay serves only these). */
  allow(t: Target): void {
    this.targets.set(`${t.kind}:${hostId(t)}`, t);
  }

  async refreshAll(): Promise<void> {
    const client = this.client();
    if (!client) return;
    for (const [key, t] of this.targets) {
      await this.certify(client, t).catch((e: unknown) => {
        this.log(`ssh certificate for ${t.name}: ${errorLine(e)}`);
        // It ended: there is nothing left to keep a certificate for.
        if (t.kind === 'sandbox' && boxGone(e)) this.targets.delete(key);
      });
    }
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
    ws.on('close', (_code, reason) => {
      if (reason.length) this.log(`ssh relay for ${target.name} closed: ${reason.toString('utf8')}`);
    });
    carry(socket, ws, { onEnd: () => undefined });
  }

  dispose(): void {
    if (this.refresher) clearInterval(this.refresher);
    this.server?.close();
    void fs.rm(this.file, { force: true });
  }
}

/** Opens the host's SSH relay WebSocket as the signed-in person, not reading yet (the host may speak first). */
export async function openRelay(client: Sandscale, t: Target, token: string): Promise<WebSocket> {
  const region = t.region ? { region: t.region } : {};
  if (t.kind === 'sandbox') return openSocket(client, { path: `/api/v1/sandbox/instances/${encodeURIComponent(t.sandboxId)}/ssh/connect`, token, protocol: SANDBOX_SSH, ...region }, true);
  const path = `/api/v1/orgs/${encodeURIComponent(client.transport.requireOrg())}/workspaces/${encodeURIComponent(t.workspaceId)}/ssh`;
  return openSocket(client, { path, token, ...region }, true);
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
    return path.join(this.root, (t.kind === 'sandbox' ? `box-${t.sandboxId}` : t.workspaceId).replace(/[^A-Za-z0-9_-]/g, ''));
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
    if (t.kind === 'sandbox') {
      const c = await client.sandboxes.sshCertificate(t.sandboxId, publicKey, region);
      certificate = c.certificate;
      principals = [c.user];
    } else if (t.kind === 'lease') {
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
      `Opening it in a new window needs a Remote SSH extension, and ${vscode.env.appName} has none installed.`,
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

  /** The host key of a sandbox; a refusal (the SSH policy, another person's sandbox) is the server's. */
  private async sandboxKey(client: Sandscale, t: Target & { kind: 'sandbox' }): Promise<string> {
    const info = await client.sandboxes.sshInfo(t.sandboxId, t.region ? { region: t.region } : {});
    const key = validHostKey(info.knownHosts.trim().split(/\s+/).slice(1).join(' '));
    if (!key) throw new Error('Sandscale answered no SSH host key for the sandbox.');
    return key;
  }

  /** The host key a workspace's agent published, waited for when it has only just started. */
  private async workspaceKey(client: Sandscale, t: Target & { workspaceId: string }): Promise<string> {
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
    return pollHostKey(readKey, {
      wait: (run) =>
        vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Waiting for ${t.name} to be ready for SSH`, cancellable: true }, (_p, token) => run(() => token.isCancellationRequested)),
    });
  }

  /**
   * Gets the host's key and certificate and writes its entry to ~/.ssh/config (asking once before the
   * first change of that file). Returns the alias, the Linux user and, for a workspace, its folder.
   */
  async prepare(t: Target): Promise<{ alias: string; user: string; folder: string } | undefined> {
    const client = this.app.requireClient();
    const hostKey = t.kind === 'sandbox' ? await this.sandboxKey(client, t) : await this.workspaceKey(client, t);
    const user = await this.certify(client, t);
    if (!user) throw new Error('Sandscale gave no user for the certificate.');
    const alias = t.kind === 'sandbox' ? aliasFor('box', t.name, t.sandboxId) : aliasFor(t.kind === 'lease' ? 'lease' : 'ws', t.name, t.workspaceId);
    const k = await this.key(t);
    const knownHosts = path.join(this.keyDir(t), 'known_hosts');
    await fs.writeFile(knownHosts, `${alias} ${hostKey}\n`, { mode: 0o600 });
    await this.broker.start();
    this.broker.allow(t);
    const script = vscode.Uri.joinPath(this.app.context.extensionUri, 'dist', 'sshproxy.js').fsPath;
    const command = proxyCommand(process.platform, process.execPath, script, this.broker.file, t.kind, hostId(t), t.region ?? '');
    const configPath = path.join(os.homedir(), '.ssh', 'config');
    let current = '';
    try {
      current = await fs.readFile(configPath, 'utf8');
    } catch {
      current = '';
    }
    const stale = t.kind === 'sandbox' ? await this.staleBoxes(current) : [];
    const next = upsertHost(removeHosts(current, stale), { alias, user, identityFile: k.priv, certificateFile: k.cert, knownHostsFile: knownHosts, proxyCommand: command });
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
    const folder = t.kind === 'sandbox' ? '/workspace' : t.kind === 'workspace' ? await this.folderOf(client, t) : `/home/${user}`;
    return { alias, user, folder };
  }

  /**
   * Sandboxes are short-lived, so their entries go again: the ones whose certificate was not renewed
   * for a day (an open window renews it every few minutes), with the key and certificate kept here.
   */
  private async staleBoxes(config: string): Promise<string[]> {
    const stale: string[] = [];
    for (const [alias, text] of parseBlock(config)) {
      const at = alias.startsWith('sandscale-box-') ? /^ *CertificateFile "(.+)"$/m.exec(text)?.[1]?.replace(/%%/g, '%') : undefined;
      if (!at) continue;
      // The block is a text file of the person's: only a box's own folder of the extension's storage is removed.
      const dir = path.resolve(path.dirname(at));
      const used = await fs.stat(at).then((x) => x.mtimeMs, () => 0);
      if (Date.now() - used < STALE_MS) continue;
      stale.push(alias);
      if (path.dirname(dir) === path.resolve(this.root) && /^box-[A-Za-z0-9_-]+$/.test(path.basename(dir))) await fs.rm(dir, { recursive: true, force: true });
    }
    return stale;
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

  private async folderOf(client: Sandscale, t: Target & { workspaceId: string }): Promise<string> {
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
  if (node.kind === 'sandbox') return { kind: 'sandbox', sandboxId: node.box.id, name: present(node).label, ...(node.box.region ? { region: node.box.region } : {}) };
  if (node.kind === 'lease' && node.lease.workspaceId)
    return { kind: 'lease', workspaceId: node.lease.workspaceId, leaseId: node.lease.id, name: node.lease.purpose || node.lease.id, ...(node.lease.region ? { region: node.lease.region } : {}) };
  return undefined;
}

export function registerRemote(app: App, opener: RemoteOpener): vscode.Disposable[] {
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
