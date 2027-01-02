// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The actions of the Sandscale view: which node offers which action (the audit of what was
// read-only), the create wizards' requests, the file system of a sandbox (open, edit, save back with
// a conflict check, create, rename, delete) and the new sections, through the SDK against the
// stand-in API.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Lease, LeaseRun, ProcessInfo, Sandbox, Snapshot, Template } from '@sandscale/sdk';
import { readRunLog, startLeaseRun } from '../src/actions';
import { browsersFor, DesktopCancelled, desktopPageUrl, editorPageServed, openWithFreshTickets, requestDesktopTicket, withoutFragment, type EditorInfo } from '../src/desktop';
import { CLIENT_NAME, makeClient } from '../src/client';
import { dirOf, fileUri, MAX_EDIT_BYTES, parseFileUri, SandboxFileSystem, validName } from '../src/fs';
import { contextOf, errorLine, personRequiredText, present, redactTickets, type Node } from '../src/model';
import { deviceSignIn } from '../src/oauth';
import { remoteSshFor, remoteSshSteps } from '../src/remote';
import { Session } from '../src/session';
import { idOf, ResourcesProvider, vaultMounts, vaultNames } from '../src/tree';
import {
  boxOptions,
  cpuChoices,
  diskChoices,
  memChoices,
  minutesToSeconds,
  networkChoices,
  nextVersion,
  parseEnvLine,
  runFinished,
  secretWarning,
  templateChoices,
  ttlChoices,
  validTemplateName,
  vaultRef,
} from '../src/wizard';
import { DESKTOP_BOX, MockSandscale } from './mock-api';
import * as vscode from './fake-vscode';

const words = (n: Node) => contextOf(n).split(' ');
const box = (status: string, extra: Partial<Sandbox> = {}) => ({ id: 'sbx_1', status, region: 'us1', ...extra }) as unknown as Sandbox;

