// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Runs inside a real VS Code (started by scripts/host-test.mjs through @vscode/test-electron, under
// xvfb on a build host): the extension activates signed out, registers every command it
// contributes, shows the signed-out view and asks for nothing from the network.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { TestExplorer } from '../../src/tests/explorer';
import { MockSandscale } from '../mock-api';
import { RealBoxes } from '../real-boxes';

const until = async (what: () => boolean | Promise<boolean>, label: string, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) assert.fail(`waited too long: ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** Runs a task the way the person does and gives its exit code. */
async function runTask(task: vscode.Task): Promise<number | undefined> {
  let code: number | undefined;
  let over = false;
  let ended = 0;
  const a = vscode.tasks.onDidEndTaskProcess((e) => {
    if (e.execution.task.name === task.name) [code, over] = [e.exitCode, true];
  });
  const b = vscode.tasks.onDidEndTask((e) => {
    if (e.execution.task.name === task.name) ended = Date.now();
  });
  await vscode.tasks.executeTask(task);
  // The exit code comes with or just before the end of the task.
  await until(() => over || (ended > 0 && Date.now() - ended > 1500), `the task ${task.name}`);
  a.dispose();
  b.dispose();
  return code;
}

/** Opens the list of Open in VS Code..., gives it time to fill, and closes it as Escape does. */
async function lookAtOpen(ms: number): Promise<void> {
  const over = vscode.commands.executeCommand('sandscale.openInEditor');
  await new Promise((r) => setTimeout(r, ms));
  await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
  await over;
}

async function runLaunch(folder: vscode.WorkspaceFolder, program: string): Promise<void> {
  let over = false;
  const d = vscode.debug.onDidTerminateDebugSession((s) => {
    if (s.type === 'sandscale') over = true;
  });
  assert.equal(await vscode.debug.startDebugging(folder, { type: 'sandscale', request: 'launch', name: 'x', program }), true);
  await until(() => over, 'the launch');
  d.dispose();
}

/** What the runs of the Test Explorer did, seen through the controller's own calls. */
interface Seen {
  marks: Map<string, { state: string; messages: vscode.TestMessage[] }>;
  output: string;
  ended: boolean;
}
function watchRuns(ctrl: vscode.TestController): Seen[] {
  const runs: Seen[] = [];
  const create = ctrl.createTestRun.bind(ctrl);
  ctrl.createTestRun = (...a: Parameters<typeof create>) => {
    const run = create(...a);
    const seen: Seen = { marks: new Map(), output: '', ended: false };
    runs.push(seen);
    return new Proxy(run, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          if (k === 'appendOutput') seen.output += String(args[0]);
          else if (k === 'end') seen.ended = true;
          else if (['passed', 'failed', 'errored', 'skipped'].includes(String(k))) seen.marks.set((args[0] as vscode.TestItem).id, { state: String(k), messages: ([] as vscode.TestMessage[]).concat((args[1] as vscode.TestMessage) ?? []) });
          return (v as (...x: unknown[]) => unknown).apply(t, args);
        };
      },
    });
  };
  return runs;
}
const labels = (c: vscode.TestItemCollection): string[] => {
  const out: string[] = [];
  c.forEach((i) => out.push(i.label));
  return out;
};
function at(tests: TestExplorer, ...names: string[]): vscode.TestItem {
  let items = tests.ctrl.items;
  let found: vscode.TestItem | undefined;
  for (const n of names) {
    const hits: vscode.TestItem[] = [];
    items.forEach((i) => void (i.label === n && hits.push(i)));
    found = hits[0] ?? assert.fail(`no ${n}: ${labels(items).join(', ')}`);
    items = found.children;
  }
  return found ?? assert.fail('no names');
}
const stateOf = (s: Seen | undefined, i: vscode.TestItem) => s?.marks.get(i.id)?.state;

/** The Test Explorer in the real editor: its own commands start the runs. */
async function testing(tests: TestExplorer, runs: Seen[], boxes: RealBoxes): Promise<void> {
  const end = async (n: number, what: string) => {
    await until(() => runs.length >= n && runs[n - 1]?.ended === true, what);
    return runs[n - 1];
  };
  // The default profile: the folder's sandbox.
  await vscode.commands.executeCommand('testing.runAll');
  const one = await end(1, 'the run of all tests');
  const wrong = at(tests, 'folder', 't/sum.test.js', 'sum', 'is wrong');
  assert.equal(stateOf(one, wrong), 'failed');
  assert.equal(stateOf(one, at(tests, 'folder', 't/sum.test.js', 'sum', 'adds')), 'passed');
  assert.equal(stateOf(one, at(tests, 'folder', 't/loop.test.js', 'loop ${...}', 'loop two')), 'passed');
  const m = one?.marks.get(wrong.id)?.messages[0];
  assert.deepEqual([m?.expectedOutput, m?.actualOutput, m?.location?.range.start.line], ['3', '2', 5]);
  assert.ok(m?.location?.uri.fsPath.endsWith(path.join('folder', 't', 'sum.test.js')));
  assert.equal(boxes.forks.length, 0);

  // Rerun Failed Tests runs only the one that failed.
  await vscode.commands.executeCommand('testing.reRunFailTests');
  const again = await end(2, 'the rerun of the failed test');
  assert.deepEqual([...(again?.marks ?? [])].map(([id, x]) => [id, x.state]), [[wrong.id, 'failed']]);

  // The parallel profile, as the editor calls it.
  const token = new vscode.CancellationTokenSource().token;
  await Promise.resolve(tests.parallel.runHandler(new vscode.TestRunRequest(undefined, undefined, tests.parallel), token));
  const three = await end(3, 'the parallel run');
  assert.equal(stateOf(three, wrong), 'failed');
  assert.match(three?.output ?? '', /shard 3:/);
  assert.equal(boxes.forks[0]?.requested, 2);
  assert.deepEqual(boxes.copies, [], 'no copy is left');
}

const CONTAINER = '// The container\n{\n\t"image": "debian", // small\n\t"postCreateCommand": "exit 1"\n}\n';

/** Save Project Defaults in the real editor: the diff opens with the proposal, and only the pick writes. */
async function projectDefaults(folder: vscode.WorkspaceFolder, how: 'cancel' | 'close' | 'write'): Promise<void> {
  const file = path.join(folder.uri.fsPath, '.devcontainer', 'devcontainer.json');
  const before = fs.readFileSync(file);
  const diffs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.scheme === 'sandscale-defaults');
  let over = false;
  const saving = Promise.resolve(vscode.commands.executeCommand('sandscale.saveProjectDefaults')).then(() => (over = true));
  await until(() => diffs().length === 1, 'the diff');
  const input = diffs()[0]?.input as vscode.TabInputTextDiff;
  assert.equal(input.original.fsPath, file);
  const proposed = (await vscode.workspace.openTextDocument(input.modified)).getText();
  assert.ok(proposed.startsWith('// The container\n{\n\t"image": "debian", // small\n\t"postCreateCommand": "exit 1",\n\t"customizations": {\n\t\t"sandscale": {\n\t\t\t"template": "builtin:base"'), proposed);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(over, false, 'it waits for the person');
  assert.ok(fs.readFileSync(file).equals(before));
  if (how === 'close') await vscode.window.tabGroups.close(diffs());
  else {
    if (how === 'write') await vscode.commands.executeCommand('workbench.action.quickOpenSelectPrevious');
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  }
  await until(() => over, `the end of saving (${how})`);
  await saving;
  await until(() => diffs().length === 0, 'the diff to close');
  if (how === 'write') assert.equal(fs.readFileSync(file, 'utf8'), proposed);
  else assert.ok(fs.readFileSync(file).equals(before), `${how}: byte for byte as before`);
}

/**
 * Tasks and the Run view in the real editor, then the local test: the stand-in Sandscale refuses
 * every request, then is gone; what is local works as before and nothing pops up.
 */
async function everyday(folder: vscode.WorkspaceFolder, shown: string[], tests: TestExplorer): Promise<void> {
  const all = await vscode.tasks.fetchTasks();
  const by = (name: string) => all.find((t) => t.name === name) ?? assert.fail(`no task ${name}: ${all.map((t) => t.name).join(', ')}`);
  assert.ok(all.some((t) => t.definition.type === 'sandscale' && t.name === 'npm run hello'), 'the scripts are offered');
  assert.equal(by('npm run hello').group, undefined);
  assert.equal(await runTask(by('local ok')), 0);
  assert.equal(await runTask(by('local fails')), 7);

  const mock = new MockSandscale({ devicePolls: 0 });
  await mock.start(Number(process.env.SANDSCALE_HOST_PORT));
  mock.notices = []; // the notices a person asked Sandscale for are not what this is about
  const boxes = new RealBoxes(mock);
  await vscode.commands.executeCommand('sandscale.signInWithCode');
  await until(() => mock.requests.some((r) => r.path.startsWith('/oauth2/userinfo')), 'the sign-in');
  await until(() => shown.some((m) => /signed in as/.test(m)), 'the answer to signing in');
  shown.length = 0;

  // The reference: the named task's own command, in the sandbox, with its exit code.
  assert.equal(await runTask(by('remote ref')), 7);
  assert.deepEqual(boxes.commands, ['echo from-the-task; exit 7']);
  const box = String(mock.sandboxes[0]?.id);
  assert.ok(boxes.files(box).includes('package.json'));
  assert.ok(!boxes.files(box).includes('.env'), 'the environment file stays here');
  await runLaunch(folder, 'echo launched');
  assert.equal(boxes.commands.at(-1), 'echo launched');

  const runs = watchRuns(tests.ctrl);
  await testing(tests, runs, boxes);
  // Project defaults: an unrelated devcontainer.json runs nothing and changes nothing here.
  fs.mkdirSync(path.join(folder.uri.fsPath, '.devcontainer'), { recursive: true });
  fs.writeFileSync(path.join(folder.uri.fsPath, '.devcontainer', 'devcontainer.json'), CONTAINER);
  await projectDefaults(folder, 'cancel');
  await projectDefaults(folder, 'close');
  await projectDefaults(folder, 'write');
  await vscode.commands.executeCommand('sandscale.showProjectDefaults');
  assert.match(vscode.window.activeTextEditor?.document.lineAt(vscode.window.activeTextEditor.selection.active.line).text ?? '', /"sandscale"/);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  fs.writeFileSync(path.join(folder.uri.fsPath, '.devcontainer', 'devcontainer.json'), CONTAINER);

  // A port a task declares: a real connection from this computer to the server "in the sandbox".
  const web = createServer((_q, r) => r.end('from the box')).listen(0, '127.0.0.1');
  await new Promise((r) => web.once('listening', r));
  const served = Number(process.env.SANDSCALE_HOST_SERVED);
  mock.behind.set(served, (web.address() as AddressInfo).port);
  const serving = runTask(by('remote serve'));
  await until(() => mock.exposures.some((e) => e.port === served && e.status === 'open'), 'the exposure');
  let answer = '';
  for (let i = 0; i < 20 && !answer; i++) {
    await new Promise((r) => setTimeout(r, 100));
    answer = await fetch(`http://127.0.0.1:${served}/`).then((r) => r.text(), () => '');
  }
  assert.equal(answer, 'from the box');
  assert.equal(await serving, 0);
  await until(() => mock.exposures.every((e) => e.status === 'closed'), 'the end of the port');
  await assert.rejects(fetch(`http://127.0.0.1:${served}/`));
  web.close();

  for (const how of ['refused', 'gone'] as const) {
    if (how === 'refused') mock.hook = async (_q, res) => (res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"unavailable","message":"down"}}'), true);
    else await mock.close();
    await vscode.commands.executeCommand('sandscale.refresh');
    assert.equal(await runTask(by('local ok')), 0, `${how}: a local task`);
    assert.equal(await runTask(by('local fails')), 7, `${how}: a local task keeps its exit code`);
    assert.equal(await runTask(by('remote ref')), 1, `${how}: a Sandscale task fails, it does not hang`);
    assert.equal(await runTask(by('remote serve')), 1, `${how}: so does one with ports`);
    await runLaunch(folder, 'echo launched');
    // Tests: found as before, a run ends errored with one line of why.
    await tests.discover(true);
    assert.equal(at(tests, 'folder', 't/words.test.js').children.size, 1, `${how}: tests are found in the source`);
    const n = runs.length;
    await vscode.commands.executeCommand('testing.runAll');
    await until(() => runs[n]?.ended === true, `${how}: the end of a test run`);
    assert.equal(stateOf(runs[n], at(tests, 'folder', 't/words.test.js', 'upper')), 'errored');
    assert.equal((runs[n]?.output ?? '').split(/\r?\n/).filter((l) => l.startsWith('Sandscale')).length, 1, runs[n]?.output);
    await vscode.commands.executeCommand('sandscale.discoverTests');
    await lookAtOpen(1500);
    await projectDefaults(folder, 'cancel');
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(shown, [], `${how}: nothing pops up`);
  }
  boxes.close();
}

