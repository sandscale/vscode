// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Run in Sandscale as a person meets it, against sandboxes that really run (test/real-boxes.ts):
// what arrives, what a second run sends, what a stop stops, tasks, the Run view and, last, the
// local test: with Sandscale out of reach everything here goes on and one plain line says so.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import type { App } from '../src/app';
import { makeClient } from '../src/client';
import { deviceSignIn } from '../src/oauth';
import { Session } from '../src/session';
import { RunAdapter } from '../src/run/debug';
import { listFolder } from '../src/project';
import { chooseTokenFiles } from '../src/repo';
import { failureLine, Runner, type RunSpec } from '../src/run/runner';
import { boxStatus } from '../src/run/status';
import { detect, findTask, provideTasks, resolveTask, specOf } from '../src/run/tasks';
import { OutputTerminal } from '../src/terminal';
import { ResourcesProvider } from '../src/tree';
import { MockSandscale } from './mock-api';
import { RealBoxes } from './real-boxes';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = vscode as any;
const settings: Record<string, unknown> = {};
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

class Term extends OutputTerminal {
  text = '';
  closed: (number | void)[] = [];
  constructor(task = false) {
    super(task);
    this.onDidWrite((t) => (this.text += t));
    this.onDidClose((c) => this.closed.push(c));
    this.open();
  }
  get lines(): string[] {
    return plain(this.text).split(/\r?\n/).filter(Boolean);
  }
}

const mem = () => {
  const m = new Map<string, unknown>();
  return { map: m, get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, structuredClone(v))) };
};

let mock: MockSandscale;
let boxes: RealBoxes;
let session: Session;
let app: App;
let runner: Runner;
let folder: vscode.WorkspaceFolder;
let commands: string[];
let logged: string[];
let onSignIn: () => Promise<void>;
/** What the quick pick is told to pick, in order (a label part); `asked` keeps what it showed. */
let answers: (string | undefined)[] = [];
let asked: { title: string; placeholder: string; items: string[] }[] = [];

const put = (rel: string, text: string) => {
  const f = path.join(folder.uri.fsPath, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const rm = (rel: string) => fs.rmSync(path.join(folder.uri.fsPath, rel));

async function setup(signIn = true): Promise<void> {
  mock = new MockSandscale({ devicePolls: 0 });
  const origin = await mock.start();
  boxes = new RealBoxes(mock);
  Object.keys(settings).forEach((k) => delete settings[k]);
  Object.assign(settings, { apiUrl: origin, signInUrl: origin, consoleUrl: 'https://cloud.sandscale.dev' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-'));
  folder = { uri: vscode.Uri.file(root), name: 'demo', index: 0 };
  fake.workspace.workspaceFolders = [folder];
  fake.workspace.isTrusted = true;
  fake.workspace.getConfiguration = () => ({ get: (k: string, d: unknown) => settings[k] ?? d });
  fake.workspace.getWorkspaceFolder = () => folder;
  commands = [];
  logged = [];
  answers = [];
  asked = [];
  fake.window.createQuickPick = () => {
    let accept: () => void;
    let hide: () => void;
    return {
      items: [], activeItems: [], selectedItems: [],
      onDidTriggerButton: () => undefined,
      onDidAccept: (h: () => void) => (accept = h),
      onDidHide: (h: () => void) => (hide = h),
      dispose: () => undefined,
      show() {
        asked.push({ title: this.title, placeholder: this.placeholder, items: this.items.map((i: any) => i.label) });
        const a = answers.shift();
        const pick = a === undefined ? undefined : this.items.find((i: any) => i.label.includes(a));
        if (a !== undefined && !pick) assert.fail(`no "${a}" among ${this.items.map((i: any) => i.label).join(' | ')}`);
        this.selectedItems = pick ? [pick] : [];
        setTimeout(() => (pick ? accept() : hide()));
      },
    } as any;
  };
  fake.shown.length = 0;
  const secrets = new Map<string, string>();
  const store = mem();
  session = new Session({ get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) } as any, { get: store.get, update: store.update } as any, () => String(settings.signInUrl));
  const adopt = async () => void (await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined })));
  onSignIn = adopt;
  fake.commands.executeCommand = async (id: string) => {
    commands.push(id);
    if (id === 'sandscale.signIn') await onSignIn();
  };
  if (signIn) await adopt();
  const client = () => (session.user ? makeClient(session, { apiUrl: String(settings.apiUrl) }, '0.0.0') : undefined);
  let cached: ReturnType<typeof client>;
  app = {
    context: { workspaceState: mem() },
    session,
    client: () => (cached ??= client()),
    requireClient: () => (cached ??= client()) ?? assert.fail('signed out'),
    log: (l: string) => logged.push(l),
    tree: new ResourcesProvider(() => cached),
    refreshStatus: async () => undefined,
  } as unknown as App;
  runner = new Runner(app);
  runner.followOptions = { delays: [0.01, 0.01, 0.01] };
}

