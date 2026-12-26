// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Connect Sandscale to an editor's agent: host detection, the three merge modes, the path guard,
// the diff-and-ask flow (Cancel writes nothing), Undo byte for byte, and the tool names the
// written files use.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import * as vscode from 'vscode';
import { detectHost } from '../src/connect/host';
import {
  applyPlan,
  ConnectError,
  isVerified,
  mergeFile,
  mergeJsonKey,
  mergeMarkdownSection,
  parseTargets,
  planTargets,
  resolveTargetPath,
  toolNamesIn,
  undoRecord,
  withMcpUrl,
  type AgentTargets,
  type Target,
  type UndoRecord,
} from '../src/connect/targets';
import { bundledTargets, connectOtherAgents, connectThisIde, PreviewDocuments, undoLast } from '../src/connect/ui';
import { registerMcp } from '../src/commands';
import type { App } from '../src/app';

const fixtureText = readFileSync(path.join(__dirname, '../test/fixtures/agent-targets.json'), 'utf8');
const generatedFile = process.env.SANDSCALE_AGENT_TARGETS || path.join(__dirname, '../src/connect/agent-targets.json');

async function tmp(): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ss-connect-')));
}

describe('host detection', () => {
  // appName is the product's nameLong and uriScheme its urlProtocol (see the README's list of supported editors).
  const table: [string, string, string, string][] = [
    ['Visual Studio Code', 'vscode', 'vscode', 'name'],
    ['Visual Studio Code - Insiders', 'vscode-insiders', 'vscode', 'name'],
    ['OpenVSCode Server', 'openvscode-server', 'vscode', 'name'],
    ['Code - OSS', 'code-oss', 'vscode', 'name'],
    ['VSCodium', 'vscodium', 'vscodium', 'name'],
    ['VSCodium - Insiders', 'vscodium-insiders', 'vscodium', 'name'],
    ['Cursor', 'cursor', 'cursor', 'name'],
    ['Windsurf', 'windsurf', 'windsurf', 'name'],
    ['Windsurf - Next', 'windsurf-next', 'windsurf', 'name'],
    ['Kiro', 'kiro', 'kiro', 'name'],
    ['Trae', 'trae', 'trae', 'name'],
    ['Trae CN', 'trae-cn', 'trae', 'name'],
    ['Antigravity', 'antigravity', 'antigravity', 'name'],
    // Only the scheme says it.
    ['Some Build', 'cursor', 'cursor', 'scheme'],
    ['Editor', 'antigravity-ide', 'antigravity', 'scheme'],
    ['Editor', 'kiro', 'kiro', 'scheme'],
    ['Editor', 'vscodium', 'vscodium', 'scheme'],
    // The name wins over the scheme.
    ['Cursor', 'vscode', 'cursor', 'name'],
    // Nothing known: unknown, and the command asks.
    ['Theia IDE', 'theia', 'unknown', 'none'],
    ['', '', 'unknown', 'none'],
    // A name that only contains a known one is not it.
    ['Not Cursor Really', 'example', 'unknown', 'none'],
  ];
  for (const [appName, uriScheme, id, by] of table) {
    it(`recognizes ${JSON.stringify(appName)} / ${JSON.stringify(uriScheme)} as ${id}`, () => {
      const h = detectHost({ appName, uriScheme, appHost: 'desktop' });
      assert.equal(h.id, id);
      assert.equal(h.by, by);
    });
  }
  it('tells a browser host from a desktop one', () => {
    assert.equal(detectHost({ appName: 'OpenVSCode Server', uriScheme: 'openvscode-server', appHost: 'web' }).web, true);
    assert.equal(detectHost({ appName: 'Cursor', uriScheme: 'cursor', appHost: 'desktop' }).web, false);
  });
});

