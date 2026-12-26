// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Sandbox } from '@sandscale/sdk';
import { mcpConfigPath, mcpEntry, mcpHost, mergeMcpConfig } from '../src/mcp';
import { contextOf, errorLine, liveSandboxes, present } from '../src/model';
import { assignFailures, denied, repoAddress, runCommandFor, select, shq, templateFor, testCommand, testKindOf } from '../src/project';
import { signedOutStatus, statusText, toastWorthy, toNotice } from '../src/status';
import { InputQueue, toTerminal } from '../src/terminal';
import { checkOrigin, safeLink } from '../src/urls';

const box = (status: string, suspend?: Sandbox['suspend']): Sandbox => ({ id: 'sbx_1', status, raw: {}, ...(suspend ? { suspend } : {}) });

describe('view actions', () => {
  it('offers terminal, stop, fork, snapshot and pause on a running sandbox', () => {
    const c = contextOf({ kind: 'sandbox', box: box('running', { canPause: true, canResume: false }) }).split(' ');
    for (const a of ['terminal', 'stop', 'fork', 'snapshot', 'pause']) assert.ok(c.includes(a), a);
    assert.ok(!c.includes('resume'));
  });
  it('offers no pause where the server says the sandbox cannot pause', () => {
    assert.ok(!contextOf({ kind: 'sandbox', box: box('running', { canPause: false, canResume: false }) }).split(' ').includes('pause'));
  });
  it('offers resume and stop on a paused sandbox, no terminal', () => {
    const c = contextOf({ kind: 'sandbox', box: box('paused', { canPause: false, canResume: true }) }).split(' ');
    assert.ok(c.includes('resume') && c.includes('stop') && !c.includes('terminal'));
  });
  it('offers open remotely only on a running workspace', () => {
    assert.ok(contextOf({ kind: 'workspace', ws: { id: 'w', name: 'w', status: 'running', raw: {} } }).includes('remote'));
    assert.ok(!contextOf({ kind: 'workspace', ws: { id: 'w', name: 'w', status: 'stopped', raw: {} } }).includes('remote'));
  });
  it('lists only live sandboxes', () => {
    assert.deepEqual(liveSandboxes([box('running'), box('terminated'), box('paused'), box('failed')]).map((b) => b.status), ['running', 'paused']);
  });
  it('shows a sandbox with its status, template and size', () => {
    const p = present({ kind: 'sandbox', box: { ...box('running'), name: 'api', template: 'builtin:python', cpuCount: 2, memoryMb: 4096 } });
    assert.equal(p.label, 'api');
    assert.equal(p.description, 'running · 2 vCPU, 4 GB');
  });
  it('writes a refusal as the server message with its code', () => {
    assert.equal(errorLine({ message: 'Your plan allows 3 boxes.', code: 'concurrency_limit' }), 'Your plan allows 3 boxes. (concurrency_limit)');
    assert.equal(errorLine(undefined), 'Sandscale did not answer.');
  });
});

describe('MCP registration', () => {
  it('picks the way each editor takes a server', () => {
    assert.equal(mcpHost('Cursor', true), 'cursor');
    assert.equal(mcpHost('Windsurf', false), 'windsurf');
    assert.equal(mcpHost('Visual Studio Code', true), 'vscode-api');
    assert.equal(mcpHost('VSCodium', false), 'none');
    assert.match(mcpConfigPath('cursor', '/home/a'), /\/home\/a\/\.cursor\/mcp\.json$/);
  });
  it('adds the entry and keeps every other server', () => {
    const r = mergeMcpConfig('{"mcpServers":{"other":{"url":"https://x.example/mcp"}},"keep":1}', mcpEntry('cursor', 'https://mcp.sandscale.dev/mcp'));
    assert.equal(r.kind, 'added');
    const doc = JSON.parse(r.kind === 'added' ? r.text : '{}');
    assert.deepEqual(doc.mcpServers.other, { url: 'https://x.example/mcp' });
    assert.deepEqual(doc.mcpServers.sandscale, { url: 'https://mcp.sandscale.dev/mcp' });
    assert.equal(doc.keep, 1);
  });
  it('never overwrites a different sandscale entry or a file it cannot read', () => {
    assert.equal(mergeMcpConfig('{"mcpServers":{"sandscale":{"url":"https://elsewhere/mcp"}}}', { url: 'https://mcp.sandscale.dev/mcp' }).kind, 'conflict');
    assert.equal(mergeMcpConfig('{ // comment\n}', { url: 'u' }).kind, 'unreadable');
    assert.equal(mergeMcpConfig('[]', { url: 'u' }).kind, 'unreadable');
    assert.equal(mergeMcpConfig('{"mcpServers":{"sandscale":{"url":"u"}}}', { url: 'u' }).kind, 'unchanged');
  });
  it('spells Windsurf\'s entry with serverUrl', () => {
    assert.deepEqual(mcpEntry('windsurf', 'https://m/mcp'), { serverUrl: 'https://m/mcp' });
  });
});

