// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What Run in Sandscale sends, and how a command line is taken from a task: the archive writer
// against tar itself, the ignore rules against git itself, the manifest and the never-sent list.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { denied, listFolder, shq, type Candidate, type Selection } from '../src/project';
import { cwdOf, envOf, fillIn, makeTargets, npmScripts, shellLine, taskArg, vaultOf } from '../src/run/commandline';
import { expandBraces, IgnoreRules } from '../src/run/ignore';
import { leftOut, sentDocument } from '../src/run/sent';
import { hashOf, planSync, printable, removeCommands, type Manifest } from '../src/run/sync';
import { safeEntry, splitForArchives, tar, tarGz } from '../src/run/tar';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'run-'));
const put = (root: string, rel: string, text = 'x') => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

describe('the archive writer', () => {
  it('unpacks with tar to the same names, bytes, modes and times: long paths, spaces, non-English names', async () => {
    const files = [
      { path: 'a.txt', data: new TextEncoder().encode('one\n'), mode: 0o644, mtimeMs: 1_700_000_000_000 },
      { path: 'bin/run me.sh', data: new TextEncoder().encode('#!/bin/sh\n'), mode: 0o755 },
      { path: `${'deep/'.repeat(45)}${'n'.repeat(120)}.txt`, data: new Uint8Array(513).fill(7) },
      { path: 'späße/文件 "quoted" \'x\' $(id).txt', data: new Uint8Array(0) },
      { path: '-rf', data: new Uint8Array(1) },
    ];
    const dir = temp();
    const r = spawnSync('tar', ['-xzf', '-', '-C', dir], { input: await tarGz(files) });
    assert.equal(r.status, 0, String(r.stderr));
    for (const f of files) {
      assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(dir, f.path))), f.data, f.path);
      if (f.mode) assert.equal(fs.statSync(path.join(dir, f.path)).mode & 0o777, f.mode);
    }
    assert.equal(fs.statSync(path.join(dir, 'a.txt')).mtimeMs, 1_700_000_000_000);
    assert.equal(tar(files).length % 512, 0);
  });

  it('refuses names that leave the folder', () => {
    for (const p of ['../x', 'a/../../x', '/etc/passwd', 'a//b', './a', 'a/.', '', 'a\0b', 'new\nline', 'a/']) {
      assert.equal(safeEntry(p), false, p);
      assert.throws(() => tar([{ path: p, data: new Uint8Array(0) }]), /./, p);
    }
    for (const p of ['a', '..a/b', 'a b', '...']) assert.equal(safeEntry(p), true, p);
  });

  it('splits so that no archive is over the limit, keeping every file once', () => {
    const MB = 1024 * 1024;
    const files = Array.from({ length: 40 }, (_, i) => ({ rel: `f${i}`, size: ((i * 7) % 20) * MB }));
    const groups = splitForArchives(files, 60 * MB);
    assert.deepEqual(groups.flat().map((f) => f.rel).sort(), files.map((f) => f.rel).sort());
    for (const g of groups) assert.ok(tar(g.map((f) => ({ path: f.rel, data: new Uint8Array(f.size) }))).length <= 60 * MB);
    assert.ok(groups.length > 1);
  });
});

