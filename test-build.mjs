// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Bundles each test with a fake `vscode` module (test/fake-vscode.ts) so they run under node --test.

import { build } from 'esbuild';
import { readdirSync, rmSync } from 'node:fs';
import { agentTargets, alias } from './esbuild.mjs';

rmSync('dist-test', { recursive: true, force: true });
const tests = readdirSync('test').filter((f) => f.endsWith('.test.ts'));
await build({
  entryPoints: tests.map((f) => `test/${f}`),
  bundle: true,
  outdir: 'dist-test',
  outExtension: { '.js': '.cjs' },
  alias: { ...alias, vscode: './test/fake-vscode.ts' },
  // Tests run against the fixture; test/connect.test.ts also checks the vendored generated file.
  define: agentTargets('fixture').define,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: 'inline',
});

// The ProxyCommand script, as the package ships it.
await build({ entryPoints: ['src/sshproxy.ts'], bundle: true, outfile: 'dist-test/sshproxy.cjs', format: 'cjs', platform: 'node', target: 'node20' });