describe('what each node offers (the audit)', () => {
  it('a running sandbox: everything the owner asked for', () => {
    const w = words({ kind: 'sandbox', box: box('running', { suspend: { canPause: true, canResume: false } } as never) });
    for (const a of ['terminal', 'stop', 'fork', 'snapshot', 'pause', 'extend', 'sync', 'explorer', 'newproc', 'tplfrombox', 'remotebox']) assert.ok(w.includes(a), a);
  });
  it('a paused sandbox can resume and be stopped but not edited', () => {
    const w = words({ kind: 'sandbox', box: box('paused', { suspend: { canPause: false, canResume: true } } as never) });
    assert.ok(w.includes('resume') && w.includes('stop'));
    assert.ok(!w.includes('extend') && !w.includes('sync'));
  });
  it('sections carry their create buttons', () => {
    const create = (section: Extract<Node, { kind: 'section' }>['section']) => words({ kind: 'section', section });
    assert.ok(create('sandboxes').includes('newbox') && create('sandboxes').includes('newboxfolder'));
    assert.ok(create('workspaces').includes('newws'));
    assert.ok(create('workstations').includes('newst'));
    assert.ok(create('leases').includes('newlease'));
    assert.ok(create('templates').includes('newtpl'));
    assert.ok(create('vault').includes('addsecret'));
    assert.deepEqual(create('snapshots'), ['section']);
    assert.deepEqual(create('more'), ['section']);
  });
  it('files: a folder takes new files, uploads, rename and delete; a file renames and deletes', () => {
    const dir = words({ kind: 'file', box: box('running'), entry: { name: 'src', path: '/workspace/src', isDir: true } });
    for (const a of ['newfile', 'newfolder', 'upload', 'rename', 'deletefile']) assert.ok(dir.includes(a), a);
    const file = words({ kind: 'file', box: box('running'), entry: { name: 'a.py', path: '/workspace/a.py', isDir: false } });
    assert.ok(file.includes('file') && file.includes('rename') && file.includes('deletefile') && !file.includes('upload'));
    const root = words({ kind: 'group', group: 'files', box: box('running') });
    assert.ok(root.includes('upload') && root.includes('newfile'));
  });
  it('snapshots restore only when ready; every snapshot can be deleted', () => {
    const ready = words({ kind: 'snapshot', snap: { id: 's', status: 'ready' } as Snapshot });
    assert.ok(ready.includes('restore') && ready.includes('deletesnap') && ready.includes('tplfromsnap'));
    const making = words({ kind: 'snapshot', snap: { id: 's', status: 'creating' } as Snapshot });
    assert.ok(!making.includes('restore') && making.includes('deletesnap'));
  });
  it('templates: status, rebuild, delete; built-ins are only read', () => {
    const own = words({ kind: 'template', tpl: { id: 't', name: 'n', status: 'ready' } as Template });
    for (const a of ['tplstatus', 'tplrebuild', 'deletetpl']) assert.ok(own.includes(a), a);
    assert.ok(!words({ kind: 'template', tpl: { id: 't', name: 'n', status: 'ready', builtin: true } as Template }).includes('deletetpl'));
  });
  it('ports close; a link copies and revokes; a port without a link can make one', () => {
    const b = box('running');
    const withLink = words({ kind: 'port', box: b, exposure: { port: 3000, status: 'open' } as never, link: { id: 'l', status: 'active', url: 'https://x' } as never });
    assert.ok(withLink.includes('closeport') && withLink.includes('copylink') && withLink.includes('previewlink') && !withLink.includes('makelink'));
    assert.ok(words({ kind: 'port', box: b, exposure: { port: 3000, status: 'open' } as never }).includes('makelink'));
  });
  it('processes: output always, stop only while running', () => {
    const p = (state: string) => words({ kind: 'process', box: box('running'), proc: { processId: 'p1', state, command: 'sleep 9' } as ProcessInfo });
    assert.ok(p('running').includes('killproc') && p('running').includes('proclogs'));
    assert.ok(!p('exited').includes('killproc') && p('exited').includes('proclogs'));
  });
  it('workspaces, workstations, leases', () => {
    const ws = (status: string) => words({ kind: 'workspace', ws: { id: 'w', name: 'w', status, raw: {} } as never });
    for (const a of ['stop', 'remote', 'wsterminal', 'editws', 'deletews']) assert.ok(ws('running').includes(a), a);
    assert.ok(ws('stopped').includes('start') && ws('stopped').includes('deletews') && !ws('stopped').includes('remote'));
    assert.ok(!ws('deleting').includes('deletews'));
    const st = (state: string) => words({ kind: 'workstation', station: { id: 's', state } });
    assert.ok(st('running').includes('desktop') && st('sleeping').includes('desktop') && st('running').includes('deletest'));
    assert.ok(!st('stopped').includes('desktop') && st('stopped').includes('start'));
    const lease = words({ kind: 'lease', lease: { id: 'l', state: 'active', workspaceId: 'w', host: { ready: true, status: 'ready' } } as unknown as Lease });
    for (const a of ['stop', 'renew', 'runlease', 'remote']) assert.ok(lease.includes(a), a);
  });
  it('vault: names list; a secret deletes and updates through the console, a folder adds', () => {
    assert.ok(words({ kind: 'vault', mount: 'secret', path: 'app', name: 'app', folder: true }).includes('addsecret'));
    const s = words({ kind: 'vault', mount: 'secret', path: 'app/key', name: 'key', folder: false });
    assert.ok(s.includes('deletesecret') && s.includes('updatesecret'));
  });
  it('presents the new nodes with labels, never a secret value', () => {
    assert.equal(present({ kind: 'vault', mount: 'secret', path: 'a', name: 'a', folder: false }).icon, 'key');
    assert.match(present({ kind: 'snapshot', snap: { id: 's1', label: 'before', status: 'ready', sizeBytes: 1048576, instanceId: 'x' } as Snapshot }).description ?? '', /ready/);
    assert.equal(idOf({ kind: 'vault', mount: 'secret', path: 'a/b', name: 'b', folder: false }), 'secret/a/b');
    assert.equal(present({ kind: 'leaserun', lease: {} as Lease, run: { id: 'r', command: 'make', state: 'running' } as LeaseRun }).icon, 'loading~spin');
  });
});