describe('agent-targets.json', () => {
  it('reads the fixture', () => {
    const d = parseTargets(fixtureText);
    assert.ok(d.targets.length >= 10);
  });
  const base = (): AgentTargets => JSON.parse(fixtureText);
  const refused: [string, (d: AgentTargets) => void][] = [
    ['another version', (d) => ((d as { version: number }).version = 2)],
    ['a repeated id', (d) => d.targets.push(d.targets[0])],
    ['an unknown merge', (d) => ((d.targets[0].files[0] as { merge: string }).merge = 'append')],
    ['a json_merge_key without a key', (d) => delete d.targets.find((t) => t.id === 'cursor')!.files[0].json_key],
    ['a json_merge_key whose value is not JSON', (d) => (d.targets.find((t) => t.id === 'cursor')!.files[0].content = '{url:')],
    ['a section without a marker', (d) => delete d.targets[0].files[0].section_marker],
    ['an unknown scope', (d) => ((d.targets[0].files[0] as { scope: string }).scope = 'system')],
    ['a credential in content', (d) => (d.targets.find((t) => t.id === 'cursor')!.files[0].content = JSON.stringify({ url: 'https://mcp.sandscale.dev/mcp', headers: { Authorization: 'Bearer x' } }))],
    ['a checked target with no files', (d) => (d.targets.find((t) => t.id === 'cursor')!.files = [])],
    ['an API key shape in content', (d) => (d.targets[0].files[0].content += '\nnia_us1_ABCDEFGHIJKLMNOPQRSTUVWX')],
  ];
  for (const [what, mutate] of refused) {
    it(`refuses ${what}`, () => {
      const d = base();
      mutate(d);
      assert.throws(() => parseTargets(JSON.stringify(d)), ConnectError);
    });
  }
  it('reads an unchecked target listed with no files (the generator does this), and never plans it', async () => {
    const d = base();
    const t = d.targets.find((x) => x.id === 'antigravity')!;
    t.files = [];
    const parsed = parseTargets(JSON.stringify(d));
    await assert.rejects(planTargets([parsed.targets.find((x) => x.id === 'antigravity')!], { home: os.tmpdir() }), /not checked/);
  });
  it('knows unverified targets', () => {
    const d = parseTargets(fixtureText);
    assert.equal(isVerified(d.targets.find((t) => t.id === 'antigravity')!), false);
    assert.equal(isVerified(d.targets.find((t) => t.id === 'cursor')!), true);
  });
  it('bundles the fixture in tests (the package build takes the generated file when it exists)', () => {
    assert.equal(bundledTargets().source_digest, 'fixture');
  });
});

