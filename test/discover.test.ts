// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Tests found in the source, the commands that run what was picked, the reports read back and the
// shares of the boxes: pure functions, on hostile names and on reports the real runners wrote.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { balance, shardsSetting, wantedShards } from '../src/tests/balance';
import { collected, listedGo, listStep, runnerTemplate, stepsFor } from '../src/tests/command';
import { discover } from '../src/tests/discover';
import { parseReport, stackLine, toRel } from '../src/tests/report';
import { segMatches, segPattern, type CaseResult, type Found, type Seg } from '../src/tests/types';
import * as projects from './tests-projects';

const outline = (fs_: Found[]): unknown[] => fs_.map((f) => `${f.kind === 'suite' ? 's' : 't'}${f.dynamic ? '~' : ''}${f.skip ? '-' : ''}${f.only ? '!' : ''}${f.opaque ? '?' : ''} ${f.name} @${f.line + 1}`).flatMap((x, i) => (fs_[i]?.children.length ? [x, outline(fs_[i]?.children ?? [])] : [x]));
const fixture = (name: string) => fs.readFileSync(path.join(__dirname, '../test/fixtures/reports', name), 'utf8');

describe('finding tests in the source', () => {
  it('reads Vitest, Jest and node tests with suites, tables and odd names', () => {
    assert.deepEqual(outline(discover('vitest', projects.vitest['src/math.test.ts'] as string)), [
      's math @3',
      ['t adds @4', 't fails with a diff @7', 't- is skipped @10', 't~ pair %i and %i @11', 's nested $(touch pwned) "q" @14', ["t it's (odd) [name] | $x @15"]],
      's~ letter %s @18',
      ['t works @19'],
      't top level @21',
    ]);
  });

  it('is not led astray by comments, strings, templates, regular expressions and JSX', () => {
    const src = [
      `// it('commented', () => {})`,
      `/* describe('gone', () => { it('gone', () => {}) }) */`,
      `const s = "it('in a string', () => {})"; const r = /it('x')[/"'\`]/g; const d = 4 / 2;`,
      'const t = `${`it("deep", () => {})`} describe("x")`;',
      `obj.it('a method', () => {}); submit('no', () => {}); const it2 = 1;`,
      `describe('jsx', () => {`,
      `  it('renders', () => { render(<p>it('text') {"}"}</p>); });`,
      `  it("esc\\"aped \\u0041", () => {});`,
      '  test(`plain template`, async () => {});',
      '  test(`n is ${n}`, () => {});',
      `  test.only('only', () => {});`,
      `  xit('off', () => {});`,
      `  it(name, () => {});`,
      `  it.each\`a|b\n\${1}|\${2}\`('row $a', () => {});`,
      `});`,
      `describe.skip('later', () => { it('x', () => {}); });`,
    ].join('\n');
    const out = JSON.stringify(outline(discover('jest', src)));
    for (const no of ['commented', 'gone', 'in a string', 'deep', 'a method', '"no', 'text']) assert.ok(!out.includes(no), `${no}: ${out}`);
    for (const yes of ['s jsx @6', 't renders @7', 't esc\\\\\\"aped A @8'.replace('\\\\\\"', '\\"'), 't plain template @9', 't! only @11', 't- off @12', 't~ row $a @14', 'later @17']) assert.ok(out.includes(yes), `${yes}: ${out}`);
    const jsx = discover('jest', src)[0]?.children ?? [];
    const n = jsx.find((c) => c.line === 9) as Found;
    assert.deepEqual(n.parts, ['n is ', ''], 'a name built at run time keeps its fixed parts');
    assert.ok(jsx.some((c) => c.line === 12 && c.opaque), 'a name from a variable is known to be unknown');
  });

  it('reads pytest: classes, unittest, decorators over several lines, docstrings', () => {
    assert.deepEqual(outline(discover('pytest', projects.pytest['tests/test_calc.py'] as string)), [
      't test_adds @6', 't test_fails @10', 't~ test_pair @16', 't- test_skipped @21',
      's TestGroup @25', ['t test_in_group @26', 's TestInner @29', ['t test_deep @30']],
      's Old @34', ['t test_unittest @35'], 't test_setup_error @44',
    ]);
    const src = `"""\ndef test_in_docstring(): pass\n"""\n@deco(\n    "a",\n    b=[1,\n2])\nasync def test_async():\n    def test_inner():\n        pass\n    s = '''\ndef test_text(): pass\n'''\n\nclass Helper:\n    def test_no(self): pass\n\nif True:\n    def test_in_if(): pass\n`;
    const names = discover('pytest', src).flatMap((f) => [f.name, ...f.children.map((c) => c.name)]);
    assert.ok(names.includes('test_async'));
    for (const no of ['test_in_docstring', 'test_inner', 'test_text', 'test_no']) assert.ok(!names.includes(no), no);
  });

  it('reads go tests, not helpers, methods or raw strings', () => {
    assert.deepEqual(outline(discover('go', projects.go['calc/calc_test.go'] as string)), ['t TestAdd @8', 't TestFails @14', 't TestTable @21', 't TestSkipped @34', 't ExampleAdd @36']);
    const src = 'package a\nvar s = `\nfunc TestRaw(t *testing.T) {}\n`\n/*\nfunc TestOff(t *testing.T) {}\n*/\nfunc (s *S) TestMethod(t *testing.T) {}\nfunc Testify(t *testing.T) {}\nfunc TestMain(m *testing.M) {}\nfunc FuzzIt(f *testing.F) {}\nfunc Test(t *testing.T) {}\n';
    assert.deepEqual(discover('go', src).map((f) => f.name), ['FuzzIt', 'Test']);
  });

  it('ends quickly on text made to hurt, and never throws', () => {
    const began = Date.now();
    for (const kind of ['vitest', 'pytest', 'go'] as const)
      for (const s of ['('.repeat(200_000), 'it('.repeat(100_000), '`${'.repeat(100_000), 'it("a", () => {'.repeat(20_000), '/'.repeat(200_000), '"""'.repeat(50_001), ' '.repeat(500_000), 'class A(\n'.repeat(50_000), '\0\u2028\ud800'.repeat(1000), `it("${'\\'.repeat(100_001)}`]) discover(kind, s);
    assert.ok(Date.now() - began < 15_000, `${Date.now() - began} ms`);
  });

  it('matches names built at run time without regular expressions', () => {
    const s: Seg = { name: 'n %i of %i', parts: ['n ', ' of ', ''] };
    assert.ok(segMatches(s, 'n 1 of 2'));
    assert.ok(!segMatches(s, 'n 1'));
    assert.ok(segMatches({ name: 'test_a', params: true }, 'test_a[x]'));
    assert.ok(!segMatches({ name: 'test_a', params: true }, 'test_ab'));
    const bad: Seg = { name: 'x', parts: Array.from({ length: 200 }, () => 'a') };
    const began = Date.now();
    segMatches(bad, 'a'.repeat(100_000) + 'b');
    assert.ok(Date.now() - began < 500);
    assert.ok(new RegExp(`^${segPattern({ name: 'a.b*(c)' })}$`).test('a.b*(c)'));
  });
});