export async function run(): Promise<void> {
  // Every message this extension shows, from here on (the tests share its vscode module).
  const shown: string[] = [];
  const note = (first?: string) => async (...m: unknown[]) => {
    shown.push(String(m[0]));
    return first as never;
  };
  Object.assign(vscode.window, { showErrorMessage: note(), showWarningMessage: note(), showInformationMessage: note() });
  const ext = vscode.extensions.getExtension('sandscale.sandscale');
  assert.ok(ext, 'the extension is installed in the host');
  const { tests } = (await ext.activate()) as { tests: TestExplorer };
  assert.equal(ext.isActive, true);

  const contributed: string[] = (ext.packageJSON.contributes.commands as { command: string }[]).map((c) => c.command);
  const registered = new Set(await vscode.commands.getCommands(true));
  const missing = contributed.filter((c) => !registered.has(c));
  assert.deepEqual(missing, [], `contributed commands with no handler: ${missing.join(', ')}`);

  const cfg = vscode.workspace.getConfiguration('sandscale');
  assert.equal(cfg.get('mcpUrl'), 'https://mcp.sandscale.dev/mcp');
  assert.equal(cfg.inspect('apiUrl')?.defaultValue, 'https://api.sandscale.dev');

  // The sandbox file system is live (a provider answers, not "no file system provider"): signed out it
  // says so as a permissions error instead of failing to resolve the scheme.
  await assert.rejects(
    async () => vscode.workspace.fs.stat(vscode.Uri.parse('sandscale-file:/sbx_x/workspace/a.txt')),
    (e: unknown) => e instanceof vscode.FileSystemError && /NoPermissions|Sign in/i.test(`${(e as { code?: string }).code} ${(e as Error).message}`),
  );
  assert.equal(ext.packageJSON.version, '0.4.2');

  assert.deepEqual(shown, [], 'starting shows no message');
  assert.ok((ext.packageJSON.contributes.debuggers as { type: string }[]).some((d) => d.type === 'sandscale'));
  assert.ok((ext.packageJSON.contributes.taskDefinitions as { type: string }[]).some((d) => d.type === 'sandscale'));
  for (const c of ['sandscale.runTask', 'sandscale.stopRun', 'sandscale.showSent', 'sandscale.discoverTests', 'sandscale.showFolderBox', 'sandscale.forwardPort', 'sandscale.openForward', 'sandscale.shareForward', 'sandscale.stopForward', 'sandscale.openInEditor']) assert.ok(registered.has(c), c);

  // Signed out, the list of Open in VS Code... says so itself: no message, and closing it ends the command.
  await lookAtOpen(500);
  assert.deepEqual(shown, []);
  for (const c of ['sandscale.runTask', 'sandscale.stopRun', 'sandscale.showSent', 'sandscale.showFolderBox', 'sandscale.forwardPort', 'sandscale.openForward', 'sandscale.shareForward', 'sandscale.stopForward', 'sandscale.saveProjectDefaults', 'sandscale.showProjectDefaults', 'sandscale.useProjectNetwork', 'sandscale.useRepoSettings', 'sandscale.chooseYarnrc']) assert.ok(registered.has(c), c);

  // Signed out, a command that needs the account must not throw to the caller.
  await vscode.commands.executeCommand('sandscale.refresh');
  await vscode.commands.executeCommand('sandscale.showLogs');
  // A command that needs an item of the view, run without one, ends quietly (no raw error, no hang).
  await vscode.commands.executeCommand('sandscale.openTerminal');
  await vscode.commands.executeCommand('sandscale.stop');

  assert.ok(shown.length > 0, 'the message of a command run by hand is seen here, so none seen later means none shown');
  shown.length = 0;
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder && fs.existsSync(path.join(folder.uri.fsPath, 'package.json')), 'the host has the test folder');
  // Tests are there before anyone signs in.
  await tests.discover();
  assert.deepEqual(labels(at(tests, 'folder').children).sort(), ['t/loop.test.js', 't/sum.test.js', 't/words.test.js']);
  await everyday(folder, shown, tests);

  // The package asks the host for no more than the manifest says.
  assert.equal(ext.packageJSON.enabledApiProposals, undefined);
  assert.ok(String(ext.packageJSON.engines.vscode).startsWith('^1.95'));
  console.log(`host ok: ${contributed.length} commands, VS Code ${vscode.version}`);
}