describe('merge modes', () => {
  it('json_merge_key adds its key and keeps every other key and value', () => {
    const before = '{\n    "mcpServers": {\n        "other": { "url": "https://x.example/mcp" }\n    },\n    "keep": [1, 2]\n}\n';
    const after = mergeJsonKey(before, 'mcpServers.sandscale', '{"url":"https://mcp.sandscale.dev/mcp"}');
    const doc = JSON.parse(after);
    assert.deepEqual(doc.mcpServers.other, { url: 'https://x.example/mcp' });
    assert.deepEqual(doc.keep, [1, 2]);
    assert.deepEqual(doc.mcpServers.sandscale, { url: 'https://mcp.sandscale.dev/mcp' });
    assert.deepEqual(Object.keys(doc), ['mcpServers', 'keep']);
    assert.match(after, /\n {4}"mcpServers"/, 'keeps the file\'s indentation');
  });
  it('json_merge_key replaces only its own key', () => {
    const after = mergeJsonKey('{"servers":{"sandscale":{"url":"https://old.example"},"x":{"command":"y"}}}', 'servers.sandscale', '{"type":"http","url":"https://mcp.sandscale.dev/mcp"}');
    const doc = JSON.parse(after);
    assert.deepEqual(doc.servers.x, { command: 'y' });
    assert.equal(doc.servers.sandscale.url, 'https://mcp.sandscale.dev/mcp');
  });
  it('json_merge_key leaves a file that already has the entry byte for byte', () => {
    const before = '{"mcpServers":{"sandscale":{"url":"https://mcp.sandscale.dev/mcp"}}}';
    assert.equal(mergeJsonKey(before, 'mcpServers.sandscale', '{"url":"https://mcp.sandscale.dev/mcp"}'), before);
  });
  it('json_merge_key creates the file and the objects on the way', () => {
    assert.deepEqual(JSON.parse(mergeJsonKey(undefined, 'a.b.c', '{"d":1}')), { a: { b: { c: { d: 1 } } } });
  });
  it('json_merge_key refuses JSON with comments and a key path through a non-object', () => {
    assert.throws(() => mergeJsonKey('{ // mine\n "a": 1 }', 'mcpServers.sandscale', '{}'), ConnectError);
    assert.throws(() => mergeJsonKey('{"mcpServers": []}', 'mcpServers.sandscale', '{}'), ConnectError);
    assert.throws(() => mergeJsonKey('[1]', 'mcpServers.sandscale', '{}'), ConnectError);
  });
  it('markdown_section adds a section at the end and keeps the rest byte for byte', () => {
    const before = '# My agents\n\nUse tabs.\n';
    const after = mergeMarkdownSection(before, 'sandscale', '## Sandscale\n\nOffload builds.\n');
    assert.ok(after.startsWith(before));
    assert.equal(after, `${before}\n<!-- sandscale:begin -->\n## Sandscale\n\nOffload builds.\n<!-- sandscale:end -->\n`);
  });
  it('markdown_section is idempotent and replaces only between its markers', () => {
    const once = mergeMarkdownSection('top\n', 'sandscale', 'v1');
    assert.equal(mergeMarkdownSection(once, 'sandscale', 'v1'), once);
    const edited = `${once}bottom\n`;
    const twice = mergeMarkdownSection(edited, 'sandscale', 'v2');
    assert.equal(twice, 'top\n\n<!-- sandscale:begin -->\nv2\n<!-- sandscale:end -->\nbottom\n');
  });
  it('markdown_section keeps CRLF files CRLF', () => {
    const after = mergeMarkdownSection('a\r\n', 'sandscale', 'x\ny');
    assert.equal(after, 'a\r\n\r\n<!-- sandscale:begin -->\r\nx\r\ny\r\n<!-- sandscale:end -->\r\n');
  });
  it('markdown_section refuses broken markers', () => {
    assert.throws(() => mergeMarkdownSection('<!-- sandscale:begin -->\nonly begin\n', 'sandscale', 'x'), ConnectError);
    assert.throws(() => mergeMarkdownSection('<!-- sandscale:end -->\n<!-- sandscale:begin -->\n', 'sandscale', 'x'), ConnectError);
    assert.throws(() => mergeMarkdownSection('<!-- sandscale:begin -->\n<!-- sandscale:end -->\n<!-- sandscale:begin -->\n<!-- sandscale:end -->\n', 'sandscale', 'x'), ConnectError);
  });
  it('replace_file writes the content as it is', () => {
    assert.equal(mergeFile('anything', { scope: 'project', path: 'a', kind: 'rules', merge: 'replace_file', content: 'new\n' }), 'new\n');
  });
  it('puts a self-hosted MCP address in place of Sandscale\'s', () => {
    const f = withMcpUrl({ scope: 'user', path: '.cursor/mcp.json', kind: 'mcp_config', merge: 'json_merge_key', json_key: 'mcpServers.sandscale', content: '{"url":"https://mcp.sandscale.dev/mcp"}' }, 'https://mcp.example.test/mcp');
    assert.equal(JSON.parse(f.content).url, 'https://mcp.example.test/mcp');
  });
});

