// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Sandbox ports on this computer: real TCP servers and clients on both ends, and the stand-in API
// speaking keystone-port-forward.v1 between them.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import type { App } from '../src/app';
import { makeClient } from '../src/client';
import { deviceSignIn } from '../src/oauth';
import { Session } from '../src/session';
import { declaredPorts, parseJsonc, portsOf } from '../src/ports/declared';
import { Detector, LISTENING, parseListening, worthSaying } from '../src/ports/detect';
import { candidates, stateAfter } from '../src/ports/forward';
import { Forwards } from '../src/ports/forwards';
import { registerPorts, type Ports } from '../src/ports/ui';
import { Runner } from '../src/run/runner';
import { specOf } from '../src/run/tasks';
import { launchSpec } from '../src/run/debug';
import { OutputTerminal } from '../src/terminal';
import { ResourcesProvider } from '../src/tree';
import type { Node } from '../src/model';
import { MockSandscale } from './mock-api';
import { RealBoxes } from './real-boxes';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = vscode as any;
const BOX = { id: 'sbx_9f2c1a' };
const until = async (what: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) assert.fail('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
};

let mock: MockSandscale;
let session: Session;
let logged: string[];
let guest: net.Server;
let onGuest: (s: net.Socket) => void;
let guestPort: number;
const mem = () => {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void m.set(k, v) };
};
const client = () => (session.user ? makeClient(session, { apiUrl: mock.origin }, '0.0.0') : undefined);

async function setup(): Promise<void> {
  mock = new MockSandscale({ devicePolls: 0 });
  await mock.start();
  logged = [];
  const secrets = new Map<string, string>();
  session = new Session({ get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) } as any, mem() as any, () => mock.origin);
  await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
  onGuest = (s) => s.pipe(s);
  guest = net.createServer({ allowHalfOpen: true }, (s) => {
    s.on('error', () => undefined);
    onGuest(s);
  });
  await new Promise<void>((r) => guest.listen(0, '127.0.0.1', r));
  guestPort = (guest.address() as net.AddressInfo).port;
  mock.behind.set(4321, guestPort);
}

const forwards = (more = {}) => new Forwards({ client, token: () => session.token(), log: (l) => logged.push(l), watchMs: 1e6, lingerMs: 100, ...more });

/** Sends, and answers everything received until the connection ends (or `want` bytes came). */
function talk(port: number, data: Buffer | string, want = Infinity): Promise<Buffer> {
  return new Promise((resolve) => {
    const got: Buffer[] = [];
    let n = 0;
    const s = net.connect(port, '127.0.0.1', () => s.write(data));
    const end = () => resolve(Buffer.concat(got));
    s.on('data', (d) => {
      got.push(d);
      n += d.length;
      if (n >= want) {
        s.destroy();
        end();
      }
    });
    s.on('error', () => undefined);
    s.on('close', end);
  });
}

