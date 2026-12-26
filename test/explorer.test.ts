// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The Test Explorer against sandboxes that really run (test/real-boxes.ts), with the runners of this
// computer: what is found, picked, marked and, whatever happens to a parallel run, that every copy
// of the sandbox is stopped. Last, the local test: without Sandscale, tests are found as always and a
// run says so in one line.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import type { App } from '../src/app';
import { makeClient } from '../src/client';
import { deviceSignIn } from '../src/oauth';
import { Session } from '../src/session';
import { Runner } from '../src/run/runner';
import { TestExplorer } from '../src/tests/explorer';
import { ResourcesProvider } from '../src/tree';
import type { TestItem, TestItems, TestMessage, TestRun } from './fake-vscode';
import { MockSandscale } from './mock-api';
import { RealBoxes } from './real-boxes';
import * as projects from './tests-projects';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = vscode as any;
const settings: Record<string, unknown> = {};
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
const has = (cmd: string, ...args: string[]) => spawnSync(cmd, args).status === 0;
const HAS_GO = has('go', 'version');
const HAS_PYTEST = has('python3', '-m', 'pytest', '--version');

let mock: MockSandscale;
let boxes: RealBoxes;
let explorer: TestExplorer;
let folder: vscode.WorkspaceFolder;
let app: App;
let runner: Runner;
let logged: string[];
let docs: { uri: vscode.Uri; getText: () => string }[];
let events: Record<string, vscode.EventEmitter<any>>;

const TEST_FILE = /(_test\.go|_test\.py|\.(test|spec)\.[cm]?[jt]sx?)$|(^|\/)test_[^/]*\.py$/;
const put = (rel: string, text: string) => {
  const f = path.join(folder.uri.fsPath, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const mem = () => {
  const m = new Map<string, unknown>();
  return { map: m, get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, structuredClone(v))) };
};
const until = async (what: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) assert.fail('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function setup(files: projects.Project, o: { signIn?: boolean; offline?: boolean } = {}): Promise<void> {
  mock = new MockSandscale({ devicePolls: 0 });
  const origin = await mock.start();
  mock.sandboxes.length = 0;
  boxes = new RealBoxes(mock);
  boxes.home = os.homedir();
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, { apiUrl: origin, signInUrl: origin, consoleUrl: 'https://cloud.sandscale.dev' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-'));
  folder = { uri: vscode.Uri.file(root), name: 'demo', index: 0 };
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  docs = [];
  logged = [];
  fake.shown.length = 0;
  events = Object.fromEntries(['change', 'open', 'folders', 'config', 'create', 'delete', 'touch'].map((k) => [k, new vscode.EventEmitter()]));
  Object.assign(fake.workspace, {
    workspaceFolders: [folder],
    isTrusted: true,
    textDocuments: docs,
    getConfiguration: () => ({ get: (k: string, d: unknown) => settings[k] ?? d }),
    getWorkspaceFolder: () => folder,
    findFiles: async () => (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => TEST_FILE.test(f)).sort().map((f) => vscode.Uri.file(path.join(root, f))),
    createFileSystemWatcher: () => ({ onDidCreate: events.create?.event, onDidDelete: events.delete?.event, onDidChange: events.touch?.event, dispose() {} }),
    onDidChangeTextDocument: events.change?.event,
    onDidOpenTextDocument: events.open?.event,
    onDidChangeWorkspaceFolders: events.folders?.event,
    onDidChangeConfiguration: events.config?.event,
  });
  fake.window.createTerminal = () => ({ show() {} });
  fake.window.setStatusBarMessage = () => undefined;
  fake.commands.executeCommand = async () => undefined;
  const secrets = new Map<string, string>();
  const store = mem();
  const session = new Session({ get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) } as any, { get: store.get, update: store.update } as any, () => String(settings.signInUrl));
  if (o.signIn !== false) await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
  let cached: ReturnType<typeof makeClient> | undefined;
  const client = () => (cached ??= session.user ? makeClient(session, { apiUrl: String(settings.apiUrl) }, '0.0.0') : undefined);
  app = {
    context: { workspaceState: mem() },
    session,
    client,
    requireClient: () => client() ?? assert.fail('signed out'),
    log: (l: string) => logged.push(l),
    tree: new ResourcesProvider(client),
    refreshStatus: async () => undefined,
  } as unknown as App;
  runner = new Runner(app);
  runner.followOptions = { delays: [0.01, 0.01, 0.01] };
  if (o.offline) await mock.close();
  explorer = new TestExplorer(app, runner, (fn) => fn);
  explorer.boxes.pauses = [5, 5];
  explorer.boxes.poll = 5;
  await explorer.discover();
}