describe('path guard', () => {
  let folder: string;
  let home: string;
  let outside: string;
  beforeEach(async () => {
    folder = await tmp();
    home = await tmp();
    outside = await tmp();
  });
  afterEach(async () => {
    for (const d of [folder, home, outside]) await fs.rm(d, { recursive: true, force: true });
  });
  const bad: [string, 'project' | 'user', string][] = [
    ['an absolute path', 'project', '/etc/passwd'],
    ['a parent folder', 'project', '../x.md'],
    ['a parent folder in the middle', 'project', 'a/../../x.md'],
    ['a backslash', 'project', '..\\x.md'],
    ['a drive letter', 'project', 'C:/x.md'],
    ['an empty segment', 'project', 'a//b.md'],
    ['inside .git', 'project', '.git/hooks/pre-commit'],
    ['~/.ssh', 'user', '.ssh/config'],
    ['a shell profile', 'user', '.bashrc'],
    ['~/.aws', 'user', '.aws/credentials'],
    ['a home path that only starts like a known folder', 'user', '.cursorx/mcp.json'],
  ];
  for (const [what, scope, p] of bad) {
    it(`refuses ${what}`, async () => {
      await assert.rejects(resolveTargetPath({ scope, path: p }, { folder, home }), ConnectError);
    });
  }
  it('accepts a project file and a known home configuration folder', async () => {
    assert.equal(await resolveTargetPath({ scope: 'project', path: '.cursor/rules/sandscale.mdc' }, { folder, home }), path.join(folder, '.cursor/rules/sandscale.mdc'));
    assert.equal(await resolveTargetPath({ scope: 'user', path: '.cursor/mcp.json' }, { folder, home }), path.join(home, '.cursor/mcp.json'));
  });
  it('refuses a project file without a folder', async () => {
    await assert.rejects(resolveTargetPath({ scope: 'project', path: 'AGENTS.md' }, { home }), ConnectError);
  });
  it('refuses a folder that is a link leading outside', async () => {
    await fs.symlink(outside, path.join(folder, '.cursor'));
    await assert.rejects(resolveTargetPath({ scope: 'project', path: '.cursor/rules/sandscale.mdc' }, { folder, home }), /link leads outside/);
  });
  it('refuses a file that is a link', async () => {
    await fs.writeFile(path.join(outside, 'x'), 'mine');
    await fs.symlink(path.join(outside, 'x'), path.join(folder, 'AGENTS.md'));
    await assert.rejects(resolveTargetPath({ scope: 'project', path: 'AGENTS.md' }, { folder, home }), /is a link/);
  });
});

describe('plan, write and undo', () => {
  let folder: string;
  let home: string;
  beforeEach(async () => {
    folder = await tmp();
    home = await tmp();
  });
  afterEach(async () => {
    for (const d of [folder, home]) await fs.rm(d, { recursive: true, force: true });
  });
  const targets = () => parseTargets(fixtureText).targets;
  const byId = (id: string): Target => targets().find((t) => t.id === id)!;

  it('refuses an unverified target before reading or writing anything', async () => {
    await assert.rejects(planTargets([byId('antigravity')], { folder, home }), /not checked against its documentation/);
    assert.deepEqual(await fs.readdir(home), []);
  });
  it('writes Cursor\'s two files, and Undo restores the existing one byte for byte and removes the new one', async () => {
    const mcp = path.join(home, '.cursor', 'mcp.json');
    await fs.mkdir(path.dirname(mcp), { recursive: true });
    // CRLF, no final newline, odd spacing, a mode of its own: all must come back exactly.
    const original = Buffer.from('{\r\n  "mcpServers": {"other": {"command": "x"}},\r\n  "z": 1\r\n}', 'utf8');
    await fs.writeFile(mcp, original, { mode: 0o640 });
    await fs.chmod(mcp, 0o640);
    const plan = await planTargets([byId('cursor')], { folder, home });
    assert.equal(plan.length, 2);
    assert.ok(plan.every((p) => p.changed));
    const record = await applyPlan(plan, 'Connect Cursor');
    const written = JSON.parse(await fs.readFile(mcp, 'utf8'));
    assert.deepEqual(written.mcpServers.other, { command: 'x' });
    assert.equal(written.mcpServers.sandscale.url, 'https://mcp.sandscale.dev/mcp');
    assert.equal((await fs.stat(mcp)).mode & 0o777, 0o640, 'keeps the file\'s mode');
    const rules = path.join(folder, '.cursor/rules/sandscale.mdc');
    assert.ok(existsSync(rules));
    const result = await undoRecord(record);
    assert.deepEqual(result.skipped, []);
    assert.ok((await fs.readFile(mcp)).equals(original), 'restored byte for byte');
    assert.equal((await fs.stat(mcp)).mode & 0o777, 0o640);
    assert.equal(existsSync(rules), false, 'the created file is removed');
    assert.equal(existsSync(path.join(folder, '.cursor')), false, 'the folders it created are removed');
    assert.ok(existsSync(path.join(home, '.cursor')), 'a folder that existed stays');
  });
  it('writes nothing when a file changed after the diff was shown', async () => {
    const agents = path.join(folder, 'AGENTS.md');
    await fs.writeFile(agents, '# mine\n');
    const plan = await planTargets([byId('agents_md'), byId('cline')], { folder, home });
    await fs.writeFile(agents, '# mine, edited meanwhile\n');
    await assert.rejects(applyPlan(plan, 'x'), /changed since the diff/);
    assert.equal(await fs.readFile(agents, 'utf8'), '# mine, edited meanwhile\n');
    assert.equal(existsSync(path.join(folder, '.clinerules')), false, 'no other file was written either');
  });
  it('merges two targets naming one file into it once', async () => {
    const plan = await planTargets([byId('vscode'), byId('copilot')], { folder, home });
    const ci = plan.find((p) => p.display === '.github/copilot-instructions.md')!;
    assert.deepEqual(ci.targets, ['vscode', 'copilot']);
    assert.equal(ci.after.split('<!-- sandscale:begin -->').length, 2, 'one section');
  });
  it('a second connection changes nothing', async () => {
    await applyPlan(await planTargets([byId('kiro')], { folder, home }), 'k');
    const again = await planTargets([byId('kiro')], { folder, home });
    assert.ok(again.every((p) => !p.changed));
  });
  it('Undo leaves a file edited after connecting, unless forced', async () => {
    const record = await applyPlan(await planTargets([byId('goose')], { folder, home }), 'g');
    const hints = path.join(folder, '.goosehints');
    await fs.appendFile(hints, 'my note\n');
    const r = await undoRecord(record);
    assert.deepEqual(r.skipped, ['.goosehints']);
    assert.ok(existsSync(hints));
    const forced = await undoRecord(record, true);
    assert.deepEqual(forced.removed, ['.goosehints']);
    assert.equal(existsSync(hints), false);
  });
  it('Undo never removes a file that existed before connecting', async () => {
    const agents = path.join(folder, 'AGENTS.md');
    await fs.writeFile(agents, 'x');
    const record: UndoRecord = await applyPlan(await planTargets([byId('agents_md')], { folder, home }), 'a');
    await undoRecord(record);
    assert.equal(await fs.readFile(agents, 'utf8'), 'x');
  });
});