async function teardown(): Promise<void> {
  boxes.close();
  await mock.close();
}

const run = async (command: string, more: Partial<RunSpec> = {}, term = new Term()) => ({ code: await runner.runTo({ folder, command, title: 't', ...more }, term), term });
const until = async (what: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) assert.fail('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const box = () => runner.linked(folder)?.id ?? assert.fail('no box');

describe('a run', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  it('sends the folder once without secrets or dependencies, runs, and shows box, output, code and time', async () => {
    put('app.py', 'print("hi")\n');
    put('.env', 'TOKEN=1\n');
    put('keys/server.pem', 'k\n');
    put('node_modules/dep/index.js', 'x\n');
    put('.gitignore', 'node_modules/\n!.env\n');
    for (let i = 0; i < 60; i++) put(`src/f${i}.txt`, `file ${i}\n`);
    const { code, term } = await run('ls src | wc -l; echo oops >&2; exit 3');
    assert.equal(code, 3);
    assert.deepEqual(boxes.files(box()).filter((f) => !f.startsWith('src/')), ['.gitignore', 'app.py']);
    assert.equal(boxes.files(box()).length, 62);
    assert.equal(term.lines[0], '$ ls src | wc -l; echo oops >&2; exit 3');
    assert.match(plain(term.text), /In .* \(2 vCPU, 2 GB, us1\)/);
    assert.match(plain(term.text), /60\r?\n/);
    assert.match(plain(term.text), /Not uploaded \(key or environment files\): .*\.env/);
    assert.match(plain(term.text), /\[exit code 3\] in \d+\.\d s/);
    assert.ok(!mock.requests.some((r) => r.body.includes('TOKEN=1')));
  });

  it('sends only the difference the second time: change, new file, delete, rename, an old time', async () => {
    for (let i = 0; i < 80; i++) put(`src/f${i}.txt`, `file ${i} ${'x'.repeat(30_000)}\n`);
    put('a.txt', 'one');
    put('gone.txt', 'bye');
    put('odd\nname', 'stays');
    put('old name.txt', 'moved');
    put('dir/inner.txt', 'in');
    await run('true');
    assert.deepEqual([...new Set(boxes.archives.map((a) => a.via))].sort(), boxes.archives.length > 1 ? ['link', 'plain'] : ['link']);
    boxes.archives = [];
    await run('true');
    assert.deepEqual(boxes.archives, [], 'nothing changed, nothing sent');
    put('a.txt', 'two');
    fs.utimesSync(path.join(folder.uri.fsPath, 'a.txt'), new Date(0), new Date(0));
    put('new.txt', 'n');
    rm('gone.txt');
    fs.renameSync(path.join(folder.uri.fsPath, 'old name.txt'), path.join(folder.uri.fsPath, "new 'name'.txt"));
    fs.rmSync(path.join(folder.uri.fsPath, 'dir'), { recursive: true });
    put('dir', 'a file now');
    const { term } = await run('cat a.txt');
    assert.deepEqual((boxes.archives as RealBoxes['archives']).flatMap((a) => a.entries).map((e) => e.replace(/^\.\//, '')).sort(), ['a.txt', 'dir', "new 'name'.txt", 'new.txt']);
    assert.deepEqual(boxes.files(box()).filter((f) => !f.startsWith('src/')), ['a.txt', 'dir', "new 'name'.txt", 'new.txt']);
    assert.match(plain(term.text), /two/);
    assert.match(plain(term.text), /Deleted 3 files in the sandbox that are gone here/);
    assert.equal(boxes.created.length, 1, 'one sandbox for the folder');
  });

  it('keeps a .yarnrc.yml with a token here until the person sends it, and asks again when it changes', async () => {
    put('app.py', 'print(1)\n');
    put('.yarnrc.yml', 'nodeLinker: node-modules\nnpmRegistries:\n  "https://r.example":\n    npmAuthToken: abc123\n');
    const first = await run('true');
    assert.equal(first.code, 0);
    assert.deepEqual(boxes.files(box()), ['app.py']);
    assert.match(plain(first.term.text), /Not uploaded \(holds a token\): \.yarnrc\.yml\. "Sandscale: Choose What To Do With \.yarnrc\.yml"/);
    // Sent after the person said so.
    answers = ['Send .yarnrc.yml'];
    const s = await listFolder(folder.uri.fsPath, undefined, { sendTokenFiles: () => false });
    assert.equal(await chooseTokenFiles(app.context.workspaceState, folder, s.withToken), 'it is sent from now on, until it changes');
    assert.match(asked[0]?.items.join('|') ?? '', /Send \.yarnrc\.yml \(contains a token\)\|Use Vault instead/);
    await run('true');
    assert.deepEqual(boxes.files(box()), ['.yarnrc.yml', 'app.py']);
    // A changed file is a new question: it goes away again.
    put('.yarnrc.yml', 'npmAuthToken: another\n');
    await run('true');
    assert.deepEqual(boxes.files(box()), ['app.py']);
  });

  it('sends a .yarnrc.yml that only names the token by a variable', async () => {
    put('.yarnrc.yml', 'npmAuthToken: "${NPM_TOKEN}"\nnodeLinker: node-modules\n');
    await run('true');
    assert.deepEqual(boxes.files(box()), ['.yarnrc.yml']);
  });

  it('leaves what a command made in the sandbox alone', async () => {
    put('a.txt', 'one');
    await run('mkdir -p node_modules && echo dep > node_modules/x && echo out > built.txt');
    put('a.txt', 'three');
    await run('true');
    assert.deepEqual(boxes.files(box()), ['a.txt', 'built.txt', 'node_modules/x']);
  });

  it('sends everything the plain way when upload links are refused', async () => {
    for (let i = 0; i < 80; i++) put(`f${i}.txt`, `file ${i} ${'x'.repeat(30_000)}\n`);
    boxes.refuseLinks = { status: 403, code: 'person_required' };
    const { code, term } = await run('ls | wc -l');
    assert.equal(code, 0);
    assert.equal(boxes.files(box()).length, 80);
    assert.ok(boxes.archives.every((a) => a.via === 'plain'));
    assert.match(plain(term.text), /The fast upload is not available here/);
  });

  it('goes to a new sandbox with everything when the last one ended', async () => {
    put('a.txt', 'one');
    await run('true');
    const first = box();
    boxes.end(first);
    const { code } = await run('cat a.txt');
    assert.equal(code, 0);
    assert.notEqual(box(), first);
    assert.deepEqual(boxes.files(box()), ['a.txt']);
  });

  it('never writes an upload link anywhere', async () => {
    for (let i = 0; i < 80; i++) put(`f${i}.txt`, 'x'.repeat(30_000));
    const { term } = await run('true');
    assert.ok(mock.requests.some((r) => r.path.includes('/upload-links/')));
    assert.ok(![term.text, ...logged].join('\n').includes('upload-links'));
  });

  it('starts one sandbox for two runs started together', async () => {
    put('a.txt', 'one');
    const [a, b] = await Promise.all([run('sleep 0.2; echo a'), run('echo b')]);
    assert.deepEqual([a.code, b.code], [0, 0]);
    assert.equal(boxes.created.length, 1);
  });

  it('stops the command and what it started, with one line and code 130', async () => {
    const term = new Term();
    const mark = `mark${process.pid}${Date.now()}`;
    const going = run(`echo go; sh -c 'sleep 60; echo ${mark}' & sleep 60`, {}, term);
    await until(() => plain(term.text).includes('go\r\n') || /\ngo/.test(plain(term.text)));
    assert.equal(runner.active.length, 1);
    term.handleInput('\x03');
    assert.equal((await going).code, 130);
    assert.match(plain(term.text), /\[stopped, exit code 130\]/);
    assert.equal(runner.active.length, 0);
    await until(() => [...boxes.runs.values()].every((r) => r.exit !== undefined));
    const ps = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    assert.ok(!ps.includes(mark), 'nothing it started is left');
  });

  it('stops when the terminal is closed, also while it is still sending', async () => {
    const term = new Term();
    const going = run('echo ran', {}, term);
    term.close();
    assert.equal((await going).code, 130);
    assert.deepEqual(boxes.commands, []);
  });

  it('runs again in the same terminal on r, and closes on another key', async () => {
    put('a.txt', 'one');
    const term = new Term();
    const spec = { folder, command: 'cat a.txt', title: 't' };
    term.onRerun = () => void runner.runTo(spec, term);
    await runner.runTo(spec, term);
    put('a.txt', 'second');
    term.handleInput('r');
    await until(() => plain(term.text).split('[exit code 0]').length === 3);
    assert.match(plain(term.text), /second/);
    assert.deepEqual(term.closed, []);
    term.handleInput('x');
    assert.equal(term.closed.length, 1);
  });

  it('takes up the output where a dropped connection left it: every line once', async () => {
    boxes.cut = { after: 2, times: 6 };
    const { code, term } = await run('for i in 1 2 3 4 5; do echo "line $i"; sleep 0.05; done; exit 4');
    assert.equal(code, 4);
    assert.deepEqual(term.lines.filter((l) => l.startsWith('line')), ['line 1', 'line 2', 'line 3', 'line 4', 'line 5']);
  });

  it('says the command still runs when its output cannot be followed any more', async () => {
    boxes.logFailures = { status: 502, times: 1000 };
    const { code, term } = await run('sleep 5');
    assert.equal(code, 1);
    assert.match(plain(term.text), /output was interrupted; the command is still running/);
  });

  it('keeps the sandbox for the run and lets it end the idle time after', async () => {
    settings.idleMinutes = 20;
    await run('true');
    assert.equal((boxes.created[0] as { ttl_seconds: number }).ttl_seconds, 1200);
    await until(() => boxes.timeouts.length === 2);
    assert.deepEqual(boxes.timeouts.map((t) => t.seconds), [3600 + 1200, 1200]);
  });

  it('asks for what is left when the plan allows no longer, and says when it ends', async () => {
    boxes.maxTimeout = 600;
    const { code, term } = await run('true');
    assert.equal(code, 0);
    assert.equal(boxes.timeouts[0]?.seconds, 600);
    assert.match(plain(term.text), /This sandbox ends in 10 min/);
  });

  it('leaves the lifetime a person chose', async () => {
    const id = (await runner.newFromFolder(folder, { template: 'builtin:base', timeoutSeconds: 7200 }, { line: () => undefined })).id;
    await run('true');
    assert.equal(box(), id);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(boxes.timeouts, []);
  });

  it('signs in first when signed out, then runs; a sign-in that is given up runs nothing', async () => {
    await teardown();
    await setup(false);
    put('a.txt', 'one');
    onSignIn = async () => undefined;
    const no = await run('cat a.txt');
    assert.equal(no.code, 1);
    assert.match(plain(no.term.text), /you are not signed in, so nothing was run/);
    assert.equal(boxes.created.length, 0);
    onSignIn = async () => void (await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined })));
    const { code, term } = await run('cat a.txt');
    assert.equal(code, 0);
    assert.match(plain(term.text), /one/);
    assert.deepEqual(commands.filter((c) => c === 'sandscale.signIn').length, 2);
  });

  it('says a refusal in one plain line with where to go', async () => {
    boxes.refuseCreate = { status: 402, code: 'payment_required', message: 'Your plan has no hours left.' };
    const { code, term } = await run('true');
    assert.equal(code, 1);
    const lines = term.lines.filter((l) => l.startsWith('Sandscale:'));
    assert.equal(lines.length, 1);
    assert.match(lines[0] as string, /https:\/\/cloud\.sandscale\.dev\/billing/);
    assert.ok(!/payment_required|\{|402/.test(lines[0] as string));
    assert.equal(failureLine(new TypeError('fetch failed'), '').split('\n').length, 1);
    assert.deepEqual(fake.shown, []);
  });

  it('is off in an untrusted folder', async () => {
    fake.workspace.isTrusted = false;
    put('a.txt', 'one');
    const { code } = await run('true');
    assert.equal(code, 1);
    assert.equal(mock.requests.filter((r) => r.path.includes('/sandbox/')).length, 0);
    assert.deepEqual(await provideTasks(runner), []);
  });

  it('shows the state and the time left, and warns only in the text', () => {
    const now = Date.now();
    const b = { id: 'sbx_1', status: 'running', cpuCount: 2, memoryMb: 2048, region: 'us1', startedAt: new Date(now - 600_000), raw: { expires_at: new Date(now + 28 * 60_000).toISOString() } } as any;
    const s = boxStatus(b, now);
    assert.match(s?.suffix ?? '', /^box running, 28 min left$/);
    assert.match(s?.tooltip ?? '', /about/);
    b.raw.expires_at = new Date(now + 90_000).toISOString();
    assert.match(boxStatus(b, now)?.suffix ?? '', /^\$\(watch\) box ends in 1 min$/);
    b.status = 'terminated';
    assert.equal(boxStatus(b, now), undefined);
  });
});

const asTask = (def: Record<string, unknown>, name: string, execution?: unknown, scope: unknown = folder) => new fake.Task(def, scope, name, 'Workspace', execution) as vscode.Task;

/** Runs a resolved task as the editor does: opens its terminal and waits for the exit code. */
async function runTask(task: vscode.Task): Promise<{ code: number | void; term: Term }> {
  const pty = (await (task.execution as any).callback()) as OutputTerminal;
  const seen = { text: '', codes: [] as (number | void)[] };
  pty.onDidWrite((t) => (seen.text += t));
  pty.onDidClose((c) => seen.codes.push(c));
  pty.open();
  await until(() => seen.codes.length > 0, 10_000);
  return { code: seen.codes[0], term: { text: seen.text } as Term };
}

describe('tasks', () => {
  beforeEach(() => setup());
  afterEach(teardown);

  it('runs its own command with cwd and plain variables, and ends with the exit code', async () => {
    put('web/a.txt', 'one');
    const t = resolveTask(runner, asTask({ type: 'sandscale', command: 'pwd; echo "CI=$CI KEY=$API_KEY"; exit 5', cwd: 'web', env: { CI: '1', API_KEY: 'hunter2' } }, 'x')) as vscode.Task;
    const r = await runTask(t);
    assert.equal(r.code, 5);
    assert.match(plain(r.term.text), /\/web\r?\n/);
    assert.match(plain(r.term.text), /CI=1 KEY=\r?\n/);
    assert.match(plain(r.term.text), /Not sent .*API_KEY/);
    assert.ok(!mock.requests.some((q) => q.body.includes('hunter2')) && !r.term.text.includes('hunter2'));
  });

  it('runs the command of the task it names, which stays as it is', async () => {
    const other = asTask({ type: 'shell' }, 'test', new fake.ShellExecution('echo in ${workspaceFolder}', { env: { MODE: 'ci' }, cwd: '${workspaceFolder}' }));
    const { spec } = await specOf(runner, { type: 'sandscale', task: 'test' }, folder, 'x', async () => [asTask({ type: 'sandscale' }, 'test'), other]);
    assert.equal(spec.command, 'echo in /workspace');
    assert.deepEqual(spec.env, { MODE: 'ci' });
    await assert.rejects(specOf(runner, { type: 'sandscale', task: 'none' }, folder, 'x', async () => [other]), /no task none/);
    await assert.rejects(specOf(runner, { type: 'sandscale', task: 'p' }, folder, 'x', async () => [asTask({ type: 'process' }, 'p', new fake.ProcessExecution('node'))]), /cannot run in Sandscale/);
    assert.equal(findTask([asTask({ type: 'npm', script: 'lint' }, 'lint', new fake.ShellExecution('x'))], 'npm: lint', folder)?.name, 'lint');
    assert.equal(findTask([asTask({ type: 'sandscale' }, 'loop')], 'loop', folder), undefined, 'never itself');
  });

  it('gives a task with Vault secrets a sandbox of its own, by reference only, after the person allowed them', async () => {
    answers = ['Give them'];
    const t = resolveTask(runner, asTask({ type: 'sandscale', command: 'true', vault: { API_KEY: 'secret/app#key' } }, 'v')) as vscode.Task;
    await runTask(t);
    assert.equal(runner.linked(folder), undefined);
    assert.match(JSON.stringify(boxes.created[0]), /secret\/app/);
    await run('true');
    assert.equal(boxes.created.length, 2);
  });

  it('starts nothing for a task whose Vault secrets were not allowed, and asks only once per list', async () => {
    answers = ['Do not give'];
    const first = await runner.runTo({ folder, command: 'true', title: 'v', vault: [{ name: 'API_KEY', path: 'secret/app', field: 'key' }] }, new Term(true));
    assert.equal(first, 1);
    assert.equal(boxes.created.length, 0);
    assert.match(asked[0]?.placeholder ?? '', /API_KEY \(secret\/app#key\)/);
    // The answer holds: no second question, no sandbox.
    const again = new Term(true);
    assert.equal(await runner.runTo({ folder, command: 'true', title: 'v', vault: [{ name: 'API_KEY', path: 'secret/app', field: 'key' }] }, again), 1);
    assert.equal(asked.length, 1);
    assert.match(plain(again.text), /Nothing was started/);
    assert.equal(boxes.created.length, 0);
    // Other secrets are a new question, however the first was answered.
    answers = ['Give them'];
    const other = await runner.runTo({ folder, command: 'true', title: 'v', vault: [{ name: 'API_KEY', path: 'secret/other', field: 'key' }] }, new Term(true));
    assert.equal(other, 0);
    assert.equal(asked.length, 2);
    assert.equal(boxes.created.length, 1);
  });

  it('a closed question is a no: the task does not start', async () => {
    answers = [undefined];
    const code = await runner.runTo({ folder, command: 'true', title: 'v', vault: [{ name: 'K', path: 'secret/a', field: 'f' }] }, new Term(true));
    assert.equal(code, 1);
    assert.equal(boxes.created.length, 0);
  });

  it('offers scripts, targets and tests without a group, reading only', async () => {
    put('package.json', JSON.stringify({ scripts: { test: 'vitest', '$(touch pwned)': 'x' } }));
    put('pnpm-lock.yaml', '');
    put('Makefile', 'build:\n\tgo build\n');
    put('go.mod', 'module x\n');
    put('pytest.ini', '');
    assert.deepEqual((await detect(folder.uri.fsPath)).map((d) => d.command), ['pnpm run test', "pnpm run '$(touch pwned)'", 'make build', 'go test ./...', 'python3 -m pytest']);
    for (const t of await provideTasks(runner)) assert.equal(t.group, undefined);
    assert.equal(mock.requests.filter((r) => r.path.includes('/sandbox/')).length, 0);
  });
});

describe('the Run view', () => {
  beforeEach(() => setup());
  afterEach(teardown);
  const start = (spec: () => Promise<{ spec: RunSpec; refused: string[] }>) => {
    const a = new RunAdapter(runner, spec);
    const got: any[] = [];
    a.onDidSendMessage((m) => got.push(m));
    let seq = 0;
    const ask = (command: string, args = {}) => a.handleMessage({ seq: ++seq, type: 'request', command, arguments: args } as any);
    return { a, got, ask, event: (e: string) => got.find((m) => m.event === e) };
  };

  it('starts, shows the output, says a breakpoint does not stop, and ends with the code', async () => {
    const s = start(async () => ({ spec: { folder, command: 'echo hello; exit 2', title: 'd' }, refused: [] }));
    s.ask('initialize');
    s.ask('setBreakpoints', { breakpoints: [{ line: 3 }] });
    s.ask('launch');
    await until(() => s.event('terminated') !== undefined);
    assert.equal(s.event('exited').body.exitCode, 2);
    assert.ok(s.got.some((m) => m.event === 'output' && m.body.category === 'stdout' && m.body.output.includes('hello')));
    assert.equal(s.got.find((m) => m.command === 'setBreakpoints').body.breakpoints[0].verified, false);
  });

  it('stops the command when the person stops', async () => {
    const s = start(async () => ({ spec: { folder, command: 'echo go; sleep 60', title: 'd' }, refused: [] }));
    s.ask('initialize');
    s.ask('launch');
    await until(() => s.got.some((m) => m.event === 'output' && /go/.test(m.body.output) && m.body.category === 'stdout'));
    s.ask('disconnect');
    await until(() => s.event('terminated') !== undefined);
    assert.equal(s.event('exited').body.exitCode, 130);
    await until(() => [...boxes.runs.values()].every((r) => r.exit !== undefined));
  });
});

describe('the local test: Sandscale out of reach', () => {
  for (const how of ['every request refused', 'no network'] as const) {
    describe(how, () => {
      before(async () => {
        await setup();
        put('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
        put('a.txt', 'one');
        if (how === 'no network') await mock.close();
        else mock.hook = async (_req, res) => (res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"unavailable","message":"down"}}'), true);
      });
      after(async () => {
        boxes.close();
        await mock.close().catch(() => undefined);
      });

      it('a run ends with one plain line and code 1', async () => {
        const { code, term } = await run('true');
        assert.equal(code, 1);
        assert.equal(term.lines.filter((l) => l.startsWith('Sandscale:')).length, 1, plain(term.text));
        assert.ok(!/at .*\.js|ECONN|undefined|\{/.test(plain(term.text)), plain(term.text));
      });
      it('a task fails with code 1 instead of hanging, and local tasks are not touched', async () => {
        const local = asTask({ type: 'shell' }, 'test', new fake.ShellExecution('npm test'));
        const before = JSON.stringify(local);
        const r = await runTask(resolveTask(runner, asTask({ type: 'sandscale', command: 'true' }, 'x')) as vscode.Task);
        assert.equal(r.code, 1);
        assert.deepEqual((await provideTasks(runner)).map((t) => t.name), ['npm run test'], 'listing asks nobody');
        assert.equal(JSON.stringify(local), before);
      });
      it('a launch ends by itself', async () => {
        const a = new RunAdapter(runner, async () => ({ spec: { folder, command: 'true', title: 'd' }, refused: [] }));
        const got: any[] = [];
        a.onDidSendMessage((m) => got.push(m));
        a.handleMessage({ seq: 1, type: 'request', command: 'launch' } as any);
        await until(() => got.some((m) => m.event === 'terminated'), 15_000);
        assert.equal(got.find((m) => m.event === 'exited').body.exitCode, 1);
      });
      it('shows no message', () => assert.deepEqual(fake.shown, []));
    });
  }
});
