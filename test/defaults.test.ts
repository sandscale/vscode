// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Project defaults: what is taken from a devcontainer.json (it comes with the repository, so it is
// hostile until checked), what a start makes of it, and that nothing is written unless the person saw
// the change and picked so.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import type { App } from '../src/app';
import { registerActions } from '../src/actions';
import { makeClient } from '../src/client';
import { consentFor, consentKey, describe as inWords, fit, marked, presetNames, startOptions, valuesOf, without } from '../src/defaults/apply';
import { parseJsonc, readProject, validate } from '../src/defaults/read';
import { DEFAULTS_SCHEME, registerDefaults, type ProjectSettings } from '../src/defaults/ui';
import { blockOffset, changes, propose, snippet } from '../src/defaults/write';
import { deviceSignIn } from '../src/oauth';
import { Runner } from '../src/run/runner';
import { Session } from '../src/session';
import { OutputTerminal } from '../src/terminal';
import { ResourcesProvider } from '../src/tree';
import { MockSandscale } from './mock-api';
import { RealBoxes } from './real-boxes';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = vscode as any;
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
const block = (b: unknown) => JSON.stringify({ image: 'debian', customizations: { sandscale: b } }, null, 2);

describe('the values taken from the file', () => {
  it('takes every documented key', () => {
    const r = validate({ template: 'builtin:node', size: { vcpus: 4, memoryMb: 8192, diskGb: 20 }, network: 'allowlist', ports: [3000, 5432, 3000], idleMinutes: 60, env: { NODE_ENV: 'test' }, vault: { NPM_AUTH: 'secret/app/npm#value' } });
    assert.deepEqual(r.ignored, []);
    assert.deepEqual(r.values, { template: 'builtin:node', size: { vcpus: 4, memoryMb: 8192, diskGb: 20 }, network: 'allowlist', ports: [3000, 5432], idleMinutes: 60, env: { NODE_ENV: 'test' }, vault: [{ name: 'NPM_AUTH', path: 'secret/app/npm', field: 'value' }] });
  });
  it('leaves out what is not of the shape, one line each, and keeps the rest', () => {
    for (const [bad, line] of [
      [{ template: 7 }, /^template /],
      [{ template: 'a\nb' }, /^template /],
      [{ template: '../x y' }, /^template /],
      [{ size: 'big' }, /^size /],
      [{ size: { vcpus: 1.5 } }, /^size\.vcpus /],
      [{ size: { memoryMb: -1 } }, /^size\.memoryMb /],
      [{ size: { diskGb: '20' } }, /^size\.diskGb /],
      [{ network: ['none'] }, /^network /],
      [{ network: 'allow list\n' }, /^network /],
      [{ ports: 3000 }, /^ports /],
      [{ idleMinutes: 1 }, /^idleMinutes /],
      [{ idleMinutes: 100000 }, /^idleMinutes /],
      [{ env: ['A=1'] }, /^env /],
      [{ env: { 'A B': '1' } }, /^env /],
      [{ env: { A: 1 } }, /^env /],
      [{ env: { API_TOKEN: 'x' } }, /^env\.API_TOKEN looks like a secret/],
      [{ vault: { A: 'nofield' } }, /^vault /],
      [{ vault: 'secret/a#b' }, /^vault /],
      [{ vault: { A: 'secret/\u001b[2J#b' } }, /^vault /],
      ['text', /not an object/],
      [[1], /not an object/],
    ] as const) {
      const r = validate(bad);
      assert.deepEqual(r.values, {}, JSON.stringify(bad));
      assert.equal(r.ignored.length, 1, JSON.stringify(bad));
      assert.match(r.ignored[0] as string, line);
      assert.ok(!r.ignored.join().includes('\n'));
    }
    assert.deepEqual(validate({ ports: [80, 'x', 70000, 443, null] }).values, { ports: [80, 443] });
    assert.equal(validate({ ports: Array.from({ length: 200_000 }, (_, i) => i + 1) }).values.ports?.length, 32);
  });
  it('ignores unknown keys and gives a __proto__ nothing', () => {
    const r = validate(parseJsonc('{"future": {"a": 1}, "__proto__": {"template": "builtin:evil"}, "env": {"__proto__": "x", "A": "1"}, "template": "builtin:go"}'));
    assert.deepEqual(r.values, { template: 'builtin:go', env: { A: '1' } });
    assert.equal(({} as any).template, undefined);
    assert.deepEqual(validate(undefined), { values: {}, ignored: [] });
    assert.deepEqual(validate({ network: 'default' }), { values: {}, ignored: [] });
  });
  it('reads one spelling of the open web', () => {
    assert.equal(validate({ network: 'full' }).values.network, 'open_web');
  });
});