describe('a forwarded port', () => {
  let f: Forwards;
  beforeEach(async () => {
    await setup();
    f = forwards();
  });
  afterEach(async () => {
    await f.close();
    guest.close();
    await mock.close();
  });

  it('carries a MiB both ways in messages of at most 32 KiB, on 127.0.0.1 only', async () => {
    const e = await f.forward(BOX, 4321);
    const data = randomBytes(1 << 20);
    assert.ok((await talk(e.localPort, data, data.length)).equals(data));
    assert.ok(mock.largest > 1000 && mock.largest <= 32 * 1024, String(mock.largest));
    const entry = (f as any).entries.get(e.id);
    assert.equal(entry.forwarder.address.address, '127.0.0.1');
    const up = mock.requests.find((r) => r.method === 'UPGRADE');
    assert.equal(up?.headers['sec-websocket-protocol'], 'keystone-port-forward.v1');
    const token = String(up?.headers.authorization).slice(7);
    assert.ok(token.length > 10 && !logged.join('\n').includes(token) && !up?.path.includes(token));
    await until(() => f.of(BOX.id)[0]?.connections === 0);
  });

  it('carries connections side by side, each its own', async () => {
    const e = await f.forward(BOX, 4321);
    const [a, b] = await Promise.all([talk(e.localPort, 'first', 5), talk(e.localPort, 'other', 5)]);
    assert.deepEqual([a.toString(), b.toString()], ['first', 'other']);
    assert.equal(mock.requests.filter((r) => r.method === 'UPGRADE').length, 2);
  });

  it('the 33rd connection waits for one to end', async () => {
    const e = await f.forward(BOX, 4321);
    const open = Array.from({ length: 32 }, () => net.connect(e.localPort, '127.0.0.1').on('error', () => undefined));
    await until(() => mock.tunnels.size === 32);
    const late = talk(e.localPort, 'late', 4);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mock.tunnels.size, 32);
    open[0]?.destroy();
    assert.equal((await late).toString(), 'late');
    for (const s of open) s.destroy();
  });

  it('a slow reader slows the sender down, not this computer\'s memory', async () => {
    const total = 40 << 20;
    onGuest = (s) => {
      let left = total;
      const more = () => {
        while (left > 0) {
          left -= 1 << 20;
          if (!s.write(Buffer.alloc(1 << 20))) return void s.once('drain', more);
        }
        s.end();
      };
      s.once('data', more);
    };
    const e = await f.forward(BOX, 4321);
    const s = net.connect(e.localPort, '127.0.0.1', () => s.write('go'));
    s.pause();
    await new Promise((r) => setTimeout(r, 400));
    const held = [...(f as any).entries.get(e.id).forwarder.sockets][0] as net.Socket;
    assert.ok(held.writableLength < 4 << 20, `${held.writableLength} bytes held`);
    let got = 0;
    s.on('data', (d) => (got += d.length));
    s.resume();
    await new Promise((r) => s.on('close', r));
    assert.equal(got, total);
  });

  it('a client that finished sending still gets the answer; a server that ends, ends it here', async () => {
    onGuest = (s) => s.once('data', () => setTimeout(() => s.end('the answer'), 50));
    const e = await f.forward(BOX, 4321);
    const got = await new Promise<string>((resolve) => {
      let t = '';
      const s = net.connect({ port: e.localPort, host: '127.0.0.1', allowHalfOpen: true }, () => s.end('question'));
      s.on('data', (d) => (t += String(d)));
      s.on('end', () => resolve(t));
    });
    assert.equal(got, 'the answer');
    await until(() => mock.tunnels.size === 0);
  });

  it('takes the next port when this one is taken, whichever loopback address it is on', async () => {
    const other = net.createServer().listen(guestPort + 0 || 0, '::1');
    await new Promise((r) => (other.once('listening', r), other.once('error', r)));
    mock.behind.set(guestPort, guestPort);
    const e = await f.forward(BOX, guestPort); // the "sandbox" server itself has it on 127.0.0.1
    assert.notEqual(e.localPort, guestPort);
    assert.equal((await talk(e.localPort, 'x', 1)).toString(), 'x');
    other.close();
    assert.deepEqual(candidates(80).slice(0, 3), [80, 8080, 8081]);
    assert.deepEqual(candidates(65535), [65535, 0]);
  });

  it('closes the exposure it made, and leaves one that was there', async () => {
    const mine = await f.forward(BOX, 4321);
    assert.equal(mock.exposures[0]?.status, 'open');
    await f.stop(mine.id);
    assert.equal(mock.exposures[0]?.status, 'closed');
    await assert.rejects(new Promise((_r, no) => net.connect(mine.localPort, '127.0.0.1').on('error', no)), /ECONNREFUSED/);

    mock.exposures.push({ id: 'exp_theirs', box: BOX.id, port: 4321, status: 'open' });
    const e = await f.forward(BOX, 4321);
    assert.equal((await talk(e.localPort, 'x', 1)).toString(), 'x');
    await f.stop(e.id);
    assert.equal(mock.exposures.length, 2, 'no second exposure was made');
    assert.equal(mock.exposures[1]?.status, 'open');
  });

  it('keeps the exposure while a preview link goes through it', async () => {
    const e = await f.forward(BOX, 4321);
    await client()?.sandboxes.createPreviewLink(BOX.id, f.get(e.id)?.exposureId as string, { visibility: 'team' });
    await f.close();
    assert.equal(mock.exposures[0]?.status, 'open');
  });

  it('opens the exposure again when its time was up', async () => {
    const e = await f.forward(BOX, 4321);
    (mock.exposures[0] as { status: string }).status = 'expired';
    const [a, b] = await Promise.all([talk(e.localPort, 'one', 3), talk(e.localPort, 'two', 3)]);
    assert.deepEqual([a.toString(), b.toString()], ['one', 'two']);
    assert.equal(mock.exposures.length, 2);
    await f.stop(e.id);
    assert.equal(mock.exposures[1]?.status, 'closed');
  });

  it('refuses the 33rd port and says the server\'s refusal in its words', async () => {
    for (let i = 0; i < 32; i++) await f.forward(BOX, 20000 + i);
    await assert.rejects(f.forward(BOX, 20040), /already forwards 32 ports/);
    await f.stop(`${BOX.id}:20000`);
    mock.refuseExpose = { status: 403, code: 'port_not_allowed', message: 'Port 80 is outside the ports your organization allows.' };
    await assert.rejects(f.forward(BOX, 80), /outside the ports your organization allows/);
    assert.equal(f.size, 31);
  });

  it('says what is wrong in one state, and recovers', async () => {
    const e = await f.forward(BOX, 4321);
    const state = () => f.of(BOX.id)[0];
    guest.close();
    mock.behind.set(4321, 1);
    assert.equal((await talk(e.localPort, 'x')).length, 0);
    assert.deepEqual([state()?.state, state()?.note], ['forwarding', 'nothing listens on 4321 in the sandbox yet']);
    mock.refuseConnect = { status: 503, code: 'unavailable', message: 'down' };
    for (let i = 0; i < 3; i++) assert.equal((await talk(e.localPort, 'x')).length, 0);
    assert.deepEqual([state()?.state, state()?.note], ['reconnecting', 'paused, reconnecting']);
    assert.equal(logged.length, 2, 'a line each time it changes, not for every connection');
    delete mock.refuseConnect;
    await f.check();
    assert.equal(state()?.state, 'forwarding');
    assert.equal(state()?.note, undefined);
  });

  it('a paused sandbox keeps its ports, an ended one takes them along', async () => {
    await f.forward(BOX, 4321);
    const b = mock.sandboxes.find((s) => s.id === BOX.id) as Record<string, unknown>;
    b.status = 'paused';
    await f.check();
    assert.equal(f.of(BOX.id)[0]?.state, 'paused');
    b.status = 'running';
    await f.check();
    assert.equal(f.of(BOX.id)[0]?.state, 'forwarding');
    b.status = 'terminated';
    await f.check();
    assert.equal(f.size, 0);
  });

  it('with the network gone, the local port closes connections and keeps trying', async () => {
    const e = await f.forward(BOX, 4321);
    await mock.close();
    assert.equal((await talk(e.localPort, 'x')).length, 0);
    await f.check();
    assert.equal(f.of(BOX.id)[0]?.state, 'reconnecting');
    const t = Date.now();
    await f.close();
    assert.ok(Date.now() - t < 4500);
  });

  it('declared ports live as long as the runs that declare them, unless a person asked too', async () => {
    const lines: string[] = [];
    const a = f.hold(BOX, [4321, 4322], (l) => lines.push(l));
    const b = f.hold(BOX, [4321], () => undefined);
    await until(() => f.size === 2 && lines.length === 2);
    assert.match(lines.sort()[0] as string, /^Port 4321 of the sandbox is at http:\/\/localhost:\d+$/);
    a();
    a();
    await until(() => f.size === 1);
    await f.forward(BOX, 4321);
    b();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(f.size, 1);
    // A run over before its port was ready leaves nothing behind.
    f.hold(BOX, [4330], () => lines.push('late'))();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(f.size, 1);
    assert.ok(!lines.includes('late'));
    assert.equal(mock.exposures.filter((x) => x.port === 4330 && x.status === 'open').length, 0);
  });

  it('a refusal that is not about the network is an error with its words', () => {
    assert.deepEqual(stateAfter(Object.assign(new Error('Not allowed (policy_denied)'), { status: 403, code: 'policy_denied' }), 1), { state: 'error', note: 'Not allowed (policy_denied)' });
  });
});

