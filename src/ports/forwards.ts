// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The forwarded ports of this window: which sandbox port is on which local one, the exposure each
// needs on the server, and their end (a person stops them, the run that declared them ends, the
// sandbox ends, the window closes). An exposure that was already open is used and left as it was.

import * as vscode from 'vscode';
import type { PortExposure, Sandscale } from '@sandscale/sdk';
import { errorLine } from '../model';
import { connectionLost } from '../run/follow';
import { boxGone } from '../run/runner';
import { openSocket } from '../websocket';
import { MAX_PORTS } from './declared';
import { Forwarder, PROTOCOL, stateAfter, type ForwardState } from './forward';
import { Registry } from './registry';
import type { Described } from './services';

export interface BoxRef {
  id: string;
  name?: string;
  region?: string;
}

/** A forwarded port as the view shows it. */
export interface ForwardView {
  id: string;
  port: number;
  localPort: number;
  state: ForwardState;
  /** What there is to say beyond the state. */
  note?: string;
  connections: number;
  /** What listens there, when it is known. */
  service?: Described;
  /** Carried by another window or by the Sandscale CLI on this computer. */
  shared?: boolean;
}

/** The longest exposure the default port policy allows. */
const LONGEST_SECONDS = 8 * 3600;

interface Entry extends ForwardView {
  box: BoxRef;
  exposure: PortExposure;
  /** This window opened the exposure, so it closes it. */
  own: boolean;
  /** A person asked for it; it stays when the runs that declared it are over. */
  asked: boolean;
  runs: number;
  forwarder: Forwarder;
  renewing?: Promise<void>;
  /** The end of the exposure (ms) and how long it was asked for (s), when known. */
  expiresAt?: number;
  ttl?: number;
}

export interface ForwardsDeps {
  client: () => Sandscale | undefined;
  token: () => Promise<string>;
  log: (line: string) => void;
  /** How often sandboxes with forwarded ports are looked at (default 20 s). */
  watchMs?: number;
  lingerMs?: number;
  /** Where forwards of this computer are recorded (default ~/.sandscale). */
  registry?: Registry;
}

const enc = encodeURIComponent;
const reg = (box: BoxRef) => (box.region ? { region: box.region } : {});
const OVER = new Set(['terminated', 'stopped', 'failed', 'expired', 'killed', 'error', 'terminating', 'stopping']);
const PAUSED = new Set(['paused', 'pausing', 'resuming', 'hibernated']);

export class Forwards implements vscode.Disposable {
  private readonly entries = new Map<string, Entry>();
  private readonly starting = new Map<string, Promise<Entry>>();
  private readonly changed = new vscode.EventEmitter<string>();
  /** Fires with the sandbox's ID. */
  readonly onDidChange = this.changed.event;
  private timer?: ReturnType<typeof setInterval>;
  private closing = false;

  private readonly registry: Registry;

  constructor(private readonly deps: ForwardsDeps) {
    this.registry = deps.registry ?? new Registry();
  }

  get all(): (ForwardView & { box: BoxRef })[] {
    return [...this.entries.values()];
  }

  /** Forwards a service of a box that runs: it stays until the box ends or a person disconnects it. */
  async connect(box: BoxRef, service: Described): Promise<ForwardView> {
    const e = await this.ensure(box, service.port);
    e.asked = true;
    e.service = service;
    this.changed.fire(box.id);
    return e;
  }

  of(boxId: string): ForwardView[] {
    return [...this.entries.values()].filter((e) => e.box.id === boxId).sort((a, b) => a.port - b.port);
  }

