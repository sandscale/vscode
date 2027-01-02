// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// A small stand-in for Sandscale's sign-in and API on 127.0.0.1, for the integration tests and the
// screenshots. It answers in the server's shapes (as the SDK reads them), checks the bearer token it
// issued on every API call, and records requests so tests can check what the extension sent. It
// holds no real credential: its tokens are random per run.

import { randomBytes, createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as dial, type AddressInfo, type Socket } from 'node:net';
import { WebSocketServer } from 'ws';

export interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

type Json = Record<string, unknown>;

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const ORG = '7d2c6a10-4b3e-4f7a-9a51-0c9e3b1f2a44';
/** The sandbox a running workstation of the stand-in is. */
export const DESKTOP_BOX = '5b1f0a52-3c1e-4d2a-8f61-9a7c2e4d6b10';

export interface MockOptions {
  /** Answer the device grant only after this many polls (default 1). */
  devicePolls?: number;
  /** Access token lifetime in seconds (default 900). */
  accessTtl?: number;
}

export class MockSandscale {
  server: Server;
  origin = '';
  requests: Recorded[] = [];
  accessTokens = new Set<string>();
  refreshTokens = new Set<string>();
  revoked: string[] = [];
  codes = new Map<string, { challenge: string; redirect: string }>();
  devicePolls = 0;
  sandboxes: Json[] = [
    { id: 'sbx_9f2c1a', name: 'api-tests', status: 'running', template: 'builtin:python', cpu_count: 2, mem_mb: 4096, ttl_seconds: 3600, started_at: iso(12), region: 'us1', suspend: { can_pause: true, can_resume: false } },
    { id: 'sbx_41be7d', name: 'web-preview', status: 'running', template: 'builtin:node', cpu_count: 4, mem_mb: 8192, ttl_seconds: 7200, started_at: iso(48), region: 'us1', suspend: { can_pause: true, can_resume: false } },
    { id: 'sbx_c07e55', name: 'agent-scratch', status: 'paused', template: 'builtin:base', cpu_count: 2, mem_mb: 2048, ttl_seconds: 3600, started_at: iso(95), region: 'us1', suspend: { can_pause: false, can_resume: true } },
    { id: 'sbx_0ld000', name: 'yesterday', status: 'terminated', template: 'builtin:go', region: 'us1' },
  ];
  workspaces: Json[] = [
    { id: 'ws_51a0', name: 'monorepo-dev', status: 'running', health: 'healthy', template_id: 'tpl_dev' },
    { id: 'ws_77b2', name: 'data-notebooks', status: 'stopped' },
  ];
  workstations: Json[] = [
    { id: 'wst_3c19', name: 'browser-agent', state: 'running', instance_id: DESKTOP_BOX, cpu_count: 2, mem_mb: 4096, sleeps_at: iso(-25) },
    { id: 'wst_8d40', name: 'qa-desktop', state: 'sleeping', cpu_count: 4, mem_mb: 8192 },
  ];
  leases: Json[] = [{ id: 'lease_2f81', pool_id: 'pool_linux', state: 'active', purpose: 'release build', size: { name: 'large', cpu_cores: 16, memory_gb: 64 }, workspace_id: 'ws_lease_1', host: { status: 'ready', ready: true }, expires_at: iso(-42) }];
  runs: Json[] = [
    { id: 'run_a1', status: 'completed', command: ['sh', '-c', 'pytest -q tests/test_api.py'], exit_code: 0, started_at: iso(3), finished_at: iso(2) },
    { id: 'run_a2', status: 'failed', command: ['sh', '-c', 'python3 scripts/migrate.py --check'], exit_code: 1, started_at: iso(9), finished_at: iso(9) },
  ];
  notices: Json[] = [
    { id: 'n1', kind: 'sandbox.ending', title: 'web-preview ends in 10 minutes', body: 'Add time or take a snapshot to keep /workspace.', link: '/sandboxes/sbx_41be7d', created_at: iso(1) },
    { id: 'n2', kind: 'build.task_finished', title: 'release build finished', link: '/build-hosts/leases/lease_2f81', created_at: iso(30) },
  ];
  uploads: { box: string; dir: string; bytes: number }[] = [];
  execs: { box: string; command: unknown; workdir?: unknown }[] = [];
  sessionInput = '';
  lastExit = 0;

