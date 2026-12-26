// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Opens a WebSocket on the API origin of a region as the signed-in person, for the routes that carry
// bytes (a workspace's SSH, a sandbox's port). The token goes in the Authorization header only.

import WebSocket from 'ws';
import type { Sandscale } from '@sandscale/sdk';

/** The server answered the upgrade with a refusal: its words, code and status. */
export class RelayRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface SocketRoute {
  /** Path on the API origin. */
  path: string;
  region?: string;
  token: string;
  protocol?: string;
}

/** The open WebSocket, not reading yet when `paused` (so no first message is missed). */
export async function openSocket(client: Sandscale, o: SocketRoute, paused = false): Promise<WebSocket> {
  const url = new URL(`${await client.transport.originFor(o.region)}${o.path}`);
  const forwarded = client.transport.forwardedRegion(o.region);
  if (forwarded) url.searchParams.set('region', forwarded);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, o.protocol ? [o.protocol] : [], {
      headers: { Authorization: `Bearer ${o.token}`, 'X-Keystone-Client': 'sandscale-vscode' },
      handshakeTimeout: 35_000,
      followRedirects: false,
      perMessageDeflate: false,
    });
    ws.binaryType = 'nodebuffer';
    ws.once('open', () => {
      if (paused) ws.pause();
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (c: Buffer) => {
        if (body.length < 64 * 1024) body += c.toString('utf8');
      });
      res.on('error', reject);
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        let message = `Sandscale refused the connection (HTTP ${status})`;
        let code: string | undefined;
        try {
          const e = (JSON.parse(body) as { error?: { message?: string; code?: string } }).error;
          code = typeof e?.code === 'string' ? e.code : undefined;
          if (e?.message) message = `${e.message}${code ? ` (${code})` : ''}`;
        } catch {
          // keep the status line
        }
        reject(new RelayRefused(message, status, code));
      });
    });
    ws.once('error', reject);
  });
}
