// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Gives the stand-in API sandboxes that really run: each is a directory of this computer that
// stands for /workspace, archives are unpacked with tar and commands run with sh in a process group
// of their own. So the tests check what arrives and what a stop does, not what was called.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MockSandscale } from './mock-api';

interface Run {
  id: string;
  box: string;
  command: string[];
  chunks: { data: string; stream: string }[];
  exit?: number;
  child: ChildProcess;
  watchers: Set<() => void>;
}

export interface BoxBody {
  template_id?: string;
  timeout_sec?: number;
  ttl_seconds?: number;
  timeout_seconds?: number;
  vault_env?: unknown;
  metadata?: unknown;
  cpu_count?: number;
  mem_mb?: number;
  disk_mb?: number;
  network?: string;
  network_presets?: string[];
  env?: Record<string, string>;
}

export class RealBoxes {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxes-'));
  readonly runs = new Map<string, Run>();
  readonly links = new Map<string, { box: string; dir: string }>();
  created: BoxBody[] = [];
  /** Forks asked for, as the forks route lists them. */
  forks: { id: string; parent_id: string; requested: number; started: number; status: string; children: { id: string; status: string; error?: string }[]; [k: string]: unknown }[] = [];
  /** Refuse a fork (the answer of a host with no memory left is 503 provisioner_unavailable). */
  refuseFork?: { status: number; code: string; message: string };
  /** A fork starts only this many copies; the rest carry an error. */
  forkRoom = 16;
  /** The fork is done but its answer never arrives, this many times. */
  loseFork = 0;
  /** Held until this resolves: a fork that takes its time. */
  forkHold?: Promise<void>;
  /** A batch starts only this many boxes; the rest stay queued. */
  batchRoom = 16;
  batches = new Map<string, Record<string, unknown>[]>();
  dequeued: string[] = [];
  snapshots = new Map<string, string>();
  snapshotsDeleted: string[] = [];
  /** Boxes stopped through the API, in order. */
  stopped: string[] = [];
  /** Refuse the first stops of a box with 503. */
  stopFailures = 0;
  timeouts: { box: string; seconds: number }[] = [];
  /** Entries of every archive, in order: what went over the network. */
  archives: { box: string; via: 'link' | 'plain'; bytes: number; entries: string[] }[] = [];
  /** Refuse upload links with this status. */
  refuseLinks?: { status: number; code: string };
  /** Refuse creating a sandbox. */
  refuseCreate?: { status: number; code: string; message: string };
  /** Cut the output stream after this many pieces, this many times. */
  cut = { after: 0, times: 0 };
  /** The log route fails with this status, this many times. */
  logFailures = { status: 0, times: 0 };
  maxTimeout?: number;
  /** What `ss` answers in every sandbox (they share this computer's network). */
  listening: number[] = [];
  looks = 0;

  constructor(private readonly mock: MockSandscale) {
    mock.hook = (req, res, body) => this.handle(req.method ?? 'GET', new URL(req.url ?? '/', 'http://x'), res, body, String(req.headers.authorization ?? ''));
  }

  root(box: string): string {
    return path.join(this.dir, box);
  }