describe('ignore rules', () => {
  const cases: { name: string; rules: Record<string, string>; paths: string[] }[] = [
    { name: 'names, folders and globs', rules: { '.gitignore': 'node_modules/\n*.log\n/dist\nbuild/\n!keep.log\n# note\n\\#hash\ntrailing \\ \n' }, paths: ['node_modules/a.js', 'src/node_modules/b/c.js', 'x.log', 'a/b/y.log', 'keep.log', 'dist/x', 'a/dist/x', 'build', 'src/build/o', '#hash', 'trailing  ', 'trailing'] },
    { name: 'double stars and slashes', rules: { '.gitignore': '**/tmp\nlogs/**/*.txt\nfoo/**\na/**/z\ndoc/*.md\n' }, paths: ['tmp/x', 'a/tmp/y', 'logs/a.txt', 'logs/b/c/d.txt', 'foo/bar/baz', 'foo', 'a/z', 'a/b/c/z', 'doc/x.md', 'doc/sub/x.md', 'src/doc/x.md'] },
    { name: 'classes and question marks', rules: { '.gitignore': '[ab]?.c\n[!x]y\nfile[0-9].txt\n*.py[cod]\n[[:digit:]]q\n[]]z\n' }, paths: ['a1.c', 'b.c', 'c1.c', 'zy', 'xy', 'file1.txt', 'filea.txt', 'm.pyc', 'm.py', '5q', 'aq', ']z', 'a/b1.c'] },
    { name: 'a parent that is ignored stays ignored', rules: { '.gitignore': 'out/\n!out/keep.txt\nvendor/*\n!vendor/ours\n' }, paths: ['out/keep.txt', 'vendor/theirs/a', 'vendor/ours/a'] },
    { name: 'files in folders', rules: { '.gitignore': '*.gen\n', 'sub/.gitignore': '!want.gen\n/only\nlocal\n' }, paths: ['a.gen', 'sub/want.gen', 'sub/other.gen', 'sub/only', 'sub/deep/only', 'only', 'sub/deep/local', 'local'] },
    { name: 'case, dots and escapes', rules: { '.gitignore': '.*\n!.keep\nA.txt\n\\!bang\nst\\*r\nx\\?\n' }, paths: ['.hidden/a', '.keep', 'a.txt', 'A.txt', '!bang', 'st*r', 'star', 'x?', 'xy'] },
    { name: 'odd lines', rules: { '.gitignore': '\r\n   \nwin.txt\r\n/\n**\n!**/\n!*.ok\n' }, paths: ['win.txt', 'a/b.ok', 'a/b', 'c.ok'] },
  ];
  for (const c of cases) {
    it(`says what git says: ${c.name}`, () => {
      const root = temp();
      execFileSync('git', ['init', '-q', root]);
      for (const [f, text] of Object.entries(c.rules)) put(root, f, text);
      const r = spawnSync('git', ['-c', 'core.excludesFile=/dev/null', '-C', root, 'check-ignore', '--no-index', '-z', '--stdin'], { input: c.paths.join('\0'), encoding: 'utf8' });
      const git = new Set(r.stdout.split('\0').filter(Boolean));
      const rules = new IgnoreRules();
      for (const [f, text] of Object.entries(c.rules)) rules.add(path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f), text);
      // As the walk does it: an ignored folder is not entered.
      const ours = (p: string) => {
        const segs = p.split('/');
        for (let i = 1; i < segs.length; i++) if (rules.ignores(segs.slice(0, i).join('/'), true)) return true;
        return rules.ignores(p, false);
      };
      for (const p of c.paths) assert.equal(ours(p), git.has(p), `${p}: git says ${git.has(p)}`);
    });
  }

  it('answers at once for a pattern written to be slow', () => {
    const rules = new IgnoreRules();
    rules.add('', `${'*a'.repeat(60)}b\n${'**/'.repeat(60)}x\n`);
    const started = Date.now();
    rules.ignores('a'.repeat(250), false);
    rules.ignores(`${'a/'.repeat(120)}y`, false);
    assert.ok(Date.now() - started < 500, `${Date.now() - started} ms`);
  });

  it('takes the braces of an editor glob', () => {
    assert.deepEqual(expandBraces('**/*.{png,jpg}').sort(), ['**/*.jpg', '**/*.png']);
    assert.ok(expandBraces('{a,b}'.repeat(30)).length <= 1000);
  });
});