/** What a shell makes of a command line: each argument, one a line in JSON. */
const args = (command: string): string[] => {
  const r = spawnSync('sh', ['-c', command.replace(/^(npx --yes (vitest run|jest)|python3 -m pytest|go test|node --test)/, `node -e 'console.log(JSON.stringify(process.argv.slice(1)))' --`)], { encoding: 'utf8', cwd: '/' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as string[];
};
const NASTY = [`a'b`, '$(touch /tmp/pwned)', '`id`', 'a"b', 'x; rm -rf /', '--config=/etc/passwd', 'a\\', '[x] (y) {z} | ^$ .*', 'new\nline', '$HOME', '!!', '\u2028'];

describe('the command for what was picked', () => {
  it('gives a hostile name to the runner as one argument that means only itself', () => {
    for (const kind of ['vitest', 'jest', 'node', 'go'] as const)
      for (const name of NASTY) {
        const [step] = stepsFor(kind, [{ rel: 'src/a b.test.ts', names: [{ segs: [{ name }], suite: false }] }], '/tmp/r');
        const a = args(step?.command as string);
        const pattern = kind === 'node' ? a.find((x) => x.startsWith('--test-name-pattern='))?.slice(20) : a[a.indexOf(kind === 'go' ? '-run' : '-t') + 1];
        assert.ok(new RegExp(pattern as string).test(name), `${kind} ${name}: ${pattern}`);
        assert.ok(!new RegExp(pattern as string).test(`${name}x`), `${kind} ${name}`);
        assert.ok(a.includes(kind === 'go' ? './src' : './src/a b.test.ts'), 'the file cannot be read as an option');
      }
    const [py] = stepsFor('pytest', [{ rel: "tests/te'st_a.py", names: [{ segs: [{ name: 'TestA' }, { name: "test_b[x'y $(id)]" }], suite: false }] }], '/tmp/r');
    assert.ok(args(py?.command as string).includes("./tests/te'st_a.py::TestA::test_b[x'y $(id)]"));
  });

  it('runs files whole and tests by name in commands of their own, all with a report', () => {
    const steps = stepsFor('vitest', [{ rel: 'a.test.ts' }, { rel: 'b.test.ts', names: [{ segs: [{ name: 's' }, { name: 't' }], suite: false }] }], '/tmp/r');
    assert.equal(steps.length, 2);
    assert.deepEqual(steps.map((s) => s.report), ['/tmp/r-0.json', '/tmp/r-1.json']);
    assert.ok(!steps[0]?.command.includes(' -t '));
    assert.ok(steps.every((s) => s.command.includes('--reporter=json') && !s.show.includes('--reporter')));
  });

  it('runs the whole file, and says so, when a name is not known from the source', () => {
    const [step] = stepsFor('jest', [{ rel: 'a.test.js', names: [{ segs: [{ name: 'name', opaque: true }], suite: false }] }], '/tmp/r');
    assert.deepEqual(step?.coarse, ['a.test.js']);
    assert.ok(!step?.command.includes(' -t '));
    const [nl] = stepsFor('pytest', [{ rel: 'a.py', names: [{ segs: [{ name: 'test_a[1\n2]' }], suite: false }] }], '/tmp/r');
    assert.deepEqual(nl?.coarse, ['a.py']);
  });

  it('keeps every command below what a shell takes', () => {
    const picks = Array.from({ length: 3000 }, (_, i) => ({ rel: `src/${'d'.repeat(40)}/${i}.test.ts` }));
    const steps = stepsFor('vitest', picks, '/tmp/r');
    assert.ok(steps.length > 1);
    assert.ok(steps.every((s) => s.command.length < 100_000));
    assert.equal(steps.reduce((n, s) => n + s.picks.length, 0), 3000);
  });

  it('puts the picks into the command of the setting, only for the runner it names', () => {
    assert.equal(runnerTemplate('pytest', 'uv run pytest {tests} -x'), 'uv run pytest {tests} -x');
    assert.equal(runnerTemplate('pytest', 'uv run pytest'), 'uv run pytest {tests}');
    assert.equal(runnerTemplate('go', 'uv run pytest {tests}'), 'go test {tests}');
    assert.equal(runnerTemplate('vitest', 'npm test -- {tests}'), 'npm test -- {tests}');
    const [s] = stepsFor('pytest', [{ rel: 't.py' }], '/tmp/r', 'uv run pytest {tests} -x');
    assert.match(s?.command as string, /^uv run pytest --junitxml=\/tmp\/r-0\.xml .*'?\.\/t\.py'? -x$/);
  });

  it('lists tests with the runner, and node has no list', () => {
    assert.match(listStep('vitest', ['a.test.ts'], '/tmp/r')?.command ?? '', /-t '\(\?!\)'/);
    assert.match(listStep('pytest', ['a.py'], '/tmp/r')?.command ?? '', /--collect-only -q/);
    assert.equal(listStep('node', ['a.test.js'], '/tmp/r'), undefined);
    assert.deepEqual(collected('tests/test_a.py::TestA::test_b[x::y]\ntests/test_a.py::test_c\n\n2 tests collected in 0.01s\nERROR tests/x.py - a::b\n'), [
      { file: 'tests/test_a.py', path: ['TestA', 'test_b[x::y]'] },
      { file: 'tests/test_a.py', path: ['test_c'] },
    ]);
    assert.deepEqual(listedGo('TestA\nExampleB\nok  \texample.com/demo/calc\t0.01s\n?   \texample.com/demo\t[no test files]\n', 'example.com/demo', []).map((c) => [c.file, c.path[0]]), [['calc', 'TestA'], ['calc', 'ExampleB']]);
  });
});

const by = (cases: CaseResult[], name: string) => cases.find((c) => c.path.join(' > ') === name) ?? assert.fail(`no ${name}: ${cases.map((c) => c.path.join(' > ')).join('; ')}`);

describe('the reports the runners write', () => {
  const w = (...rels: string[]) => ({ workdir: '/workspace', rels });

  it('Vitest: results, times, the values, the failing line and a file that did not load', () => {
    const r = parseReport('vitest', fixture('vitest.json'), w('src/math.test.ts', 'src/broken.test.ts'));
    const f = by(r.cases, 'math > fails with a diff');
    assert.deepEqual([f.status, f.expected, f.actual, f.at], ['failed', '3', '2', { file: 'src/math.test.ts', line: 8 }]);
    assert.ok((f.ms ?? 0) > 0);
    assert.equal(by(r.cases, 'math > pair 1 and 2').status, 'passed');
    assert.equal(by(r.cases, 'math > is skipped').status, 'skipped');
    assert.match(r.files.get('src/broken.test.ts')?.error ?? '', /broken at load/);
  });

  it('Jest: the values as data', () => {
    const r = parseReport('jest', fixture('jest.json'), w('src/math.test.js', 'src/broken.test.js'));
    const f = by(r.cases, 'top level');
    assert.deepEqual(JSON.parse(f.expected ?? ''), { a: 1, b: [1, 3] });
    assert.deepEqual(f.at, { file: 'src/math.test.js', line: 22 });
    assert.deepEqual(r.files.get('src/broken.test.js')?.at, { file: 'src/broken.test.js', line: 1 });
    assert.ok(!f.message?.includes('node_modules'));
  });

  it('node --test: suites, values and lines from our own reporter', () => {
    const r = parseReport('node', fixture('node.jsonl'), w('src/math.test.js', 'src/broken.test.js'));
    const f = by(r.cases, 'math > fails with a diff');
    assert.deepEqual([f.status, f.expected, f.actual, f.at?.line], ['failed', '3', '2', 7]);
    assert.equal(by(r.cases, 'math > nested "q" > it\'s (odd) [name] | $x').status, 'passed');
    assert.ok(r.files.get('src/broken.test.js')?.error);
  });

  it('pytest: classes, parameters, a fixture that fails and a module that does not import', () => {
    const r = parseReport('pytest', fixture('pytest.xml'), w('tests/test_calc.py', 'tests/test_broken.py'));
    assert.deepEqual(by(r.cases, 'test_fails').at, { file: 'tests/test_calc.py', line: 12 });
    assert.equal(by(r.cases, 'test_fails').expected, "{'a': 2}");
    assert.equal(by(r.cases, "test_pair[x'y $(id)]").status, 'failed');
    assert.equal(by(r.cases, 'TestGroup > TestInner > test_deep').at?.line, 31);
    assert.equal(by(r.cases, 'test_setup_error').status, 'errored');
    assert.match(r.files.get('tests/test_broken.py')?.error ?? '', /nothere/);
  });

  it('go before 1.27, which does not mark its error lines: the failure, not what was logged before it', () => {
    const where = w('calc/calc_test.go', 'text/text_test.go');
    const old = fixture('go.jsonl').replace(/,"OutputType":"[a-z]+"/g, '');
    assert.ok(!old.includes('OutputType'));
    assert.deepEqual(parseReport('go', old, where, 'example.com/demo'), parseReport('go', fixture('go.jsonl'), where, 'example.com/demo'));
    const line = (...said: string[]) =>
      parseReport('go', [...said.map((o) => JSON.stringify({ Action: 'output', Package: 'x', Test: 'T', Output: `${o}\n` })), '{"Action":"fail","Package":"x","Test":"T"}'].join('\n'), w('a_test.go'), 'x').cases[0]?.at?.line;
    assert.equal(line('    a_test.go:3: about to start', '    a_test.go:5: the end is missing'), 5);
    assert.equal(line('    a_test.go:3: got 1, want 2', '    a_test.go:5: done'), 3);
    assert.equal(line('    a_test.go:3: about to start', 'panic: boom', 'goroutine 7 [running]:', '\t/usr/local/go/src/testing/testing.go:1 +0x1', '\t/workspace/a_test.go:9 +0x1'), 9);
  });

  it('go: subtests, lines, and a package that does not build', () => {
    const r = parseReport('go', fixture('go.jsonl'), w('calc/calc_test.go', 'text/text_test.go'), 'example.com/demo');
    const f = by(r.cases, 'TestFails');
    assert.deepEqual([f.status, f.expected, f.actual, f.at], ['failed', '3', '2', { file: 'calc/calc_test.go', line: 17 }]);
    assert.equal(by(r.cases, 'TestTable > a > b_(c)').at?.line, 28);
    assert.deepEqual(r.files.get('text')?.at, { file: 'text/text_test.go', line: 5 });
  });

  it('drops paths outside the folder and in dependencies', () => {
    assert.equal(toRel('/workspace/a/../b.ts', '/workspace'), 'b.ts');
    for (const p of ['/etc/passwd', '/workspace/../etc/passwd', '../x', '/workspace/node_modules/a.js', '/workspace', 'file:///workspace/%2e%2e/%2e%2e/etc/passwd', 'file:///%zz']) assert.equal(toRel(p, '/workspace'), undefined, p);
    assert.deepEqual(stackLine('Error: x\n    at a (/etc/x.js:1:1)\n    at b (/workspace/node_modules/v/i.js:2:2)\n    at c (/workspace/src/a b.ts:3:4)', '/workspace'), { file: 'src/a b.ts', line: 3 });
    const evil = parseReport('vitest', JSON.stringify({ testResults: [{ name: '/etc/passwd', status: 'passed', assertionResults: [{ title: 'x', status: 'passed' }] }, { name: '/workspace/a.test.ts', assertionResults: [{ title: 5, ancestorTitles: 'no', status: {}, duration: 'x', failureMessages: [1] }, null] }, 7] }), w('a.test.ts'));
    assert.ok(evil.cases.every((c) => c.file === 'a.test.ts'));
  });

  it('reads huge and broken reports in reasonable time', () => {
    const began = Date.now();
    parseReport('pytest', '<testcase '.repeat(100_000), w('a.py'));
    parseReport('pytest', `<testcase classname="a" name="b" file="a.py"><failure message="${'x'.repeat(500_000)}">${'a:'.repeat(200_000)}</failure></testcase>`, w('a.py'));
    parseReport('go', `{"Action":"output","Package":"p","Test":"T","Output":"${' '.repeat(300_000)}x"}\n{"Action":"fail","Package":"p","Test":"T"}\n`, w('a_test.go'));
    parseReport('vitest', JSON.stringify({ testResults: [{ name: '/workspace/a.ts', assertionResults: [{ title: 't', status: 'failed', failureMessages: [`expected ${'to be '.repeat(50_000)}`, `/workspace/${':1'.repeat(100_000)}`] }] }] }), w('a.ts'));
    assert.throws(() => parseReport('vitest', '{"testRes', w('a.ts')));
    assert.ok(Date.now() - began < 8000, `${Date.now() - began} ms`);
  });
});

describe('the shares of the boxes', () => {
  it('asks for about one box for eight files, one to eight, never more than there are parts', () => {
    assert.deepEqual([1, 8, 9, 24, 500].map((n) => wantedShards('auto', n, n)), [1, 1, 2, 3, 8]);
    assert.equal(wantedShards(4, 3, 3), 3);
    assert.equal(wantedShards(12, 40, 40), 12);
    assert.deepEqual([4, '6', 'auto', 99, 0, -1, 'x', 2.5, undefined].map(shardsSetting), [4, 6, 'auto', 16, 'auto', 'auto', 'auto', 'auto', 'auto']);
  });

  it('deals by the last times, by size for new files, and keeps a go package together', () => {
    const files = ['a', 'b', 'c', 'd'].map((rel) => ({ rel, bytes: 100 }));
    const shares = balance('vitest', files, 2, { a: 9000, b: 3000, c: 3000, d: 3000 });
    assert.deepEqual(shares, [['a'], ['b', 'c', 'd']]);
    assert.deepEqual(balance('vitest', [{ rel: 'big', bytes: 900 }, { rel: 'x', bytes: 300 }, { rel: 'y', bytes: 300 }, { rel: 'z', bytes: 300 }], 2), [['big'], ['x', 'y', 'z']]);
    const go = balance('go', ['p/a_test.go', 'p/b_test.go', 'q/a_test.go'].map((rel) => ({ rel, bytes: 10 })), 3);
    assert.deepEqual(go, [['p/a_test.go', 'p/b_test.go'], ['q/a_test.go']]);
    assert.deepEqual(balance('vitest', files, 3, { __proto__: 5 } as never).flat().sort(), ['a', 'b', 'c', 'd']);
  });
});
