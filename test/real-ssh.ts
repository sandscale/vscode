// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// A real OpenSSH server behind the stand-in API's SSH relays: one `sshd -i` per connection, which
// takes only certificates of a throwaway authority made here, for the principal "sandbox", and no
// SFTP, as a sandbox does. Needs OpenSSH; a test skips without it. It logs in as the user running the test.

import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WebSocket } from 'ws';

const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find((p) => fs.existsSync(p));

export class RealSsh {
  static readonly available = SSHD !== undefined && fs.existsSync('/usr/bin/ssh');
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshd-'));
  readonly user = os.userInfo().username;
  readonly hostKey: string;
  log = '';
  /** Key IDs of the certificates that opened a session. */
  get keyIds(): string[] {
    return [...this.log.matchAll(/Accepted publickey for .* ID (\S+)/g)].map((m) => m[1] ?? '');
  }

  constructor(more: string[] = []) {
    const at = (n: string) => path.join(this.dir, n);
    for (const k of ['ca', 'host']) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', k, '-f', at(k)]);
    this.hostKey = fs.readFileSync(at('host.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ');
    fs.writeFileSync(at('principals'), 'sandbox\n');
    // As root, sshd wants the directory its system service makes.
    if (process.getuid?.() === 0) fs.mkdirSync('/run/sshd', { recursive: true, mode: 0o755 });
    fs.writeFileSync(
      at('config'),
      [`HostKey ${at('host')}`, `TrustedUserCAKeys ${at('ca.pub')}`, `AuthorizedPrincipalsFile ${at('principals')}`, 'AuthorizedKeysFile none', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin yes', 'StrictModes no', 'UsePAM no', 'AllowStreamLocalForwarding no', 'AllowAgentForwarding no', 'X11Forwarding no', 'LogLevel VERBOSE', ...more, ''].join('\n'),
    );
  }

  sign(publicKey: string, keyId: string): string {
    const d = fs.mkdtempSync(path.join(this.dir, 'sign-'));
    fs.writeFileSync(path.join(d, 'k.pub'), `${publicKey}\n`);
    execFileSync('ssh-keygen', ['-q', '-s', path.join(this.dir, 'ca'), '-I', keyId, '-n', 'sandbox', '-V', '-1m:+10m', '-O', 'clear', '-O', 'permit-port-forwarding', '-O', 'permit-pty', path.join(d, 'k.pub')]);
    return fs.readFileSync(path.join(d, 'k-cert.pub'), 'utf8').trim();
  }

  serve(ws: WebSocket): void {
    const child = spawn(SSHD as string, ['-i', '-e', '-f', path.join(this.dir, 'config')]);
    child.stderr.on('data', (d: Buffer) => (this.log += d.toString('utf8')));
    child.stdout.on('data', (d: Buffer) => ws.send(d, { binary: true }));
    child.on('exit', () => ws.close(1000, 'closed'));
    child.stdin.on('error', () => undefined);
    ws.on('message', (d: Buffer) => child.stdin.write(d));
    ws.on('close', () => child.kill());
  }

  close(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