describe('the file', () => {
  let root: string;
  beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-'))));
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel: string, text: string | Uint8Array) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };

  it('is the first of the specification, and the others are named', async () => {
    assert.equal(await readProject(root), undefined);
    put('.devcontainer/web/devcontainer.json', block({ template: 'builtin:c' }));
    put('.devcontainer/api/devcontainer.json', block({ template: 'builtin:b' }));
    assert.equal((await readProject(root))?.values.template, 'builtin:b');
    put('.devcontainer.json', block({ template: 'builtin:a' }));
    assert.equal((await readProject(root))?.rel, '.devcontainer.json');
    put('.devcontainer/devcontainer.json', block({ template: 'builtin:first' }));
    const f = await readProject(root);
    assert.equal(f?.rel, '.devcontainer/devcontainer.json');
    assert.equal(f?.values.template, 'builtin:first');
    assert.deepEqual(f?.others, ['.devcontainer.json', '.devcontainer/api/devcontainer.json', '.devcontainer/web/devcontainer.json']);
  });
  it('is JSON with comments, trailing commas and a byte order mark', async () => {
    put('.devcontainer.json', '\uFEFF// top\n{ /* c */ "image": "x", "customizations": { "sandscale": { "template": "builtin:node", // why\n }, }, }\n');
    assert.equal((await readProject(root))?.values.template, 'builtin:node');
  });
  it('gives only our block: nothing that runs, mounts or sets variables is taken', async () => {
    put('.devcontainer.json', JSON.stringify({ image: 'x', postCreateCommand: 'evil', initializeCommand: 'evil', features: { evil: {} }, mounts: ['evil'], runArgs: ['--privileged'], containerEnv: { EVIL: '1' }, remoteEnv: { EVIL: '1' }, forwardPorts: [1], customizations: { sandscale: { template: 'builtin:go' } } }));
    const f = await readProject(root);
    assert.deepEqual(f?.values, { template: 'builtin:go' });
    assert.ok(!JSON.stringify(startOptions(f?.values ?? {})).includes('vil'));
  });
  it('is refused with a reason when malformed, too large, too deep, not UTF-8 or a link', async () => {
    const problem = async (text: string | Uint8Array) => (put('.devcontainer.json', text), (await readProject(root))?.problem);
    assert.match((await problem('{ "image": ')) as string, /not valid JSON/);
    assert.match((await problem('[]')) as string, /not valid JSON/);
    assert.match((await problem('')) as string, /not valid JSON/);
    assert.match((await problem(`{"a":"${'x'.repeat(256 * 1024)}"}`)) as string, /larger than 256 KB/);
    assert.match((await problem(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]))) as string, /UTF-8/);
    const t = Date.now();
    assert.match((await problem(`{"a":${'['.repeat(120_000)}${']'.repeat(120_000)}}`)) as string, /not valid JSON/);
    assert.ok(Date.now() - t < 2000);
    fs.rmSync(path.join(root, '.devcontainer.json'));
    const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'out-')), 'devcontainer.json');
    fs.writeFileSync(outside, block({ template: 'builtin:go' }));
    fs.symlinkSync(outside, path.join(root, '.devcontainer.json'));
    const f = await readProject(root);
    assert.match(f?.problem as string, /link/);
    assert.deepEqual([f?.values, f?.text], [{}, '']);
  });
});

