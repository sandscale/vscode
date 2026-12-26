// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Small projects with tests of each runner, as files: for the unit, host and screenshot tests. Their
// names are odd on purpose: quotes, brackets and shell words are the repository's to choose.

export type Project = Record<string, string>;

const jsMath = (head: string, each: boolean) => `${head}
describe('math', () => {
  it('adds', () => {
    expect(1 + 1).toBe(2);
  });
  it('fails with a diff', () => {
    expect(1 + 1).toBe(3);
  });
  it.skip('is skipped', () => {});
${each ? `  it.each([[1, 2], [3, 4]])('pair %i and %i', (a, b) => {
    expect(b).toBe(a + 1);
  });
` : ''}  describe('nested $(touch pwned) "q"', () => {
    test("it's (odd) [name] | $x", () => {});
  });
});
`;

const each = `describe.each(['a', 'b'])('letter %s', (l) => {
  it('works', () => expect(l).toBe('a'));
});
test('top level', () => {
  expect({ a: 1, b: [1, 2] }).toEqual({ a: 1, b: [1, 3] });
});
`;

export const vitest: Project = {
  'package.json': JSON.stringify({ name: 'demo', type: 'module', devDependencies: { vitest: '*' } }),
  'src/math.test.ts': jsMath(`import { describe, expect, it, test } from 'vitest';\n`, true) + each,
  'src/broken.test.ts': `import { test } from 'vitest';\nthrow new Error('broken at load');\ntest('never', () => {});\n`,
};
export const jest: Project = {
  'package.json': JSON.stringify({ name: 'demo', devDependencies: { jest: '*' } }),
  'src/math.test.js': jsMath('// jest\n', true) + each,
  'src/broken.test.js': `throw new Error('broken at load');\ntest('never', () => {});\n`,
};
/** node --test needs nothing installed: these run for real everywhere. */
export const node: Project = {
  'package.json': JSON.stringify({ name: 'demo', type: 'module' }),
  'src/math.test.js': `import assert from 'node:assert/strict';
import { describe, it, test } from 'node:test';

describe('math', () => {
  it('adds', () => assert.equal(1 + 1, 2));
  it('fails with a diff', () => {
    assert.equal(1 + 1, 3);
  });
  it.skip('is skipped', () => {});
  describe('nested $(touch pwned) "q"', () => {
    test("it's (odd) [name] | $x", () => {});
  });
});
test('top level', () => {});
`,
  'src/loop.test.js': `import { test } from 'node:test';
for (const n of ['one', 'two']) test(\`loop \${n}\`, () => {});
`,
  'src/words.test.js': `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('upper', () => assert.equal('a'.toUpperCase(), 'A'));
`,
};
export const pytest: Project = {
  'tests/test_calc.py': `import unittest

import pytest


def test_adds():
    assert 1 + 1 == 2


def test_fails():
    got = {"a": 1}
    assert got == {"a": 2}, "values differ"


@pytest.mark.parametrize("a,b", [(1, 2), (3, 5)], ids=["one two", "x'y $(id)"])
def test_pair(a, b):
    assert b == a + 1


@pytest.mark.skip(reason="later")
def test_skipped():
    pass


class TestGroup:
    def test_in_group(self):
        pass

    class TestInner:
        def test_deep(self):
            raise ValueError("deep")


class Old(unittest.TestCase):
    def test_unittest(self):
        self.assertEqual(1, 2)


@pytest.fixture
def boom():
    raise RuntimeError("no fixture")


def test_setup_error(boom):
    pass
`,
  'tests/test_broken.py': 'import nothere\n\n\ndef test_never():\n    pass\n',
};
export const go: Project = {
  'go.mod': 'module example.com/demo\n\ngo 1.21\n',
  'calc/calc.go': 'package calc\n\nfunc Add(a, b int) int { return a + b }\n',
  'calc/calc_test.go': `package calc

import (
	"fmt"
	"testing"
)

func TestAdd(t *testing.T) {
	if got := Add(1, 1); got != 2 {
		t.Fatalf("Add(1, 1) = %d, want 2", got)
	}
}

func TestFails(t *testing.T) {
	t.Log("about to fail")
	if got := Add(1, 1); got != 3 {
		t.Errorf("Add(1, 1) = %d, want 3", got)
	}
}

func TestTable(t *testing.T) {
	for _, tc := range []struct {
		name string
		want int
	}{{"zero", 0}, {"one more", 1}, {"a/b (c)", 9}} {
		t.Run(tc.name, func(t *testing.T) {
			if got := Add(0, tc.want%2); got != tc.want {
				t.Errorf("got %d, want %d", got, tc.want)
			}
		})
	}
}

func TestSkipped(t *testing.T) { t.Skip("later") }

func ExampleAdd() {
	fmt.Println(Add(1, 2))
	// Output: 3
}
`,
  'text/text_test.go': 'package text\n\nimport "testing"\n\nfunc TestUpper(t *testing.T) { undefined() }\n',
};
