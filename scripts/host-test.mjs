// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Starts a real VS Code with this extension and runs test/host/suite.ts in it. Needs a display
// (xvfb-run on a build host) and the network once to fetch VS Code; run it as
// `xvfb-run -a node scripts/host-test.mjs [version]` after `npm run build`. VS Code 1.95 is the
// lowest the manifest allows, so run it with `1.95.3` and `stable`.

import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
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
  external: ['vscode', 'bufferutil', 'utf-8-validate'],
});
const data = mkdtempSync(join(tmpdir(), 'ss-host-'));
// Ports for the stand-in Sandscale the suite starts and stops and for a server in its sandbox, and a
// folder with tasks of its own.
const freePort = () => new Promise((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port: free } = s.address();
    s.close(() => done(free));
  });
});
const port = await freePort();
const served = await freePort();
const folder = join(data, 'folder');
mkdirSync(join(folder, '.vscode'), { recursive: true });
mkdirSync(join(data, 'user', 'User'), { recursive: true });
const origin = `http://127.0.0.1:${port}`;
writeFileSync(join(data, 'user', 'User', 'settings.json'), JSON.stringify({ 'telemetry.telemetryLevel': 'off', 'task.allowAutomaticTasks': 'off', 'sandscale.apiUrl': origin, 'sandscale.signInUrl': origin }));
writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'folder', private: true, scripts: { hello: 'echo hello' } }));
writeFileSync(join(folder, '.env'), 'TOKEN=stays-here\n');
writeFileSync(
  join(folder, '.vscode', 'tasks.json'),
  JSON.stringify({
    version: '2.0.0',
    tasks: [
      { label: 'local ok', type: 'shell', command: 'echo local', problemMatcher: [] },
      { label: 'local fails', type: 'shell', command: 'echo from-the-task; exit 7', problemMatcher: [] },
      { label: 'remote ref', type: 'sandscale', task: 'local fails', problemMatcher: [] },
      { label: 'remote serve', type: 'sandscale', command: 'sleep 4', ports: [served], problemMatcher: [] },
    ],
  }),
);
await runTests({
  version,
  extensionTestsEnv: { SANDSCALE_HOST_PORT: String(port), SANDSCALE_HOST_SERVED: String(served), NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
  extensionDevelopmentPath: resolve('.'),
  extensionTestsPath: resolve('dist-host/index.js'),
  launchArgs: [folder, '--user-data-dir', join(data, 'user'), '--extensions-dir', join(data, 'ext'), '--disable-workspace-trust', '--disable-gpu', '--no-sandbox', '--password-store=basic', '--skip-welcome'],
});