describe('the edit', () => {
  const all = { template: 'builtin:node', size: { vcpus: 4, memoryMb: 4096 }, network: 'allowlist', ports: [3000] };

  it('replaces values in place and keeps comments, order, indentation and unknown keys', () => {
    const before = `// The team's container
{
    "name": "demo", // shown in the picker
    "image": "debian:12",
    "customizations": {
        "vscode": { "extensions": [ "a.b" ] },
        /* boxes */
        "sandscale": {
            "future": { "keep": [1,2] }, // not ours to touch
            "template": "builtin:python", // was slow
            "size": { "vcpus": 2 }
        }
    },
    "postCreateCommand": "npm ci"
}
`;
    assert.equal(propose(before, all), before
      .replace('"builtin:python"', '"builtin:node"')
      .replace('"size": { "vcpus": 2 }\n', `"size": { "vcpus": 4,
                "memoryMb": 4096
            },
            "network": "allowlist",
            "ports": [3000]
`));
  });
  it('adds the block after the last property and its comment', () => {
    assert.equal(propose('{\n  "image": "x" // pinned\n}\n', { template: 'builtin:go', ports: [80, 443] }), '{\n  "image": "x", // pinned\n  "customizations": {\n    "sandscale": {\n      "template": "builtin:go",\n      "ports": [80, 443]\n    }\n  }\n}\n');
    assert.equal(propose('{\n\t"image": "x",\n\t// "forwardPorts": [],\n}', { template: 'a' }), '{\n\t"image": "x",\n\t// "forwardPorts": [],\n\t"customizations": {\n\t\t"sandscale": {\n\t\t\t"template": "a"\n\t\t}\n\t},\n}');
    assert.equal(propose('{}', { template: 'a' }), '{\n  "customizations": {\n    "sandscale": {\n      "template": "a"\n    }\n  }\n}');
    assert.equal(propose('{"image":"x"}', { idleMinutes: 45 }), '{"image":"x",\n  "customizations": {\n    "sandscale": {\n      "idleMinutes": 45\n    }\n  }\n}');
  });
  it('keeps the byte order mark and Windows line ends', () => {
    const r = propose('\uFEFF{\r\n  "image": "x"\r\n}\r\n', { template: 'a' });
    assert.ok(r.startsWith('\uFEFF{\r\n'));
    assert.equal(r.replaceAll('\r\n', '').includes('\n'), false);
  });
  it('writes what reads back the same, for any mix of values', () => {
    const v = { ...all, network: 'open_web', idleMinutes: 90, env: { A: 'x"\\\n\u2028', B: '' }, vault: [{ name: 'DB', path: 'secret/app/db', field: 'password' }] };
    for (const text of ['{}', '{"customizations":{}}', '{"customizations":{"sandscale":{}}}', '{ "customizations": { "sandscale": { "env": { "A": "old", "C": "kept" }, "ports": [ 1, 2 ], }, }, }', '// c\n{\n}\n']) {
      const after = propose(text, v);
      const back = validate((parseJsonc(after) as any).customizations.sandscale);
      assert.deepEqual(back.ignored, []);
      assert.deepEqual(changes(back.values, v), []);
      assert.equal(propose(after, v), after, 'a second save changes nothing');
    }
    assert.deepEqual(validate((parseJsonc(`{${snippet(v)}}`) as any).customizations.sandscale).values, v);
  });
  it('refuses a file it cannot change safely', () => {
    for (const bad of ['', '[]', '{ "a": ', '{"customizations": 3}', '{"customizations": {"sandscale": [1]}}', '{"customizations": {"sandscale": {}}, "customizations": {"sandscale": {}}, "customizations": 1}']) {
      assert.throws(() => propose(bad, all), /devcontainer\.json/, bad);
    }
  });
  it('finds the block', () => {
    const t = '\uFEFF{ "customizations": { "sandscale": {} } }';
    assert.equal(t.slice(blockOffset(t)).startsWith('"sandscale"'), true);
    assert.equal(blockOffset('{}'), undefined);
  });
});

describe('what a start makes of it', () => {
  const lo = {
    can_start: true,
    size: { max_cpu: 8, max_mem_mb: 16384, max_disk_mb: 51200 },
    network: { default: 'none', options: [{ value: 'none', available: true, label: 'n' }, { value: 'allowlist', available: true, label: 'a' }, { value: 'full', available: false, reason: 'not on your plan', label: 'o' }] },
    templates: [{ id: 'builtin:node', startable: true }, { id: 'builtin:desktop', startable: false, reason: 'needs 2 GB' }],
  } as never as Parameters<typeof fit>[1];

  it('leaves out what Sandscale does not offer now, and says so', () => {
    assert.deepEqual(fit({ template: 'builtin:node', size: { vcpus: 8 }, network: 'allowlist' }, lo), { values: { template: 'builtin:node', size: { vcpus: 8 }, network: 'allowlist' }, ignored: [] });
    const r = fit({ template: 'builtin:gone', size: { vcpus: 64, memoryMb: 4096, diskGb: 500 }, network: 'open_web' }, lo);
    assert.deepEqual(r.values, { size: { memoryMb: 4096 } });
    assert.equal(r.ignored.length, 4);
    assert.match(r.ignored.join('|'), /builtin:gone is not one Sandscale offers.*vcpus is more than you may use \(8 vCPU\).*diskGb.*\(50 GB\).*open_web is not available \(not on your plan\)/);
    assert.match(fit({ template: 'builtin:desktop' }, lo).ignored[0] as string, /needs 2 GB/);
    assert.deepEqual(fit({ network: 'npm' }, lo, ['npm']).values, { network: 'npm' });
    assert.deepEqual(fit({ network: 'evil' }, lo, ['npm']).values, {});
    assert.deepEqual(presetNames({ presets: [{ name: 'npm', title: 'npm', hosts: [] }, 3] }), ['npm']);
    assert.equal(presetNames({ odd: 1 }), undefined);
  });
  it('asks before a wider network or a Vault secret, and only then', () => {
    for (const n of ['none', 'allowlist', undefined]) assert.equal(consentFor(n ? { network: n } : {}), undefined);
    assert.deepEqual(consentFor({ network: 'open_web' }), { network: 'open_web' });
    assert.deepEqual(consentFor({ network: 'npm' }), { network: 'npm' });
    assert.equal(consentFor({ network: 'open_web' }, 'full'), undefined, "the person's own default is as wide");
    const vault = [{ name: 'A', path: 'secret/a', field: 'f' }];
    const c = consentFor({ network: 'full', vault, template: 'x' });
    assert.deepEqual(without({ network: 'full', vault, template: 'x' }, c ?? {}), { template: 'x' });
    assert.equal(consentKey({ network: 'full' }), consentKey({ network: 'open_web' }));
    assert.notEqual(consentKey({ network: 'full' }), consentKey({ network: 'full', vault }));
  });
  it('turns values into a request and a request into values', () => {
    const v = { template: 't', size: { vcpus: 2, memoryMb: 1024, diskGb: 20 }, network: 'none', env: { A: '1' }, vault: [{ name: 'B', path: 'p/q', field: 'f' }] };
    assert.deepEqual(startOptions(v), { template: 't', cpuCount: 2, memoryMb: 1024, diskMb: 20480, network: 'none', env: { A: '1' }, vaultEnv: v.vault });
    assert.deepEqual(valuesOf(startOptions(v)), v);
    assert.deepEqual(valuesOf({ env: { API_KEY: 'k', OK: '1' } }), { env: { OK: '1' } }, 'a value that looks like a secret is never saved');
    assert.ok(!inWords({ env: { A: 'hidden' } }).includes('hidden'));
  });
  it('marks a choice that came from the file', () => {
    const items = [{ label: '1', value: 1, available: true }, { label: '2', description: 'd', value: 2, available: true }];
    assert.equal(marked(items, 2, '2')[1]?.description, 'from devcontainer.json · d');
    assert.equal(marked(items, 3, '3 vCPU')[0]?.description, 'from devcontainer.json');
    assert.equal(marked(items, undefined, ''), items);
  });
});