  get(id: string): (ForwardView & { box: BoxRef; exposureId: string }) | undefined {
    const e = this.entries.get(id);
    return e ? { ...e, exposureId: e.exposure.id } : undefined;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Forwards a port because a person asked. The one already there is answered again. */
  async forward(box: BoxRef, port: number): Promise<ForwardView> {
    const e = await this.ensure(box, port);
    e.asked = true;
    return e;
  }

  private ensure(box: BoxRef, port: number): Promise<Entry> {
    const id = `${box.id}:${port}`;
    const there = this.entries.get(id);
    if (there) return Promise.resolve(there);
    let p = this.starting.get(id);
    if (!p) {
      if (this.entries.size + this.starting.size >= MAX_PORTS) return Promise.reject(new Error(`This window already forwards ${MAX_PORTS} ports. Stop one first.`));
      p = this.start(id, box, port).finally(() => this.starting.delete(id));
      this.starting.set(id, p);
    }
    return p;
  }

  private async start(id: string, box: BoxRef, port: number): Promise<Entry> {
    const client = this.need();
    const there = await this.registry.holder(box.id, port);
    const { exposure, own, expiresAt, ttl } = there ? { exposure: { id: '' } as PortExposure, own: false, expiresAt: undefined, ttl: undefined } : await this.expose(client, box, port);
    const forwarder = new Forwarder({
      port,
      open: () => this.open(entry),
      onChange: (what) => this.note(entry, what),
      ...(this.deps.lingerMs !== undefined ? { lingerMs: this.deps.lingerMs } : {}),
    });
    const entry: Entry = { id, box, port, localPort: 0, state: 'forwarding', connections: 0, exposure, own, asked: false, runs: 0, forwarder, ...(expiresAt ? { expiresAt } : {}), ...(ttl ? { ttl } : {}) };
    try {
      if (there) {
        entry.shared = true;
        entry.localPort = there.port;
      } else {
        entry.localPort = await forwarder.start();
        await this.registry.claim(box.id, port, entry.localPort);
      }
      if (this.closing) throw new Error('This window is closing.');
    } catch (e) {
      await forwarder.close();
      await this.unexpose(entry);
      throw e;
    }
    this.entries.set(id, entry);
    this.watch();
    this.changed.fire(box.id);
    return entry;
  }

  private need(): Sandscale {
    const c = this.deps.client();
    if (!c) throw new Error('Sign in to Sandscale first.');
    return c;
  }

  private async post(client: Sandscale, box: BoxRef, port: number, ttl: number) {
    const raw = await client.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/api/v1/sandbox/instances/${enc(box.id)}/ports`,
      json: { port, ...(ttl ? { ttl_seconds: ttl } : {}) },
      ...reg(box),
    });
    if (typeof raw.id !== 'string' || !raw.id) throw new Error('Sandscale did not name the port exposure.');
    const expiresAt = Date.parse(String(raw.expires_at ?? '')) || undefined;
    return { exposure: { id: raw.id, port } as PortExposure, expiresAt };
  }

  private async expose(client: Sandscale, box: BoxRef, port: number): Promise<{ exposure: PortExposure; own: boolean; expiresAt: number | undefined; ttl: number | undefined }> {
    // The server answers the open exposure when there is one, so what was open is read first. When
    // that cannot be read, the exposure counts as someone else's and is left open at the end.
    const before = await client.sandboxes.listPorts(box.id, reg(box)).catch(() => undefined);
    let ttl = LONGEST_SECONDS;
    let r;
    try {
      r = await this.post(client, box, port, ttl);
    } catch (e) {
      // The organization's policy allows a shorter time only: its default.
      if (!/ttl_seconds/.test((e as Error).message)) throw e;
      ttl = 0;
      r = await this.post(client, box, port, ttl);
    }
    return { exposure: r.exposure, own: before !== undefined && !before.some((p) => p.id === r.exposure.id), expiresAt: r.expiresAt, ttl: ttl || undefined };
  }

  /** Moves the end of an exposure on past half its time. A server that cannot answers the same end. */
  private async renew(e: Entry): Promise<void> {
    if (e.shared || !e.expiresAt || !e.ttl || e.expiresAt - Date.now() > (e.ttl * 1000) / 2) return;
    try {
      const r = await this.post(this.need(), e.box, e.port, e.ttl);
      if (r.exposure.id !== e.exposure.id) {
        e.exposure = r.exposure;
        e.own = true;
      }
      if (r.expiresAt && r.expiresAt > e.expiresAt + 30_000) e.expiresAt = r.expiresAt;
      else if (e.expiresAt - Date.now() < 15 * 60_000) e.note = `open connections are cut at ${new Date(e.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } catch (err) {
      this.deps.log(`port ${e.port} of ${e.box.id} was not extended: ${errorLine(err)}`);
    }
  }

  /** The window that carried a shared forward is gone: this one takes the port. */
  private async takeOver(e: Entry): Promise<void> {
    if (await this.registry.holder(e.box.id, e.port)) return;
    try {
      const next = await this.expose(this.need(), e.box, e.port);
      e.localPort = await e.forwarder.start();
      e.exposure = next.exposure;
      e.own = next.own;
      if (next.expiresAt) e.expiresAt = next.expiresAt;
      if (next.ttl) e.ttl = next.ttl;
      e.shared = false;
      await this.registry.claim(e.box.id, e.port, e.localPort);
    } catch (err) {
      this.deps.log(`port ${e.port} of ${e.box.id}: ${errorLine(err)}`);
    }
  }

  /** The WebSocket of one connection; an exposure that ended meanwhile (its time was up) is opened again. */
  private async open(e: Entry) {
    const connect = async () => {
      const client = this.need();
      const path = `/api/v1/sandbox/instances/${enc(e.box.id)}/ports/${enc(e.exposure.id)}/connect`;
      return openSocket(client, { path, token: await this.deps.token(), protocol: PROTOCOL, ...reg(e.box) }, true);
    };
    try {
      return await connect();
    } catch (err) {
      const { status, code } = err as { status?: number; code?: string };
      if (code !== 'port_exposure_closed' && status !== 404 && status !== 410) throw err;
      e.renewing ??= (async () => {
        const next = await this.expose(this.need(), e.box, e.port);
        e.exposure = next.exposure;
        e.own = next.own;
      })().finally(() => delete e.renewing);
      await e.renewing;
      return connect();
    }
  }

  private note(e: Entry, what: { connections: number; failed?: unknown; ok?: boolean }): void {
    e.connections = what.connections;
    if (what.ok) this.set(e, 'forwarding');
    if (what.failed !== undefined) {
      if (boxGone(what.failed)) {
        void this.remove(e, false);
        return;
      }
      const s = stateAfter(what.failed, e.port);
      if (e.state !== s.state || e.note !== s.note) this.deps.log(`port ${e.port} of ${e.box.id}: ${s.state === 'reconnecting' ? `${s.note} (${errorLine(what.failed)})` : s.note}`);
      this.set(e, s.state, s.note);
    }
    if (this.entries.has(e.id)) this.changed.fire(e.box.id);
  }

  private set(e: Entry, state: ForwardState, note?: string): void {
    e.state = state;
    if (note) e.note = note;
    else delete e.note;
  }

  /**
   * Forwards the ports a run declares for as long as it runs. The run does not wait for them and
   * does not fail with them: each port is one line of its output.
   */
  hold(box: BoxRef, ports: readonly number[], line: (text: string, failed?: boolean) => void): () => void {
    let over = false;
    const held: Entry[] = [];
    for (const port of ports) {
      void this.ensure(box, port).then(
        (e) => {
          if (over) {
            if (!e.asked && e.runs === 0) void this.remove(e);
            return;
          }
          e.runs++;
          held.push(e);
          line(`Port ${port} of the sandbox is at http://localhost:${e.localPort}`);
        },
        (err) => {
          if (!over) line(`Port ${port} is not forwarded: ${errorLine(err)}`, true);
        },
      );
    }
    return () => {
      if (over) return;
      over = true;
      for (const e of held) {
        e.runs--;
        if (e.runs === 0 && !e.asked && this.entries.get(e.id) === e) void this.remove(e);
      }
    };
  }

  async stop(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (e) await this.remove(e);
  }

  private async remove(e: Entry, close = true): Promise<void> {
    if (this.entries.get(e.id) !== e) return;
    this.entries.delete(e.id);
    if (!this.entries.size && this.timer) {
      clearInterval(this.timer);
      delete this.timer;
    }
    this.changed.fire(e.box.id);
    await e.forwarder.close();
    if (!e.shared) await this.registry.release(e.box.id, e.port);
    if (close) await this.unexpose(e);
  }

  /** Closes the exposure if it is ours, unless a preview link the person shared goes through it. */
  private async unexpose(e: Entry): Promise<void> {
    const client = this.deps.client();
    if (!e.own || !client) return;
    try {
      const links = await client.sandboxes.listPreviewLinks(e.box.id, reg(e.box));
      if (links.some((l) => l.status === 'active' && (l.exposureId ? l.exposureId === e.exposure.id : l.port === e.port))) return;
      await client.sandboxes.closePort(e.box.id, e.exposure.id, reg(e.box));
    } catch (err) {
      // It ends by itself at its time; the local port is closed already.
      if (!boxGone(err)) this.deps.log(`port ${e.port} of ${e.box.id} was not closed on the server: ${errorLine(err)}`);
    }
  }

  private watch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.deps.watchMs ?? 20_000);
    this.timer.unref();
  }