  /** The files under a sandbox's /workspace, relative, sorted. */
  files(box: string): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(path.join(this.root(box), d), { withFileTypes: true })) {
        const rel = d ? `${d}/${e.name}` : e.name;
        if (e.isDirectory()) walk(rel);
        else out.push(rel);
      }
    };
    walk('');
    return out.sort();
  }

  read(box: string, rel: string): string {
    return fs.readFileSync(path.join(this.root(box), rel), 'utf8');
  }

  end(box: string): void {
    const b = this.mock.sandboxes.find((s) => s.id === box);
    if (b) b.status = 'terminated';
  }

  /** Every command a person asked to run (not the deletes and probes of a send). */
  get commands(): string[] {
    return [...this.runs.values()].filter((r) => r.command[1] === '-lc').map((r) => r.command[2] ?? '');
  }

  close(): void {
    for (const r of this.runs.values()) if (r.exit === undefined) this.kill(r);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  /** The home of every sandbox (a shared go build cache); undefined: its own directory. */
  home?: string;

  private kill(r: Run): void {
    try {
      process.kill(-(r.child.pid as number), 'SIGKILL');
    } catch {
      // it ended by itself
    }
  }

  /** Copies of a sandbox that run now. */
  get copies(): string[] {
    return this.mock.sandboxes.filter((s) => (s as Record<string, unknown>).copy && s.status === 'running').map((s) => String(s.id));
  }

  private copy(of: string, ttl: number): string {
    const parent = this.mock.sandboxes.find((s) => s.id === of) as Record<string, unknown> | undefined;
    const id = `sbx_${randomBytes(4).toString('hex')}`;
    fs.cpSync(this.root(of), this.root(id), { recursive: true, verbatimSymlinks: true });
    this.mock.sandboxes.push({ ...parent, id, copy: true, status: 'running', ttl_seconds: ttl, started_at: new Date().toISOString(), expires_at: new Date(Date.now() + ttl * 1000).toISOString() } as (typeof this.mock.sandboxes)[number]);
    return id;
  }

  private json(res: ServerResponse, status: number, body: unknown): true {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    return true;
  }

  private real(box: string, p: string): string {
    const rel = path.posix.relative('/workspace', p);
    if (rel.startsWith('..')) throw new Error(`outside /workspace: ${p}`);
    return path.join(this.root(box), rel);
  }

  private unpack(box: string, dir: string, body: Buffer, via: 'link' | 'plain'): void {
    const to = this.real(box, dir);
    fs.mkdirSync(to, { recursive: true });
    const list = spawnSync('tar', ['-tzf', '-', '--quoting-style=literal'], { input: body, encoding: 'utf8' });
    if (list.status !== 0) throw new Error(`tar: ${list.stderr}`);
    this.archives.push({ box, via, bytes: body.length, entries: list.stdout.split('\n').filter((l) => l && !l.endsWith('/')) });
    const x = spawnSync('tar', ['-xzf', '-', '-C', to], { input: body, encoding: 'utf8' });
    if (x.status !== 0) throw new Error(`tar: ${x.stderr}`);
  }

  private start(box: string, command: string[], workdir: string, env: Record<string, string>): Run {
    // Programs name their files by where they are: said as the sandbox would say it.
    const says = (d: Buffer) => d.toString('utf8').replaceAll(this.root(box), '/workspace');
    const child = spawn(command[0] as string, command.slice(1), { cwd: this.real(box, workdir), env: { PATH: process.env.PATH ?? '', HOME: this.home ?? this.root(box), ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const run: Run = { id: `run_${randomBytes(4).toString('hex')}`, box, command, chunks: [], child, watchers: new Set() };
    const told = () => run.watchers.forEach((w) => w());
    child.stdout?.on('data', (d: Buffer) => (run.chunks.push({ data: says(d), stream: 'stdout' }), told()));
    child.stderr?.on('data', (d: Buffer) => (run.chunks.push({ data: says(d), stream: 'stderr' }), told()));
    child.on('error', () => ((run.exit = 127), told()));
    child.on('close', (code) => ((run.exit = code ?? 137), told()));
    this.runs.set(run.id, run);
    return run;
  }

  private async handle(m: string, url: URL, res: ServerResponse, body: Buffer, auth: string): Promise<boolean> {
    const p = url.pathname;
    const link = /^\/api\/v1\/sandbox\/upload-links\/([^/]+)$/.exec(p);
    if (link && m === 'PUT') {
      const l = this.links.get(link[1] as string);
      this.links.delete(link[1] as string);
      if (!l || auth) return this.json(res, 404, { error: { code: 'not_found', message: 'no such link' } });
      this.unpack(l.box, l.dir, body, 'link');
      return this.json(res, 200, { kind: 'archive', project: { files: 1, skipped_paths: [] } });
    }
    if (!this.mock.accessTokens.has(auth.slice(7))) return false;
    if (p === '/api/v1/sandbox/instances' && m === 'POST') {
      if (this.refuseCreate) return this.json(res, this.refuseCreate.status, { error: { code: this.refuseCreate.code, message: this.refuseCreate.message } });
      const b = JSON.parse(body.toString('utf8') || '{}') as BoxBody;
      this.created.push(b);
      const ttl = Number((b as Record<string, unknown>).ttl_seconds ?? (b as Record<string, unknown>).timeout_seconds ?? (b as Record<string, unknown>).timeout_sec ?? 3600);
      const box = { id: `sbx_${randomBytes(4).toString('hex')}`, status: 'running', template: b.template_id, cpu_count: b.cpu_count ?? 2, mem_mb: b.mem_mb ?? 2048, region: 'us1', ttl_seconds: ttl, started_at: new Date().toISOString(), expires_at: new Date(Date.now() + ttl * 1000).toISOString() };
      fs.mkdirSync(this.root(box.id));
      this.mock.sandboxes.unshift(box);
      return this.json(res, 201, box);
    }
    if (p === '/api/v1/sandbox/batches' && m === 'POST') {
      const b = JSON.parse(body.toString('utf8')) as { count: number; snapshot_id: string; ttl_seconds: number };
      const of = this.snapshots.get(b.snapshot_id);
      if (!of) return this.json(res, 404, { error: { code: 'snapshot_not_found', message: 'none' } });
      const batch = `batch_${randomBytes(4).toString('hex')}`;
      const starts = Array.from({ length: b.count }, (_, i): Record<string, unknown> => {
        const row = { id: `${batch}_${i}`, start_id: `${batch}_${i}`, batch_id: batch, attempts: 1, priority: 0, waited_seconds: 0, enqueued_at: new Date().toISOString() };
        if (i >= this.batchRoom) return { ...row, state: 'queued' };
        const id = this.copy(of, b.ttl_seconds);
        return { ...row, state: 'started', start: 'cold', instance_id: id, sandbox_id: id };
      });
      this.batches.set(batch, starts);
      const started = starts.filter((x) => x.state === 'started').length;
      return this.json(res, 201, { batch_id: batch, snapshot_id: b.snapshot_id, count: b.count, started, starting: 0, failed: 0, depth: b.count - started, complete: started === b.count, starts });
    }
    const batch = /^\/api\/v1\/sandbox\/batches\/([^/]+)$/.exec(p);
    if (batch && m === 'GET') return this.json(res, 200, { batch_id: batch[1], count: this.batches.get(batch[1] as string)?.length, starts: this.batches.get(batch[1] as string) });
    const queued = /^\/api\/v1\/sandbox\/queue\/([^/]+)$/.exec(p);
    if (queued && m === 'DELETE') {
      this.dequeued.push(queued[1] as string);
      return this.json(res, 200, {});
    }
    const snap = /^\/api\/v1\/sandbox\/snapshots\/([^/]+)$/.exec(p);
    if (snap && m === 'DELETE' && this.snapshots.delete(snap[1] as string)) {
      this.snapshotsDeleted.push(snap[1] as string);
      return this.json(res, 200, {});
    }
    const run = /^\/api\/v1\/sandbox\/runs\/([^/]+)$/.exec(p);
    if (run) {
      const r = this.runs.get(run[1] as string);
      if (!r) return false;
      if (m === 'DELETE') {
        if (r.exit !== undefined) return this.json(res, 409, { error: { code: 'already_finished', message: 'ended' } });
        this.kill(r);
        return this.json(res, 200, {});
      }
      return this.json(res, 200, { id: r.id, status: r.exit === undefined ? 'running' : 'completed', ...(r.exit === undefined ? {} : { exit_code: r.exit, duration_ms: 6000 }) });
    }
    const one = /^\/api\/v1\/sandbox\/instances\/([^/]+)$/.exec(p);
    if (one && m === 'DELETE' && fs.existsSync(this.root(one[1] as string))) {
      if (this.stopFailures > 0) {
        this.stopFailures--;
        return this.json(res, 503, { error: { code: 'unavailable', message: 'try again' } });
      }
      const b = this.mock.sandboxes.find((s) => s.id === one[1]) as Record<string, unknown>;
      if (b.status === 'terminated') return this.json(res, 409, { error: { code: 'instance_not_active', message: 'It ended.' } });
      this.stopped.push(one[1] as string);
      for (const r of this.runs.values()) if (r.box === one[1] && r.exit === undefined) this.kill(r);
      Object.assign(b, { status: 'terminated', end_reason: 'stopped', terminated_at: new Date(Date.parse(String(b.started_at)) + 30_000).toISOString() });
      return this.json(res, 200, b);
    }
    const inst = /^\/api\/v1\/sandbox\/instances\/([^/]+)(\/.*)$/.exec(p);
    if (!inst) return false;
    const [, id, rest] = inst as unknown as [string, string, string];
    if (!fs.existsSync(this.root(id))) return false;
    const box = this.mock.sandboxes.find((s) => s.id === id) as Record<string, unknown>;
    if (box.status === 'terminated') return this.json(res, 409, { error: { code: 'instance_not_active', message: 'It ended.' } });
    // The shapes are what us1 answered on 2026-12-25 for small sandboxes.
    if (rest === '/forks' && m === 'GET') return this.json(res, 200, { data: this.forks.filter((f) => f.parent_id === id), next_cursor: null, has_more: false });
    if (rest === '/fork' && m === 'POST') {
      const b = JSON.parse(body.toString('utf8')) as { count: number; ttl_seconds: number };
      if (b.count < 1 || b.count > 16) return this.json(res, 400, { error: { code: 'fork_count_exceeded', message: 'count must be between 1 and 16' } });
      if (this.refuseFork) return this.json(res, this.refuseFork.status, { error: { code: this.refuseFork.code, message: this.refuseFork.message } });
      await this.forkHold;
      const children = Array.from({ length: b.count }, (_, i) => (i < this.forkRoom ? { id: this.copy(id, b.ttl_seconds), status: 'running' } : { id: '', status: 'failed', error: 'no room' }));
      const started = children.filter((c) => !('error' in c)).length;
      const fork = { id: `fork_${randomBytes(4).toString('hex')}`, parent_id: id, status: 'done', requested: b.count, started, children, parent_stopped_ms: 43, regranted_vault_env: [], created_at: new Date().toISOString(), notices: [{ code: 'fork_env_copied', message: 'The copies have the environment of the sandbox.' }] };
      this.forks.unshift(fork);
      if (this.loseFork > 0) {
        this.loseFork--;
        res.destroy();
        return true;
      }
      return this.json(res, 201, fork);
    }
    if (rest === '/snapshot' && m === 'POST') {
      const snapId = `snap_${randomBytes(4).toString('hex')}`;
      // Kept apart: what is written later is not in it.
      fs.cpSync(this.root(id), this.root(snapId), { recursive: true, verbatimSymlinks: true });
      this.snapshots.set(snapId, snapId);
      return this.json(res, 201, { id: snapId, instance_id: id, status: 'ready', label: 'parallel tests', size_bytes: 142, created_at: new Date().toISOString() });
    }
    if (rest === '/files' && m === 'GET') {
      const at = url.searchParams.get('path') ?? '';
      const file = at.startsWith('/tmp/') ? at : this.real(id, at);
      if (!fs.existsSync(file)) return this.json(res, 404, { error: { code: 'file_not_found', message: 'none' } });
      const text = fs.readFileSync(file, 'utf8').replaceAll(this.root(id), '/workspace');
      return this.json(res, 200, { type: 'file', path: at, size: text.length, content: Buffer.from(text).toString('base64') });
    }
    if (rest === '/files/upload-links') {
      if (this.refuseLinks) return this.json(res, this.refuseLinks.status, { error: { code: this.refuseLinks.code, message: 'no links' } });
      const token = randomBytes(12).toString('hex');
      this.links.set(token, { box: id, dir: String((JSON.parse(body.toString('utf8')) as { dir?: string }).dir) });
      return this.json(res, 201, { path: `/api/v1/sandbox/upload-links/${token}`, method: 'PUT', kind: 'archive', content_type: 'application/gzip', max_bytes: 64 << 20, expires_at: new Date(Date.now() + 300_000).toISOString() });
    }
    if (rest === '/project' && m === 'POST') {
      this.unpack(id, url.searchParams.get('dir') ?? '/workspace', body, 'plain');
      return this.json(res, 200, { files: 1, bytes: body.length });
    }
    if (rest === '/timeout') {
      const seconds = Number((JSON.parse(body.toString('utf8')) as { timeout_seconds: number }).timeout_seconds);
      if (this.maxTimeout && seconds > this.maxTimeout) return this.json(res, 422, { error: { code: 'timeout_exceeds_limit', message: 'too long', detail: { max_timeout_seconds: this.maxTimeout } } });
      this.timeouts.push({ box: id, seconds });
      box.expires_at = new Date(Date.now() + seconds * 1000).toISOString();
      return this.json(res, 200, { id, ttl_seconds: seconds, expires_at: box.expires_at });
    }
    if (rest === '/exec') {
      const b = JSON.parse(body.toString('utf8')) as { command: string[]; workdir?: string; wait?: boolean; env?: Record<string, string> };
      if (b.command[2]?.startsWith('ss -ltnH')) {
        this.looks++;
        return this.json(res, 200, { run_id: `run_look${this.looks}`, exit_code: 0, stdout: this.listening.map((p) => `LISTEN 0 511 *:${p} *:*\n`).join(''), stderr: '' });
      }
      const r = this.start(id, b.command, b.workdir ?? '/workspace', b.env ?? {});
      if (b.wait === false) return this.json(res, 202, { run_id: r.id, status: 'running' });
      await new Promise<void>((done) => {
        const w = () => r.exit !== undefined && done();
        r.watchers.add(w);
        w();
      });
      const text = (s: string) => r.chunks.filter((c) => c.stream === s).map((c) => c.data).join('');
      return this.json(res, 200, { run_id: r.id, exit_code: r.exit, stdout: text('stdout'), stderr: text('stderr') });
    }
    if (rest === '/logs') {
      if (this.logFailures.times > 0) {
        this.logFailures.times--;
        return this.json(res, this.logFailures.status, { error: { code: 'unavailable', message: 'try again' } });
      }
      const r = this.runs.get(url.searchParams.get('run_id') ?? '');
      if (!r) return this.json(res, 404, { error: { code: 'run_not_found', message: 'none' } });
      let next = Number(url.searchParams.get('from_chunk') ?? 0);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const w = () => {
        for (; next < r.chunks.length; next++) {
          if (this.cut.times > 0 && next >= this.cut.after) {
            this.cut.times--;
            r.watchers.delete(w);
            res.destroy();
            return;
          }
          res.write(`event: chunk\ndata: ${JSON.stringify({ ...r.chunks[next], chunk_index: next })}\n\n`);
        }
        if (r.exit === undefined) return;
        r.watchers.delete(w);
        res.end(`event: done\ndata: ${JSON.stringify({ exit_code: r.exit, status: r.exit === 0 ? 'completed' : 'failed' })}\n\n`);
      };
      r.watchers.add(w);
      res.on('close', () => r.watchers.delete(w));
      w();
      return true;
    }
    return false;
  }
}
