// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Starts a real VS Code with this extension and runs test/host/suite.ts in it. Needs a display
// (xvfb-run on a build host) and the network once to fetch VS Code; run it as
// `xvfb-run -a node scripts/host-test.mjs [version]` after `npm run build`. VS Code 1.95 is the
// lowest the manifest allows, so run it with `1.95.3` and `stable`.

import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runTests } from '@vscode/test-electron';

const version = process.argv[2] ?? 'stable';
await build({
  stdin: { contents: "import { run } from './test/host/suite'; export { run };", resolveDir: '.', loader: 'ts' },
  bundle: true,
  outfile: 'dist-host/index.js',
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['vscode'],
});
const data = mkdtempSync(join(tmpdir(), 'ss-host-'));
await runTests({
  version,
  extensionDevelopmentPath: resolve('.'),
  extensionTestsPath: resolve('dist-host/index.js'),
  launchArgs: ['--user-data-dir', join(data, 'user'), '--extensions-dir', join(data, 'ext'), '--disable-workspace-trust', '--disable-gpu', '--no-sandbox'],
});