describe('ports a project declares', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-')));
  const file = path.join(root, '.devcontainer', 'devcontainer.json');
  before(() => fs.mkdirSync(path.dirname(file)));
  after(() => fs.rmSync(root, { recursive: true }));

  it('takes whole port numbers only', () => {
    assert.deepEqual(portsOf([3000, 3000, '80', 0, -1, 65536, 1.5, null, {}, 65535, NaN]), [3000, 65535]);
    assert.equal(portsOf(Array.from({ length: 99 }, (_, i) => i + 1)).length, 32);
    assert.deepEqual(portsOf('3000'), []);
    assert.deepEqual(portsOf({ 0: 3000, length: 1 }), []);
  });

  it('reads JSON as editors write it', () => {
    assert.deepEqual(parseJsonc('\uFEFF{ // a "comment"\n "a": "http://x, ]", /* , } */ "b": [1, 2, /* x */ ], "c\\"": "\\\\", }'), { a: 'http://x, ]', b: [1, 2], 'c"': '\\' });
    assert.equal(parseJsonc('{ "a": '), undefined);
    assert.equal(parseJsonc('{ "a": "'), undefined);
    const t = Date.now();
    parseJsonc(`[${','.repeat(100_000)}${']'.repeat(100_000)}`);
    parseJsonc(' '.repeat(200_000) + '}'.repeat(50_000));
    assert.ok(Date.now() - t < 2000);
  });

  it('reads customizations.sandscale.ports of devcontainer.json, and nothing through a link or out of a huge file', async () => {
    assert.deepEqual(await declaredPorts(root), []);
    fs.writeFileSync(file, '{ "forwardPorts": [9], // not ours\n "customizations": { "sandscale": { "ports": [3000, "x", 5173,], } } }');
    assert.deepEqual(await declaredPorts(root), [3000, 5173]);
    fs.writeFileSync(file, '{"__proto__": {"customizations": {"sandscale": {"ports": [1]}}}}');
    assert.deepEqual(await declaredPorts(root), []);
    fs.writeFileSync(file, `{"customizations":{"sandscale":{"ports":[1]}},"x":"${'x'.repeat(300_000)}"}`);
    assert.deepEqual(await declaredPorts(root), []);
    const outside = path.join(os.tmpdir(), `outside-${process.pid}.json`);
    fs.writeFileSync(outside, '{"customizations":{"sandscale":{"ports":[7]}}}');
    fs.rmSync(file);
    fs.symlinkSync(outside, file);
    assert.deepEqual(await declaredPorts(root), []);
    fs.rmSync(outside);
  });
});

