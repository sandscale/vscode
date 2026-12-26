// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The owner's real-session failures, as the stand-in API can send them: a slow list, a region that
// does not serve snapshots, notifications and workstations with missing fields, a workspace whose
// SSH key arrives late, a snapshot that failed; and the view's answer to each: quiet inline lines,
// independent sections, one toast per kind a minute, plain words.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SandscaleError, type Sandbox, type Snapshot } from '@sandscale/sdk';
import { makeClient } from '../src/client';
import { contextOf, explain, present, shortId, stateLook, timeLeft, type Node } from '../src/model';
import { deviceSignIn } from '../src/oauth';
import { pollHostKey, validHostKey } from '../src/remote';
import { Session } from '../src/session';
import { readNotices, signedOutStatus } from '../src/status';
import { runSteps, type Step } from '../src/steps';
import { CACHE_MS, idOf, loadHint, notServedThere, ResourcesProvider, retryable } from '../src/tree';
import { Notifier, type App } from '../src/app';
import { guarded } from '../src/commands';
import * as vscode from './fake-vscode';
import { MockSandscale } from './mock-api';

describe('the view reads each section on its own, quietly', () => {
  const mock = new MockSandscale({ devicePolls: 0 });
  let origin = '';
  let session: Session;
  before(async () => {
    origin = await mock.start();
    const m = new Map<string, unknown>();
    const store = { get: async (k: string) => m.get(k) as string | undefined, store: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k) };
    session = new Session(store, { get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, v)) }, () => origin);
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
  });
  after(() => mock.close());
  beforeEach(() => {
    mock.failures.length = 0;
    mock.injected.length = 0;
    mock.regionsList = [{ id: 'us1', status: 'live' }];
    mock.oddNotifications = [];
    mock.oddWorkstations = [];
  });

  const errors: string[] = [];
  let clock = 1_000_000;
  const provider = () => new ResourcesProvider(() => makeClient(session, { apiUrl: origin }, '0.4.0'), { onError: (w) => errors.push(w), now: () => clock, sleep: async () => undefined });
  const children = async (t: ResourcesProvider, section: string): Promise<Node[]> => {
    const top = await t.getChildren();
    const found = [...top, ...(await t.getChildren(top.find((n) => n.kind === 'section' && n.section === 'more')))].find((n) => n.kind === 'section' && n.section === section);
    return t.getChildren(found);
  };

  it('opens with five sections and asks the server for nothing', async () => {
    const before = mock.requests.length;
    const t = provider();
    const top = await t.getChildren();
    assert.deepEqual(top.map((n) => (n.kind === 'section' ? n.section : '')), ['sandboxes', 'workspaces', 'workstations', 'leases', 'more']);
    assert.equal(mock.requests.length, before);
    // Only Sandboxes is expanded; the rest wait to be opened.
    const states = top.map((n) => t.getTreeItem(n).collapsibleState);
    assert.deepEqual(states, [vscode.TreeItemCollapsibleState.Expanded, 1, 1, 1, 1]);
  });

  it('keeps a section\'s answer briefly instead of asking again', async () => {
    const t = provider();
    const n0 = mock.requests.filter((r) => r.path.startsWith('/api/v1/sandbox/instances?')).length;
    await children(t, 'sandboxes');
    await children(t, 'sandboxes');
    assert.equal(mock.requests.filter((r) => r.path.startsWith('/api/v1/sandbox/instances?')).length - n0, 1);
    clock += CACHE_MS + 1;
    await children(t, 'sandboxes');
    assert.equal(mock.requests.filter((r) => r.path.startsWith('/api/v1/sandbox/instances?')).length - n0, 2);
    t.refresh();
    await children(t, 'sandboxes');
    assert.equal(mock.requests.filter((r) => r.path.startsWith('/api/v1/sandbox/instances?')).length - n0, 3);
  });

  it('a slow list is tried once more, and a section that still fails does not break the others', async () => {
    mock.failures.push({ match: /^\/api\/v1\/orgs\/[^/]+\/workspaces\?/, status: 504, code: 'request_timeout', message: 'request timed out', times: 1 });
    const t = provider();
    const ok = await children(t, 'workspaces');
    assert.ok(ok.every((n) => n.kind === 'workspace'), 'one slow answer is retried and then shown');
    assert.equal(mock.injected.length, 1);
    t.refresh();
    mock.failures.push({ match: /^\/api\/v1\/orgs\/[^/]+\/workspaces\?/, status: 504, code: 'request_timeout', message: 'request timed out', times: 9 });
    errors.length = 0;
    const bad = await children(t, 'workspaces');
    assert.equal(bad.length, 1);
    const line = bad[0] as Extract<Node, { kind: 'message' }>;
    assert.equal(line.kind, 'message');
    assert.match(line.text, /Couldn't load\. Retry/);
    assert.deepEqual(line.command, { command: 'sandscale.retrySection', title: 'Retry', args: ['workspaces'] });
    assert.ok(!/timed out|request_timeout|504|\/api\//.test(`${line.text} ${line.detail}`), 'no API text in the line');
    assert.ok(errors.includes('workspaces'), 'logged for the output');
    // The other sections are unaffected.
    assert.equal((await children(t, 'sandboxes')).length, 3);
    assert.equal((await children(t, 'workstations')).length, 2);
    // Retry works once the server answers again.
    mock.failures.length = 0;
    t.retry('workspaces');
    assert.ok((await children(t, 'workspaces')).every((n) => n.kind === 'workspace'));
  });

  it('asks only the US region for snapshots and templates, and never shows a region as an error', async () => {
    mock.regionsList = [{ id: 'us1', status: 'live' }, { id: 'eu1', status: 'live' }];
    const t = provider();
    errors.length = 0;
    const snaps = await children(t, 'snapshots');
    assert.ok(snaps.every((n) => n.kind === 'snapshot'), JSON.stringify(snaps.map((n) => n.kind)));
    const tpls = await children(t, 'templates');
    assert.ok(tpls.every((n) => n.kind === 'template'));
    assert.ok(!errors.some((e) => /snapshots|templates/.test(e)), errors.join(','));
    const boxes = await children(t, 'sandboxes');
    assert.ok(boxes.every((n) => n.kind === 'sandbox'), 'sandboxes of the other region are asked for too, and nothing is an error');
  });

  it('a region that fails shows one plain line and the rest, with its text only in the log', async () => {
    mock.regionsList = [{ id: 'us1', status: 'live' }, { id: 'eu1', status: 'live', api_url: origin.replace('127.0.0.1', 'localhost') }];
    mock.failures.push({ match: /^\/api\/v1\/sandbox\/instances\?/, host: /^localhost/, status: 500, code: 'internal_error', message: '/api/v1/sandbox/instances exploded in eu1', times: 9 });
    const t = provider();
    errors.length = 0;
    const out = await children(t, 'sandboxes');
    assert.equal(out.filter((n) => n.kind === 'sandbox').length, 3);
    const note = out.find((n) => n.kind === 'message') as Extract<Node, { kind: 'message' }>;
    assert.match(note.text, /Not all regions answered \(eu1\)\. Retry/);
    assert.ok(!/exploded|\/api\//.test(`${note.text} ${note.detail}`));
    assert.ok(errors.some((e) => e.includes('eu1')));
  });

  it('empty sections offer one action each', async () => {
    mock.sandboxes.length = 0;
    const t = provider();
    const empty = await children(t, 'sandboxes');
    assert.equal(empty.length, 1);
    const m = empty[0] as Extract<Node, { kind: 'message' }>;
    assert.equal(m.command?.command, 'sandscale.createSandbox');
    assert.equal(t.getTreeItem(m).command && (t.getTreeItem(m).command as { command: string }).command, 'sandscale.createSandbox');
    mock.sandboxes.push({ id: 'sbx_back', name: 'back', status: 'running', template: 'builtin:base', region: 'us1' });
  });

  it('tolerates the odd shapes a real server sends', async () => {
    mock.oddWorkstations = [null, 7, { id: 'wst_odd', state: 'running' }];
    mock.oddNotifications = [null, 'x', { id: 'n_odd', kind: 'build.task_finished' }, {}];
    const t = provider();
    const stations = await children(t, 'workstations');
    assert.equal(stations.filter((n) => n.kind === 'workstation').length, 3);
    for (const n of stations) assert.ok(t.getTreeItem(n).label !== undefined);
    const notices = await readNotices(makeClient(session, { apiUrl: origin }, '0.4.0'));
    assert.ok(notices.some((n) => n.id === 'n_odd'));
  });

  it('never throws from a bad node and never shows a JavaScript error', () => {
    const t = provider();
    for (const bad of [undefined, null, {}, { kind: 'sandbox' }, { kind: 'lease', lease: {} }]) {
      assert.doesNotThrow(() => t.getTreeItem(bad as never));
      assert.doesNotThrow(() => contextOf(bad as never));
      assert.doesNotThrow(() => present(bad as never));
      assert.doesNotThrow(() => idOf(bad as never));
    }
    const x = explain(new TypeError("Cannot read properties of undefined (reading 'kind')"));
    assert.ok(!/Cannot read|undefined|kind/.test(x.text), x.text);
    assert.equal(x.key, 'internal');
    assert.match(x.details, /Cannot read properties/);
  });
});

describe('a command that fails tells the person in plain words', () => {
  const stub = () => {
    const shown: { key: string; text: string; buttons: string[] }[] = [];
    const logs: string[] = [];
    const app = {
      notify: { error: async (key: string, text: string, ...buttons: string[]) => void shown.push({ key, text, buttons }) },
      log: (l: string) => void logs.push(l),
      output: { show: () => undefined },
      openConsole: async () => undefined,
    } as unknown as App;
    return { app, shown, logs };
  };
  it('a crash from a missing item becomes one plain message, with the details in the log', async () => {
    const { app, shown, logs } = stub();
    const run = guarded(app, async (node: { kind: string } | undefined) => (node as { kind: string }).kind);
    assert.equal(await (run as (n?: unknown) => Promise<unknown>)(undefined), undefined);
    assert.equal(shown.length, 1);
    assert.equal(shown[0]?.key, 'internal');
    assert.ok(!/Cannot read|undefined|kind/.test(shown[0]?.text ?? ''), shown[0]?.text);
    assert.ok(shown[0]?.buttons.includes('Show details'));
    assert.ok(logs.some((l) => /Cannot read properties/.test(l)));
  });
  it('a server refusal keeps its words and adds what to do; the request id stays in the log', async () => {
    const { app, shown, logs } = stub();
    await guarded(app, async () => {
      throw new SandscaleError(429, 'concurrency_limit', 'Your plan allows 3 sandboxes.', { requestId: 'req_77' });
    })();
    assert.match(shown[0]?.text ?? '', /Your plan allows 3 sandboxes\. Stop something/);
    assert.ok(shown[0]?.buttons.includes('Open billing'));
    assert.ok(!(shown[0]?.text ?? '').includes('req_77'));
    assert.ok(logs.some((l) => l.includes('req_77')));
  });
  it('a person-only refusal says to sign in as yourself', async () => {
    const { app, shown } = stub();
    await guarded(app, async () => {
      throw new SandscaleError(403, 'person_required', 'x');
    })();
    assert.equal(shown[0]?.key, 'person_required');
    assert.match(shown[0]?.text ?? '', /signed in as yourself/);
  });
});

describe('what the view calls things', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const box = (extra: Partial<Sandbox> = {}) => ({ id: '7fc4f0fa-1111-4222-8333-444455556666', status: 'running', template: 'builtin:go-postgres', cpuCount: 2, memoryMb: 4096, region: 'us1', startedAt: new Date(now - 12 * 60_000), timeoutSeconds: 3600, raw: {}, ...extra }) as unknown as Sandbox;
  it('names a sandbox by its name, else its template and a short id, never the raw id', () => {
    assert.equal(present({ kind: 'sandbox', box: box({ name: 'api-tests' }) }, now).label, 'api-tests');
    const unnamed = present({ kind: 'sandbox', box: box() }, now);
    assert.equal(unnamed.label, 'go-postgres 7fc4f0fa');
    assert.ok(!unnamed.label.includes('1111'));
  });
  it('keeps the description to state, size and time left, and puts the rest in the tooltip', () => {
    const p = present({ kind: 'sandbox', box: box({ name: 'x' }) }, now);
    assert.equal(p.description, 'running · 2 vCPU, 4 GB · 48 min left');
    assert.ok(!p.description?.includes('builtin') && !p.description?.includes('us1'));
    assert.match(p.tooltip ?? '', /Template: builtin:go-postgres/);
    assert.match(p.tooltip ?? '', /Region: us1/);
    assert.equal(present({ kind: 'sandbox', box: box({ name: 'x' }), badge: 'eu1' }, now).description, 'running · 2 vCPU, 4 GB · 48 min left · eu1');
  });
  it('shows state by icon and color: running green, paused grey, starting a spinner, failed red', () => {
    assert.deepEqual(stateLook('running', 'vm-running'), { icon: 'vm-running', color: 'testing.iconPassed' });
    assert.equal(stateLook('paused', 'vm').color, 'disabledForeground');
    assert.equal(stateLook('starting', 'vm').icon, 'loading~spin');
    assert.deepEqual(stateLook('failed', 'vm'), { icon: 'error', color: 'testing.iconFailed' });
    assert.equal(timeLeft(new Date(now + 3 * 3600_000), now), '3 h left');
    assert.equal(timeLeft(new Date(now - 1), now), 'ending');
    assert.equal(shortId('sbx_9f2c1a11'), '9f2c1a11');
  });
  it('explains a failed snapshot and offers delete and retry; a stuck one too', () => {
    const failed = { id: 'snap_f', instanceId: 'sbx_1', status: 'failed', label: 'before', sizeBytes: 0, failure: 'the disk was full', raw: {} } as unknown as Snapshot;
    const p = present({ kind: 'snapshot', snap: failed }, now);
    assert.match(p.tooltip ?? '', /It failed: the disk was full/);
    assert.equal(p.icon, 'error');
    const w = contextOf({ kind: 'snapshot', snap: failed }).split(' ');
    assert.ok(w.includes('deletesnap') && w.includes('retrysnap') && !w.includes('restore'));
    const noReason = present({ kind: 'snapshot', snap: { ...failed, failure: undefined } as Snapshot }, now);
    assert.match(noReason.tooltip ?? '', /Sandscale gave no reason/);
    const stuck = { ...failed, status: 'creating', createdAt: new Date(now - 30 * 60_000), failure: undefined } as unknown as Snapshot;
    assert.match(present({ kind: 'snapshot', snap: stuck }, now).tooltip ?? '', /creating for a long while/);
    assert.ok(contextOf({ kind: 'snapshot', snap: stuck }).includes('retrysnap'));
  });
  it('says plainly what went wrong and what to do', () => {
    assert.match(explain(new SandscaleError(0, 'request_timeout', 'request timed out')).text, /took too long.*Try again/);
    assert.match(explain(new SandscaleError(401, 'unauthorized', 'bad token')).text, /Sign in again/);
    assert.equal(explain(new SandscaleError(401, 'unauthorized', 'x')).signIn, true);
    const limit = explain(new SandscaleError(429, 'concurrency_limit', 'Your plan allows 3 sandboxes.'));
    assert.match(limit.text, /Your plan allows 3 sandboxes\. Stop something/);
    assert.equal(limit.billing, true);
    assert.match(explain(new SandscaleError(503, 'x', 'upstream')).text, /problem answering/);
    const withId = explain(new SandscaleError(500, 'internal', 'boom', { requestId: 'req_123' }));
    assert.ok(!withId.text.includes('req_123') && withId.details.includes('req_123'));
    assert.ok(retryable(new SandscaleError(0, 'request_timeout', 't')) && retryable(new SandscaleError(502, 'x', 'y')) && !retryable(new SandscaleError(403, 'x', 'y')));
    assert.ok(notServedThere(new SandscaleError(0, 'region_unsupported', 'US only')));
    assert.match(loadHint(new SandscaleError(0, 'request_timeout', 't')), /too long/);
  });
});