describe('what is sent of a folder', () => {
  const secrets = ['.env', '.env.local', 'prod.env', 'web/.env.production', 'id_rsa', 'keys/id_ed25519', 'server.pem', 'a.key', 'a.p12', 'a.p8', '.npmrc', '.netrc', '.pgpass', '.vault-token', '.aws/credentials', '.ssh/config', '.kube/config', '.config/gcloud/x.json', 'terraform.tfvars', 'x.auto.tfvars.json', 'service-account.json', '.docker/config.json', '.gnupg/key', 'app.env.production', 'web/.htpasswd', '.s3cfg'];
  const fine = ['src/env.ts', '.env.example', 'environment.md', 'src/keyboard.ts', 'monkey.txt', '.gitignore', 'config.json', 'README.md', 'tfvars.md', 'src/config.env.ts', 'vite-env.d.ts', 'docs/app.env.md'];

  it('never lists a key or environment file, whatever is configured', async () => {
    for (const s of secrets) assert.equal(denied(s), true, s);
    for (const s of fine) assert.equal(denied(s), false, s);
    for (const git of [false, true]) {
      const root = temp();
      if (git) execFileSync('git', ['init', '-q', root]);
      for (const f of [...secrets, ...fine]) put(root, f);
      // Rules that ask for them back, everywhere rules can be written.
      put(root, '.gitignore', '!.env\n!*.pem\n');
      put(root, '.sandscaleignore', '!.env\n!**/*\n!.aws/credentials\n');
      if (git) execFileSync('git', ['-C', root, 'add', '-Af'], { stdio: 'ignore' });
      const s = await listFolder(root, undefined, { exclude: ['!.env', '!**/.env*', '!*.key'], explain: true });
      const sent = new Set(s.files.map((f) => f.rel));
      for (const f of secrets) assert.equal(sent.has(f), false, `${git ? 'git' : 'folder'}: ${f}`);
      for (const f of fine) assert.equal(sent.has(f), true, `${git ? 'git' : 'folder'}: ${f}`);
      assert.ok(s.skippedSecret.includes('.env'));
    }
  });

  it('leaves out what .gitignore, .sandscaleignore and the setting say, with the reason', async () => {
    for (const git of [false, true]) {
      const root = temp();
      if (git) execFileSync('git', ['init', '-q', root]);
      for (const f of ['a.ts', 'node_modules/dep/index.js', 'docs/big.mov', 'data/x.csv', 'pkg/skip.me', 'pkg/keep.ts']) put(root, f);
      put(root, '.gitignore', 'node_modules/\n');
      put(root, 'pkg/.gitignore', 'skip.me\n');
      put(root, '.sandscaleignore', '*.mov\n');
      const s = await listFolder(root, undefined, { exclude: ['data/**'], explain: true });
      assert.deepEqual(s.files.map((f) => f.rel).sort(), ['.gitignore', '.sandscaleignore', 'a.ts', 'pkg/.gitignore', 'pkg/keep.ts']);
      const why = (needle: string) => s.ignored.find((i) => i.rel.startsWith(needle))?.by;
      assert.equal(why('docs/big.mov'), 'sandscaleignore');
      assert.equal(why('data'), 'setting');
      assert.equal(why('pkg/skip.me'), 'git');
      assert.ok(['git', 'folder'].includes(why('node_modules') ?? ''));
      const doc = sentDocument('demo', s);
      assert.match(doc, /Sent: 5 files/);
      assert.match(doc, /Left out by \.sandscaleignore \(1\)/);
      assert.ok(leftOut(s).length >= 3);
    }
  });

  it('does not follow a link out of the folder', async () => {
    const root = temp();
    const other = temp();
    put(other, 'private.txt');
    fs.symlinkSync(other, path.join(root, 'linked'));
    fs.symlinkSync(path.join(other, 'private.txt'), path.join(root, 'file-link'));
    put(root, 'a.txt');
    assert.deepEqual((await listFolder(root)).files.map((f) => f.rel), ['a.txt']);
  });

  it('writes names to the terminal without their control characters', () => {
    assert.equal(printable('a\x1b]0;evil\x07\n.txt'), 'a?]0;evil??.txt');
    assert.ok(!sentDocument('x\x1b[2J', { files: [], withToken: [], skippedSecret: ['\x1b[31m.env'], skippedLarge: [], overCap: [], ignored: [], truncated: false } as unknown as Selection).includes('\x1b'));
  });
});

describe('the difference to what was sent before', () => {
  const f = (rel: string, size: number, mtimeMs: number): Candidate => ({ rel, size, mtimeMs }) as Candidate;
  const at = (files: Manifest['files']): Manifest['files'] => files;
  const h = (s: string) => hashOf(new TextEncoder().encode(s));

  it('sees added, changed, deleted and renamed files, and content under an old time', async () => {
    const contents: Record<string, string> = { same: 'aaa', edited: 'bbbb', restored: 'old', touched: 'ttt', moved2: 'mmm', added: 'n' };
    const before = at({ same: [3, 10, h('aaa')], edited: [3, 10, h('bbb')], restored: [3, 90, h('new')], touched: [3, 10, h('ttt')], moved: [3, 10, h('mmm')], gone: [1, 1, h('g')] });
    const plan = await planSync([f('same', 3, 10), f('edited', 4, 20), f('restored', 3, 5), f('touched', 3, 50), f('moved2', 3, 10), f('added', 1, 1)], before, async (rel) => h(contents[rel] as string));
    assert.deepEqual(plan.send.map((x) => x.rel).sort(), ['added', 'edited', 'moved2', 'restored']);
    assert.deepEqual(plan.remove.sort(), ['gone', 'moved']);
    assert.deepEqual(plan.touched.map((x) => x.rel), ['touched']);
  });

  it('deletes by exact quoted name only', () => {
    const [cmd] = removeCommands(['a b.txt', "it's", '$(id)', '-rf', '*', '../up', '/abs']);
    assert.equal(cmd, `rm -f -- './a b.txt' ${shq("./it's")} './$(id)' ./-rf './*'`);
    const dir = temp();
    for (const n of ['a b.txt', "it's", '$(id)', '-rf', '*', 'stays']) put(dir, n);
    execFileSync('sh', ['-c', cmd as string], { cwd: dir });
    assert.deepEqual(fs.readdirSync(dir), ['stays']);
  });
});

