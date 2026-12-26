// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The SSH ProxyCommand of a Sandscale host: run by ssh (from Remote SSH), it connects to the
// extension's relay on 127.0.0.1 (the port and a per-window secret are in a file only this user can
// read), names the host, and then carries ssh's bytes both ways. It holds no Sandscale token: the
// extension opens the connection to Sandscale as the signed-in person. It works only while the
// editor window that wrote the file is open.

import { readFileSync } from 'node:fs';
import { connect } from 'node:net';

function fail(message: string): never {
  process.stderr.write(`sandscale: ${message}\n`);
  process.exit(1);
}

const [, , brokerFile, kind, id, region] = process.argv;
if (!brokerFile || !kind || !id) fail('usage: sshproxy <broker file> <workspace|lease|sandbox> <id> [region]');
let broker: { port?: number; secret?: string };
try {
  broker = JSON.parse(readFileSync(brokerFile, 'utf8')) as { port?: number; secret?: string };
} catch {
  fail('the editor window this host was opened from is closed; open the host again from Sandscale in your editor');
}
if (typeof broker.port !== 'number' || typeof broker.secret !== 'string') fail('the relay file is not valid; reopen the editor window');

const socket = connect({ host: '127.0.0.1', port: broker.port }, () => {
  socket.write(`${JSON.stringify({ secret: broker.secret, kind, id, region: region === '-' ? '' : region })}\n`);
});
socket.on('error', () => fail('the editor window that opens Sandscale connections is closed; open it and try again'));
let head = Buffer.alloc(0);
let ready = false;
socket.on('data', (chunk: Buffer) => {
  if (ready) {
    process.stdout.write(chunk);
    return;
  }
  head = Buffer.concat([head, chunk]);
  const nl = head.indexOf(10);
  if (nl < 0) {
    if (head.length > 4096) fail('the relay answered something unexpected');
    return;
  }
  const status = head.subarray(0, nl).toString('utf8');
  const rest = head.subarray(nl + 1);
  if (!status.startsWith('OK')) fail(status.replace(/^ERR\s*/, ''));
  ready = true;
  if (rest.length) process.stdout.write(rest);
  process.stdin.on('data', (d: Buffer) => socket.write(d));
  process.stdin.on('end', () => socket.end());
});
socket.on('close', () => process.exit(0));