  /** Files of the editable area /workspace/edit in every box: the file-system tests read and write here. */
  store = new Map<string, { data: Buffer; mode: string; mtime: number }>([['/workspace/edit/notes.txt', { data: Buffer.from('first line\n'), mode: '0644', mtime: Date.now() - 60_000 }],
    ['/workspace/README.md', { data: Buffer.from('# /workspace/README.md\n\nHello from the sandbox.\n'), mode: '0644', mtime: Date.now() - 3_600_000 }],
    ['/workspace/pyproject.toml', { data: Buffer.from('# /workspace/pyproject.toml\n\nHello from the sandbox.\n'), mode: '0644', mtime: Date.now() - 3_600_000 }],
  ]);
  dirs = new Set<string>(['/workspace/edit']);
  snapshots: Json[] = [
    { id: 'snap_a1', instance_id: 'sbx_9f2c1a', status: 'ready', label: 'before migration', size_bytes: 52428800, created_at: iso(120), region: 'us1' },
    { id: 'snap_b2', instance_id: 'sbx_41be7d', status: 'creating', label: '', size_bytes: 0, created_at: iso(1), region: 'us1' },
  ];
  templates: Json[] = [{ id: 'tpl_1', name: 'api-base', version: '0.1.0', status: 'ready', cpu_count: 2, mem_size_mb: 2048, region: 'us1' }];
  vaultNames: Record<string, string[]> = { '': ['app/', 'db-password'], app: ['stripe-key'] };
  leaseRuns: Json[] = [{ id: '00000000-0000-4000-8000-000000000001', lease_id: 'lease_2f81', argv: ['make'], command: 'make', state: 'completed', exit_code: 0 }];
  /** What each desktop ticket request asked (the ticket itself is not kept). */
  desktopRequests: { id: string; origin?: string; view_only?: boolean; bearer: boolean }[] = [];
  /** Set to a status to refuse the next control ticket (for example 409 person_in_control). */
  refuseControl?: { status: number; code: string; message: string };
  /** Set to answer the ticket request with the approval hold. */
  holdForApproval = false;
  /** The regions the public list answers; a test adds a second one to see how the view treats it. */
  regionsList: Json[] = [{ id: 'us1', status: 'live' }];
  /** Failures to inject: a request whose path (with query) matches answers this, `times` times. */
  failures: { match: RegExp; host?: RegExp; status: number; code: string; message: string; times: number }[] = [];
  /** Every request that was refused by a failure above. */
  injected: string[] = [];
  /** Extra items, as a real server can send them, for the readers' tolerance tests. */
  oddNotifications: unknown[] = [];
  oddWorkstations: unknown[] = [];
  sshOpened = 0;
  certificates = 0;
  /** Answers a request itself (true), for tests with sandboxes that really run (test/real-boxes.ts). */
  hook?: (req: IncomingMessage, res: ServerResponse, body: Buffer) => Promise<boolean>;