describe('what goes up', () => {
  it('never uploads key or environment files', () => {
    for (const f of ['.env', 'app/.env.local', 'id_ed25519', 'certs/server.pem', '.npmrc', '.aws/credentials', 'deploy/terraform.tfstate', 'config/secrets.yaml', '.ssh/config', 'creds/credentials.json'])
      assert.ok(denied(f), f);
    for (const f of ['src/env.ts', 'environment.md', 'key_test.go', 'README.md', 'docs/keys.md']) assert.ok(!denied(f), f);
  });
  it('applies the caps and reports what it left out', () => {
    const s = select([
      { rel: 'a.py', size: 10 },
      { rel: '.env', size: 10 },
      { rel: 'big.bin', size: 30 * 1024 * 1024 },
      { rel: '../escape', size: 1 },
    ]);
    assert.deepEqual(s.files.map((f) => f.rel), ['a.py']);
    assert.deepEqual(s.skippedSecret, ['.env']);
    assert.deepEqual(s.skippedLarge, ['big.bin']);
  });
  it('reads repository addresses as source connections list them', () => {
    assert.equal(repoAddress('git@github.com:Acme/Api.git'), 'github.com/acme/api');
    assert.equal(repoAddress('https://gitlab.com/group/sub/proj.git'), 'gitlab.com/group/sub/proj');
    assert.equal(repoAddress('https://user@github.com/a/b'), 'github.com/a/b');
    assert.equal(repoAddress('file:///tmp/x'), undefined);
    assert.equal(repoAddress('https://github.com/only'), undefined);
  });
  it('chooses the template and the command for a file', () => {
    assert.equal(templateFor('python', ''), 'builtin:python');
    assert.equal(templateFor('cobol', ''), 'builtin:base');
    assert.equal(templateFor('python', 'tpl_custom'), 'tpl_custom');
    assert.equal(runCommandFor('scripts/run me.py'), "python3 'scripts/run me.py'");
    assert.equal(runCommandFor('main.go', 'go'), 'go run main.go');
    assert.equal(runCommandFor('notes.txt'), undefined);
    assert.equal(shq("it's"), `'it'\\''s'`);
  });
  it('knows test files and how to run them with a report', () => {
    assert.equal(testKindOf('pkg/a_test.go'), 'go');
    assert.equal(testKindOf('tests/test_api.py'), 'pytest');
    assert.equal(testKindOf('src/x.spec.ts', 'vitest'), 'vitest');
    assert.equal(testKindOf('src/x.ts'), undefined);
    assert.equal(testCommand('go', ['pkg/a_test.go', 'pkg/b_test.go', 'c_test.go']).command, 'go test -json ./pkg .');
    assert.match(testCommand('pytest', ['tests/test_api.py']).command, /--junitxml=/);
  });
  it('matches failures to the test files they name', () => {
    const { byFile, unattributed } = assignFailures(['tests/test_api.py', 'pkg/a_test.go'], [
      { name: 'a', file: '/workspace/repo/tests/test_api.py' },
      { name: 'b', file: 'a_test.go' },
      { name: 'c' },
    ]);
    assert.equal(byFile.get('tests/test_api.py')?.length, 1);
    assert.equal(byFile.get('pkg/a_test.go')?.length, 1);
    assert.equal(unattributed.length, 1);
  });
});