async function teardown(): Promise<void> {
  await explorer.close();
  explorer.dispose();
  boxes.close();
  await mock.close().catch(() => undefined);
}

const root = () => (explorer.ctrl as any).items as TestItems;
const kids = (i: TestItem | TestItems) => {
  const out: TestItem[] = [];
  ('children' in i ? i.children : i).forEach((c) => void out.push(c));
  return out;
};
const file = (rel: string) => kids(kids(root())[0] as TestItem).find((f) => f.label === rel) ?? assert.fail(`no ${rel}`);
const load = async (rel: string) => {
  await (explorer.ctrl as any).resolveHandler(file(rel));
  return file(rel);
};
const find = (at: TestItem, ...names: string[]): TestItem => names.reduce((i, n) => kids(i).find((c) => c.label === n) ?? assert.fail(`no ${n} in ${i.label}: ${kids(i).map((c) => c.label).join(', ')}`), at);
const shape = (i: TestItem): unknown => (kids(i).length ? { [i.label]: kids(i).map(shape) } : i.label);

function start(profile: 'one' | 'parallel', include?: TestItem[], exclude?: TestItem[]) {
  const ctrl = explorer.ctrl as any;
  const source = new fake.CancellationTokenSource() as { cancel(): void; token: unknown };
  const p = ctrl.profiles.find((x: any) => x.label === (profile === 'one' ? 'Run in Sandscale' : 'Run in Sandscale (parallel)'));
  const before = ctrl.runs.length as number;
  const done = Promise.resolve(p.run(new fake.TestRunRequest(include, exclude), source.token));
  return { done, cancel: () => source.cancel(), run: () => ctrl.runs[before] as TestRun };
}
async function go(profile: 'one' | 'parallel', include?: TestItem[], exclude?: TestItem[]): Promise<TestRun> {
  const s = start(profile, include, exclude);
  await s.done;
  assert.ok(s.run().ended, 'the run ends');
  return s.run();
}
const mark = (r: TestRun, i: TestItem) => r.marks.get(i.id)?.state;
const message = (r: TestRun, i: TestItem): TestMessage => r.marks.get(i.id)?.messages[0] ?? assert.fail(`no message on ${i.label}`);
const many = (n: number, body = `import { test } from 'node:test';\ntest('fine', () => {});\n`): projects.Project => ({ 'package.json': '{"type":"module"}', ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`t/f${i}.test.js`, body])) });
const SLOW = `import { test } from 'node:test';\ntest('slow', async () => { console.log('begun'); await new Promise((r) => setTimeout(r, 60000)); });\n`;
const noCopies = () => {
  assert.deepEqual(boxes.copies, [], 'no copy is left running');
  assert.deepEqual(explorer.boxes.open, []);
};