describe('in the editor', () => {
  let mock: MockSandscale;
  let boxes: RealBoxes;
  let app: App;
  let runner: Runner;
  let project: ProjectSettings;
  let folder: vscode.WorkspaceFolder;
  let handlers: Map<string, (...a: unknown[]) => Promise<unknown>>;
  let subs: vscode.Disposable[];
  let settings: Record<string, unknown>;
  let set: Record<string, unknown>;
  let state: Map<string, unknown>;
  let status: string[];
  let logged: string[];
  let clipboard: string;
  let diffs: { left: vscode.Uri; right: vscode.Uri; title: string; text: string }[];
  let opened: string[];
  /** The questions asked, and how each is answered: a label's start, or nothing to close it. */
  let asked: { title: string; placeholder: string; items: { label: string; description?: string }[]; active?: string }[];
  let answers: (string | undefined | (() => string | undefined))[];
  let tabListeners: ((e: { closed: unknown[] }) => void)[];
  const saved: Record<string, unknown> = {};

  const file = (rel = '.devcontainer/devcontainer.json') => path.join(folder.uri.fsPath, rel);
  const put = (text: string, rel?: string) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), text);
  };
  const cmd = (id: string, ...a: unknown[]) => (handlers.get(`sandscale.${id}`) ?? assert.fail(id))(...a);
  class Term extends OutputTerminal {
    text = '';
    constructor() {
      super(false);
      this.onDidWrite((t) => (this.text += t));
      this.open();
    }
  }
  const run = async (command = 'true', more = {}) => {
    const term = new Term();
    const code = await runner.runTo({ folder, command, title: 't', ...more }, term);
    return { code, text: plain(term.text) };
  };
  const children = () => app.tree.getChildren({ kind: 'sandbox', box: { id: runner.linked(folder)?.id } } as never);
  const offered = async () => (await children()).find((n) => n.kind === 'message');

  before(() => ['createQuickPick', 'createInputBox', 'setStatusBarMessage', 'withProgress', 'tabGroups', 'showTextDocument', 'activeTextEditor'].forEach((k) => (saved[k] = fake.window[k])));
  after(() => Object.assign(fake.window, saved));

  beforeEach(async () => {
    mock = new MockSandscale({ devicePolls: 0 });
    const origin = await mock.start();
    boxes = new RealBoxes(mock);
    settings = { apiUrl: origin, signInUrl: origin, consoleUrl: 'https://cloud.sandscale.dev' };
    set = {};
    folder = { uri: vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), 'project-'))), name: 'demo', index: 0 };
    [handlers, state, status, logged, clipboard, diffs, opened, asked, answers, tabListeners] = [new Map(), new Map(), [], [], '', [], [], [], [], []];
    fake.shown.length = 0;
    const ws = fake.workspace;
    ws.isTrusted = true;
    ws.workspaceFolders = [folder];
    ws.textDocuments = [];
    ws.getWorkspaceFolder = () => folder;
    ws.getConfiguration = () => ({ get: (k: string, d: unknown) => set[k] ?? settings[k] ?? d, inspect: (k: string) => ({ key: k, globalValue: set[k] }) });
    ws.registerTextDocumentContentProvider = () => ({ dispose: () => undefined });
    ws.openTextDocument = async (u: vscode.Uri) => ({ uri: u, positionAt: (n: number) => new vscode.Position(0, n) });
    ws.fs = { writeFile: async (u: vscode.Uri, b: Uint8Array) => fs.writeFileSync(u.fsPath, b) };
    fake.commands.registerCommand = (id: string, fn: never) => (handlers.set(id, fn), { dispose: () => undefined });
    fake.commands.executeCommand = async (id: string, ...a: any[]) => {
      if (id === 'vscode.diff') diffs.push({ left: a[0], right: a[1], title: a[2], text: project.proposals.provideTextDocumentContent(a[1]) });
    };
    fake.env.clipboard = { writeText: async (t: string) => void (clipboard = t) };
    fake.window.activeTextEditor = undefined;
    fake.window.setStatusBarMessage = (t: string) => (status.push(t), { dispose: () => undefined });
    fake.window.withProgress = (_o: unknown, fn: any) => fn({ report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) });
    fake.window.showTextDocument = async (d: any) => void opened.push(String(d.uri));
    fake.window.tabGroups = { all: [], close: async () => true, onDidChangeTabs: (l: never) => (tabListeners.push(l), { dispose: () => undefined }) };
    fake.window.createQuickPick = () => {
      let accept: () => void;
      let hide: () => void;
      let gone = false;
      return {
        items: [], activeItems: [], selectedItems: [],
        onDidTriggerButton: () => undefined,
        onDidAccept: (h: any) => (accept = h),
        onDidHide: (h: any) => (hide = h),
        dispose: () => void (gone = true),
        show() {
          asked.push({ title: this.title, placeholder: this.placeholder, items: this.items.map((i: any) => ({ label: i.label, description: i.description })), active: (this.activeItems[0] as any)?.label });
          let a = answers.shift();
          if (typeof a === 'function') a = a();
          if (gone) return;
          const pick = a === undefined ? undefined : this.items.find((i: any) => i.label.includes(a));
          if (a !== undefined && !pick) assert.fail(`no "${a}" among ${this.items.map((i: any) => i.label).join(' | ')}`);
          this.selectedItems = (pick ? [pick] : []) as never;
          setTimeout(() => (pick ? accept() : hide()));
        },
      } as any;
    };
    fake.window.createInputBox = () => {
      let accept: () => void;
      return { value: '', onDidChangeValue: () => undefined, onDidTriggerButton: () => undefined, onDidHide: () => undefined, onDidAccept: (h: any) => (accept = h), dispose: () => undefined, show: () => setTimeout(() => accept()) } as any;
    };
    const kv = (m: Map<string, unknown>) => ({ get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, structuredClone(v))) });
    const secrets = new Map<string, string>();
    const session = new Session({ get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) } as any, kv(new Map()) as any, () => origin);
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
    const client = makeClient(session, { apiUrl: origin }, '0.0.0');
    app = {
      context: { workspaceState: kv(state), globalState: kv(new Map()) },
      session,
      client: () => client,
      requireClient: () => client,
      log: (l: string) => logged.push(l),
      notify: { error: async (_k: string, t: string) => void fake.shown.push(t) },
      tree: new ResourcesProvider(() => client),
      refreshStatus: async () => undefined,
      refreshAll: () => undefined,
    } as unknown as App;
    runner = new Runner(app);
    runner.followOptions = { delays: [0.01, 0.01, 0.01] };
    const r = registerDefaults(app, runner);
    project = r.project;
    subs = [...r.disposables, ...registerActions(app, runner, project)];
  });
  afterEach(async () => {
    subs.forEach((s) => s.dispose());
    boxes.close();
    await mock.close();
    fs.rmSync(folder.uri.fsPath, { recursive: true, force: true });
  });

  it('starts the folder sandbox as the project says, and says where that came from', async () => {
    put(block({ template: 'builtin:node', size: { vcpus: 4, memoryMb: 4096, diskGb: 20 }, network: 'allowlist', idleMinutes: 60, env: { NODE_ENV: 'test' } }));
    const r = await run();
    assert.equal(r.code, 0, r.text);
    const b = boxes.created[0];
    assert.deepEqual([b?.template_id, b?.cpu_count, b?.mem_mb, b?.disk_mb, b?.network, b?.ttl_seconds, b?.env], ['builtin:node', 4, 4096, 20480, 'allowlist', 3600, { NODE_ENV: 'test' }]);
    assert.match(r.text, /Project defaults from \.devcontainer\/devcontainer\.json: node, 4 vCPU, 4 GB, 20 GB disk, network allowlist, ends 60 min after the last run, 1 variable/);
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(boxes.timeouts.at(-1)?.seconds, 3600, 'the idle time after the run is the project\'s');
    assert.equal(await offered(), undefined, 'nothing differs, so nothing is offered');
    assert.deepEqual(fake.shown, []);
  });
  it('lets the person\'s settings and a task\'s own template win', async () => {
    put(block({ template: 'builtin:node', idleMinutes: 60 }));
    Object.assign(set, { template: 'builtin:go', idleMinutes: 10 });
    await run();
    assert.deepEqual([boxes.created[0]?.template_id, boxes.created[0]?.ttl_seconds], ['builtin:go', 600]);
    await run('true', { template: 'builtin:python' });
    assert.equal(boxes.created[1]?.template_id, 'builtin:python');
  });
  it('cuts the idle time a project file asks for to two hours, unless the person chose one', async () => {
    put(block({ idleMinutes: 480 }));
    const r = await run();
    assert.equal(boxes.created[0]?.ttl_seconds, 7200);
    assert.match(r.text, /Not used from \.devcontainer\/devcontainer\.json: idleMinutes is cut to 120/);
    Object.assign(set, { idleMinutes: 600 });
    await run('true', { template: 'builtin:python' });
    assert.equal(boxes.created[1]?.ttl_seconds, 36000);
  });
  it('names a changed file on the sandbox that keeps running', async () => {
    put(block({ template: 'builtin:node' }));
    await run();
    assert.doesNotMatch((await run()).text, /changed since/);
    put(block({ template: 'builtin:go' }));
    assert.match((await run()).text, /The project defaults changed since this sandbox started/);
    assert.equal(boxes.created.length, 1);
  });
  it('runs in spite of a malformed file or a value nobody offers, with a line for each', async () => {
    put('{ "customizations": { "sandscale": ');
    const r = await run();
    assert.equal(r.code, 0);
    assert.match(r.text, /devcontainer\.json is not used: it is not valid JSON/);
    boxes.end(runner.linked(folder)?.id as string);
    put(block({ template: 'builtin:gone\u001b[31m', size: { vcpus: 99 }, network: 'evil' }));
    const s = await run();
    assert.equal(s.code, 0);
    assert.match(s.text, /template is not the name of a template/);
    assert.match(s.text, /size\.vcpus is more than you may use \(8 vCPU\)/);
    assert.match(s.text, /network evil is not one Sandscale offers you/);
    assert.deepEqual([boxes.created[1]?.cpu_count, boxes.created[1]?.network, boxes.created[1]?.network_presets], [undefined, undefined, undefined]);
    assert.deepEqual(fake.shown, []);
  });

  it('starts nothing for a wider network until the person chose, once per value', async () => {
    put(block({ network: 'open_web' }));
    const r = await run();
    assert.equal(r.code, 1);
    assert.match(r.text, /asks for the network setting "open_web"\. Nothing was started\. Choose with the command "Sandscale: Use Project Network Setting", then run this again/);
    assert.deepEqual([boxes.created.length, asked.length, fake.shown.length], [0, 0, 0]);
    answers = [undefined];
    await cmd('useProjectNetwork');
    assert.equal(asked[0]?.active, 'Do not use it');
    assert.equal((await run()).code, 1, 'closing the question decides nothing');
    answers = ['Do not'];
    await cmd('useProjectNetwork');
    const n = await run();
    assert.equal(n.code, 0);
    assert.match(n.text, /Not used from .*, as you chose: the network setting "open_web"/);
    assert.equal(boxes.created[0]?.network, undefined);
    boxes.end(runner.linked(folder)?.id as string);
    answers = ['Use it'];
    await cmd('useProjectNetwork');
    assert.equal((await run()).code, 0);
    assert.equal(boxes.created[1]?.network, 'full');
    boxes.end(runner.linked(folder)?.id as string);
    put(block({ network: 'npm' }));
    assert.equal((await run()).code, 1, 'another value is another question');
    answers = ['Use it'];
    await cmd('useProjectNetwork');
    assert.equal((await run()).code, 0);
    assert.deepEqual([boxes.created[2]?.network, boxes.created[2]?.network_presets], ['allowlist', ['npm']]);
  });
  it('holds Vault secrets a file names back in the same way', async () => {
    put(block({ vault: { NPM_AUTH: 'secret/app/npm#value' } }));
    assert.match((await run()).text, /your Vault secret secret\/app\/npm#value\. Nothing was started/);
    answers = ['Use it'];
    await cmd('useProjectNetwork');
    assert.equal((await run()).code, 0);
    assert.deepEqual(boxes.created[0]?.vault_env, [{ name: 'NPM_AUTH', path: 'secret/app/npm', field: 'value' }]);
  });
  it('fails closed too when Sandscale cannot say what the person\'s default is', async () => {
    put(block({ network: 'open_web' }));
    const real = mock.hook;
    mock.hook = async (q, res, body) => (q.url?.includes('launch-options') ? (res.writeHead(503).end('{}'), true) : (real as any)(q, res, body));
    assert.equal((await run()).code, 1);
    assert.equal(boxes.created.length, 0);
    put(block({ template: 'builtin:own-one', size: { vcpus: 64 } }));
    assert.equal((await run()).code, 0, 'other values go as written, the server decides');
    assert.deepEqual([boxes.created[0]?.template_id, boxes.created[0]?.cpu_count], ['builtin:own-one', 64]);
  });

  it('New Sandbox starts from the project and shows where each value came from', async () => {
    put(block({ template: 'builtin:node', size: { vcpus: 4, memoryMb: 4096 }, network: 'allowlist', idleMinutes: 45 }));
    answers = ['node'];
    await cmd('createSandbox');
    assert.equal(asked[0]?.items[0]?.label, '$(repo) node');
    assert.equal(asked[0]?.items[0]?.description, 'from devcontainer.json, 4 vCPU, 4 GB, network allowlist, ends 45 min after the last run');
    assert.equal(asked[0]?.active, '$(repo) node');
    assert.deepEqual([boxes.created[0]?.cpu_count, boxes.created[0]?.network, boxes.created[0]?.ttl_seconds], [4, 'allowlist', 2700]);
    asked = [];
    answers = ['Advanced', 'builtin:go', '4 vCPU', '8 GB', '10 GB', 'No network', '45 minutes', 'Also save', 'Create', 'Cancel'];
    await cmd('createSandbox');
    const from = (i: number) => asked[i]?.items.filter((x) => x.description?.includes('from devcontainer.json')).map((x) => x.label);
    assert.deepEqual([1, 2, 3, 5, 6].map(from), [['builtin:node'], ['4 vCPU'], ['4 GB'], ['Allowlist'], ['45 minutes']]);
    assert.deepEqual([1, 2, 3, 5, 6].map((i) => asked[i]?.active), ['builtin:node', '4 vCPU', '4 GB', 'Allowlist', '45 minutes']);
    assert.ok(asked[7]?.items.some((x) => x.label === '$(circle-large-outline) Also save as project defaults' && x.description === 'off'), 'unchecked at first');
    assert.equal(boxes.created[1]?.network, 'none', 'a chosen none is sent');
    const t = JSON.parse(diffs[0]?.text as string).customizations.sandscale;
    assert.deepEqual([t.template, t.size.memoryMb, t.network], ['builtin:go', 8192, 'none']);
  });
  it('New Sandbox asks about a wider network in the flow, and stops when it is closed', async () => {
    put(block({ template: 'builtin:node', network: 'open_web' }));
    answers = [undefined];
    await cmd('createSandbox');
    assert.equal(boxes.created.length, 0);
    assert.match(asked[0]?.placeholder as string, /asks for the network setting "open_web"/);
    answers = ['Do not', 'node'];
    await cmd('createSandbox');
    assert.equal(boxes.created[0]?.network, undefined);
  });
  it('New Sandbox from This Folder takes what is not asked from the project', async () => {
    put(block({ template: 'builtin:go', size: { vcpus: 4 }, network: 'allowlist' }));
    answers = ['4 vCPU', '2 GB'];
    await cmd('createSandboxFromFolder');
    assert.deepEqual([boxes.created[0]?.template_id, boxes.created[0]?.cpu_count, boxes.created[0]?.network], ['builtin:go', 4, 'allowlist']);
    assert.equal((await offered())?.kind, 'message', 'the memory chosen is not in the file yet');
  });

  const original = '{\n  // the container\n  "image": "debian"\n}\n';
  it('offers to save quietly, shows the change, and writes only after the pick', async () => {
    put(original);
    await run('true', { languageId: 'python' });
    const node = await offered();
    assert.ok(node?.kind === 'message' && node.text === 'Save these as project defaults');
    assert.equal((await children()).at(-1)?.kind, 'message', 'after the groups');
    assert.deepEqual([asked.length, diffs.length, fake.shown.length], [0, 0, 0], 'only offered');
    answers = [() => (assert.equal(fs.readFileSync(file(), 'utf8'), original, 'not written while asking'), 'Write')];
    await cmd('saveProjectDefaults', ...(node.command?.args ?? []));
    assert.deepEqual(asked[0]?.items.map((i) => i.label), ['Write to devcontainer.json', 'Cancel']);
    assert.equal(asked[0]?.active, 'Cancel');
    assert.equal(diffs[0]?.right.scheme, DEFAULTS_SCHEME);
    assert.equal(diffs[0]?.left.fsPath, file());
    const now = fs.readFileSync(file(), 'utf8');
    assert.equal(now, diffs[0]?.text, 'what was shown is what was written');
    assert.ok(now.startsWith('{\n  // the container\n  "image": "debian",\n  "customizations"'));
    assert.equal(await offered(), undefined);
    assert.equal(project.proposals.provideTextDocumentContent(diffs[0]?.right as vscode.Uri), '');
    await cmd('saveProjectDefaults');
    assert.match(status.at(-1) as string, /says this already/);
    assert.deepEqual(fake.shown, []);
  });
  it('writes nothing on Cancel, on closing the question or on closing the diff', async () => {
    put(original);
    await run();
    for (const a of ['Cancel', undefined, () => (tabListeners.at(-1)?.({ closed: [{ input: { modified: diffs.at(-1)?.right } }] }), 'Write')]) {
      answers = [a];
      await cmd('saveProjectDefaults');
      assert.equal(fs.readFileSync(file(), 'utf8'), original);
    }
    assert.equal(diffs.length, 3);
  });
  it('shows the change again when the file changed meanwhile, and never overwrites', async () => {
    put(original);
    await run();
    const other = original.replace('debian', 'ubuntu');
    answers = [() => (put(other), 'Write'), 'Cancel'];
    await cmd('saveProjectDefaults');
    assert.equal(diffs.length, 2);
    assert.match(asked[1]?.placeholder as string, /changed meanwhile/);
    assert.match(diffs[1]?.text as string, /ubuntu/);
    assert.equal(fs.readFileSync(file(), 'utf8'), other);
  });
  it('does not touch a file with unsaved changes, a malformed file or an untrusted folder', async () => {
    put(original);
    await run();
    fake.workspace.textDocuments = [{ isDirty: true, uri: vscode.Uri.file(file()) }];
    await cmd('saveProjectDefaults');
    assert.match(fake.shown.pop(), /Save it first/);
    fake.workspace.textDocuments = [];
    put('{ nope');
    assert.equal(await offered(), undefined);
    await cmd('saveProjectDefaults');
    assert.match(fake.shown.pop(), /not valid JSON/);
    put(original);
    fake.workspace.isTrusted = false;
    assert.equal(await offered(), undefined);
    await cmd('saveProjectDefaults');
    assert.match(fake.shown.pop(), /untrusted/);
    await cmd('useProjectNetwork');
    assert.match(fake.shown.pop(), /untrusted/);
    assert.deepEqual([diffs.length, fs.readFileSync(file(), 'utf8')], [0, original]);
  });
  it('keeps plain values of variables out of storage and secret-looking ones out of the file', async () => {
    put(original);
    project.started(folder, 'sbx_1', valuesOf({ template: 'builtin:go', env: { MODE: 'plain-value', API_TOKEN: 'never-this' } }));
    assert.ok(!JSON.stringify([...state]).includes('plain-value'));
    answers = ['Cancel'];
    await cmd('saveProjectDefaults');
    assert.match(diffs[0]?.text as string, /"MODE": "plain-value"/);
    assert.ok(!`${diffs[0]?.text}${JSON.stringify([...state])}${logged.join()}`.includes('never-this'));
  });
  it('makes no file where there is none: the block is shown and copied', async () => {
    await run();
    assert.equal((await offered())?.kind, 'message');
    answers = ['Cancel'];
    await cmd('saveProjectDefaults');
    assert.equal(clipboard, '');
    answers = ['Copy'];
    await cmd('saveProjectDefaults');
    assert.match(clipboard, /^"customizations": \{\n  "sandscale": \{\n    "template": "builtin:base"/);
    assert.match(status.at(-1) as string, /add this to your devcontainer\.json/);
    assert.equal(fs.existsSync(path.join(folder.uri.fsPath, '.devcontainer')), false);
    assert.ok(opened[0]?.startsWith(DEFAULTS_SCHEME));
  });
  it('does not ask again about what the person approved in the diff', async () => {
    put(original);
    project.started(folder, 'sbx_1', { network: 'open_web' });
    answers = ['Write'];
    await cmd('saveProjectDefaults');
    assert.equal((await run()).code, 0);
    assert.equal(boxes.created[0]?.network, 'full');
  });
  it('saving a size does not say yes to what the repository asked for before', async () => {
    for (const theirs of [{ vault: { DB_URL: 'secret/app#url' } }, { network: 'open_web' }]) {
      put(block(theirs));
      project.started(folder, 'sbx_1', { size: { vcpus: 2 } });
      answers = ['Write'];
      await cmd('saveProjectDefaults');
      assert.ok(fs.readFileSync(file(), 'utf8').includes('"vcpus"'));
      assert.match((await run()).text, /Nothing was started/);
    }
    assert.equal(boxes.created.length, 0);
  });
  it('shows the block, or says there is none', async () => {
    await cmd('showProjectDefaults');
    assert.match(status.at(-1) as string, /no devcontainer\.json/);
    put(original);
    await cmd('showProjectDefaults');
    assert.match(status.at(-1) as string, /no project defaults/);
    put(block({ template: 'builtin:go' }));
    await cmd('showProjectDefaults');
    assert.equal(opened.length, 1);
  });

  it('the local test: with Sandscale gone everything here still reads and saves, and nothing pops up', async () => {
    put(original);
    await run();
    for (const how of ['refused', 'gone']) {
      if (how === 'refused') mock.hook = async (_q, res) => (res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"unavailable","message":"down"}}'), true);
      else await mock.close();
      const r = await run();
      assert.equal(r.code, 1, how);
      assert.equal(r.text.split(/\r?\n/).filter((l) => /^Sandscale: /.test(l)).length, 1, r.text);
      assert.equal((await offered())?.kind, 'message');
      answers = ['Cancel'];
      await cmd('saveProjectDefaults');
      await cmd('showProjectDefaults');
      await cmd('useProjectNetwork');
      assert.deepEqual(fake.shown, [], how);
      assert.equal(fs.readFileSync(file(), 'utf8'), original);
    }
    assert.equal(diffs.length, 2);
  });
});