describe('create wizards', () => {
  const lo = {
    can_start: true,
    size: { cpu_choices: [1, 2, 4], default_cpu: 2, mem_mb_choices: [1024, 2048, 4096], default_mem_mb: 2048, disk_mb_choices: [10240, 20480], included_disk_mb: 10240, disk_costs: [{ disk_mb: 20480, vcpu_hours_per_hour: 0.25 }] },
    ttl: { choices: [{ label: '1 hour', seconds: 3600 }, { label: '2 hours', seconds: 7200 }], default_seconds: 7200, max_seconds: 86400 },
    network: { default: 'none', options: [{ label: 'None', value: 'none', available: true }, { label: 'Allowlist', value: 'allowlist', available: false, reason: 'not on the Free plan' }] },
    templates: [
      { id: 'builtin:python', startable: true, description: 'Python 3.12', cpu_count: 2, mem_mb: 2048 },
      { id: 'builtin:desktop', startable: false, reason: 'needs 2 GB' },
    ],
  } as never as Parameters<typeof cpuChoices>[0] & Record<string, never> as never;
  const l = lo as unknown as { size: never; ttl: never; network: never; templates: never };

  it('offers the server defaults first and marks them', () => {
    assert.equal(cpuChoices(l.size)[0]?.label, '2 vCPU (default)');
    assert.equal(memChoices(l.size)[0]?.label, '2 GB (default)');
    assert.deepEqual(ttlChoices(l.ttl).map((c) => c.value), [7200, 3600]);
  });
  it('shows the disk cost the server gives, and no other price', () => {
    const d = diskChoices(l.size);
    assert.equal(d[0]?.label, '10 GB (included)');
    assert.equal(d[1]?.description, '0.25 vCPU-hours per hour');
  });
  it('keeps unavailable choices visible with the server reason, as unavailable', () => {
    const n = networkChoices(l.network);
    assert.equal(n[1]?.available, false);
    assert.match(n[1]?.description ?? '', /not on the Free plan/);
    const t = templateChoices(l.templates);
    assert.equal(t[1]?.available, false);
    assert.match(t[1]?.description ?? '', /needs 2 GB/);
  });
  it('builds the create request from the answers, leaving defaults to the server', () => {
    const o = boxOptions({ template: 'builtin:node', cpu: 0, memMb: 0, network: '', timeoutSeconds: 0, env: {}, vaultEnv: [] });
    assert.deepEqual(o, { template: 'builtin:node', metadata: { started_from: 'vscode' } });
    const full = boxOptions({ template: 'builtin:node', cpu: 4, memMb: 4096, diskMb: 20480, network: 'allowlist', timeoutSeconds: 7200, name: 'dev', env: { A: '1' }, vaultEnv: [{ name: 'KEY', path: 'secret/app/key', field: 'value' }], region: 'eu1' });
    // A chosen `none` is sent: left out, the person's own default applies, which may be wider.
    assert.equal(boxOptions({ template: 'builtin:node', cpu: 0, memMb: 0, network: 'none', timeoutSeconds: 0, env: {}, vaultEnv: [] }).network, 'none');
    assert.equal(full.cpuCount, 4);
    assert.equal(full.memoryMb, 4096);
    assert.equal(full.diskMb, 20480);
    assert.equal(full.network, 'allowlist');
    assert.equal(full.timeoutSeconds, 7200);
    assert.deepEqual(full.vaultEnv, [{ name: 'KEY', path: 'secret/app/key', field: 'value' }]);
    assert.equal(full.region, 'eu1');
  });
  it('checks environment lines and warns about secret-looking names', () => {
    assert.deepEqual(parseEnvLine('A=b=c'), { name: 'A', value: 'b=c' });
    assert.equal(typeof parseEnvLine('nope'), 'string');
    assert.equal(typeof parseEnvLine('1A=x'), 'string');
    assert.match(secretWarning('STRIPE_API_KEY') ?? '', /Vault/);
    assert.equal(secretWarning('LOG_LEVEL'), undefined);
  });
  it('checks vault references and lifetimes', () => {
    assert.deepEqual(vaultRef('K', 'secret/a', 'value'), { name: 'K', path: 'secret/a', field: 'value' });
    assert.equal(typeof vaultRef('K', 'nopath', 'value'), 'string');
    assert.equal(minutesToSeconds('90', 7200), 5400);
    assert.match(String(minutesToSeconds('500', 7200)), /At most 120/);
    assert.equal(typeof minutesToSeconds('x'), 'string');
  });
  it('names and versions of templates', () => {
    assert.equal(validTemplateName('api-base'), undefined);
    assert.ok(validTemplateName('A'));
    assert.equal(nextVersion('0.1.4'), '0.1.5');
    assert.equal(nextVersion(undefined), '0.1.0');
    assert.ok(runFinished('failed') && !runFinished('running'));
  });
});

