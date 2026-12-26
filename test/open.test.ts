// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Open in VS Code: the list, starting a stopped workspace, the server's refusals, what is written
// to this computer, and a real ssh client through the generated configuration, the real ProxyCommand
// script and the window's relay to a real sshd.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Sandbox, Workspace } from '@sandscale/sdk';
import * as vscode from 'vscode';
import type { App } from '../src/app';
import { makeClient } from '../src/client';
import { deviceSignIn } from '../src/oauth';
import { editorName, failureRow, rowsOf, sshRefusal } from '../src/open/list';
import { registerOpen } from '../src/open/ui';
import { registerRemote, RemoteOpener, targetOf } from '../src/remote';
import { Session } from '../src/session';
import { aliasFor, BEGIN, END, parseBlock, removeHosts, upsertHost } from '../src/sshconfig';
import { MockSandscale } from './mock-api';
import { RealSsh } from './real-ssh';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = vscode as any;
const ws = (id: string, status: string) => ({ id, name: id, status, region: 'us1' }) as Workspace;
const box = (id: string, more = {}) => ({ id, name: id, status: 'running', region: 'us1', cpuCount: 2, memoryMb: 4096, ...more }) as unknown as Sandbox;

describe('the list', () => {
  it('running workspaces, then stopped ones, then running sandboxes', () => {
    const rows = rowsOf({ workspaces: [ws('w-off', 'stopped'), ws('w-on', 'running'), ws('w-gone', 'deleting')], sandboxes: [box('b-on'), box('b-paused', { status: 'paused' })] });
    assert.deepEqual(rows.map((r) => r.label.replace(/^\S+ /, '')), ['w-on', 'w-off', 'b-on']);
    assert.deepEqual(rows.map((r) => r.action.do), ['open', 'start', 'open']);
    assert.match(rows[1]?.description ?? '', /stopped/);
    assert.deepEqual(rows[2]?.action, { do: 'open', target: { kind: 'sandbox', sandboxId: 'b-on', name: 'b-on', region: 'us1' } });
  });
  it('a sandbox that takes no SSH says why and cannot be opened', () => {
    const f = { workspaces: [], sandboxes: [box('a'), box('b', { region: 'eu1' })] };
    const off = rowsOf({ ...f, regionRefused: new Map([['us1', 'turned off']]), refused: new Map([['b', 'not yours']]) });
    assert.deepEqual(off.map((r) => r.action), [{ do: 'nothing', why: 'turned off' }, { do: 'nothing', why: 'not yours' }]);
    assert.match(off[0]?.description ?? '', /turned off/);
  });
  it('nothing to open, and no connection, are one row each', () => {
    assert.deepEqual(rowsOf({ workspaces: [], sandboxes: [] }).map((r) => r.action.do), ['nothing']);
    assert.match(failureRow(new TypeError('fetch failed')).label, /Sandscale is not reachable/);
    assert.match(failureRow({ status: 403, code: 'x', message: 'No access.' }).label, /No access/);
  });
  it('names the editor, and only an SSH refusal is a refusal', () => {
    assert.equal(editorName('Visual Studio Code'), 'VS Code');
    assert.equal(editorName('Visual Studio Code - Insiders'), 'VS Code Insiders');
    assert.equal(editorName('Cursor'), 'Cursor');
    assert.equal(sshRefusal({ code: 'ssh_disabled', message: 'off' }), 'off');
    assert.equal(sshRefusal({ code: 'elevation_required', message: 'x' }), undefined);
  });
});

describe('the entries of sandboxes', () => {
  it('two sandboxes of one name are two hosts, and removing one leaves the rest of the file', () => {
    const a = aliasFor('box', 'Api tests', 'dd3d1f61-6be9');
    assert.equal(a, 'sandscale-box-api-tests-dd3d1f616be9');
    assert.notEqual(a, aliasFor('box', 'Api tests', '9d3d1f61-6be9'));
    const e = (alias: string) => ({ alias, user: 'sandbox', identityFile: '/k', certificateFile: '/k-cert.pub', knownHostsFile: '/kh', proxyCommand: 'x' });
    const mine = 'Host work\n  User me\n';
    const two = upsertHost(upsertHost(mine, e(a)), e('sandscale-ws-dev'));
    assert.deepEqual([...parseBlock(removeHosts(`${two}# after\n`, [a])).keys()], ['sandscale-ws-dev']);
    assert.equal(removeHosts(`${two}# after\n`, [a]), `${upsertHost(mine, e('sandscale-ws-dev'))}# after\n`);
    assert.equal(removeHosts(two, ['sandscale-box-other']), two);
  });
});