  constructor(private readonly options: MockOptions = {}) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        this.requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: body.toString('utf8') });
        this.handle(req, res, body).catch((e: unknown) => this.json(res, 500, { error: { code: 'mock_error', message: String(e) } }));
      });
    });
    this.server.on('upgrade', (req, socket, head) => void this.tunnel(wss, req, socket as Socket, head));
    // The workspace SSH relay: an echo, for the bearer token this server issued only.
    this.server.on('upgrade', (req, socket, head) => {
      if (/\/ports\/[^/]+\/connect$/.test(new URL(req.url ?? '/', 'http://x').pathname)) return;
      const auth = String(req.headers.authorization ?? '');
      const at = new URL(req.url ?? '/', 'http://x').pathname;
      const box = /^\/api\/v1\/sandbox\/instances\/([^/]+)\/ssh\/connect$/.exec(at)?.[1];
      const ok = box ? !this.sshRefusal(box) && req.headers['sec-websocket-protocol'] === 'keystone-ssh.v1' : /^\/api\/v1\/orgs\/[^/]+\/workspaces\/[^/]+\/ssh$/.test(at);
      if (!ok || !auth.startsWith('Bearer ') || !this.accessTokens.has(auth.slice(7))) {
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\n\r\n{"error":{"code":"not_authorized","message":"only the workspace owner may open SSH"}}');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.sshOpened++;
        if (this.ssh) return void this.ssh.serve(ws);
        ws.on('message', (d) => ws.send(d, { binary: true }));
      });
    });
  }

  /** A real sshd behind the SSH relays (test/real-ssh.ts); without one they echo. */
  ssh?: { user: string; hostKey: string; sign: (publicKey: string, keyId: string) => string; serve: (ws: import('ws').WebSocket) => void };
  /** The organization's sandbox SSH policy, and sandboxes another person started. */
  sshPolicy = { enabled: true };
  notMine = new Set<string>();
  /** How often a started workspace still reads as starting. */
  startReads = 1;

  private sshRefusal(box: string): { status: number; code: string; message: string } | undefined {
    if (!this.sshPolicy.enabled) return { status: 403, code: 'ssh_disabled', message: "the organization's sandbox policy turns SSH off" };
    if (this.notMine.has(box)) return { status: 403, code: 'policy_denied', message: "the organization's sandbox policy lets only the person who started the sandbox use SSH" };
    const b = this.sandboxes.find((x) => x.id === box);
    if (!b) return { status: 404, code: 'not_found', message: 'no such sandbox' };
    if (b.status !== 'running') return { status: 409, code: 'instance_not_running', message: 'the sandbox is not running' };
    return undefined;
  }

  /** The SSH routes of a sandbox, in the shapes the service answers (seen 2026-12-26). */
  private sandboxSsh(id: string, m: string, rest: string, body: Buffer, res: ServerResponse): boolean {
    if (!(rest === '/ssh' && m === 'GET') && !(rest === '/ssh/certificate' && m === 'POST')) return false;
    const no = this.sshRefusal(id);
    if (no) return this.json(res, no.status, { error: { code: no.code, message: no.message } }), true;
    const host = `ks-sandbox-${id.replace(/[^a-z0-9]/g, '').slice(0, 12)}`;
    const info = {
      host,
      user: this.ssh?.user ?? 'sandbox',
      known_hosts: `${host} ${this.ssh?.hostKey ?? 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockHostKey'}`,
      host_key_sha256: 'SHA256:mock',
      certificate_path: `/api/v1/sandbox/instances/${id}/ssh/certificate`,
      connect_path: `/api/v1/sandbox/instances/${id}/ssh/connect`,
      subprotocol: 'keystone-ssh.v1',
      cert_ttl_seconds: 600,
    };
    if (rest === '/ssh') return this.json(res, 200, info), true;
    this.certificates++;
    const { public_key } = JSON.parse(body.toString('utf8')) as { public_key: string };
    const serial = String(this.certificates);
    const certificate = this.ssh?.sign(public_key, `usr_1:${id}:${serial}`) ?? 'ssh-ed25519-cert-v01@openssh.com AAAAmock';
    return this.json(res, 200, { ...info, certificate, serial, key_id: `usr_1:${id}:${serial}`, valid_before: iso(-10) }), true;
  }

  /** Ports of sandboxes that really answer: the sandbox's port and the one of this computer behind it. */
  readonly behind = new Map<number, number>();
  /** What a sandbox declares it offers on its private network. */
  readonly services = new Map<string, { name: string; port: number }[]>();
  exposures: { id: string; box: string; port: number; status: string }[] = [];
  links: Json[] = [];
  visibilities = ['team'];
  /** Refuse the next connects (or exposes) so. */
  refuseConnect?: { status: number; code: string; message: string };
  refuseExpose?: { status: number; code: string; message: string };
  tunnels = new Set<import('ws').WebSocket>();
  /** The largest message a tunnel took. */
  largest = 0;

  /** keystone-port-forward.v1: one TCP connection to the port in binary messages. */
  private async tunnel(wss: WebSocketServer, req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const at = /^\/api\/v1\/sandbox\/instances\/([^/]+)\/ports\/([^/]+)\/connect$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
    if (!at) return;
    const no = (status: number, code: string, message: string) => socket.end(`HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ error: { code, message } })}`);
    this.requests.push({ method: 'UPGRADE', path: req.url ?? '', headers: req.headers, body: '' });
    if (!this.accessTokens.has(String(req.headers.authorization ?? '').slice(7))) return void no(401, 'unauthorized', 'sign in');
    if (this.refuseConnect) return void no(this.refuseConnect.status, this.refuseConnect.code, this.refuseConnect.message);
    if (req.headers['sec-websocket-protocol'] !== 'keystone-port-forward.v1') return void no(400, 'websocket_required', 'the subprotocol is required');
    const e = this.exposures.find((x) => x.id === at[2] && x.box === at[1]);
    if (!e) return void no(404, 'not_found', 'no such exposure');
    if (e.status !== 'open') return void no(410, 'port_exposure_closed', 'the exposure is closed');
    const guest = dial(this.behind.get(e.port) ?? e.port, '127.0.0.1');
    guest.once('error', () => no(502, 'port_refused', 'nothing listens on the port'));
    guest.once('connect', () => {
      guest.removeAllListeners('error');
      guest.on('error', () => undefined);
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.tunnels.add(ws);
        ws.on('message', (d: Buffer) => {
          this.largest = Math.max(this.largest, d.length);
          if (!guest.write(d)) {
            ws.pause();
            guest.once('drain', () => ws.resume());
          }
        });
        guest.on('data', (d: Buffer) => {
          for (let i = 0; i < d.length; i += 32 * 1024) ws.send(d.subarray(i, i + 32 * 1024), { binary: true });
          if (ws.bufferedAmount > 1 << 20) {
            guest.pause();
            const t = setInterval(() => ws.bufferedAmount < 1 << 18 && (clearInterval(t), guest.resume()), 5);
          }
        });
        guest.on('close', () => ws.close(1000, 'ended'));
        ws.on('close', () => (this.tunnels.delete(ws), guest.destroy()));
      });
    });
  }

  private ports(id: string, m: string, rest: string, body: Buffer, res: ServerResponse): boolean {
    const mine = () => this.exposures.filter((e) => e.box === id && e.status === 'open').map((e) => ({ id: e.id, instance_id: id, port: e.port, status: e.status }));
    if (rest === '/services' && m === 'GET') return this.json(res, 200, { sandbox_id: id, services: this.services.get(id) ?? [], reaches: [] }), true;
    if (rest === '/ports' && m === 'GET' && mine().length) return this.json(res, 200, { ports: mine() }), true;
    if (rest === '/ports' && m === 'POST') {
      if (this.refuseExpose) return this.json(res, this.refuseExpose.status, { error: { code: this.refuseExpose.code, message: this.refuseExpose.message } }), true;
      const { port } = JSON.parse(body.toString('utf8')) as { port: number };
      let e = this.exposures.find((x) => x.box === id && x.port === port && x.status === 'open');
      const status = e ? 200 : 201;
      if (!e) this.exposures.push((e = { id: `exp_${randomBytes(4).toString('hex')}`, box: id, port, status: 'open' }));
      return this.json(res, status, { id: e.id, instance_id: id, port, status: 'open' }), true;
    }
    const one = /^\/ports\/([^/]+)(\/preview-links)?$/.exec(rest);
    const e = one && this.exposures.find((x) => x.box === id && x.status === 'open' && (x.id === one[1] || String(x.port) === one[1]));
    if (one && e && !one[2] && m === 'DELETE') {
      e.status = 'closed';
      res.writeHead(204).end();
      return true;
    }
    if (one && e && one[2]) {
      const { visibility } = JSON.parse(body.toString('utf8')) as { visibility: string };
      const link = { id: `pl_${this.links.length + 10}`, instance_id: id, exposure_id: e.id, port: e.port, visibility, status: 'active', url: `https://p${e.port}-demo.preview.example.dev/?k=${randomBytes(6).toString('hex')}`, expires_at: iso(-60) };
      this.links.push(link);
      return this.json(res, 201, link), true;
    }
    if (rest === '/preview-links' && (this.links.length || this.exposures.some((x) => x.box === id))) return this.json(res, 200, { preview_links: this.links.filter((l) => l.instance_id === id), visibilities: this.visibilities }), true;
    return false;
  }

  async start(port = 0): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', () => resolve()));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.origin;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  private issue(): Json {
    const access = `mock_at_${randomBytes(12).toString('hex')}`;
    const refresh = `mock_rt_${randomBytes(12).toString('hex')}`;
    this.accessTokens.add(access);
    this.refreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: this.options.accessTtl ?? 900 };
  }

  private form(body: Buffer): URLSearchParams {
    return new URLSearchParams(body.toString('utf8'));
  }

  private async handle(req: IncomingMessage, res: ServerResponse, body: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin);
    const p = url.pathname;
    const m = req.method ?? 'GET';
    // Sign-in.
    if (p === '/.well-known/openid-configuration') {
      return this.json(res, 200, {
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/oauth2/authorize`,
        token_endpoint: `${this.origin}/oauth2/token`,
        userinfo_endpoint: `${this.origin}/oauth2/userinfo`,
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (p === '/oauth2/authorize') {
      const redirect = url.searchParams.get('redirect_uri') ?? '';
      const code = `code_${randomBytes(6).toString('hex')}`;
      this.codes.set(code, { challenge: url.searchParams.get('code_challenge') ?? '', redirect });
      const to = new URL(redirect);
      to.searchParams.set('code', code);
      to.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { location: to.toString() }).end();
      return;
    }
    if (p === '/oauth2/device' && m === 'POST') {
      return this.json(res, 200, { device_code: 'dev_123', user_code: 'WDJB-MJHT', verification_uri: `${this.origin}/device`, expires_in: 600, interval: 1 });
    }
    if (p === '/oauth2/token' && m === 'POST') {
      const f = this.form(body);
      if (f.get('client_id') !== 'sandscale-cli') return this.json(res, 401, { error: 'invalid_client' });
      const grant = f.get('grant_type');
      if (grant === 'authorization_code') {
        const code = this.codes.get(f.get('code') ?? '');
        this.codes.delete(f.get('code') ?? '');
        const challenge = createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url');
        if (!code || code.challenge !== challenge || code.redirect !== f.get('redirect_uri')) return this.json(res, 400, { error: 'invalid_grant', error_description: 'The code is not valid.' });
        return this.json(res, 200, this.issue());
      }
      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
        this.devicePolls++;
        if (this.devicePolls <= (this.options.devicePolls ?? 1)) return this.json(res, 400, { error: 'authorization_pending' });
        return this.json(res, 200, this.issue());
      }
      if (grant === 'refresh_token') {
        const rt = f.get('refresh_token') ?? '';
        if (!this.refreshTokens.delete(rt)) return this.json(res, 400, { error: 'invalid_grant', error_description: 'The refresh token is not valid.' });
        return this.json(res, 200, this.issue());
      }
      return this.json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (p === '/oauth2/revoke' && m === 'POST') {
      const t = this.form(body).get('token') ?? '';
      this.revoked.push(t);
      this.refreshTokens.delete(t);
      return this.json(res, 200, {});
    }
    if (p === '/api/v1/regions') {
      return this.json(res, 200, { regions: this.regionsList.map((r) => ({ api_url: this.origin, ...r })) });
    }
    if (this.hook && (await this.hook(req, res, body))) return;
    // Everything else needs a token this server issued.
    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ') || !this.accessTokens.has(auth.slice(7))) return this.json(res, 401, { error: { code: 'unauthorized', message: 'Sign in again.' } });
    for (const f of this.failures) {
      if (f.times > 0 && f.match.test(req.url ?? '') && (!f.host || f.host.test(String(req.headers.host ?? '')))) {
        f.times--;
        this.injected.push(`${m} ${req.url}`);
        return this.json(res, f.status, { error: { code: f.code, message: f.message } });
      }
    }
    if (p === '/oauth2/userinfo') return this.json(res, 200, { sub: 'usr_1', email: 'ada@example.com', name: 'Ada', org_id: ORG });
    if (new RegExp(`^/api/v1/sandbox/instances/${DESKTOP_BOX}/desktop$`).test(p)) {
      if (m === 'GET') return this.json(res, 200, { available: true, port: 5901, max_ttl_seconds: 3600 });
      const b = JSON.parse(body.toString('utf8') || '{}') as { origin?: string; view_only?: boolean };
      this.desktopRequests.push({ id: DESKTOP_BOX, origin: b.origin, view_only: b.view_only, bearer: auth.startsWith('Bearer ') });
      if (this.holdForApproval) return this.json(res, 202, { code: 'approval_pending', decided_by: 'agent_permissions', error: { message: 'Your organization approves desktop access first.', approval_id: 'apr_1', console_url: `${this.origin}/approvals/apr_1` } });
      if (b.view_only === false && this.refuseControl) return this.json(res, this.refuseControl.status, { error: { code: this.refuseControl.code, message: this.refuseControl.message } });
      return this.json(res, 201, {
        ticket: randomBytes(24).toString('base64url'),
        ticket_expires_at: new Date(Date.now() + 60_000).toISOString(),
        ticket_protocol_prefix: 'keystone-ticket.',
        connect_path: `/api/v1/sandbox/instances/${DESKTOP_BOX}/desktop/connect`,
        subprotocol: 'keystone-desktop.v1',
        view_only: b.view_only !== false,
        exposure_id: 'exp_d1',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        port: 5901,
      });
    }
    const sandbox = /^\/api\/v1\/sandbox\/instances\/([^/]+)(\/.*)?$/.exec(p);
    if (p === '/api/v1/sandbox/instances' && m === 'GET') {
      // A second region of the stand-in is the same server under another host name (localhost).
      const region = url.searchParams.get('region') ?? (String(req.headers.host ?? '').startsWith('localhost') ? 'eu1' : null);
      return this.json(res, 200, { data: this.sandboxes.filter((s) => !region || s.region === region), has_more: false });
    }
    if (p === '/api/v1/sandbox/instances' && m === 'POST') {
      const req2 = JSON.parse(body.toString('utf8') || '{}') as Json;
      const box = { id: `sbx_${randomBytes(3).toString('hex')}`, name: 'new', status: 'running', template: req2.template_id ?? 'builtin:base', cpu_count: 2, mem_mb: 2048, region: 'us1', started_at: iso(0), suspend: { can_pause: true } };
      this.sandboxes.unshift(box);
      return this.json(res, 201, box);
    }
    if (sandbox) {
      const id = sandbox[1] ?? '';
      const rest = sandbox[2] ?? '';
      const box = this.sandboxes.find((s) => s.id === id);
      if (!box) return this.json(res, 404, { error: { code: 'not_found', message: 'No such sandbox.' } });
      if (rest === '' && m === 'GET') return this.json(res, 200, box);
      if (rest === '' && m === 'DELETE') {
        box.status = 'terminated';
        return this.json(res, 200, {});
      }
      if (rest === '/pause') {
        box.status = 'paused';
        return this.json(res, 200, { id, status: 'paused' });
      }
      if (rest === '/resume') {
        box.status = 'running';
        return this.json(res, 200, { id, status: 'running' });
      }
      if (rest === '/files/stat') {
        const path = url.searchParams.get('path') ?? '';
        const f = this.store.get(path);
        if (f) return this.json(res, 200, { name: path.split('/').pop(), path, type: 'file', size_bytes: f.data.length, mode: f.mode, modified_at: new Date(f.mtime).toISOString() });
        if (this.dirs.has(path)) return this.json(res, 200, { name: path.split('/').pop(), path, type: 'dir', size_bytes: 0, modified_at: new Date().toISOString() });
        return this.json(res, 404, { error: { code: 'file_not_found', message: `No such file: ${path}` } });
      }
      if (rest === '/files/mkdir' && m === 'POST') {
        const p2 = (JSON.parse(body.toString('utf8')) as Json).path as string;
        const had = this.dirs.has(p2);
        this.dirs.add(p2);
        return this.json(res, 200, { created: !had });
      }
      if (rest === '/files/rename' && m === 'POST') {
        const b = JSON.parse(body.toString('utf8')) as { from: string; to: string; overwrite: boolean };
        const f = this.store.get(b.from);
        if (!f) return this.json(res, 404, { error: { code: 'file_not_found', message: 'No such file.' } });
        if (this.store.has(b.to) && !b.overwrite) return this.json(res, 409, { error: { code: 'file_exists', message: 'Exists.' } });
        this.store.delete(b.from);
        this.store.set(b.to, f);
        return this.json(res, 200, { entry: { name: b.to.split('/').pop(), path: b.to, type: 'file', size_bytes: f.data.length } });
      }
      if (rest === '/files' && m === 'PUT') {
        const ct = String(req.headers['content-type'] ?? '');
        let path: string;
        let data: Buffer;
        let mode = '0644';
        if (ct.includes('json')) {
          const b = JSON.parse(body.toString('utf8')) as { path: string; content: string; mode?: string };
          path = b.path;
          data = Buffer.from(b.content, 'base64');
          mode = b.mode ?? this.store.get(b.path)?.mode ?? '0644';
        } else {
          path = url.searchParams.get('path') ?? '';
          data = body;
        }
        this.store.set(path, { data, mode, mtime: Date.now() });
        return this.json(res, 200, { path, size_bytes: data.length });
      }
      if (rest === '/files' && m === 'DELETE') {
        const path = url.searchParams.get('path') ?? '';
        const had = this.store.delete(path) || this.dirs.delete(path);
        return this.json(res, 200, { removed: had });
      }
      if (rest === '/files' && this.store.has(url.searchParams.get('path') ?? '')) {
        const f = this.store.get(url.searchParams.get('path') ?? '');
        return this.json(res, 200, { type: 'file', content: f?.data.toString('base64') });
      }
      if (rest === '/files' && url.searchParams.get('path') === '/workspace/edit') {
        return this.json(res, 200, { type: 'dir', entries: [...this.store.keys()].filter((k) => k.startsWith('/workspace/edit/')).map((k) => ({ name: k.split('/').pop(), type: 'file', size_bytes: this.store.get(k)?.data.length })) });
      }
      if (rest === '/files') {
        const path = url.searchParams.get('path') ?? '/workspace';
        if (path === '/workspace')
          return this.json(res, 200, {
            type: 'dir',
            entries: [
              { name: 'src', type: 'dir' },
              { name: 'tests', type: 'dir' },
              { name: 'README.md', type: 'file', size_bytes: 1834 },
              { name: 'pyproject.toml', type: 'file', size_bytes: 612 },
            ],
          });
        if (path.endsWith('.md') || path.endsWith('.toml') || path.endsWith('.py'))
          return this.json(res, 200, { type: 'file', content: Buffer.from(`# ${path}\n\nHello from the sandbox.\n`).toString('base64') });
        return this.json(res, 200, { type: 'dir', entries: [{ name: 'app.py', type: 'file', size_bytes: 2210 }, { name: 'models.py', type: 'file', size_bytes: 5120 }] });
      }
      if (this.ports(id, m, rest, body, res) || this.sandboxSsh(id, m, rest, body, res)) return;
      if (rest === '/ports' && m === 'GET') return this.json(res, 200, { ports: id === 'sbx_41be7d' ? [{ id: 'exp_1', instance_id: id, port: 3000, status: 'open' }, { id: 'exp_2', instance_id: id, port: 5432, status: 'open' }] : [] });
      if (/^\/ports\/[^/]+\/preview-links$/.test(rest)) return this.json(res, 201, { id: 'pl_2', port: 8080, visibility: 'team', status: 'active', url: 'https://p8080-sbx.preview.sandscale.dev/' });
      if (rest === '/preview-links') return this.json(res, 200, { preview_links: id === 'sbx_41be7d' ? [{ id: 'pl_1', port: 3000, visibility: 'team', status: 'active', url: 'https://p3000-sbx41be7d.preview.sandscale.dev/' }] : [], visibilities: ['team'] });
      if (rest === '/runs') return this.json(res, 200, { data: this.runs });
      // As us1 answered on 2026-12-25: a small snapshot is ready at once.
      if (rest === '/snapshot') return this.json(res, 201, { id: 'snap_1', instance_id: id, status: 'ready', label: '', size_bytes: 142, created_at: new Date().toISOString(), ready_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 86400_000).toISOString() });
      if (rest === '/fork') return this.json(res, 201, { id: 'fork_1', parent_id: id, status: 'done', requested: 2, started: 2, children: [], notices: [] });
      if (rest === '/project' && m === 'POST') {
        this.uploads.push({ box: id, dir: url.searchParams.get('dir') ?? '', bytes: body.length });
        return this.json(res, 200, { files: 1, bytes: body.length });
      }
      if (rest === '/exec' && m === 'POST') {
        const b = JSON.parse(body.toString('utf8')) as Json;
        this.execs.push({ box: id, command: b.command, workdir: b.workdir });
        return this.json(res, 202, { run_id: 'run_live1', status: 'running' });
      }
      if (rest === '/logs') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const last = JSON.stringify(this.execs.at(-1)?.command ?? '');
        const tests = last.includes('pytest');
        const lines = tests
          ? ['============ test session starts ============\n', 'collected 3 items\n\n', 'tests/test_api.py .                          [ 33%]\n', 'tests/test_auth.py .F                        [100%]\n\n', 'FAILED tests/test_auth.py::test_rejects_expired_token - AssertionError\n', '======= 1 failed, 2 passed in 0.41s =======\n']
          : ['payments-api ready\n'];
        lines.forEach((data, i) => res.write(`event: chunk\ndata: ${JSON.stringify({ data, stream: 'stdout', chunk_index: i })}\n\n`));
        this.lastExit = tests ? 1 : 0;
        res.end(`event: done\ndata: ${JSON.stringify({ exit_code: this.lastExit, status: tests ? 'failed' : 'completed' })}\n\n`);
        return;
      }
      if (rest === '/test-results')
        return this.json(res, 200, {
          format: 'junit',
          total: 3,
          passed: 2,
          failed: 1,
          skipped: 0,
          duration_ms: 410,
          failures: [{ name: 'test_rejects_expired_token', suite: 'tests.test_auth', file: 'tests/test_auth.py', line: 9, message: 'AssertionError: assert 200 == 401' }],
          truncated: false,
        });
      if (rest === '/sessions' && m === 'POST') return this.json(res, 201, { session_id: 'ses_1', pid: 42, pty: true, running: true, stdin_open: true });
      if (/^\/sessions\/ses_1\/input$/.test(rest)) {
        this.sessionInput += (JSON.parse(body.toString('utf8')) as Json).data;
        return this.json(res, 200, { session_id: 'ses_1', running: true });
      }
      if (/^\/sessions\/ses_1\/resize$/.test(rest)) return this.json(res, 200, { session_id: 'ses_1', running: true });
      if (/^\/sessions\/ses_1$/.test(rest) && m === 'GET') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (offset === 0) return this.json(res, 200, { session: { session_id: 'ses_1', running: true }, offset: 0, next: 30, stdout: 'user@sandbox:/workspace$ ', stderr: '' });
        await new Promise((r) => setTimeout(r, 200));
        return this.json(res, 200, { session: { session_id: 'ses_1', running: true }, offset, next: offset, stdout: '', stderr: '' });
      }
      if (/^\/sessions\/ses_1$/.test(rest) && m === 'DELETE') return this.json(res, 200, {});
    }
    if (p === '/api/v1/sandbox/snapshots' && m === 'GET') return this.json(res, 200, { snapshots: this.snapshots, usage: { count: this.snapshots.length, bytes: 52428800 } });
    if (/^\/api\/v1\/sandbox\/snapshots\/[^/]+$/.test(p) && m === 'DELETE') {
      const id = p.split('/').pop();
      this.snapshots = this.snapshots.filter((x) => x.id !== id);
      return this.json(res, 200, {});
    }
    if (p === '/api/v1/sandbox/templates' && m === 'GET') return this.json(res, 200, { data: this.templates });
    if (/^\/api\/v1\/sandbox\/templates\/[^/]+$/.test(p) && m === 'DELETE') {
      const id = p.split('/').pop();
      this.templates = this.templates.filter((x) => x.id !== id);
      return this.json(res, 200, {});
    }
    const vaultList = /^\/api\/v1\/vault\/([^/]+)\/metadata\/?(.*)$/.exec(p);
    if (p === '/api/v1/vault/sys/mounts') return this.json(res, 200, { data: { 'secret/': { type: 'kv' }, 'sys/': { type: 'system' } } });
    if (vaultList && m === 'GET') return this.json(res, 200, { data: { keys: this.vaultNames[vaultList[2] ?? ''] ?? [] } });
    if (p === '/api/v1/sandbox/runs/run_live1') return this.json(res, 200, { id: 'run_live1', status: 'completed', exit_code: this.lastExit });
    if (/^\/api\/v1\/sandbox\/runs\/[^/]+\/output$/.test(p)) return this.json(res, 200, { run_id: 'run_a1', status: 'completed', exit_code: 0, finished: true, stdout: 'collected 12 items\n\n............\n12 passed in 1.84s\n', stderr: '' });
    if (p === '/api/v1/sandbox/launch-options')
      return this.json(res, 200, {
        can_start: true,
        size: { max_cpu: 8, max_mem_mb: 16384, max_disk_mb: 102400, default_cpu: 2, default_mem_mb: 2048, cpu_choices: [1, 2, 4, 8], mem_mb_choices: [1024, 2048, 4096, 8192, 16384], disk_mb_choices: [10240, 20480, 51200], included_disk_mb: 10240 },
        network: {
          default: 'none',
          options: [
            { available: true, value: 'none', label: 'No network', description: 'The sandbox cannot reach any network.' },
            { available: true, value: 'allowlist', label: 'Allowlist', description: 'Package registries and the hosts you allow.' },
            { available: true, value: 'full', label: 'Open web', description: 'Any public host on ports 80 and 443.' },
          ],
        },
        name: { max_length: 64 },
        ttl: { max_seconds: 86400, default_seconds: 3600, choices: [{ label: '1 hour', seconds: 3600 }, { label: '4 hours', seconds: 14400 }] },
        templates: [
          { id: 'builtin:python', startable: true, description: 'Python 3.12, pip, uv' },
          { id: 'builtin:node', startable: true, description: 'Node.js 22, npm, pnpm' },
          { id: 'builtin:go', startable: true, description: 'Go 1.25' },
          { id: 'builtin:desktop', startable: false, reason: 'needs 2 GB of memory' },
        ],
        features: { ssh: this.sshPolicy.enabled ? { available: true } : { available: false, code: 'ssh_disabled', reason: "the organization's sandbox policy turns SSH off" } },
      });
    if (p === '/api/v1/network/presets') return this.json(res, 200, { presets: [{ name: 'npm', hosts: ['registry.npmjs.org'] }, { name: 'pypi', hosts: ['pypi.org'] }] });
    if (p === '/api/v1/sandbox/quota') return this.json(res, 200, { plan: 'pro', plan_name: 'Pro', max_instances: 30, active_instances: this.sandboxes.filter((s) => s.status === 'running').length });
    if (p === '/api/v1/sandscale/usage') return this.json(res, 200, { limits: { vcpu_seconds: 300 * 3600 }, vcpu_seconds_used: 257.5 * 3600, vcpu_seconds_left: 42.5 * 3600, period: { resets_at: '2027-01-01T00:00:00Z' } });
    if (/^\/api\/v1\/orgs\/[^/]+\/workspaces\/[^/]+\/ssh\/certificate$/.test(p)) {
      this.certificates++;
      return this.json(res, 200, { certificate: this.ssh?.sign((JSON.parse(body.toString('utf8')) as { public_key: string }).public_key, 'usr_1:ws') ?? 'ssh-ed25519-cert-v01@openssh.com AAAAmock ada', principals: [this.ssh?.user ?? 'ada'], key_id: 'k1', serial: '1' });
    }
    if (/^\/api\/v1\/orgs\/[^/]+\/workspaces\/[^/]+\/agent$/.test(p)) return this.json(res, 200, { id: 'agent_1', ssh_host_key: this.ssh?.hostKey ?? 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockHostKey' });
    const ws = new RegExp(`^/api/v1/orgs/${ORG}/workspaces/([^/]+)(/start)?$`).exec(p);
    const one = ws && this.workspaces.find((w) => w.id === ws[1]);
    if (ws?.[2] && one && m === 'POST') {
      one.status = 'starting';
      one.reads = this.startReads;
      return this.json(res, 202, { id: 'bld_1', workspace_id: one.id, state: 'queued' });
    }
    if (one && m === 'GET') {
      if (one.status === 'starting' && (one.reads = Number(one.reads) - 1) < 0) one.status = 'running';
      return this.json(res, 200, one);
    }
    if (/^\/api\/v1\/orgs\/[^/]+\/workspaces\/[^/]+\/connect$/.test(p)) return this.json(res, 200, { ssh_host: 'monorepo-dev', folder: '/home/ada/monorepo', ssh_ready: true, links: [] });
    if (p === '/api/v1/workstations/launch-options') return this.json(res, 200, { can_create: true, limits: { max_workstations: 3, used: 2 } });
    if (p === '/api/v1/workstations' && m === 'GET') return this.json(res, 200, { workstations: [...this.workstations, ...this.oddWorkstations] });
    if (/^\/api\/v1\/workstations\/[^/]+\/(wake|sleep|stop)$/.test(p)) return this.json(res, 200, {});
    if (p === `/api/v1/orgs/${ORG}/workspaces`) return this.json(res, 200, { workspaces: url.searchParams.get('region') === 'eu1' ? [] : this.workspaces });
    const leaseRuns = new RegExp(`^/api/v1/orgs/${ORG}/build/leases/([^/]+)/runs(?:/([^/]+)(/log)?)?$`).exec(p);
    if (leaseRuns) {
      const [, leaseId, runId, log] = leaseRuns;
      if (!runId && m === 'GET') return this.json(res, 200, { runs: this.leaseRuns.filter((r) => r.lease_id === leaseId) });
      if (!runId && m === 'POST') {
        const b = JSON.parse(body.toString('utf8')) as { argv: string[] };
        const run = { id: `00000000-0000-4000-8000-00000000000${this.leaseRuns.length + 1}`, lease_id: leaseId, argv: b.argv, command: b.argv.join(' '), state: 'running', started_at: iso(0) };
        this.leaseRuns.push(run);
        return this.json(res, 201, run);
      }
      const run = this.leaseRuns.find((r) => r.id === runId);
      if (!run) return this.json(res, 404, { error: { code: 'run_not_found', message: 'No such run.' } });
      if (log) {
        // The host stores the log when the run ends; plain text, as the real route answers.
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('cc -o app main.c\nbuild ok\n');
        return;
      }
      run.state = 'completed';
      run.exit_code = 0;
      return this.json(res, 200, run);
    }
    if (p === `/api/v1/orgs/${ORG}/build/leases`) return this.json(res, 200, { leases: url.searchParams.get('region') === 'eu1' ? [] : this.leases });
    if (p === '/api/v1/sandbox/sources') return this.json(res, 200, { sources: [] });
    if (p === '/api/v1/me/notifications') return this.json(res, 200, { notifications: [...this.notices, ...this.oddNotifications] });
    if (/^\/api\/v1\/me\/notifications\/[^/]+\/read$/.test(p)) return this.json(res, 200, {});
    return this.json(res, 404, { error: { code: 'not_found', message: `mock: no route ${m} ${p}` } });
  }
}

export const MOCK_ORG = ORG;