describe('Open Desktop in the editor', () => {
  const info = (over: Partial<EditorInfo> = {}): EditorInfo => ({ appName: 'Visual Studio Code', version: '1.151.1', commands: new Set(), simpleBrowserBuiltIn: true, claimedByExtension: new Set(), ...over });
  const cmds = (...c: string[]) => new Set(c);
  it('picks the editor\'s own browser, then the built-in Simple Browser, then the system browser', () => {
    assert.deepEqual(browsersFor(info({ appName: 'Cursor', version: '3.35.11', commands: cmds('workbench.action.openBrowserEditor') })), ['cursor-browser', 'simple-browser', 'external']);
    assert.deepEqual(browsersFor(info({ commands: cmds('workbench.action.browser.open') })), ['vscode-browser', 'simple-browser', 'external']);
    assert.deepEqual(browsersFor(info({ version: '1.108.9', commands: cmds('workbench.action.browser.open') })), ['simple-browser', 'external']);
    assert.deepEqual(browsersFor(info({ version: '1.95.3' })), ['simple-browser', 'external']);
    assert.deepEqual(browsersFor(info({ appName: 'VSCodium', simpleBrowserBuiltIn: false })), ['external']);
  });
  it('hands a ticket URL only to commands the product provides', () => {
    // A command that merely has the name, in an editor that is not the one it belongs to.
    assert.ok(!browsersFor(info({ appName: 'Windsurf', commands: cmds('workbench.action.openBrowserEditor', 'workbench.action.browser.open') })).some((b) => b === 'cursor-browser' || b === 'vscode-browser'));
    assert.ok(!browsersFor(info({ appName: 'VSCodium', commands: cmds('workbench.action.browser.open') })).includes('vscode-browser'));
    // An installed extension that declares or activates on the command: not trusted, even in the right editor.
    assert.ok(!browsersFor(info({ commands: cmds('workbench.action.browser.open'), claimedByExtension: cmds('workbench.action.browser.open') })).includes('vscode-browser'));
    assert.ok(!browsersFor(info({ appName: 'Cursor', commands: cmds('workbench.action.openBrowserEditor'), claimedByExtension: cmds('workbench.action.openBrowserEditor') })).includes('cursor-browser'));
    // A Simple Browser that is not the product's own extension, or that an extension claims.
    assert.ok(!browsersFor(info({ simpleBrowserBuiltIn: false })).includes('simple-browser'));
    assert.ok(!browsersFor(info({ claimedByExtension: cmds('simpleBrowser.api.open') })).includes('simple-browser'));
  });
  it('honors the setting: always the Simple Browser, or always the system browser', () => {
    const cursor = info({ appName: 'Cursor', version: '3.35.11', commands: cmds('workbench.action.openBrowserEditor') });
    assert.deepEqual(browsersFor(cursor, 'simple'), ['simple-browser', 'external']);
    assert.deepEqual(browsersFor(cursor, 'external'), ['external']);
  });
  it('asks for a fresh ticket for every browser it tries, and the system browser gets none', async () => {
    const minted: string[] = [];
    const opened: string[] = [];
    const log: string[] = [];
    let n = 0;
    const mint = async () => {
      const url = `https://desktop.sandscale.dev/ide/${DESKTOP_BOX}#t=ticketnumber${++n}aaaaaaaaaaaaaaaa&u=wss%3A%2F%2Fapi`;
      minted.push(url);
      return url;
    };
    let externalOpened = 0;
    const where = await openWithFreshTickets(
      ['cursor-browser', 'simple-browser', 'external'],
      mint,
      async (b, url) => {
        opened.push(`${b} ${url}`);
        throw new Error(`could not open ${url}`);
      },
      async () => void externalOpened++,
      (l) => log.push(l),
    );
    assert.equal(where, 'external');
    assert.equal(externalOpened, 1);
    assert.equal(minted.length, 2, 'one ticket for each editor browser, none for the system browser');
    assert.notEqual(minted[0], minted[1]);
    assert.ok(opened[0]?.includes('ticketnumber1') && opened[1]?.includes('ticketnumber2'));
    const text = log.join('\n');
    assert.ok(!/ticketnumber|t=/.test(text), text);
    assert.match(text, /cursor-browser did not open the desktop/);
  });
  it('stops at the first browser that opens it, and passes a refused ticket on instead of trying another browser', async () => {
    let mints = 0;
    const ok = await openWithFreshTickets(['vscode-browser', 'simple-browser', 'external'], async () => `u${++mints}`, async () => undefined, async () => assert.fail('no fallback'), () => undefined);
    assert.equal(ok, 'vscode-browser');
    assert.equal(mints, 1);
    await assert.rejects(
      openWithFreshTickets(['vscode-browser', 'simple-browser'], async () => { throw Object.assign(new Error('Only a person.'), { code: 'person_required' }); }, async () => assert.fail('opened'), async () => assert.fail('fallback'), () => undefined),
      (e: Error & { code?: string }) => e.code === 'person_required',
    );
    await assert.rejects(openWithFreshTickets(['vscode-browser'], async () => { throw new DesktopCancelled(); }, async () => undefined, async () => assert.fail('fallback'), () => undefined), DesktopCancelled);
  });
  it('never lets a URL fragment or a ticket into a message', () => {
    const url = `https://desktop.sandscale.dev/ide/${DESKTOP_BOX}#t=abcdefghijklmnopqrstuvwx&u=wss%3A%2F%2Fapi.sandscale.dev%2Fx&k=sandbox`;
    for (const text of [`Failed to open ${url}`, `blocked: ${url}.`, `(${url})`, 'keystone-ticket.abcdefghijklmnopqrstuvwx refused', '?x=1&t=abcdefghijklmnopqrstuvwx']) {
      const out = redactTickets(text);
      assert.ok(!out.includes('abcdefghijklmnopqrstuvwx'), out);
    }
    assert.match(redactTickets(`Failed to open ${url}`), /\/ide\/[0-9a-f-]+#\[removed\]/);
    assert.ok(!errorLine(new Error(`navigation to ${url} failed`)).includes('abcdefghijklmnopqrstuvwx'));
    assert.equal(redactTickets('plain https://x.test/a?b=1 text'), 'plain https://x.test/a?b=1 text');
  });
  it('says clearly when a person is required', () => {
    assert.match(personRequiredText(Object.assign(new Error('x'), { code: 'person_required' })) ?? '', /signed in as yourself.*API key or an agent cannot/);
    assert.equal(personRequiredText(new Error('other')), undefined);
    assert.equal(personRequiredText(undefined), undefined);
  });
  it('uses the editor page only where the desktop host serves it', async () => {
    const calls: { method?: string; url: string; credentials?: string }[] = [];
    const answer = (status: number): typeof fetch => (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init?.method ? { method: init.method } : {}) });
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    assert.equal(await editorPageServed('https://desktop.sandscale.dev/', DESKTOP_BOX, answer(200)), true);
    assert.deepEqual(calls[0], { url: `https://desktop.sandscale.dev/ide/${DESKTOP_BOX}`, method: 'HEAD' });
    assert.equal(await editorPageServed('https://desktop.sandscale.dev', DESKTOP_BOX, answer(404)), false);
    assert.equal(await editorPageServed('https://desktop.sandscale.dev', DESKTOP_BOX, answer(302)), false);
    assert.equal(await editorPageServed('https://desktop.sandscale.dev', DESKTOP_BOX, (async () => { throw new Error('offline'); }) as unknown as typeof fetch), false);
  });
  it('puts the ticket in the fragment only, on the desktop origin, for the sandbox', () => {
    const url = desktopPageUrl('https://desktop.sandscale.dev/', 'https://api.sandscale.dev', DESKTOP_BOX, { ticket: 'abcdefghijklmnopqrstuvwx', connectPath: `/api/v1/sandbox/instances/${DESKTOP_BOX}/desktop/connect`, viewOnly: false }, 'browser-agent');
    const u = new URL(url);
    assert.equal(u.origin, 'https://desktop.sandscale.dev');
    assert.equal(u.pathname, `/ide/${DESKTOP_BOX}`);
    assert.equal(u.search, '');
    assert.ok(!withoutFragment(url).includes('abcdefghijklmnopqrstuvwx'));
    const f = new URLSearchParams(u.hash.slice(1));
    assert.equal(f.get('t'), 'abcdefghijklmnopqrstuvwx');
    assert.equal(f.get('u'), `wss://api.sandscale.dev/api/v1/sandbox/instances/${DESKTOP_BOX}/desktop/connect`);
    assert.equal(f.get('k'), 'sandbox');
    assert.equal(f.get('v'), '0');
    assert.throws(() => desktopPageUrl('https://desktop.sandscale.dev', 'https://api.sandscale.dev', 'not-a-uuid', { ticket: 'abcdefghijklmnopqrstuvwx', connectPath: '/x', viewOnly: true }, ''));
  });
});