describe('the tree', () => {
  beforeEach(() => setup({ ...projects.node }));
  afterEach(teardown);

  it('is folder, file, suite and test, says the runner, and reads a file only when asked', async () => {
    const top = kids(root());
    assert.deepEqual(top.map((t) => [t.label, t.description]), [['demo', 'node --test: node --test']]);
    assert.deepEqual(kids(file('src/math.test.js')), [], 'not read before it is opened');
    assert.deepEqual(shape(await load('src/math.test.js')), {
      'src/math.test.js': [{ math: ['adds', 'fails with a diff', 'is skipped', { 'nested $(touch pwned) "q"': ["it's (odd) [name] | $x"] }] }, 'top level'],
    });
    assert.equal(find(file('src/math.test.js'), 'math', 'adds').range?.start.line, 4);
    assert.equal(mock.requests.filter((r) => r.path.includes('/sandbox/')).length, 0, 'nothing of this asks the server');
  });

  it('follows the text as it is typed and keeps the items that are still there', async () => {
    const f = await load('src/words.test.js');
    const upper = find(f, 'upper');
    const uri = f.uri as unknown as vscode.Uri;
    let text = `// a new line\n${projects.node['src/words.test.js']}test('lower', () => {});\n`;
    docs.push({ uri, getText: () => text });
    events.change?.fire({ document: { uri } });
    await until(() => kids(f).length === 2);
    assert.equal(find(f, 'upper'), upper, 'the same item, so its last result stays');
    assert.equal(upper.range?.start.line, 3);
    text = `import { test } from 'node:test';\ntest('lower', () => {});\n`;
    events.change?.fire({ document: { uri } });
    await until(() => kids(f).length === 1);
    assert.deepEqual(shape(f), { 'src/words.test.js': ['lower'] });
  });

  it('takes new files in and deleted ones out', async () => {
    put('src/new.test.js', '');
    events.create?.fire(undefined);
    await until(() => kids(kids(root())[0] as TestItem).length === 4);
    fs.rmSync(path.join(folder.uri.fsPath, 'src/new.test.js'));
    events.delete?.fire(undefined);
    await until(() => kids(kids(root())[0] as TestItem).length === 3);
  });
});

