// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TEST_GLOB } from '../src/run';

describe('test file discovery', () => {
  it('uses one level of braces, which VS Code\'s glob understands', () => {
    const inner = /^\*\*\/\{(.*)\}$/.exec(TEST_GLOB)?.[1] ?? '';
    assert.ok(inner.length > 0);
    assert.ok(!/[{}]/.test(inner), 'nested braces match nothing in VS Code');
    for (const p of ['*_test.go', 'test_*.py', '*.test.ts', '*.spec.tsx']) assert.ok(inner.split(',').includes(p), p);
  });
});