describe('Remote SSH per editor', () => {
  it('names the editor\'s own extension and gives the steps', () => {
    assert.equal(remoteSshFor('Cursor'), 'anysphere.remote-ssh');
    assert.equal(remoteSshFor('Windsurf'), 'codeium.windsurf-remote-openssh');
    assert.equal(remoteSshFor('VSCodium'), 'jeanp413.open-remote-ssh');
    assert.equal(remoteSshFor('Visual Studio Code'), 'ms-vscode-remote.remote-ssh');
    assert.match(remoteSshSteps('Cursor', 'anysphere.remote-ssh'), /Open Terminal in Workspace/);
    assert.equal(remoteSshFor('Visual Studio Code - Insiders'), 'ms-vscode-remote.remote-ssh');
  });
});

describe('file names', () => {
  it('validates names and splits paths', () => {
    assert.equal(validName('ok.txt'), undefined);
    assert.ok(validName('a/b') && validName('..') && validName(' '));
    assert.equal(dirOf('/workspace/a/b.txt'), '/workspace/a');
    assert.equal(dirOf('/x'), '/');
    const u = fileUri('sbx_1', '/workspace/a b.txt', 'us1');
    assert.deepEqual(parseFileUri(u), { boxId: 'sbx_1', path: '/workspace/a b.txt', region: 'us1' });
    assert.deepEqual(parseFileUri({ path: '/sbx_1', query: '' }), { boxId: 'sbx_1', path: '/' });
  });
});