describe('ports the sandbox listens on', () => {
  it('reads ss and the kernel\'s tables, without what cannot be reached or is the sandbox\'s own', () => {
    assert.deepEqual(parseListening('LISTEN 0 511 *:3000 *:*\nLISTEN 0 4096 127.0.0.1:5432 0.0.0.0:*\nLISTEN 0 5 [::1]:8080 [::]:*\nLISTEN 0 5 0.0.0.0%lo:8081 0.0.0.0:*\nLISTEN 0 1 10.0.0.4:9000 0.0.0.0:*\nLISTEN 0 1 0.0.0.0:22 *:*\nLISTEN 0 1 127.0.0.1:4874 *:*\nESTAB 0 0 127.0.0.1:7000 x\nLISTEN 0 1 *:99999 *\n'), [3000, 5432, 8080, 8081]);
    const proc = '  sl  local_address rem_address   st tx_queue\n   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000\n   1: 00000000:1F90 00000000:0000 0A 0\n   2: 0100007F:1F91 0100007F:0BB8 01 0\n   3: 0400000A:2328 00000000:0000 0A 0\n   0: 00000000000000000000000000000000:1435 0:0 0A\n   1: 00000000000000000000000001000000:1436 0:0 0A';
    assert.deepEqual(parseListening(proc), [3000, 5173, 5174, 8080]);
    assert.deepEqual(parseListening('sh: ss: not found\n\x1b[31mLISTEN'), []);
    assert.deepEqual([3000, 32767, 40000, 61000].map(worthSaying), [true, true, false, true]);
  });

  it('looks only while something runs and someone looks', async () => {
    await setup();
    const boxes = new RealBoxes(mock);
    const box = await client()?.sandboxes.create({ template: 'builtin:base' });
    assert.ok(box);
    boxes.listening = [3000];
    let focused = true;
    const told: number[][] = [];
    const d = new Detector({ client, focused: () => focused, delays: [10, 10, 10], onChange: (id) => told.push(d.of(id)) });
    const release = d.hold({ id: box.id });
    const other = d.hold({ id: box.id });
    await until(() => told.length === 1);
    assert.deepEqual(told[0], [3000]);
    release();
    release();
    assert.deepEqual(d.of(box.id), [3000], 'the other one is still active');
    boxes.listening = [];
    await until(() => told.length === 2);
    focused = false;
    await new Promise((r) => setTimeout(r, 50));
    const looks = boxes.looks;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(boxes.looks, looks);
    focused = true;
    other();
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(boxes.looks <= looks + 1);
    d.dispose();
    boxes.close();
    guest.close();
    await mock.close();
  });
});