describe('the files the targets write', () => {
  const docs: [string, AgentTargets][] = [['fixture', parseTargets(fixtureText)]];
  if (existsSync(generatedFile)) docs.push(['generated', parseTargets(readFileSync(generatedFile, 'utf8'))]);

  // Every name an agent may call: the tools of the Sandscale MCP server and their arguments
  // (test/fixtures/mcp-tools.txt).
  const vocabulary = (() => {
    const v = new Set<string>();
    for (const line of readFileSync(path.join(__dirname, '../test/fixtures/mcp-tools.txt'), 'utf8').split('\n')) if (line && !line.startsWith('#')) for (const w of line.split(' ')) v.add(w);
    return v;
  })();
  const unknownNames = (text: string) => toolNamesIn(text).filter((n) => !vocabulary.has(n));

  it('the tool name check catches a name the server does not have', () => {
    assert.deepEqual(unknownNames('Run `sandbox_teleport`, then sandbox_run.'), ['sandbox_teleport']);
    assert.deepEqual(unknownNames('Start with `sandscale_capabilities`.'), []);
  });
  for (const [which, doc] of docs) {
    for (const t of doc.targets) {
      for (const f of t.files) {
        it(`${which} ${t.id} ${f.path}: names only tools that exist and is well formed`, () => {
          assert.deepEqual(unknownNames(f.content), []);
          const text = mergeFile(undefined, f);
          if (f.merge === 'json_merge_key' || f.path.endsWith('.json')) {
            const parsed = JSON.parse(text);
            const entry = f.json_key!.split('.').reduce((o: Record<string, unknown>, k) => o[k] as Record<string, unknown>, parsed);
            const url = (entry.url ?? entry.serverUrl ?? entry.httpUrl) as string | undefined;
            if (url) assert.equal(url, 'https://mcp.sandscale.dev/mcp', 'the hosted MCP server, nothing else');
            else assert.equal(entry.command, 'sandscale', 'or the stdio server');
          }
          if (f.merge === 'markdown_section') assert.equal(text.split(`<!-- ${f.section_marker}:begin -->`).length, 2);
          if (f.path.endsWith('.mdc') || f.kind === 'steering') assert.match(text, /^---\n[\s\S]+?\n---\n/, 'front matter');
          assert.ok(!text.includes('\u2014'), 'no em dash');
        });
      }
    }
  }
});

