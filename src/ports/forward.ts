// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// One sandbox port on this computer: a listener on 127.0.0.1 (never another address) whose every
// connection travels in a WebSocket of its own (subprotocol keystone-port-forward.v1, the messages
// are the bytes of one TCP connection). A connection that cannot be carried is closed, as a server
// that is restarting does; the next one is tried afresh.

import * as net from 'node:net';
import type WebSocket from 'ws';
import { connectionLost } from '../run/follow';
import { RelayRefused } from '../websocket';

export const PROTOCOL = 'keystone-port-forward.v1';
export const HOST = '127.0.0.1';
/** The server takes at most this much in one message. */
export const MESSAGE_BYTES = 32 * 1024;
/** One exposure carries at most 32 connections at once; the next ones wait for one to end. */
export const MAX_CONNECTIONS = 32;
const HIGH = 1024 * 1024;
const LOW = 256 * 1024;
const PING_MS = 30_000;

/** Whether something already answers on this port of this computer (either loopback address). */
async function answers(port: number): Promise<boolean> {
  const one = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ host, port });
      const end = (v: boolean) => {
        s.destroy();
        resolve(v);
      };
      s.setTimeout(500, () => end(false));
      s.once('connect', () => end(true));
      s.once('error', () => end(false));
    });
  return (await Promise.all([one('127.0.0.1'), one('::1')])).some(Boolean);
}

/** The ports to try for a sandbox port: the same number, then the next ones (8080 for 80, as 80 needs rights). */
export function candidates(port: number): number[] {
  const from = port < 1024 ? port + 8000 : port + 1;
  return [port, ...Array.from({ length: 50 }, (_, i) => from + i).filter((p) => p <= 65535), 0];
}

/** Listens on the first free port. A port another program listens on is never taken over. */
export async function listen(server: net.Server, port: number): Promise<number> {
  for (const p of candidates(port)) {
    if (p !== 0 && (await answers(p))) continue;
    const ok = await new Promise<boolean>((resolve, reject) => {
      const failed = (e: NodeJS.ErrnoException) => (['EADDRINUSE', 'EACCES', 'EPERM'].includes(e.code ?? '') ? resolve(false) : reject(e));
      server.once('error', failed);
      server.listen({ host: HOST, port: p, exclusive: true }, () => {
        server.off('error', failed);
        resolve(true);
      });
    });
    if (ok) return (server.address() as net.AddressInfo).port;
  }
  throw new Error('No free port was found on this computer.');
}

export interface TunnelOptions {
  /** Called once, when both sides are closed. */
  onEnd: () => void;
  /** How long a connection whose client has finished sending waits for more of the answer. */
  lingerMs?: number;
}

/** Carries one accepted connection through an open WebSocket (still paused). */
export function carry(socket: net.Socket, ws: WebSocket, o: TunnelOptions): void {
  let over = false;
  let linger: ReturnType<typeof setTimeout> | undefined;
  let answered = false;
  let alive = true;
  const finish = () => {
    if (over) return;
    over = true;
    clearInterval(ping);
    if (linger) clearTimeout(linger);
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000);
    // A server that does not answer the close must not hold the connection.
    setTimeout(() => ws.terminate(), 5000).unref();
    o.onEnd();
  };
  const ping = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, PING_MS);
  ping.unref();
  ws.on('pong', () => (alive = true));

  socket.on('data', (d: Buffer) => {
    answered = false;
    for (let i = 0; i < d.length; i += MESSAGE_BYTES) {
      ws.send(d.subarray(i, i + MESSAGE_BYTES), { binary: true }, () => {
        if (socket.isPaused() && ws.bufferedAmount < LOW && !over) socket.resume();
      });
    }
    if (ws.bufferedAmount > HIGH) socket.pause();
  });
  // The protocol has no "I have finished sending": the answer is waited for, then the connection ends.
  const wait = () => {
    if (linger) clearTimeout(linger);
    linger = setTimeout(() => socket.destroy(), o.lingerMs ?? (answered ? 2000 : 30_000));
  };
  socket.on('end', wait);
  socket.on('error', () => socket.destroy());
  socket.on('close', finish);

  ws.on('message', (data: WebSocket.RawData) => {
    alive = true;
    answered = true;
    if (linger) wait();
    if (socket.destroyed) return;
    if (!socket.write(data as Buffer)) {
      ws.pause();
      socket.once('drain', () => ws.resume());
    }
  });
  ws.on('error', () => undefined); // 'close' follows
  ws.on('close', () => {
    // What arrived is delivered before the end.
    if (socket.destroyed) finish();
    else {
      socket.end();
      socket.resume();
      setTimeout(() => socket.destroy(), 10_000).unref();
    }
  });
  if (socket.destroyed) {
    finish();
    return;
  }
  ws.resume();
  socket.resume();
}