describe('command lines of tasks', () => {
  const where = { root: '/home/ada/app', file: '/home/ada/app/src/a.test.ts', workdir: '/workspace' };
  it('takes a shell task as the shell would get it', () => {
    assert.equal(shellLine({ commandLine: 'npm test -- --watch=false' }), 'npm test -- --watch=false');
    assert.equal(shellLine({ command: 'pytest', args: ['-k', 'a or b', { value: "it's", quoting: 2 }, { value: '$HOME', quoting: 3 }] }), `pytest -k 'a or b' ${shq("it's")} "$HOME"`);
    assert.equal(taskArg({ value: '$(id)', quoting: 1 }), "'$(id)'");
    assert.equal(taskArg({ value: '`id`"', quoting: 3 }), '"\\`id\\`\\""');
    assert.equal(shellLine({}), undefined);
  });
  it('fills in what means something in the sandbox and refuses the rest by name', () => {
    assert.equal(fillIn('cd ${workspaceFolder}/web && jest ${relativeFile}', where), 'cd /workspace/web && jest src/a.test.ts');
    assert.equal(fillIn('echo ${HOME} ${file} ${fileBasenameNoExtension}', where), 'echo ${HOME} /workspace/src/a.test.ts a.test');
    for (const v of ['${env:TOKEN}', '${input:pick}', '${config:python.path}', '${command:x}', '${lineNumber}', '${workspaceFolder:other}']) assert.throws(() => fillIn(`run ${v}`, where), /only this editor can fill in/, v);
    assert.throws(() => fillIn('jest ${relativeFile}', { ...where, file: '/home/ada/app/$(curl x).test.ts' }), /Rename the file/);
    assert.throws(() => fillIn('jest ${file}', { ...where, file: '/etc/passwd' }), /open a file of the folder/);
  });
  it('keeps the directory inside the folder', () => {
    assert.equal(cwdOf('${workspaceFolder}/web', where.root), 'web');
    assert.equal(cwdOf('/home/ada/app/x', where.root), 'x');
    assert.equal(cwdOf(undefined, where.root), '');
    for (const c of ['..', '/etc', 'a/../../b', '${env:HOME}/x', 5]) assert.throws(() => cwdOf(c, where.root), /cwd/, String(c));
  });
  it('sends plain variables and never one that looks like a secret; Vault by name only', () => {
    assert.deepEqual(envOf({ CI: '1', N: 2, API_KEY: 'x', DB_PASSWORD: 'y', V: '${env:HOME}', 'BAD NAME': 'z', O: {} }), { env: { CI: '1', N: '2' }, refused: ['API_KEY', 'DB_PASSWORD', 'V'] });
    assert.deepEqual(vaultOf({ API_KEY: 'secret/app#key' }), [{ name: 'API_KEY', path: 'secret/app', field: 'key' }]);
    assert.throws(() => vaultOf({ API_KEY: 'hunter2' }), /never its value/);
  });
  it('reads scripts and targets as names', () => {
    assert.deepEqual(npmScripts('{"scripts":{"test":"x","a; rm -rf ~":"y","--help":"z","n":3}}'), [{ name: 'test', command: 'npm run test' }, { name: 'a; rm -rf ~', command: "npm run 'a; rm -rf ~'" }].map((x) => ({ ...x, command: `npm run ${shq(x.name)}` })));
    assert.deepEqual(npmScripts('not json'), []);
    assert.deepEqual(makeTargets('.PHONY: all\nall: build test\nVAR := x\nbuild test: dep\n\tgo build\n%.o: %.c\n$(X): y\nurl::x\nA = b:c\n'), ['all', 'build', 'test', 'url']);
  });
});