  /** Looks at the sandboxes of the forwarded ports: an ended one takes its ports along, a paused one keeps them. */
  async check(): Promise<void> {
    const client = this.deps.client();
    const boxes = new Map([...this.entries.values()].map((e) => [e.box.id, e.box]));
    if (!client) {
      // Signed out: nothing can be carried.
      for (const e of [...this.entries.values()]) await this.remove(e, false);
      return;
    }
    await Promise.all(
      [...boxes.values()].map(async (box) => {
        const own = () => [...this.entries.values()].filter((e) => e.box.id === box.id);
        try {
          const { status } = await client.sandboxes.get(box.id, reg(box));
          if (status === 'running') for (const e of own()) await (e.shared ? this.takeOver(e) : this.renew(e));
          for (const e of own()) {
            if (OVER.has(status)) void this.remove(e, false);
            else if (PAUSED.has(status)) this.set(e, 'paused', 'the sandbox is paused');
            else if (e.state === 'reconnecting' || e.state === 'paused') this.set(e, 'forwarding');
          }
        } catch (err) {
          for (const e of own()) {
            if (boxGone(err)) void this.remove(e, false);
            else if (connectionLost(err)) this.set(e, 'reconnecting', 'paused, reconnecting');
          }
        }
        this.changed.fire(box.id);
      }),
    );
  }

  /** Stops everything, for a closing window: local ports at once, then the exposures, within a few seconds. */
  async close(): Promise<void> {
    this.closing = true;
    const all = Promise.all([...this.entries.values()].map((e) => this.remove(e)));
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([all, new Promise<void>((r) => (t = setTimeout(r, 4000)))]);
    if (t) clearTimeout(t);
  }

  dispose(): void {
    void this.close();
  }
}