describe('sandbox files and the new sections through the SDK', () => {
  const mock = new MockSandscale({ devicePolls: 0 });
  let origin = '';
  let session: Session;
  before(async () => {
    origin = await mock.start();
    const m = new Map<string, unknown>();
    const store = {
      get: async (k: string) => m.get(k) as string | undefined,
      store: async (k: string, v: string) => void m.set(k, v),
      delete: async (k: string) => void m.delete(k),
    };
    session = new Session(store, { get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, v)) }, () => origin);
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
  });
  after(() => mock.close());

  const client = () => makeClient(session, { apiUrl: origin }, '0.2.0');
  const fsp = () => new SandboxFileSystem(client);
  const uri = (p: string) => fileUri('sbx_9f2c1a', p, 'us1');
  const text = (b: Uint8Array) => new TextDecoder().decode(b);

  it('opens, edits and saves a file back to the box, keeping its mode', async () => {
    const f = fsp();
    assert.equal(text(await f.readFile(uri('/workspace/edit/notes.txt'))), 'first line\n');
    mock.store.get('/workspace/edit/notes.txt')!.mode = '0755';
    await f.writeFile(uri('/workspace/edit/notes.txt'), new TextEncoder().encode('first line\nsecond\n'), { create: false, overwrite: true });
    const saved = mock.store.get('/workspace/edit/notes.txt');
    assert.equal(saved?.data.toString(), 'first line\nsecond\n');
    assert.equal(saved?.mode, '0755');
    const st = await f.stat(uri('/workspace/edit/notes.txt'));
    assert.equal(st.type, vscode.FileType.File);
    assert.equal(st.size, 18);
  });
  it('creates a new file, refuses to clobber one without overwrite, and refuses to create a missing one without create', async () => {
    const f = fsp();
    await f.writeFile(uri('/workspace/edit/new.txt'), new Uint8Array([104, 105]), { create: true, overwrite: false });
    assert.equal(mock.store.get('/workspace/edit/new.txt')?.data.toString(), 'hi');
    await assert.rejects(f.writeFile(uri('/workspace/edit/new.txt'), new Uint8Array(), { create: true, overwrite: false }), (e: vscode.FileSystemError) => e.code === 'FileExists');
    await assert.rejects(f.writeFile(uri('/workspace/edit/none.txt'), new Uint8Array(), { create: false, overwrite: true }), (e: vscode.FileSystemError) => e.code === 'FileNotFound');
  });
  it('renames, lists and deletes', async () => {
    const f = fsp();
    await f.rename(uri('/workspace/edit/new.txt'), uri('/workspace/edit/renamed.txt'), { overwrite: false });
    assert.ok(mock.store.has('/workspace/edit/renamed.txt') && !mock.store.has('/workspace/edit/new.txt'));
    const list = await f.readDirectory(uri('/workspace/edit'));
    assert.ok(list.some(([n, t]) => n === 'renamed.txt' && t === vscode.FileType.File));
    await f.delete(uri('/workspace/edit/renamed.txt'), { recursive: false });
    assert.ok(!mock.store.has('/workspace/edit/renamed.txt'));
    await assert.rejects(f.stat(uri('/workspace/edit/renamed.txt')), (e: vscode.FileSystemError) => e.code === 'FileNotFound');
  });
  it('makes a folder, and will not move a file across boxes or over the size cap', async () => {
    const f = fsp();
    await f.createDirectory(uri('/workspace/edit/sub'));
    assert.ok(mock.dirs.has('/workspace/edit/sub'));
    await assert.rejects(f.rename(uri('/workspace/a'), fileUri('sbx_other', '/workspace/a', 'us1'), { overwrite: false }), (e: vscode.FileSystemError) => e.code === 'NoPermissions');
    await assert.rejects(f.writeFile(uri('/workspace/edit/big.bin'), new Uint8Array(MAX_EDIT_BYTES + 1), { create: true, overwrite: true }), (e: vscode.FileSystemError) => e.code === 'Unavailable');
  });
  it('signed out, the file system says so instead of throwing a raw error', async () => {
    const f = new SandboxFileSystem(() => undefined);
    await assert.rejects(f.readFile(uri('/workspace/x')), (e: vscode.FileSystemError) => e.code === 'NoPermissions');
  });

  it('lists snapshots, templates and the Vault names (never values) in their sections', async () => {
    const t = new ResourcesProvider(client);
    const roots = await t.getChildren();
    assert.deepEqual(
      roots.map((s) => (s.kind === 'section' ? s.section : '')),
      ['sandboxes', 'workspaces', 'workstations', 'leases', 'more'],
    );
    const sections = [...roots.slice(0, 4), ...(await t.getChildren(roots[4]))];
    const snaps = await t.getChildren(sections[4]);
    assert.deepEqual(snaps.map((s) => (s.kind === 'snapshot' ? s.snap.id : s.kind)), ['snap_a1', 'snap_b2']);
    const tpls = await t.getChildren(sections[5]);
    assert.deepEqual(tpls.map((s) => (s.kind === 'template' ? s.tpl.name : s.kind)), ['api-base']);
    const mounts = await t.getChildren(sections[6]);
    assert.deepEqual(mounts.map((m) => (m.kind === 'vault' ? m.mount : m.kind)), ['secret']);
    const top = await t.getChildren(mounts[0]);
    assert.deepEqual(top.map((m) => (m.kind === 'vault' ? `${m.name}${m.folder ? '/' : ''}` : m.kind)), ['app/', 'db-password']);
    const inner = await t.getChildren(top[0]);
    assert.deepEqual(inner.map((m) => (m.kind === 'vault' ? m.path : m.kind)), ['app/stripe-key']);
    assert.deepEqual(await t.getChildren(inner[0] as Node), []);
  });
  it('deletes a snapshot and a template through the SDK', async () => {
    const c = client();
    await c.snapshots.delete('snap_b2', { region: 'us1' });
    assert.ok(!mock.snapshots.some((s) => s.id === 'snap_b2'));
    await c.templates.delete('tpl_1', { region: 'us1' });
    assert.equal(mock.templates.length, 0);
  });
  it('sends the client header with every new call', () => {
    const calls = mock.requests.filter((r) => r.path.includes('/files') || r.path.includes('/snapshots') || r.path.includes('/vault'));
    assert.ok(calls.length > 5);
    for (const r of calls) assert.match(String(r.headers['x-keystone-client']), new RegExp(`^${CLIENT_NAME}/`));
  });

  it('starts a command on a lease host, follows the run and reads its plain-text log', async () => {
    const c = client();
    const id = await startLeaseRun(c, 'lease_2f81', 'make -j8');
    assert.match(id, /^[0-9a-f-]{36}$/);
    const sent = mock.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/runs')).at(-1);
    assert.deepEqual((JSON.parse(sent?.body ?? '{}') as { argv: string[] }).argv, ['sh', '-lc', 'make -j8']);
    const run = await c.buildHosts.getRun('lease_2f81', id);
    assert.equal(run.state, 'completed');
    assert.equal(run.exitCode, 0);
    assert.equal(await readRunLog(c, 'lease_2f81', id), 'cc -o app main.c\nbuild ok\n');
  });
  it('lists a lease\'s commands under it', async () => {
    const t = new ResourcesProvider(client);
    const leases = await t.getChildren((await t.getChildren())[3] as Node);
    const runs = await t.getChildren(leases[0] as Node);
    assert.ok(runs.length >= 1 && runs.every((r) => r.kind === 'leaserun'));
    assert.match(t.getTreeItem(runs[0] as Node).contextValue ?? '', /leaserun/);
  });
  it('asks the server for a desktop ticket as the signed-in person, for the desktop origin, and nothing else', async () => {
    mock.desktopRequests.length = 0;
    const tk = await requestDesktopTicket(client(), DESKTOP_BOX, 'https://desktop.sandscale.dev', false);
    assert.match(tk.ticket, /^[A-Za-z0-9_-]{16,}$/);
    assert.equal(tk.connectPath, `/api/v1/sandbox/instances/${DESKTOP_BOX}/desktop/connect`);
    assert.equal(tk.viewOnly, false);
    assert.deepEqual(mock.desktopRequests, [{ id: DESKTOP_BOX, origin: 'https://desktop.sandscale.dev', view_only: false, bearer: true }]);
  });
  it('shows an approval hold and a refusal as the server worded them', async () => {
    mock.holdForApproval = true;
    await assert.rejects(requestDesktopTicket(client(), DESKTOP_BOX, 'https://desktop.sandscale.dev', false), (e: Error) => e.constructor.name === 'ApprovalPendingError' && /approves desktop access/.test(e.message));
    mock.holdForApproval = false;
    mock.refuseControl = { status: 409, code: 'person_in_control', message: 'Another person has control of this desktop.' };
    await assert.rejects(requestDesktopTicket(client(), DESKTOP_BOX, 'https://desktop.sandscale.dev', false), (e: Error & { code?: string }) => e.code === 'person_in_control');
    const watch = await requestDesktopTicket(client(), DESKTOP_BOX, 'https://desktop.sandscale.dev', true);
    assert.equal(watch.viewOnly, true);
    mock.refuseControl = undefined;
  });
  it('parses Vault answers in both shapes', () => {
    assert.deepEqual(vaultMounts({ data: { 'secret/': { type: 'kv' }, 'sys/': { type: 'system' }, 'cubbyhole/': { type: 'cubbyhole' } } }), ['secret']);
    assert.deepEqual(vaultMounts({ 'kv/': {}, request_id: 'x' }), ['kv']);
    assert.deepEqual(vaultMounts({ data: { 'old/': { type: 'kv', options: { version: '1' } }, 'new/': { type: 'kv', options: { version: '2' } } } }), ['new']);
    assert.deepEqual(vaultNames({ data: { keys: ['b', 'a/'] } }), ['a/', 'b']);
    assert.deepEqual(vaultNames({}), []);
  });
});

