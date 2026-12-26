// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Bundles the extension. The Sandscale SDK is the published @sandscale/sdk package, pinned in
// package.json and bundled into dist/extension.js.

import { build } from 'esbuild';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The agent targets the connect commands write (the Sandscale rules and MCP configuration for each
// editor's agent), vendored as src/connect/agent-targets.json. The test fixture stands in for the
// tests only, marked source_digest "fixture"; scripts/check-package.mjs refuses a package built from
// it unless SANDSCALE_FIXTURE_TARGETS_OK=1 (screenshots and local trials only).
// SANDSCALE_AGENT_TARGETS names another copy of the file.
export const generatedTargets = process.env.SANDSCALE_AGENT_TARGETS || fileURLToPath(new URL('./src/connect/agent-targets.json', import.meta.url));
export const fixtureTargets = fileURLToPath(new URL('./test/fixtures/agent-targets.json', import.meta.url));
export function agentTargets(prefer = 'generated') {
  const file = prefer === 'generated' && existsSync(generatedTargets) ? generatedTargets : fixtureTargets;
  return { file, define: { SANDSCALE_AGENT_TARGETS: JSON.stringify(readFileSync(file, 'utf8')) } };
}

// jsonc-parser's main file is UMD, which cannot be bundled; its ES module can.
export const alias = { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' };

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(`agent targets: ${agentTargets().file}`);
  await build({
    entryPoints: ['src/sshproxy.ts'],
    bundle: true,
    outfile: 'dist/sshproxy.js',
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    minify: true,
  });
  await build({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    outfile: 'dist/extension.js',
    external: ['vscode'],
    alias,
    define: agentTargets().define,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    sourcemap: false,
    minify: true,
    legalComments: 'external',
  });
}