describe('a run in the folder\'s sandbox', () => {
  afterEach(teardown);

  it('marks each test with its result, time, values and failing line, and shows the output', async () => {
    await setup({ ...projects.node });
    const r = await go('one');
    const f = file('src/math.test.js');
    assert.equal(mark(r, find(f, 'math', 'adds')), 'passed');
    assert.equal(mark(r, find(f, 'math', 'is skipped')), 'skipped');
    const bad = find(f, 'math', 'fails with a diff');
    assert.equal(mark(r, bad), 'failed');
    const m = message(r, bad);
    assert.deepEqual([m.expectedOutput, m.actualOutput], ['3', '2']);
    assert.equal(m.location?.uri.fsPath, path.join(folder.uri.fsPath, 'src/math.test.js'), 'the file here, not the one in the sandbox');
    assert.equal(m.location?.range.line, 6);
    assert.match(plain(r.output), /fails with a diff/);
    assert.deepEqual(shape(file('src/loop.test.js')), { 'src/loop.test.js': [{ 'loop ${...}': ['loop one', 'loop two'] }] }, 'the rows the run named are below the declaration');
    assert.equal(mark(r, find(file('src/loop.test.js'), 'loop ${...}', 'loop two')), 'passed');
    assert.equal(mock.sandboxes.length, 1, 'one box, kept');
    assert.deepEqual(boxes.stopped, []);
  });

  it('runs one test, a suite, a row and not what is excluded', async () => {
    await setup({ ...projects.node });
    const f = await load('src/math.test.js');
    const odd = find(f, 'math', 'nested $(touch pwned) "q"', "it's (odd) [name] | $x");
    let r = await go('one', [odd]);
    assert.deepEqual([...r.marks].map(([id, x]) => [id, x.state]), [[odd.id, 'passed']], 'only that one');
    r = await go('one', [find(f, 'math')], [find(f, 'math', 'fails with a diff')]);
    assert.equal(mark(r, find(f, 'math', 'adds')), 'passed');
    assert.equal(mark(r, find(f, 'math', 'fails with a diff')), undefined);
    await go('one', [file('src/loop.test.js')]);
    const row = find(file('src/loop.test.js'), 'loop ${...}', 'loop two');
    r = await go('one', [row]);
    assert.deepEqual([...r.marks].map(([id, x]) => [id, x.state]), [[row.id, 'passed']]);
    assert.ok(boxes.commands.every((c) => !/pwned/.test(c) || c.includes("'")), 'names are quoted');
    assert.ok(!boxes.files(String(mock.sandboxes[0]?.id)).includes('pwned'));
  });

  it('marks tests errored, not failed, when the file does not load or the runner says nothing', async () => {
    await setup({ 'package.json': '{"type":"module"}', 'a.test.js': `import { test } from 'node:test';\nimport './nothere.js';\ntest('never', () => {});\n`, 'b.test.js': `import { test } from 'node:test';\ntest('fine', () => {});\n` });
    let r = await go('one');
    assert.equal(mark(r, find(file('a.test.js'), 'never')), 'errored');
    assert.equal(mark(r, find(file('b.test.js'), 'fine')), 'passed');
    settings['tests.command'] = 'echo broken; exit 3; {tests}';
    r = await go('one');
    assert.equal(mark(r, find(file('b.test.js'), 'fine')), 'errored');
    assert.match(message(r, find(file('b.test.js'), 'fine')).message, /exit code 3 and left no report/);
  });

  it('go: packages, subtests, a file of a package, and one that does not build', { skip: !HAS_GO }, async () => {
    await setup({ ...projects.go, 'calc/more_test.go': 'package calc\n\nimport "testing"\n\nfunc TestMore(t *testing.T) {}\n' });
    let r = await go('one');
    const f = file('calc/calc_test.go');
    assert.equal(mark(r, find(f, 'TestAdd')), 'passed');
    assert.equal(message(r, find(f, 'TestFails')).location?.range.line, 16);
    assert.equal(mark(r, find(f, 'TestTable', 'one_more')), 'passed');
    assert.equal(mark(r, find(f, 'TestTable', 'a', 'b_(c)')), 'failed');
    assert.equal(mark(r, find(file('calc/more_test.go'), 'TestMore')), 'passed');
    assert.equal(mark(r, find(file('text/text_test.go'), 'TestUpper')), 'errored');
    assert.equal(message(r, file('text/text_test.go')).location?.range.line, 4);
    assert.ok(!plain(r.output).includes('{"Time"'), 'the output is go\'s, not its JSON');
    r = await go('one', [f]);
    assert.equal(mark(r, find(file('calc/more_test.go'), 'TestMore')), undefined, 'the other file of the package was not asked for');
    r = await go('one', [find(f, 'TestTable', 'one_more')]);
    assert.equal(mark(r, find(f, 'TestTable', 'one_more')), 'passed');
    assert.equal(mark(r, find(f, 'TestTable', 'zero')), undefined);
  });

  it('go: a panic marks the tests after it errored', { skip: !HAS_GO }, async () => {
    await setup({ 'go.mod': 'module x\n\ngo 1.21\n', 'a_test.go': 'package x\n\nimport "testing"\n\nfunc TestA(t *testing.T) {}\nfunc TestB(t *testing.T) { panic("boom") }\nfunc TestC(t *testing.T) {}\n' });
    const r = await go('one');
    const f = file('a_test.go');
    assert.equal(mark(r, find(f, 'TestA')), 'passed');
    assert.equal(mark(r, find(f, 'TestB')), 'failed');
    assert.equal(message(r, find(f, 'TestB')).location?.range.line, 5);
    assert.equal(mark(r, find(f, 'TestC')), 'errored');
  });

  it('pytest: classes, parameters by name, and a module that does not import', { skip: !HAS_PYTEST }, async () => {
    await setup({ ...projects.pytest });
    let r = await go('one');
    const f = file('tests/test_calc.py');
    assert.equal(message(r, find(f, 'test_fails')).location?.range.line, 11);
    const row = find(f, 'test_pair', "test_pair[x'y $(id)]");
    assert.equal(mark(r, row), 'failed');
    assert.equal(mark(r, find(f, 'TestGroup', 'TestInner', 'test_deep')), 'failed');
    assert.equal(mark(r, find(file('tests/test_broken.py'), 'test_never')), 'errored');
    r = await go('one', [row]);
    assert.deepEqual([...r.marks].map(([id, x]) => [id, x.state]), [[row.id, 'failed']]);
  });

  it('lists the real tests with the project\'s own runner', { skip: !HAS_PYTEST }, async () => {
    await setup({ 'tests/test_calc.py': projects.pytest['tests/test_calc.py'] as string });
    await explorer.listByHand();
    const f = file('tests/test_calc.py');
    assert.deepEqual(kids(find(f, 'test_pair')).map((c) => c.label), ['test_pair[one two]', "test_pair[x'y $(id)]"]);
    assert.ok(boxes.commands.every((c) => c.includes('--collect-only')));
    await (explorer.ctrl as any).refreshHandler();
    assert.equal(kids(find(f, 'test_pair')).length, 2, 'they stay when the source is read again');
  });

  it('stops: the command ends, the tests are left unmarked as failed, the run ends', async () => {
    await setup(many(1, SLOW));
    const s = start('one');
    await until(() => plain(s.run()?.output ?? '').includes('begun') || [...boxes.runs.values()].some((r) => r.chunks.length > 0));
    s.cancel();
    await s.done;
    assert.ok(s.run().ended);
    await until(() => [...boxes.runs.values()].every((r) => r.exit !== undefined));
    assert.ok(![...s.run().marks.values()].some((m) => m.state === 'failed'));
  });
});

