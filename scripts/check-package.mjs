// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Checks a built .vsix before it goes to the VS Code Marketplace or Open VSX (Open VSX takes the
// same file): only the files the extension needs, the manifest fields both stores require, no
// proposed API, and nothing that looks like a credential.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const vsix = process.argv[2];
if (!vsix) throw new Error('usage: check-package.mjs <file.vsix>');
const list = execFileSync('unzip', ['-Z1', vsix], { encoding: 'utf8' }).trim().split('\n');
const allowed = new Set([
  'extension.vsixmanifest',
  '[Content_Types].xml',
  'extension/package.json',
  'extension/readme.md',
  'extension/changelog.md',
  'extension/LICENSE.txt',
  'extension/dist/extension.js',
  'extension/dist/sshproxy.js',
  'extension/media/icon.png',
  'extension/media/activity.svg',
]);
const problems = [];
for (const f of list) if (!allowed.has(f)) problems.push(`unexpected file in the package: ${f}`);
for (const f of allowed) if (!list.includes(f)) problems.push(`missing from the package: ${f}`);

const manifest = JSON.parse(execFileSync('unzip', ['-p', vsix, 'extension/package.json'], { encoding: 'utf8' }));
for (const field of ['name', 'publisher', 'version', 'license', 'repository', 'icon', 'engines', 'displayName', 'description']) {
  if (!manifest[field]) problems.push(`package.json has no ${field}`);
}
if (manifest.license !== 'Apache-2.0') problems.push(`license is ${manifest.license}, not Apache-2.0`);
if (!/Apache License\s+Version 2\.0/.test(execFileSync('unzip', ['-p', vsix, 'extension/LICENSE.txt'], { encoding: 'utf8' }))) problems.push('LICENSE.txt is not the Apache 2.0 license');
if (manifest.enabledApiProposals) problems.push('package.json uses proposed APIs (not allowed on the stores)');
if (manifest.publisher !== 'sandscale') problems.push(`publisher is ${manifest.publisher}, not sandscale`);

// The bundle is over 1 MiB, the default most that is read.
const bundle = execFileSync('unzip', ['-p', vsix, 'extension/dist/extension.js'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const secretShapes = [/nia_[a-z0-9]+_[A-Za-z0-9]{20,}/, /ssmcp_[A-Za-z0-9]{20,}/, /ghp_[A-Za-z0-9]{30,}/, /sk-[A-Za-z0-9]{30,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /mock_(at|rt)_[0-9a-f]{8,}/];
for (const re of secretShapes) if (re.test(bundle)) problems.push(`the bundle holds something shaped like a credential: ${re}`);
if (/127\.0\.0\.1:\d{4,5}\/api/.test(bundle)) problems.push('the bundle names a loopback API address');
// The connect commands' agent targets: the vendored generated file (src/connect/agent-targets.json),
// never the test fixture, in anything that could be published.
const fixtureTargets = /source_digest\\?"\s*:\s*\\?"fixture\\?"/.test(bundle);
if (!/SANDSCALE_AGENT_TARGETS|source_digest/.test(bundle)) problems.push('the bundle holds no agent targets');
if (fixtureTargets && process.env.SANDSCALE_FIXTURE_TARGETS_OK !== '1') problems.push('the bundle holds the test fixture of agent-targets.json, not the generated file (src/connect/agent-targets.json); set SANDSCALE_FIXTURE_TARGETS_OK=1 only for screenshots and local trials');

const size = readFileSync(vsix).length;
if (problems.length) {
  for (const p of problems) console.error(`FAIL ${p}`);
  process.exit(1);
}
console.log(`ok ${vsix}: ${list.length} files, ${Math.round(size / 1024)} KiB, publisher ${manifest.publisher}, version ${manifest.version}, engines ${manifest.engines.vscode}, agent targets ${fixtureTargets ? 'FIXTURE (not for publishing)' : 'generated'}`);