describe('in the editor', () => {
  let boxes: RealBoxes;
  let app: App;
  let runner: Runner;
  let ports: Ports;
  let subs: vscode.Disposable[];
  let folder: vscode.WorkspaceFolder;
  let hint: { text: string; shown: boolean; command?: { command: string; arguments: unknown[] }; tooltip?: string };
  let handlers: Map<string, (...a: unknown[]) => Promise<unknown>>;
  let clipboard: string;
  let opened: string[];
  let status: string[];
  let web: http.Server;
  let webPort: number;
  let node: Node;

  beforeEach(async () => {
    await setup();
    boxes = new RealBoxes(mock);
    web = http.createServer((_q, r) => r.end('hello from the box'));
    await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
    webPort = (web.address() as net.AddressInfo).port;
    mock.behind.set(4000, webPort);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folder-')));
    folder = { uri: vscode.Uri.file(root), name: 'demo', index: 0 };
    const settings: Record<string, unknown> = { apiUrl: mock.origin, signInUrl: mock.origin, consoleUrl: 'https://cloud.sandscale.dev' };
    fake.workspace.isTrusted = true;
    fake.workspace.getConfiguration = () => ({ get: (k: string, d: unknown) => settings[k] ?? d });
    hint = { text: '', shown: false };
    handlers = new Map();
    [clipboard, opened, status] = ['', [], []];
    fake.shown.length = 0;
    fake.commands.registerCommand = (id: string, h: any) => (handlers.set(id, h), { dispose: () => undefined });
    fake.commands.executeCommand = async () => undefined;
    Object.assign(fake.window, {
      createStatusBarItem: () => Object.assign(hint, { show: () => (hint.shown = true), hide: () => (hint.shown = false), dispose: () => undefined }),
      onDidCloseTerminal: () => ({ dispose: () => undefined }),
      setStatusBarMessage: (m: string) => status.push(m),
    });
    Object.assign(fake.env, { clipboard: { writeText: async (t: string) => void (clipboard = t) }, asExternalUri: async (u: any) => u, openExternal: async (u: any) => (opened.push(u.toString()), true) });
    let cached: ReturnType<typeof client>;
    app = {
      context: { workspaceState: mem() },
      session,
      client: () => (cached ??= client()),
      requireClient: () => (cached ??= client()) ?? assert.fail('signed out'),
      log: (l: string) => logged.push(l),
      tree: new ResourcesProvider(() => cached),
      notify: { error: async (_k: string, t: string) => void fake.shown.push(t) },
      refreshStatus: async () => undefined,
    } as unknown as App;
    runner = new Runner(app);
    const r = registerPorts(app, runner);
    ports = r.ports;
    (ports.detector as any).deps.delays = [10, 10, 10];
    subs = r.disposables;
  });
  afterEach(async () => {
    await ports.close();
    for (const s of subs) s.dispose();
    boxes.close();
    web.close();
    guest.close();
    await mock.close();
  });

  const terminal = () => {
    const t = new OutputTerminal(true);
    let text = '';
    t.onDidWrite((x) => (text += x));
    t.open();
    return { t, text: () => text.replace(/\x1b\[[0-9;]*m/g, '') };
  };
  const cmd = (id: string, ...a: unknown[]) => handlers.get(`sandscale.${id}`)?.(...a);
  const group = async () => {
    const box = mock.sandboxes[0] as { id: string };
    node = { kind: 'sandbox', box: { ...(await app.requireClient().sandboxes.get(box.id)) } };
    return app.tree.getChildren((await app.tree.getChildren(node))[1]);
  };

  it('a task with ports: at localhost while it runs, gone afterwards', async () => {
    fs.mkdirSync(path.join(folder.uri.fsPath, '.devcontainer'));
    fs.writeFileSync(path.join(folder.uri.fsPath, '.devcontainer', 'devcontainer.json'), '{"customizations":{"sandscale":{"ports":[4321]}}}');
    const { spec } = await specOf(runner, { type: 'sandscale', command: 'sleep 1.2; echo over', ports: [4000, 'x'] as number[] }, folder, 't', async () => []);
    assert.deepEqual(spec.ports, [4000]);
    assert.deepEqual(launchSpec({ program: 'npm start', ports: [4000, -1] }, folder, () => false).spec.ports, [4000]);
    const { t, text } = terminal();
    const ended = runner.runTo(spec, t);
    await until(() => ports.forwards.size === 2);
    const at = /Port 4000 of the sandbox is at (http:\/\/localhost:\d+)/;
    await until(() => at.test(text()));
    assert.equal(await (await fetch((at.exec(text()) as RegExpExecArray)[1]!.replace('localhost', '127.0.0.1'))).text(), 'hello from the box');
    const shown = await group();
    assert.match(String(app.tree.getTreeItem(shown[0] as Node).label), /^4000 -> localhost:\d+$/);
    assert.equal(await ended, 0);
    await until(() => ports.forwards.size === 0);
    await until(() => mock.exposures.every((e) => e.status === 'closed'));
    assert.deepEqual(fake.shown, []);
  });

  it('a refused port is a line of the run, not its failure', async () => {
    mock.refuseExpose = { status: 403, code: 'port_exposure_disabled', message: 'Your organization turned port exposure off.' };
    const { t, text } = terminal();
    assert.equal(await runner.runTo({ folder, command: 'sleep 0.5', title: 't', ports: [4000] }, t), 0);
    assert.match(text(), /Port 4000 is not forwarded: .*turned port exposure off/);
  });

  it('an undeclared port is a hint and a row, and one click away', async () => {
    boxes.listening = [4000, 40123];
    const { t } = terminal();
    const ended = runner.runTo({ folder, command: 'sleep 1.5', title: 't' }, t);
    await until(() => hint.shown);
    assert.equal(hint.text, '$(plug) 4000 is open in the box');
    assert.deepEqual((await group()).map((n) => app.tree.getTreeItem(n).label), ['4000', '40123']);
    assert.equal(ports.forwards.size, 0, 'nothing is forwarded by itself');
    await cmd('forwardPort', hint.command?.arguments[0]);
    assert.equal(hint.shown, false);
    const [f] = await group();
    await cmd('openForward', f);
    await cmd('copyForward', f);
    const local = ports.forwards.of((mock.sandboxes[0] as { id: string }).id)[0]?.localPort;
    assert.equal(clipboard, `http://localhost:${local}`);
    assert.equal(opened.length, 1);
    await ended;
    assert.equal(ports.forwards.size, 1, 'a port a person asked for stays after the run');
    // The look for ports is not one of the person's commands.
    const commands = await app.tree.getChildren({ kind: 'group', group: 'commands', box: (node as unknown as { box: never }).box });
    assert.ok(!commands.some((c) => c.kind === 'command' && c.command.command[2] === LISTENING));
    await cmd('stopForward', f);
    assert.equal(ports.forwards.size, 0);
    assert.deepEqual(fake.shown, []);
  });

  it('shares a team link by default, public only as a choice, and never logs it', async () => {
    const box = await app.requireClient().sandboxes.create({ template: 'builtin:base' });
    await cmd('forwardPort', { kind: 'listening', box, port: 4000 });
    const [f] = await group();
    await cmd('shareForward', f);
    assert.equal(mock.links[0]?.visibility, 'team');
    assert.equal(clipboard, mock.links[0]?.url);
    assert.match(status.at(-1) as string, /^Sandscale: team link for port 4000 copied, /);
    await cmd('shareForward', f);
    assert.equal(mock.links.length, 1, 'the link there is copied again');
    const secret = String(mock.links[0]?.url).split('k=')[1] as string;
    assert.ok(!`${logged.join()}${status.join()}${fake.shown.join()}`.includes(secret));
    mock.visibilities = ['team', 'public'];
    let items: any[] = [];
    fake.window.createQuickPick = () => {
      let accept: () => void;
      let hide: () => void;
      return { items: [], activeItems: [], selectedItems: [], onDidTriggerButton: () => undefined, onDidAccept: (h: any) => (accept = h), onDidHide: (h: any) => (hide = h), dispose: () => undefined, show() { items = this.items; void hide; this.selectedItems = [this.items[1]] as never; setTimeout(() => accept()); } };
    };
    await cmd('shareForward', f);
    assert.deepEqual(items.map((i) => i.label), ['Team', 'Public']);
    assert.equal(mock.links[1]?.visibility, 'public');
    assert.deepEqual(fake.shown, []);
  });

  it('the local test: with Sandscale gone nothing pops up and a port asked for is one plain message', async () => {
    const box = await app.requireClient().sandboxes.create({ template: 'builtin:base' });
    await cmd('forwardPort', { kind: 'listening', box, port: 4000 });
    ports.duringTerminal({} as vscode.Terminal, { id: box.id });
    for (const how of ['refused', 'gone']) {
      if (how === 'refused') {
        mock.hook = async (_q, res) => (res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"unavailable","message":"down"}}'), true);
        mock.refuseConnect = { status: 503, code: 'unavailable', message: 'down' };
      } else await mock.close();
      const local = ports.forwards.of(box.id)[0]?.localPort as number;
      assert.equal((await talk(local, 'GET / HTTP/1.0\r\n\r\n')).length, 0);
      await ports.forwards.check();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(ports.forwards.of(box.id)[0]?.note, 'paused, reconnecting');
      assert.deepEqual(fake.shown, [], how);
    }
    assert.equal(logged.filter((l) => /reconnecting/.test(l)).length, 1);
    await cmd('forwardPort', { kind: 'listening', box, port: 4001 });
    assert.equal(fake.shown.length, 1);
  });
});