describe('a parallel run', () => {
  afterEach(teardown);

  it('spreads the files over the sandbox and copies of it, streams each, marks all, stops the copies', async () => {
    await setup({ ...many(6), 't/bad.test.js': `import assert from 'node:assert';\nimport { test } from 'node:test';\ntest('bad', () => {\n  assert.equal(1, 2);\n});\n` });
    settings['tests.shards'] = 3;
    const r = await go('parallel');
    assert.equal(boxes.forks.length, 1);
    assert.equal(boxes.forks[0]?.requested, 2, 'the sandbox itself is the first');
    assert.equal(boxes.stopped.length, 2);
    noCopies();
    const out = plain(r.output);
    for (const n of [1, 2, 3]) assert.match(out, new RegExp(`^shard ${n}: .*fine`, 'm'));
    assert.match(out, /3 boxes, 1\.1 minutes of box time/, 'from the times of the server');
    for (let i = 0; i < 6; i++) assert.equal(mark(r, find(file(`t/f${i}.test.js`), 'fine')), 'passed');
    assert.equal(message(r, find(file('t/bad.test.js'), 'bad')).location?.range.line, 3);
    const times = [...((app.context.workspaceState as any).map as Map<string, unknown>)].find(([k]) => k.startsWith('sandscale.tests.times:'))?.[1] as Record<string, number>;
    assert.equal(Object.keys(times).length, 7, 'the times are kept for the next deal');
    const again = await go('one', [find(file('t/bad.test.js'), 'bad')]);
    assert.equal(mark(again, find(file('t/bad.test.js'), 'bad')), 'failed', 'run again, as Rerun Failed Tests does');
  });

  it('uses one box for few files, and no more boxes than the organization has room for', async () => {
    await setup(many(4));
    let r = await go('parallel');
    assert.equal(boxes.forks.length, 0);
    assert.match(plain(r.output), /One box is enough/);
    settings['tests.shards'] = 4;
    const real = mock.hook;
    mock.hook = async (req, res, body) => {
      if (!req.url?.startsWith('/api/v1/sandbox/capabilities') && !req.url?.includes('launch-options')) return (real as any)(req, res, body);
      return false;
    };
    const caps = await app.requireClient().capabilities();
    const free = (caps.limits.maxConcurrentBoxes ?? 0) - (caps.limits.runningBoxes ?? 0);
    r = await go('parallel');
    const used = 1 + (boxes.forks[0]?.requested ?? 0);
    assert.equal(used, Math.min(4, free + 1));
    if (used < 4) assert.match(plain(r.output), /has room for/);
    noCopies();
  });

  it('goes on with the copies that started', async () => {
    await setup(many(6));
    settings['tests.shards'] = 4;
    boxes.forkRoom = 1;
    const r = await go('parallel');
    assert.match(plain(r.output), /uses 2 boxes instead of 4/);
    for (let i = 0; i < 6; i++) assert.equal(mark(r, find(file(`t/f${i}.test.js`), 'fine')), 'passed');
    noCopies();
  });

  it('takes separate boxes from a snapshot when the host has no room, and deletes the snapshot', async () => {
    await setup(many(6));
    settings['tests.shards'] = 4;
    boxes.refuseFork = { status: 503, code: 'provisioner_unavailable', message: 'no memory' };
    boxes.batchRoom = 2;
    // What does not start is not waited for long here.
    const now = Date.now;
    let skew = 0;
    const s = start('parallel');
    try {
      await until(() => boxes.batches.size > 0);
      Date.now = () => now() + (skew += 5000);
      await s.done;
    } finally {
      Date.now = now;
    }
    assert.match(plain(s.run().output), /no room for copies now/);
    assert.equal(boxes.dequeued.length, 1, 'the start that waits is taken back');
    assert.equal(boxes.snapshotsDeleted.length, 1);
    assert.equal(boxes.stopped.length, 2);
    for (let i = 0; i < 6; i++) assert.equal(mark(s.run(), find(file(`t/f${i}.test.js`), 'fine')), 'passed');
    noCopies();
  });

  it('a refused fork: one plain line, and everything runs in the one box', async () => {
    await setup(many(3));
    settings['tests.shards'] = 3;
    boxes.refuseFork = { status: 402, code: 'spend_cap_reached', message: 'The spend cap is reached.' };
    const r = await go('parallel');
    assert.equal(plain(r.output).split('\n').filter((l) => /spend cap/i.test(l)).length, 1);
    assert.equal(mark(r, find(file('t/f2.test.js'), 'fine')), 'passed');
    assert.equal(boxes.forks.length, 0);
  });

  it('a copy that ends early: its tests are errored with the reason, the others keep their results', async () => {
    await setup({ ...many(2), 't/slow.test.js': SLOW });
    settings['tests.shards'] = 3;
    const s = start('parallel');
    await until(() => [...boxes.runs.values()].some((r) => r.chunks.some((c) => c.data.includes('begun')) || (r.command[2] ?? '').includes('slow.test.js')));
    const slow = [...boxes.runs.values()].find((r) => (r.command[2] ?? '').includes('slow.test.js'));
    await until(() => boxes.copies.length <= 1 || boxes.stopped.length >= 1);
    process.kill(-(slow?.child.pid as number), 'SIGKILL');
    await s.done;
    const m = s.run().marks.get(find(file('t/slow.test.js'), 'slow').id);
    assert.equal(m?.state, 'errored');
    assert.match(String(m?.messages[0]?.message), /exit code|ended|without a result/);
    assert.equal(mark(s.run(), find(file('t/f0.test.js'), 'fine')), 'passed');
    noCopies();
  });

  it('stopped: every command ends, every copy is stopped, the run ends', async () => {
    await setup(many(3, SLOW));
    settings['tests.shards'] = 3;
    const s = start('parallel');
    await until(() => [...boxes.runs.values()].filter((r) => (r.command[2] ?? '').includes('.test.js')).length === 3);
    s.cancel();
    await s.done;
    assert.equal(boxes.stopped.length, 2);
    await until(() => [...boxes.runs.values()].every((r) => r.exit !== undefined));
    assert.ok(![...s.run().marks.values()].some((m) => m.state === 'failed' || m.state === 'errored'));
    noCopies();
  });

  it('stopped while the copies are being made: they are stopped as soon as they are there', async () => {
    await setup(many(3, SLOW));
    settings['tests.shards'] = 3;
    let go1: () => void = () => undefined;
    boxes.forkHold = new Promise((r) => (go1 = r));
    const s = start('parallel');
    await until(() => plain(s.run()?.output ?? '').includes('Copying the sandbox'));
    s.cancel();
    go1();
    await s.done;
    assert.equal(boxes.stopped.length, 2);
    assert.equal(boxes.commands.length, 0, 'no test was started');
    noCopies();
  });

  it('the window closes: the same', async () => {
    await setup(many(3, SLOW));
    settings['tests.shards'] = 3;
    const s = start('parallel');
    await until(() => [...boxes.runs.values()].filter((r) => (r.command[2] ?? '').includes('.test.js')).length === 3);
    await explorer.close();
    assert.equal(boxes.stopped.length, 2);
    noCopies();
    await s.done;
  });

  it('the answer to the fork is lost: its copies are found and stopped', async () => {
    await setup(many(3));
    settings['tests.shards'] = 3;
    boxes.loseFork = 1;
    const r = await go('parallel');
    const made = boxes.forks.flatMap((f) => f.children.map((c) => c.id));
    assert.deepEqual([...boxes.stopped].sort(), [...made].sort());
    assert.equal(mark(r, find(file('t/f1.test.js'), 'fine')), 'passed');
    noCopies();
  });

  it('a stop that fails is tried again; copies live ten minutes at most without this window', async () => {
    await setup(many(3));
    settings['tests.shards'] = 3;
    boxes.stopFailures = 2;
    await go('parallel');
    noCopies();
    const copies = mock.sandboxes.filter((b) => (b as any).copy);
    assert.equal(copies.length, 2);
    assert.ok(copies.every((b) => (b as any).ttl_seconds === 600));
  });

  it('pytest over three boxes, a failure with its line', { skip: !HAS_PYTEST }, async () => {
    const t = 'def test_ok():\n    assert True\n';
    await setup({ 'tests/test_a.py': t, 'tests/test_b.py': t, 'tests/test_c.py': 'def test_no():\n    x = 1\n    assert x == 2\n' });
    settings['tests.shards'] = 3;
    const r = await go('parallel');
    const m = message(r, find(file('tests/test_c.py'), 'test_no'));
    assert.deepEqual([m.location?.range.line, m.expectedOutput, m.actualOutput], [2, '2', '1']);
    assert.equal(boxes.forks[0]?.requested, 2);
    noCopies();
  });

  it('go over three boxes, a package each', { skip: !HAS_GO }, async () => {
    const t = (n: string, body = '') => `package ${n}\n\nimport "testing"\n\nfunc TestIt(t *testing.T) {${body}}\n`;
    await setup({ 'go.mod': 'module x\n\ngo 1.21\n', 'a/a_test.go': t('a'), 'b/b_test.go': t('b'), 'c/c_test.go': t('c', '\n\tt.Fatal("no")\n') });
    settings['tests.shards'] = 3;
    const r = await go('parallel');
    assert.equal(mark(r, find(file('a/a_test.go'), 'TestIt')), 'passed');
    assert.equal(message(r, find(file('c/c_test.go'), 'TestIt')).location?.range.line, 5);
    noCopies();
  });
});