describe('the manifest and the view agree', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')) as {
    contributes: { commands: { command: string }[]; menus: Record<string, { command: string; when?: string }[]> };
  };
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  const b = box('running', { suspend: { canPause: true, canResume: true } } as never);
  const sample: Node[] = [
    ...(['sandboxes', 'workspaces', 'workstations', 'leases', 'more', 'snapshots', 'templates', 'vault'] as const).map((section) => ({ kind: 'section', section }) as Node),
    { kind: 'sandbox', box: b },
    { kind: 'sandbox', box: box('paused', { suspend: { canPause: true, canResume: true } } as never) },
    { kind: 'workspace', ws: { id: 'w', name: 'w', status: 'running', raw: {} } as never },
    { kind: 'workspace', ws: { id: 'w', name: 'w', status: 'stopped', raw: {} } as never },
    { kind: 'workstation', station: { id: 's', state: 'running' } },
    { kind: 'workstation', station: { id: 's', state: 'sleeping' } },
    { kind: 'workstation', station: { id: 's', state: 'stopped' } },
    { kind: 'lease', lease: { id: 'l', state: 'active', workspaceId: 'w', host: { ready: true, status: 'ready' } } as unknown as Lease },
    { kind: 'leaserun', lease: {} as Lease, run: { id: 'r', command: 'x', state: 'ok' } as LeaseRun },
    { kind: 'snapshot', snap: { id: 's', status: 'ready' } as Snapshot },
    { kind: 'snapshot', snap: { id: 's2', status: 'failed' } as Snapshot },
    { kind: 'template', tpl: { id: 't', name: 'n', status: 'ready' } as Template },
    { kind: 'vault', mount: 'secret', path: 'a', name: 'a', folder: true },
    { kind: 'vault', mount: 'secret', path: 'a/k', name: 'k', folder: false },
    { kind: 'process', box: b, proc: { processId: 'p', state: 'running', command: 'x' } as ProcessInfo },
    { kind: 'group', group: 'files', box: b },
    { kind: 'group', group: 'ports', box: b },
    { kind: 'group', group: 'processes', box: b },
    { kind: 'group', group: 'forwards', box: b },
    { kind: 'forward', box: b, forward: { id: 'b:3000', port: 3000, localPort: 3000, state: 'forwarding', connections: 0 } },
    { kind: 'forward', box: b, forward: { id: 'b:5432', port: 5432, localPort: 5432, state: 'forwarding', connections: 0, service: { name: 'postgres', port: 5432, kind: 'postgres' } } },
    { kind: 'listening', box: b, port: 8080 },
    { kind: 'file', box: b, entry: { name: 'd', path: '/workspace/d', isDir: true } },
    { kind: 'file', box: b, entry: { name: 'f', path: '/workspace/f', isDir: false } },
    { kind: 'port', box: b, exposure: { port: 1, status: 'open' } as never, link: { id: 'l', status: 'active', url: 'https://x' } as never },
    { kind: 'port', box: b, exposure: { port: 2, status: 'open' } as never },
    { kind: 'command', box: b, command: { runId: 'r', command: ['x'], status: 'ok' } as never },
  ];
  const offered = new Set(sample.flatMap((n) => words(n)));

  it('every menu entry names a command the manifest declares', () => {
    for (const [menu, entries] of Object.entries(pkg.contributes.menus)) for (const e of entries) assert.ok(declared.has(e.command), `${menu}: ${e.command}`);
  });
  it('every action word a menu waits for is one the view can offer', () => {
    for (const e of pkg.contributes.menus['view/item/context'] ?? []) {
      for (const m of (e.when ?? '').matchAll(/\\b(\w+)\\b\//g)) assert.ok(offered.has(m[1] ?? ''), `${e.command} waits for "${m[1]}" which no node offers`);
    }
  });
  it('every action word the view offers has a menu entry, so nothing is a dead end', () => {
    const waited = new Set<string>();
    for (const e of pkg.contributes.menus['view/item/context'] ?? []) for (const m of (e.when ?? '').matchAll(/\\b(\w+)\\b\//g)) waited.add(m[1] ?? '');
    assert.ok(waited.size > 30, `only ${waited.size} action words found in the menus`);
    const kinds = new Set(sample.map((n) => n.kind));
    for (const w of offered) if (!kinds.has(w as never) && !['id', 'console', 'ports', 'dir', 'command'].includes(w)) assert.ok(waited.has(w), `"${w}" is offered but no menu entry uses it`);
  });
  it('stays enabled when a sandbox is the only folder of the window (virtual workspace)', () => {
    const caps = (pkg as unknown as { capabilities: { virtualWorkspaces: { supported: string } | boolean } }).capabilities;
    assert.notEqual(caps.virtualWorkspaces, false);
    assert.equal((caps.virtualWorkspaces as { supported: string }).supported, 'limited');
  });
  it('node-only commands stay out of the palette', () => {
    const hidden = new Set(pkg.contributes.menus.commandPalette?.filter((e) => e.when === 'false').map((e) => e.command));
    for (const c of ['sandscale.restoreSnapshot', 'sandscale.deleteFile', 'sandscale.killProcess', 'sandscale.deleteWorkspace', 'sandscale.openDesktop', 'sandscale.runOnLease', 'sandscale.deleteSecret']) assert.ok(hidden.has(c), c);
  });
});