describe('every checked target, end to end', () => {
  // The fixture and, when present, the generated file (or SANDSCALE_AGENT_TARGETS): every
  // target checked against its documentation must pass the path guard, write into a folder and a
  // home that already hold files of their own, and Undo must put both back byte for byte.
  const docs: [string, AgentTargets][] = [['fixture', parseTargets(fixtureText)]];
  if (existsSync(generatedFile)) docs.push(['generated', parseTargets(readFileSync(generatedFile, 'utf8'))]);
  const snapshot = async (dir: string, rel = ''): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) out.push(`${r}/`, ...(await snapshot(dir, r)));
      else out.push(`${r} ${(await fs.readFile(path.join(dir, r))).toString('base64')}`);
    }
    return out.sort();
  };
  for (const [which, doc] of docs) {
    for (const t of doc.targets.filter(isVerified)) {
      it(`${which} ${t.id}: planned, written and undone byte for byte`, async () => {
        const folder = await tmp();
        const home = await tmp();
        try {
          await fs.writeFile(path.join(folder, 'AGENTS.md'), '# mine\n');
          await fs.mkdir(path.join(home, '.cursor'));
          await fs.writeFile(path.join(home, '.cursor', 'mcp.json'), '{"mcpServers":{"other":{"url":"https://example.invalid/mcp"}}}\n');
          const before = [...(await snapshot(folder)), '|', ...(await snapshot(home))];
          const plan = await planTargets([t], { folder, home });
          assert.ok(plan.length >= 1);
          const record = await applyPlan(plan, t.id);
          assert.equal(await fs.readFile(path.join(folder, 'AGENTS.md'), 'utf8').then((x) => x.startsWith('# mine\n')), true, 'a file of its own keeps its text');
          const result = await undoRecord(record);
          assert.deepEqual(result.skipped, []);
          assert.deepEqual([...(await snapshot(folder)), '|', ...(await snapshot(home))], before);
        } finally {
          for (const d of [folder, home]) await fs.rm(d, { recursive: true, force: true });
        }
      });
    }
  }
  it('both agents_md and opencode carry AGENTS.md: one section, written once', async () => {
    for (const [, doc] of docs) {
      const both = doc.targets.filter((t) => isVerified(t) && t.files.some((f) => f.path === 'AGENTS.md'));
      if (both.length < 2) continue;
      const folder = await tmp();
      try {
        const plan = await planTargets(both, { folder, home: folder });
        const agents = plan.filter((p) => p.display === 'AGENTS.md');
        assert.equal(agents.length, 1);
        assert.equal(agents[0].after.split('<!-- sandscale:begin -->').length, 2);
      } finally {
        await fs.rm(folder, { recursive: true, force: true });
      }
    }
  });
});