describe('one error toast per kind a minute', () => {
  it('announces a repeating failure once and logs the rest', async () => {
    const shown: string[] = [];
    const real = vscode.window.showErrorMessage;
    (vscode.window as { showErrorMessage: unknown }).showErrorMessage = async (m: string) => void shown.push(m);
    try {
      let t = 0;
      const n = new Notifier(() => t);
      await n.error('timeout', 'slow');
      await n.error('timeout', 'slow');
      await n.error('network', 'offline');
      t += 59_000;
      await n.error('timeout', 'slow');
      assert.deepEqual(shown, ['Sandscale: slow', 'Sandscale: offline']);
      t += 2000;
      await n.error('timeout', 'slow');
      assert.equal(shown.length, 3);
    } finally {
      (vscode.window as { showErrorMessage: unknown }).showErrorMessage = real;
    }
  });
});

describe('connecting to a workspace that is running but has no SSH key yet', () => {
  it('waits for the key and returns it when it arrives', async () => {
    let calls = 0;
    let clock = 0;
    const waits: number[] = [];
    const key = await pollHostKey(async () => (++calls >= 4 ? 'ssh-ed25519 AAAAC3Nz' : undefined), { now: () => clock, sleep: async (ms) => void ((clock += ms), waits.push(ms)), intervalMs: 3000, timeoutMs: 90_000 });
    assert.equal(key, 'ssh-ed25519 AAAAC3Nz');
    assert.equal(calls, 4);
    assert.deepEqual(waits, [3000, 3000, 3000]);
  });
  it('shows progress only when the first read did not have it', async () => {
    let shown = 0;
    await pollHostKey(async () => 'ssh-ed25519 AAAA', { wait: async (run) => (shown++, run(() => false)) });
    assert.equal(shown, 0);
    let n = 0;
    await pollHostKey(async () => (++n > 1 ? 'ssh-ed25519 AAAA' : undefined), { sleep: async () => undefined, wait: async (run) => (shown++, run(() => false)) });
    assert.equal(shown, 1);
  });
  it('gives up after the time with plain words, and stops when the person cancels', async () => {
    let clock = 0;
    await assert.rejects(
      pollHostKey(async () => undefined, { now: () => clock, sleep: async (ms) => void (clock += ms), timeoutMs: 9000, intervalMs: 3000 }),
      /running, but it has not sent its SSH key yet.*restart the workspace/s,
    );
    let reads = 0;
    await assert.rejects(pollHostKey(async () => (reads++, undefined), { sleep: async () => undefined, wait: async (run) => run(() => reads > 2) }), /Cancelled/);
  });
  it('accepts only a public key ssh takes', () => {
    assert.equal(validHostKey('ssh-ed25519 AAAAC3NzaC1 comment'), 'ssh-ed25519 AAAAC3NzaC1');
    assert.equal(validHostKey(''), undefined);
    assert.equal(validHostKey('ssh-dss AAAA'), undefined);
  });
});

describe('questions with Back', () => {
  it('goes back one step, forward again, and stops when cancelled', async () => {
    const log: string[] = [];
    let backed = false;
    const step = (name: string, then: () => 'next' | 'back' | 'cancel'): Step => async (n, total) => {
      log.push(`${name} ${n}/${total}`);
      return then();
    };
    const ok = await runSteps([
      step('a', () => 'next'),
      step('b', () => (backed ? 'next' : ((backed = true), 'back'))),
      step('c', () => 'next'),
    ]);
    assert.equal(ok, true);
    assert.deepEqual(log, ['a 1/3', 'b 2/3', 'a 1/3', 'b 2/3', 'c 3/3']);
    assert.equal(await runSteps([step('x2', () => 'next'), step('y2', () => 'cancel')]), false);
    assert.equal(await runSteps([]), true);
  });
  it('says what the status bar says before sign-in', () => {
    assert.equal(signedOutStatus().text, '$(cloud) Sandscale: Sign in');
  });
});