export type ForwardState = 'forwarding' | 'reconnecting' | 'paused' | 'error';

/** What a failed connection says about the forward. */
export function stateAfter(e: unknown, port: number): { state: ForwardState; note: string } {
  const { code } = (e && typeof e === 'object' ? e : {}) as { code?: string };
  switch (code) {
    case 'port_refused':
      return { state: 'forwarding', note: `nothing listens on ${port} in the sandbox yet` };
    case 'tunnel_limit':
    case 'rate_limited':
      return { state: 'forwarding', note: 'too many connections at once; one was closed' };
    case 'tunnel_timeout':
      return { state: 'forwarding', note: 'the sandbox did not answer in time; one connection was closed' };
  }
  const refused = e instanceof RelayRefused || typeof (e as { status?: unknown })?.status === 'number';
  if (refused ? connectionLost(e) : true) return { state: 'reconnecting', note: 'paused, reconnecting' };
  return { state: 'error', note: (e as Error).message };
}

export interface ForwarderOptions {
  port: number;
  /** Opens the WebSocket of one connection (paused). */
  open: () => Promise<WebSocket>;
  onChange: (what: { connections: number; failed?: unknown; ok?: boolean }) => void;
  lingerMs?: number;
}

/** The listener of one forwarded port. */
export class Forwarder {
  localPort = 0;
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private readonly waiting: net.Socket[] = [];
  private live = 0;
  private closed = false;

  constructor(private readonly o: ForwarderOptions) {
    this.server = net.createServer({ pauseOnConnect: true, allowHalfOpen: true, noDelay: true }, (s) => this.accept(s));
    this.server.on('error', () => undefined);
  }

  async start(): Promise<number> {
    this.localPort = await listen(this.server, this.o.port);
    return this.localPort;
  }

  get address(): net.AddressInfo | undefined {
    return (this.server.address() as net.AddressInfo | null) ?? undefined;
  }

  get connections(): number {
    return this.live;
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.sockets.delete(socket);
      const i = this.waiting.indexOf(socket);
      if (i >= 0) this.waiting.splice(i, 1);
    });
    if (this.live >= MAX_CONNECTIONS) this.waiting.push(socket);
    else void this.connect(socket);
  }

  private ended(): void {
    this.live--;
    this.o.onChange({ connections: this.live });
    const next = this.closed ? undefined : this.waiting.shift();
    if (next) void this.connect(next);
  }

  private async connect(socket: net.Socket): Promise<void> {
    this.live++;
    this.o.onChange({ connections: this.live });
    try {
      const ws = await this.o.open();
      if (this.closed) socket.destroy();
      carry(socket, ws, { onEnd: () => this.ended(), ...(this.o.lingerMs !== undefined ? { lingerMs: this.o.lingerMs } : {}) });
      this.o.onChange({ connections: this.live, ok: true });
    } catch (e) {
      socket.destroy();
      this.o.onChange({ connections: this.live, failed: e });
      this.ended();
    }
  }

  close(): Promise<void> {
    this.closed = true;
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      for (const s of this.sockets) s.destroy();
    });
  }
}