describe('the connect commands', () => {
  let folder: string;
  let home: string;
  let calls: { diffs: string[]; asked: string[]; pick?: unknown };
  let answer: string | undefined;
  const state = new Map<string, unknown>();
  const memento = { get: <T>(k: string) => state.get(k) as T, update: async (k: string, v: unknown) => void state.set(k, v), keys: () => [...state.keys()] } as unknown as vscode.Memento;
  const w = vscode.window as unknown as Record<string, unknown>;
  const deps = () => ({ state: memento, mcpUrl: () => 'https://mcp.sandscale.dev/mcp', home, targets: () => parseTargets(fixtureText) });

  beforeEach(async () => {
    folder = await tmp();
    home = await tmp();
    state.clear();
    calls = { diffs: [], asked: [] };
    answer = undefined;
    (vscode.workspace as Record<string, unknown>).workspaceFolders = [{ name: 'app', uri: { scheme: 'file', fsPath: folder } }];
    (vscode.commands as Record<string, unknown>).executeCommand = async (id: string, _l: unknown, _r: unknown, title: string) => {
      if (id === 'vscode.diff') calls.diffs.push(title);
    };
    w.showInformationMessage = async (msg: string, ...rest: unknown[]) => {
      if (typeof rest[0] === 'object' && (rest[0] as { modal?: boolean }).modal) {
        calls.asked.push(msg);
        return answer;
      }
      return undefined;
    };
    w.showWarningMessage = async (msg: string, ...rest: unknown[]) => {
      calls.asked.push(msg);
      return typeof rest[0] === 'object' ? answer : undefined;
    };
    w.showQuickPick = async (items: { target: Target }[]) => {
      calls.pick = items;
      return undefined;
    };
  });
  afterEach(async () => {
    for (const d of [folder, home]) await fs.rm(d, { recursive: true, force: true });
  });

  it('shows the diff of every file, asks, and writes nothing on Cancel', async () => {
    const r = await connectThisIde(deps(), new PreviewDocuments(), detectHost({ appName: 'Kiro', uriScheme: 'kiro' }));
    assert.equal(r, undefined);
    assert.deepEqual(calls.diffs.sort(), ['.kiro/settings/mcp.json: new file ↔ with Sandscale', '.kiro/steering/sandscale.md: new file ↔ with Sandscale']);
    assert.deepEqual(calls.asked, ["Connect Sandscale to Kiro's agent?"]);
    assert.deepEqual(await fs.readdir(folder), []);
    assert.deepEqual(await fs.readdir(home), []);
  });
  it('writes on yes, and Undo puts everything back', async () => {
    answer = 'Write Files';
    const r = await connectThisIde(deps(), new PreviewDocuments(), detectHost({ appName: 'Kiro', uriScheme: 'kiro' }));
    assert.equal(r?.files.length, 2);
    assert.ok(existsSync(path.join(folder, '.kiro/steering/sandscale.md')));
    answer = 'Undo';
    await undoLast(deps());
    assert.deepEqual(await fs.readdir(folder), []);
  });
  it('refuses an unverified editor without asking to write', async () => {
    answer = 'Write Files';
    await connectThisIde(deps(), new PreviewDocuments(), detectHost({ appName: 'Antigravity', uriScheme: 'antigravity' }));
    assert.deepEqual(calls.diffs, []);
    assert.match(calls.asked[0], /cannot connect Antigravity's agent yet/);
    assert.deepEqual(await fs.readdir(home), []);
  });
  it('asks which agent for an editor it does not recognize, offering only checked targets', async () => {
    await connectThisIde(deps(), new PreviewDocuments(), detectHost({ appName: 'Theia IDE', uriScheme: 'theia' }));
    const offered = (calls.pick as { target?: Target; plugin?: { id: string } }[]).map((p) => p.plugin?.id ?? p.target!.id);
    assert.ok(offered.includes('kiro') && !offered.includes('antigravity') && !offered.includes('trae'));
    assert.deepEqual(calls.diffs, []);
  });
  it('offers every agent of the generator\'s table in Set up Sandscale for your agents', async () => {
    const real = parseTargets(readFileSync(path.join(__dirname, '../src/connect/agent-targets.json'), 'utf8'));
    await connectOtherAgents({ ...deps(), targets: () => real }, new PreviewDocuments());
    const offered = (calls.pick as { agent: { id: string } }[]).map((p) => p.agent.id);
    for (const id of ['claude_code', 'codex', 'gemini_cli', 'cursor', 'copilot_cli', 'antigravity', 'windsurf', 'kiro', 'cline', 'agents_md', 'copilot', 'goose', 'zed']) assert.ok(offered.includes(id), id);
  });
});

describe('Add the MCP server in Cursor and Windsurf', () => {
  for (const appName of ['Cursor', 'Windsurf']) {
    it(`${appName}: hands over to the connect flow and writes no file itself`, async () => {
      const home = await tmp();
      const oldHome = process.env.HOME;
      const ran: string[] = [];
      (vscode.workspace as Record<string, unknown>).getConfiguration = () => ({ get: <T>(_k: string, d: T) => d });
      (vscode.commands as Record<string, unknown>).executeCommand = async (id: string) => void ran.push(id);
      (vscode.env as Record<string, unknown>).appName = appName;
      process.env.HOME = home;
      try {
        await registerMcp({ context: { globalState: { update: async () => undefined } } } as unknown as App);
        assert.deepEqual(ran, ['sandscale.connectAgent']);
        assert.deepEqual(await fs.readdir(home), []);
      } finally {
        process.env.HOME = oldHome;
        delete (vscode.env as Record<string, unknown>).appName;
        await fs.rm(home, { recursive: true, force: true });
      }
    });
  }
});