describe('Open in VS Code...', () => {
  const realHome = process.env.HOME;
  let mock: MockSandscale;
  let app: App;
  let opener: RemoteOpener;
  let home: string;
  let logged: string[];
  let handlers: Map<string, (...a: unknown[]) => Promise<unknown>>;
  let ran: unknown[][];
  let installed: boolean;
  let subs: { dispose(): void }[];
  /** The list on screen and the hands on it. */
  let list: any;
  const rows = () => (list?.items ?? []).map((i: any) => `${i.label} | ${i.description ?? ''}`) as string[];
  const until = async (what: () => boolean, ms = 8000) => {
    const end = Date.now() + ms;
    while (!what()) {
      if (Date.now() > end) assert.fail(`waited too long: ${what} ${rows().join(' / ')}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const pick = (text: string) => {
    list.selectedItems = [list.items.find((i: any) => i.label.includes(text)) ?? assert.fail(`no ${text} in ${rows().join(' / ')}`)];
    list.accept();
  };
  const filled = () => until(() => list && !list.busy && list.items.length > 0);
  const open = () => {
    list = undefined;
    return handlers.get('sandscale.openInEditor')?.() as Promise<unknown>;
  };
  const config = () => path.join(home, '.ssh', 'config');

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'home-')));
    process.env.HOME = home;
    mock = new MockSandscale({ devicePolls: 0 });
    await mock.start();
    [logged, handlers, ran, installed] = [[], new Map(), [], true];
    fake.shown.length = 0;
    const m = new Map<string, unknown>();
    const kv = { get: async (k: string) => m.get(k) as string | undefined, store: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k) };
    const session = new Session(kv as any, { get: (k: string) => m.get(k), update: async (k: string, v: unknown) => void m.set(k, v) } as any, () => mock.origin);
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
    fake.extensions.getExtension = () => (installed ? {} : undefined);
    fake.env.appName = 'Cursor';
    fake.commands.registerCommand = (id: string, h: any) => (handlers.set(id, h), { dispose: () => undefined });
    fake.commands.executeCommand = async (...a: unknown[]) => void ran.push(a);
    fake.window.withProgress = (_o: unknown, task: any) => task({ report: () => undefined }, { isCancellationRequested: false });
    fake.window.createQuickPick = () => {
      const q: any = { items: [], selectedItems: [], activeItems: [], buttons: [], disposed: false, show: () => undefined, dispose: () => (q.disposed = true) };
      q.onDidAccept = (h: any) => (q.accept = h);
      q.onDidHide = (h: any) => (q.hide = h);
      q.onDidTriggerButton = (h: any) => (q.back = h);
      return (list = q);
    };
    // The one question before ~/.ssh/config is changed for the first time.
    fake.window.showInformationMessage = async (text: string, o: any, ...buttons: string[]) => (o?.modal ? (ran.push(['asked', text]), buttons[0]) : void fake.shown.push(text));
    let cached: ReturnType<typeof makeClient> | undefined;
    app = {
      // The script as the package has it, next to this bundle.
      context: { globalStorageUri: vscode.Uri.file(path.join(home, 'storage')), extensionUri: vscode.Uri.file(path.join(home, 'ext')) },
      session,
      client: () => (session.user ? (cached ??= makeClient(session, { apiUrl: mock.origin }, '0.0.0')) : undefined),
      requireClient: () => app.client() ?? assert.fail('signed out'),
      log: (l: string) => logged.push(l),
      refreshAll: () => undefined,
      notify: { error: async (_k: string, t: string) => void fake.shown.push(t) },
    } as unknown as App;
    fs.mkdirSync(path.join(home, 'ext', 'dist'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'sshproxy.cjs'), path.join(home, 'ext', 'dist', 'sshproxy.js'));
    opener = new RemoteOpener(app);
    subs = [...registerRemote(app, opener), registerOpen(app, opener)];
  });
  afterEach(async () => {
    process.env.HOME = realHome;
    for (const s of subs) s.dispose();
    await mock.close().catch(() => undefined);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('opens a sandbox at /workspace, asking once before the SSH configuration changes', async () => {
    const over = open();
    assert.equal(list.busy, true, 'the list is there at once');
    await filled();
    assert.equal(list.title, 'Open in Cursor');
    assert.deepEqual(rows().map((r) => r.split(' | ')[0]), ['$(remote-explorer) monorepo-dev', '$(remote-explorer) data-notebooks', '$(vm) api-tests', '$(vm) web-preview']);
    pick('api-tests');
    await over;
    assert.deepEqual(ran.map((r) => r[0]), ['asked', 'vscode.openFolder']);
    assert.equal(String(ran[1]?.[1]), 'vscode-remote:/workspace');
    assert.deepEqual(ran[1]?.[2], { forceNewWindow: true });
    const text = fs.readFileSync(config(), 'utf8');
    assert.ok(text.startsWith(BEGIN) && text.trimEnd().endsWith(END));
    assert.match(text, /Host sandscale-box-api-tests-sbx9f2c1a\n/);
    assert.match(text, / sandbox sbx_9f2c1a us1$/m);
    assert.deepEqual(fake.shown, []);

    // Everything written, and who may read it.
    const root = path.join(home, 'storage', 'ssh');
    const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
    assert.deepEqual(fs.readdirSync(path.join(home, '.ssh')), ['config']);
    assert.deepEqual(fs.readdirSync(root).sort(), ['box-sbx_9f2c1a', `relay-${process.pid}.json`]);
    assert.deepEqual(fs.readdirSync(path.join(root, 'box-sbx_9f2c1a')).sort(), ['id_ed25519', 'id_ed25519-cert.pub', 'id_ed25519.pub', 'known_hosts']);
    assert.deepEqual([config(), path.join(home, '.ssh'), root, path.join(root, 'box-sbx_9f2c1a'), path.join(root, 'box-sbx_9f2c1a', 'id_ed25519'), opener.broker.file].map(mode), ['600', '700', '700', '700', '600', '600']);
    const token = await app.session.token();
    for (const f of fs.readdirSync(home, { recursive: true }) as string[]) if (fs.statSync(path.join(home, f)).isFile()) assert.ok(!fs.readFileSync(path.join(home, f), 'utf8').includes(token), f);

    // The next one is not asked about; the window's own file is gone with the window.
    ran = [];
    const again = open();
    await filled();
    pick('monorepo-dev');
    await again;
    assert.deepEqual(ran.map((r) => r[0]), ['vscode.openFolder']);
    assert.equal(String(ran[0]?.[1]), 'vscode-remote:/home/ada/monorepo');
    opener.dispose();
    await until(() => !fs.existsSync(opener.broker.file));
  });

  it('writes nothing when the person does not agree', async () => {
    fake.window.showInformationMessage = async () => undefined;
    const over = open();
    await filled();
    pick('api-tests');
    await over;
    assert.ok(!fs.existsSync(path.join(home, '.ssh')));
    assert.deepEqual(ran, []);
  });

  it('a stopped workspace starts after one question in the list, with a way back', async () => {
    mock.startReads = 0;
    const over = open();
    await filled();
    pick('data-notebooks');
    assert.deepEqual(list.items.map((i: any) => i.label), ['$(play) Start and open']);
    list.back();
    assert.equal(list.items.length, 4);
    assert.ok(!mock.requests.some((r) => r.path.includes('/start')), 'nothing started yet');
    pick('data-notebooks');
    pick('Start and open');
    await over;
    assert.equal(mock.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/ws_77b2/start')).length, 1);
    assert.equal(ran.at(-1)?.[0], 'vscode.openFolder');
    assert.deepEqual(fake.shown, []);
  });

  it('SSH turned off: the sandboxes say so and are not tried', async () => {
    mock.sshPolicy.enabled = false;
    const over = open();
    await filled();
    assert.match(rows()[2] ?? '', /not available: the organization's sandbox policy turns SSH off/);
    pick('api-tests');
    assert.match(list.placeholder, /turns SSH off/);
    list.hide();
    await over;
    assert.ok(!mock.requests.some((r) => /\/ssh(\/|$)/.test(r.path)));
    assert.deepEqual([ran, fake.shown], [[], []]);
  });

  it('another person\'s sandbox: the refusal is shown in the list, nothing is written', async () => {
    mock.notMine.add('sbx_9f2c1a');
    const over = open();
    await filled();
    const first = list;
    pick('api-tests');
    await until(() => list !== first);
    await filled();
    assert.match(rows()[2] ?? '', /only the person who started/);
    assert.match(rows()[3] ?? '', /running/);
    list.hide();
    await over;
    assert.ok(!fs.existsSync(path.join(home, '.ssh')));
    assert.deepEqual(fake.shown, []);
  });

  it('without Remote SSH the offer comes after the pick, before anything is started', async () => {
    installed = false;
    const over = open();
    await filled();
    assert.deepEqual(fake.shown, []);
    pick('data-notebooks');
    pick('Start and open');
    await over;
    assert.equal(fake.shown.length, 1);
    assert.match(fake.shown[0], /needs a Remote SSH extension/);
    assert.ok(!mock.requests.some((r) => r.path.includes('/start')));
  });

  it('the local test: refused, gone or signed out is one row of the list and no message', async () => {
    for (const how of ['refused', 'gone', 'signed out'] as const) {
      if (how === 'refused') mock.hook = async (_q, res) => (res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"unavailable","message":"down"}}'), true);
      else if (how === 'gone') await mock.close();
      else (app as any).client = () => undefined;
      logged.length = 0;
      const over = open();
      await until(() => list && !list.busy && list.items.length > 0, 30_000);
      assert.equal(list.items.length, 1, how);
      assert.match(rows()[0] ?? '', how === 'signed out' ? /Sign in to Sandscale/ : /Sandscale is not reachable/);
      if (how !== 'signed out') assert.equal(logged.length, 1, how);
      pick('Sandscale');
      if (how !== 'signed out') list.hide();
      await over;
      assert.deepEqual(ran, how === 'signed out' ? [['sandscale.signIn']] : [], how);
      assert.deepEqual(fake.shown, [], how);
    }
    assert.ok(!fs.existsSync(path.join(home, '.ssh')));
  });

  it('closing the list while it is still looking ends the command', async () => {
    mock.hook = () => new Promise(() => undefined);
    const over = open();
    list.hide();
    await over;
    assert.deepEqual(fake.shown, []);
  });

  it('drops entries of sandboxes not used for a day, with their keys, and no others', async () => {
    const target = (id: string) => ({ kind: 'sandbox' as const, sandboxId: id, name: id, region: 'us1' });
    await opener.prepare(target('sbx_9f2c1a'));
    await opener.prepare({ kind: 'workspace', workspaceId: 'ws_51a0', name: 'dev' });
    const dir = (d: string) => path.join(home, 'storage', 'ssh', d);
    const old = new Date(Date.now() - 25 * 3_600_000);
    for (const d of ['box-sbx_9f2c1a', 'ws_51a0']) fs.utimesSync(path.join(dir(d), 'id_ed25519-cert.pub'), old, old);
    await opener.prepare(target('sbx_41be7d'));
    assert.deepEqual([...parseBlock(fs.readFileSync(config(), 'utf8')).keys()], ['sandscale-ws-dev', 'sandscale-box-sbx-41be7d-sbx41be7d']);
    assert.ok(!fs.existsSync(dir('box-sbx_9f2c1a')) && fs.existsSync(dir('ws_51a0')));
  });

  it('a Sandscale block that points outside a box folder removes nothing', async () => {
    const root = path.join(home, 'storage', 'ssh');
    const marker = path.join(home, 'storage', 'marker.txt');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(marker, 'keep');
    const entry = (alias: string, cert: string) => ({ alias, user: 'root', identityFile: path.join(root, 'k'), certificateFile: cert, knownHostsFile: path.join(root, 'kh'), proxyCommand: 'x' });
    // Not path.join: a block written by hand keeps its "..".
    let text = upsertHost('', entry('sandscale-box-evil-aaaaaaaaaaaa', `${root}/../cert`));
    text = upsertHost(text, entry('sandscale-box-evil-bbbbbbbbbbbb', path.join(root, 'ws_other', 'id_ed25519-cert.pub')));
    fs.mkdirSync(path.dirname(config()), { recursive: true });
    fs.writeFileSync(config(), text);
    await opener.prepare({ kind: 'sandbox', sandboxId: 'sbx_41be7d', name: 'sbx_41be7d', region: 'us1' });
    assert.equal(fs.readFileSync(marker, 'utf8'), 'keep');
  });

  it('a relay file of a window that is gone is removed; a live window keeps its own', async () => {
    const root = path.join(home, 'storage', 'ssh');
    fs.mkdirSync(root, { recursive: true });
    for (const n of ['relay-999999999.json', `relay-${process.ppid}.json`]) fs.writeFileSync(path.join(root, n), '{}');
    await opener.broker.start();
    assert.deepEqual(fs.readdirSync(root).sort(), [`relay-${process.ppid}.json`, `relay-${process.pid}.json`].sort());
  });

  it('a sandbox that ended is not asked a certificate for again', async () => {
    opener.broker.allow({ kind: 'sandbox', sandboxId: 'sbx_gone', name: 'gone' });
    await opener.broker.refreshAll();
    await opener.broker.refreshAll();
    assert.equal(logged.length, 1);
  });

  it('the view\'s item opens the same way', async () => {
    assert.deepEqual(targetOf({ kind: 'sandbox', box: box('b') }), { kind: 'sandbox', sandboxId: 'b', name: 'b', region: 'us1' });
    await handlers.get('sandscale.openRemote')?.({ kind: 'sandbox', box: box('sbx_9f2c1a') });
    assert.equal(ran.at(-1)?.[0], 'vscode.openFolder');
  });

  describe('with a real ssh client and a real sshd', { skip: !RealSsh.available && 'OpenSSH is not installed' }, () => {
    let sshd: RealSsh;
    let alias: string;
    beforeEach(async () => {
      sshd = new RealSsh();
      mock.ssh = sshd;
      const p = await opener.prepare({ kind: 'sandbox', sandboxId: 'sbx_9f2c1a', name: 'api-tests', region: 'us1' });
      alias = p?.alias ?? '';
    });
    afterEach(() => sshd.close());
    const ssh = (args: string[], input = '') =>
      new Promise<{ code: number; out: Buffer; err: string }>((resolve) => {
        // ssh reads the account's own ~/.ssh, not $HOME: the file is named.
        const c = execFile('ssh', ['-F', config(), ...args], { encoding: 'buffer', maxBuffer: 1 << 26, timeout: 20_000 }, (e, out, err) => resolve({ code: e ? Number(e.code) : 0, out: out as Buffer, err: String(err) }));
        c.stdin?.end(input);
      });

    it('runs a command with the certificate of this sandbox', async () => {
      const r = await ssh([alias, 'echo "$((40 + 2))"; exit 3']);
      assert.equal(r.out.toString(), '42\n', `${r.err}${sshd.log}`);
      assert.equal(r.code, 3);
      assert.match(sshd.keyIds[0] ?? '', /^usr_1:sbx_9f2c1a:\d+$/);
      const up = mock.requests.at(-1);
      assert.ok(!JSON.stringify(logged).includes(String(up?.headers.authorization).slice(7)));
    });
    it('carries megabytes both ways unchanged', async () => {
      const data = randomBytes(4 * 1024 * 1024).toString('base64');
      const r = await ssh([alias, 'cat'], data);
      assert.ok(r.out.toString() === data, `${r.out.length} of ${data.length} ${r.err}`);
    });
    it('carries a forward to the loopback, as Remote SSH uses', async () => {
      const server = net.createServer((s) => s.end('from the box')).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const { port } = server.address() as net.AddressInfo;
      const r = await ssh(['-W', `127.0.0.1:${port}`, alias]);
      assert.equal(r.out.toString(), 'from the box', r.err);
      server.close();
    });
    it('refuses a host key that is not the pinned one', async () => {
      const known = path.join(home, 'storage', 'ssh', 'box-sbx_9f2c1a', 'known_hosts');
      const other = new RealSsh();
      fs.writeFileSync(known, `${alias} ${other.hostKey}\n`);
      other.close();
      const r = await ssh([alias, 'echo reached']);
      assert.equal(r.code, 255);
      assert.equal(r.out.length, 0);
      assert.match(r.err, /Host key verification failed|IDENTIFICATION HAS CHANGED/);
    });
    it('says in ssh why, when SSH is turned off or the window is gone', async () => {
      mock.sshPolicy.enabled = false;
      const r = await ssh([alias, 'true']);
      assert.equal(r.code, 255);
      assert.match(r.err, /sandscale: .*turns SSH off/);
      opener.dispose();
      await until(() => !fs.existsSync(opener.broker.file));
      assert.match((await ssh([alias, 'true'])).err, /open the host again from Sandscale/);
    });
  });
});
