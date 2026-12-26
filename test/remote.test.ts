// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Open remotely: the SSH configuration block, and the relay end to end (the real ProxyCommand
// script, the window's relay, the workspace's SSH WebSocket of the stand-in API, which echoes).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeClient } from '../src/client';
import { deviceSignIn } from '../src/oauth';
import { secretMatches, SshBroker, type Target } from '../src/remote';
import { Session } from '../src/session';
import { aliasFor, BEGIN, END, proxyCommand, renderHost, upsertHost, type HostEntry } from '../src/sshconfig';
import { MockSandscale } from './mock-api';

const entry = (alias: string): HostEntry => ({
  alias,
  user: 'ada',
  identityFile: '/home/a/.state/ssh/ws1/id_ed25519',
  certificateFile: '/home/a/.state/ssh/ws1/id_ed25519-cert.pub',
  knownHostsFile: '/home/a/.state/ssh/ws1/known_hosts',
  proxyCommand: 'env ELECTRON_RUN_AS_NODE=1 "/opt/code" "/x/sshproxy.js" "/x/relay.json" workspace ws1 us1',
});

describe('ssh configuration', () => {
  it('adds one managed block and keeps the rest of the file byte for byte', () => {
    const mine = 'Host work\n  HostName work.example\n  User me\n';
    const once = upsertHost(mine, entry('sandscale-ws-dev'));
    assert.ok(once.startsWith(mine));
    assert.ok(once.includes(BEGIN) && once.includes(END));
    const twice = upsertHost(once, entry('sandscale-ws-dev'));
    assert.equal(twice, once, 'writing the same host again changes nothing');
    const more = upsertHost(once, entry('sandscale-ws-other'));
    assert.ok(more.startsWith(mine));
    assert.equal(more.split('Host sandscale-').length - 1, 2);
    assert.ok(more.trimEnd().endsWith(END));
  });
  it('pins the host key and uses only its own key and certificate', () => {
    const text = renderHost(entry('sandscale-ws-dev'));
    for (const line of ['StrictHostKeyChecking yes', 'IdentitiesOnly yes', 'ForwardAgent no', 'UserKnownHostsFile "/home/a/.state/ssh/ws1/known_hosts"']) assert.ok(text.includes(line), line);
  });
  it('refuses a damaged block, a strange alias or user, and doubles % for ssh', () => {
    assert.throws(() => upsertHost(`${BEGIN}\n${BEGIN}\n${END}\n`, entry('sandscale-ws-a')), /damaged/);
    assert.throws(() => renderHost(entry('work')), /alias/);
    assert.throws(() => renderHost({ ...entry('sandscale-ws-a'), user: 'ada\n  ProxyCommand evil' }), /user/);
    assert.match(renderHost({ ...entry('sandscale-ws-a'), identityFile: '/h/100%/k' }), /"\/h\/100%%\/k"/);
  });
  it('makes aliases and ProxyCommands that a name cannot break', () => {
    assert.equal(aliasFor('ws', 'My Dev Box!', 'ws_1'), 'sandscale-ws-my-dev-box');
    assert.equal(aliasFor('ws', '***', 'WS_1'), 'sandscale-ws-ws_1'.replace('_', ''));
    assert.throws(() => proxyCommand('linux', '/opt/code', '/x/s.js', '/x/r.json', 'workspace', 'ws1; rm -rf ~', 'us1'), /not a Sandscale id/);
    assert.match(proxyCommand('win32', 'C:\\Code\\Code.exe', 'C:\\x\\s.js', 'C:\\x\\r.json', 'workspace', 'ws1', ''), /^cmd\.exe \/d \/s \/c "set ELECTRON_RUN_AS_NODE=1&& /);
  });
});

describe('ssh relay end to end', () => {
  const mock = new MockSandscale({ devicePolls: 0 });
  let broker: SshBroker;
  let session: Session;
  const dir = mkdtempSync(join(tmpdir(), 'sandscale-relay-'));
  const target: Target = { kind: 'workspace', workspaceId: 'ws_51a0', name: 'monorepo-dev', region: 'us1' };
  let certified = 0;

  before(async () => {
    const origin = await mock.start();
    const m = new Map<string, unknown>();
    const store = {
      get: async (k: string) => m.get(k) as string | undefined,
      store: async (k: string, v: string) => void m.set(k, v),
      delete: async (k: string) => void m.delete(k),
    };
    session = new Session(store, { get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void m.set(k, v) }, () => origin);
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
    const client = makeClient(session, { apiUrl: origin }, '0.1.0');
    broker = new SshBroker(dir, () => client, async () => void certified++, () => session.token(), () => undefined);
    await broker.start();
  });
  after(async () => {
    broker.dispose();
    await mock.close();
  });

  const proxy = (args: string[], input: string) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [join(__dirname, 'sshproxy.cjs'), ...args]);
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
        if (out.includes(input)) child.stdin.end();
      });
      child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
      child.on('exit', (code) => resolve({ code, out, err }));
      child.stdin.write(input);
      setTimeout(() => child.kill(), 5000);
    });

  it('keeps its address and secret in a file only this user can read', () => {
    const mode = statSync(broker.file).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  it('carries ssh\'s bytes to the workspace\'s SSH relay for a host opened here', async () => {
    broker.allow(target);
    const r = await proxy([broker.file, 'workspace', 'ws_51a0', 'us1'], 'SSH-2.0-OpenSSH_9.6\r\n');
    assert.equal(r.out, 'SSH-2.0-OpenSSH_9.6\r\n');
    assert.equal(mock.sshOpened, 1);
    assert.equal(certified, 1, 'a fresh certificate before every connection');
    const ws = mock.requests.at(-1);
    assert.ok(!JSON.stringify(ws).includes('relay.json'));
  });

  it('refuses a connection without the window\'s secret (attacking test)', async () => {
    const forged = join(dir, 'forged.json');
    const real = JSON.parse(readFileSync(broker.file, 'utf8')) as { port: number };
    writeFileSync(forged, JSON.stringify({ port: real.port, secret: 'guessed' }));
    const before = mock.sshOpened;
    const r = await proxy([forged, 'workspace', 'ws_51a0', 'us1'], 'SSH-2.0-x\r\n');
    assert.equal(r.code, 1);
    assert.match(r.err, /refused/);
    assert.equal(mock.sshOpened, before);
  });

  it('refuses a host that was not opened from this window', async () => {
    const r = await proxy([broker.file, 'workspace', 'ws_other', 'us1'], 'SSH-2.0-x\r\n');
    assert.equal(r.code, 1);
    assert.match(r.err, /not opened from this editor window/);
  });

  it('compares secrets in constant time and only as strings', () => {
    assert.equal(secretMatches('abc', 'abc'), true);
    assert.equal(secretMatches('abc', 'abd'), false);
    assert.equal(secretMatches('abc', 'ab'), false);
    assert.equal(secretMatches('abc', ['abc']), false);
  });
});
