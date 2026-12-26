// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The extension's reads and actions through the real Sandscale SDK against a local stand-in API:
// the view's sections, a sandbox's files, ports and commands, the terminal over sessions, a run's
// output document and the status line.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CLIENT_NAME, makeClient } from '../src/client';
import { SandboxDocuments, fileUri, runUri } from '../src/documents';
import type { Node } from '../src/model';
import { deviceSignIn } from '../src/oauth';
import { Session } from '../src/session';
import { readNotices, statusText } from '../src/status';
import { SessionTerminal } from '../src/terminal';
import { ResourcesProvider } from '../src/tree';
import { MockSandscale } from './mock-api';

const mem = () => {
  const m = new Map<string, unknown>();
  return {
    get: async (k: string) => m.get(k) as string | undefined,
    store: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    getS: <T>(k: string) => m.get(k) as T | undefined,
    update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, v)),
  };
};

describe('integration through the SDK', () => {
  const mock = new MockSandscale({ devicePolls: 0 });
  let origin = '';
  let session: Session;
  before(async () => {
    origin = await mock.start();
    const store = mem();
    session = new Session(store, { get: store.getS, update: store.update }, () => origin);
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
  });
  after(() => mock.close());

  const tree = () => new ResourcesProvider(() => makeClient(session, { apiUrl: origin }, '0.1.0'));

  it('lists the sections, with Snapshots, Templates and Vault under More, and live resources only', async () => {
    const t = tree();
    const sections = await t.getChildren();
    assert.deepEqual(sections.map((s) => (s.kind === 'section' ? s.section : '')), ['sandboxes', 'workspaces', 'workstations', 'leases', 'more']);
    assert.deepEqual((await t.getChildren(sections[4])).map((s) => (s.kind === 'section' ? s.section : '')), ['snapshots', 'templates', 'vault']);
    const boxes = await t.getChildren(sections[0]);
    assert.deepEqual(boxes.map((b) => (b.kind === 'sandbox' ? b.box.id : b.kind)), ['sbx_9f2c1a', 'sbx_41be7d', 'sbx_c07e55']);
    assert.equal((await t.getChildren(sections[1])).length, 2);
    assert.equal((await t.getChildren(sections[2])).length, 2);
    const leases = await t.getChildren(sections[3]);
    assert.equal(leases[0]?.kind, 'lease');
    assert.match(t.getTreeItem(leases[0] as Node).contextValue ?? '', /\bremote\b/);
  });

  it('sends the client header and the bearer token it signed in with, nothing else', () => {
    const api = mock.requests.filter((r) => r.path.startsWith('/api/v1/sandbox/instances'));
    assert.ok(api.length > 0);
    for (const r of api) {
      assert.match(String(r.headers['x-keystone-client']), new RegExp(`^${CLIENT_NAME}/`));
      assert.match(String(r.headers.authorization), /^Bearer mock_at_/);
    }
  });

  it('opens a sandbox: files, ports with their preview link, commands', async () => {
    const t = tree();
    const boxes = await t.getChildren((await t.getChildren())[0]);
    const web = boxes[1] as Node;
    const [files, forwards, ports, commands] = await t.getChildren(web);
    const fileNodes = await t.getChildren(files);
    assert.deepEqual(fileNodes.map((f) => (f.kind === 'file' ? f.entry.name : '')), ['src', 'tests', 'pyproject.toml', 'README.md']);
    assert.deepEqual((await t.getChildren(forwards)).map((n) => t.getTreeItem(n).label), ['Forward a port...']);
    const portNodes = await t.getChildren(ports);
    assert.equal(portNodes.length, 2);
    assert.match(t.getTreeItem(portNodes[0] as Node).contextValue ?? '', /previewlink/);
    assert.doesNotMatch(t.getTreeItem(portNodes[1] as Node).contextValue ?? '', /previewlink/);
    const cmd = await t.getChildren(commands);
    assert.equal(t.getTreeItem(cmd[0] as Node).label, 'pytest -q tests/test_api.py');
  });

  it('a refused section shows the refusal, not an empty list', async () => {
    const t = new ResourcesProvider(() => makeClient(session, { apiUrl: origin }, '0.1.0'));
    session.invalidateAccess();
    mock.accessTokens.clear();
    mock.refreshTokens.clear();
    const nodes = await t.getChildren({ kind: 'section', section: 'workstations' });
    assert.equal(nodes[0]?.kind, 'message');
    // Restore a session for the following tests.
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
  });

  it('reads a file and a run output as documents', async () => {
    const docs = new SandboxDocuments(() => makeClient(session, { apiUrl: origin }, '0.1.0'));
    const text = await docs.provideTextDocumentContent(fileUri('sbx_9f2c1a', '/workspace/README.md', 'us1') as never);
    assert.match(text, /Hello from the sandbox/);
    const log = await docs.provideTextDocumentContent(runUri('run_a1', 'sbx_9f2c1a', 'us1') as never);
    assert.match(log, /12 passed/);
  });

  it('runs a terminal over the sessions API: output in, keystrokes out, closed on close', async () => {
    const client = makeClient(session, { apiUrl: origin }, '0.1.0');
    const term = new SessionTerminal(client, 'sbx_9f2c1a', 'us1');
    let out = '';
    term.onDidWrite((d) => (out += d));
    term.open({ rows: 24, columns: 80 });
    await new Promise((r) => setTimeout(r, 300));
    assert.match(out, /sandbox:\/workspace\$/);
    term.handleInput('ls\r');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mock.sessionInput, 'ls\r');
    term.close();
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(mock.requests.some((r) => r.method === 'DELETE' && r.path.includes('/sessions/ses_1')));
  });

  it('writes the status line from capabilities and the inbox', async () => {
    const client = makeClient(session, { apiUrl: origin }, '0.1.0');
    const [caps, notices] = await Promise.all([client.capabilities(), readNotices(client)]);
    assert.equal(statusText(caps, notices.length).text, '$(cloud) Sandscale: 2 running, 42.5 h left, $(bell-dot) 2');
  });

  it('starts a command with live output and an exit code', async () => {
    const client = makeClient(session, { apiUrl: origin }, '0.1.0');
    const handle = await client.sandboxes.startCommand('sbx_9f2c1a', ['sh', '-lc', 'python3 app/main.py'], { region: 'us1', workdir: '/workspace' });
    let out = '';
    const result = await handle.wait({ onStdout: (d) => (out += d) });
    assert.equal(result.exitCode, 0);
    assert.match(out, /payments-api ready/);
    assert.deepEqual(mock.execs.at(-1)?.command, ['sh', '-lc', 'python3 app/main.py']);
    const failing = await client.sandboxes.startCommand('sbx_9f2c1a', ['sh', '-lc', 'python3 -m pytest tests'], { region: 'us1' });
    assert.equal((await failing.wait()).exitCode, 1);
  });
});