describe('status bar and notices', () => {
  const caps = {
    plan: { code: 'pro', name: 'Pro' },
    limits: { runningBoxes: 2, maxConcurrentBoxes: 30, network: [], networkUnavailable: {} },
    templates: [],
    features: {},
    regions: [],
    usage: { available: true as const, vcpuHoursUsed: 257.5, vcpuHoursIncluded: 300, vcpuHoursRemaining: 42.5, resetsAt: '2027-01-01T00:00:00Z' },
    workstations: { available: false as const, code: 'x', reason: 'y' },
  };
  it('writes plan, hours left and running boxes', () => {
    const s = statusText(caps, 2);
    assert.equal(s.text, '$(cloud) Sandscale: 2 running, 42.5 h left, $(bell-dot) 2');
    assert.match(s.tooltip, /Plan: Pro/);
    assert.match(s.tooltip, /resets 2027-01-01/);
  });
  it('writes thousands with a comma and says when signed out', () => {
    const big = { ...caps, usage: { ...caps.usage, vcpuHoursIncluded: 1500, vcpuHoursUsed: 160, vcpuHoursRemaining: 1340.4 } };
    assert.equal(statusText(big, 0).text, '$(cloud) Sandscale: 2 running, 1,340 h left');
    assert.equal(signedOutStatus().text, '$(cloud) Sandscale: Sign in');
    assert.equal(statusText({ plan: {} } as never, 0).text, '$(cloud) Sandscale');
  });
  it('follows only console paths of a notice', () => {
    assert.equal(toNotice({ id: '1', link: '/sandboxes/x' }).link, '/sandboxes/x');
    assert.equal(toNotice({ id: '1', link: 'https://evil.example/' }).link, undefined);
    assert.equal(toNotice({ id: '1', link: '//evil.example/x' }).link, undefined);
    assert.equal(toNotice({ id: '1', link: 'javascript:alert(1)' }).link, undefined);
  });
  it('raises a toast only for new notices a person acts on soon', () => {
    const n = [toNotice({ id: 'a', kind: 'sandbox.ending', title: 't' }), toNotice({ id: 'b', kind: 'welcome.joined', title: 't' }), toNotice({ id: 'c', kind: 'build.task_finished', title: 't' })];
    assert.deepEqual(toastWorthy(n, new Set(['c'])).map((x) => x.id), ['a']);
  });
});

describe('urls', () => {
  it('accepts https and loopback http only', () => {
    assert.equal(checkOrigin('https://api.sandscale.dev/', 'x'), 'https://api.sandscale.dev');
    assert.equal(checkOrigin('http://127.0.0.1:8080', 'x'), 'http://127.0.0.1:8080');
    assert.throws(() => checkOrigin('http://api.sandscale.dev', 'x'), /https/);
    assert.throws(() => checkOrigin('https://user:pw@api.sandscale.dev', 'x'), /credentials/);
    assert.throws(() => checkOrigin('https://api.sandscale.dev/v1', 'x'), /path/);
    assert.equal(checkOrigin('https://mcp.sandscale.dev/mcp', 'x', true), 'https://mcp.sandscale.dev/mcp');
  });
  it('opens only https links from the server', () => {
    assert.equal(safeLink('https://p.preview.sandscale.dev/'), 'https://p.preview.sandscale.dev/');
    assert.equal(safeLink('javascript:alert(1)'), undefined);
    assert.equal(safeLink('http://evil.example/'), undefined);
    assert.equal(safeLink('file:///etc/passwd'), undefined);
  });
});

describe('terminal input', () => {
  it('sends keystrokes in order, batching what queued during a send', async () => {
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const q = new InputQueue(async (d) => {
      sent.push(d);
      if (sent.length === 1) await gate;
    }, () => undefined);
    q.push('l');
    q.push('s');
    q.push('\r');
    release();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sent, ['l', 's\r']);
  });
  it('turns bare line feeds into CR LF', () => {
    assert.equal(toTerminal('a\nb\r\nc'), 'a\r\nb\r\nc');
  });
});