describe('without Sandscale', () => {
  afterEach(teardown);

  for (const how of ['refused', 'no network'] as const)
    it(`${how}: tests are found, a run is one plain line, nothing pops up`, async () => {
      await setup({ ...projects.node });
      if (how === 'refused') mock.hook = async (_q, res) => (res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"unavailable","message":"down"}}'), true);
      else await mock.close();
      await explorer.discover(true);
      assert.equal(kids(await load('src/math.test.js')).length, 2);
      for (const p of ['one', 'parallel'] as const) {
        const r = await go(p);
        const lines = plain(r.output).split(/\r?\n/).filter((l) => l && !/^Starting a/.test(l));
        assert.equal(lines.length, 1, lines.join('\n'));
        assert.match(lines[0] as string, /^Sandscale/);
        assert.equal(mark(r, find(file('src/math.test.js'), 'top level')), 'errored', 'not failed: the test was not run');
      }
      await explorer.listByHand();
      assert.deepEqual(fake.shown, []);
      assert.ok(logged.every((l) => !/Bearer|token=/i.test(l)));
    });

  it('starts without an account and without a network', async () => {
    await setup({ ...projects.node }, { signIn: false, offline: true });
    assert.equal(kids(await load('src/words.test.js')).length, 1);
    const r = await go('one', [file('src/words.test.js')]);
    assert.equal(plain(r.output).split(/\r?\n/).filter(Boolean).length, 1, r.output);
    assert.deepEqual(fake.shown, []);
  });

  it('runs nothing in a folder that is not trusted', async () => {
    await setup({ ...projects.node });
    fake.workspace.isTrusted = false;
    const r = await go('parallel');
    assert.match(r.output, /untrusted folder/);
    assert.equal(mock.sandboxes.length, 0);
  });
});
