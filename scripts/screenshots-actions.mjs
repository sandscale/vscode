// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of the actionable view for review: a real VS Code (the one `npm run test:host` downloads)
// started with this extension under xvfb, driven by playwright-core, against the local stand-in API
// of the tests (test/mock-api.ts). No real account and no token: the stand-in issues random ones.
//
//   xvfb-run -a node scripts/screenshots-actions.mjs <out dir> [path to code]
//   PLAYWRIGHT_MODULE=/path/to/node_modules/playwright-core (default: playwright-core)

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const out = resolve(process.argv[2] ?? 'screenshots/actions');
const vscodeDir = resolve('.vscode-test');
const codeRoot = process.argv[3] ?? join(vscodeDir, readdirSync(vscodeDir).filter((d) => d.includes('1.151') || d.includes('stable')).sort().at(-1) ?? '');
const { _electron: electron } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');

mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'sandscale-shots-'));
await build({ entryPoints: ['test/mock-api.ts'], bundle: true, outfile: join(work, 'mock.cjs'), format: 'cjs', platform: 'node', target: 'node20' });
const { MockSandscale } = require(join(work, 'mock.cjs'));
const mock = new MockSandscale({ devicePolls: 1 });
const origin = await mock.start(41740);

const folder = join(work, 'payments-api');
mkdirSync(join(folder, 'app'), { recursive: true });
writeFileSync(join(folder, 'app', 'main.py'), 'def main():\n    print("payments-api ready")\n');
execFileSync('git', ['init', '-q'], { cwd: folder });

const user = join(work, 'user');
mkdirSync(join(user, 'User'), { recursive: true });
writeFileSync(
  join(user, 'User', 'settings.json'),
  JSON.stringify({
    'sandscale.apiUrl': origin,
    'sandscale.signInUrl': origin,
    'sandscale.consoleUrl': origin,
    'workbench.colorTheme': process.env.THEME ?? 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'extensions.ignoreRecommendations': true,
    'window.commandCenter': false,
    'chat.disableAIFeatures': true,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
  }),
);

const executablePath = join(codeRoot, 'code');
const app = await electron.launch({
  executablePath,
  args: [folder, `--extensionDevelopmentPath=${resolve('.')}`, `--user-data-dir=${user}`, `--extensions-dir=${join(work, 'ext')}`, '--no-sandbox', '--disable-gpu', '--password-store=basic', '--skip-welcome', '--skip-release-notes', '--disable-telemetry'],
  env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
});
const page = await app.firstWindow();
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 800));
await page.setViewportSize({ width: 1280, height: 800 });
await page.waitForTimeout(5000);

const shot = async (name) => {
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(out, `${name}.png`) });
  console.log(`shot ${name}`);
};
const palette = async (text) => {
  await page.keyboard.press('F1');
  await page.waitForTimeout(400);
  await page.keyboard.type(text);
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
};
const row = (text) => page.locator('.monaco-list-row', { hasText: text }).first();
const open = async (text) => {
  await row(text).click();
  await page.waitForTimeout(700);
};
/** Expands a row only when it is collapsed (the sections open by themselves). */
const expand = async (text) => {
  const r = row(text);
  await r.waitFor({ timeout: 15000 });
  if ((await r.getAttribute('aria-expanded')) === 'false') await r.click();
  await page.waitForTimeout(900);
};

// Sign in with a code: the stand-in approves on the second poll.
await palette('Sandscale: Sign In with a Code');
await page.waitForTimeout(6000);
await palette('Sandscale: Focus on Sandscale View');
await page.waitForTimeout(2500);
await shot('01-view-sections');

for (const section of ['Workspaces', 'Workstations', 'Build host leases']) await row(section).click();
for (const section of ['Snapshots', 'Templates', 'Vault']) await expand(section);
await page.waitForTimeout(1500);
await shot('02-snapshots-templates-vault');
await expand('secret');
await expand('app');
await page.waitForTimeout(1200);
await shot('03-vault-names');

// A sandbox's files, editable in the editor.
await row('Snapshots').click();
await row('Templates').click();
await row('Vault').click();
await expand('api-tests');
await expand('Files');
await page.waitForTimeout(1200);
await shot('04-sandbox-files');
await palette('Sandscale: New Sandbox');
await page.waitForTimeout(1800);
await shot('05-new-sandbox-wizard');
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
// Edit a file of the sandbox in the editor and save it back.
await open('README.md');
await page.waitForTimeout(2000);
await page.keyboard.press('Control+End');
await page.keyboard.type('\nEdited in the editor and saved back to the sandbox.\n');
await page.keyboard.press('Control+s');
await page.waitForTimeout(1500);
await shot('06-edit-and-save');
// A change made in the box meanwhile: the editor refuses to overwrite it (it compares the file's modified time).
const file = mock.store.get('/workspace/README.md');
file.data = Buffer.from('changed in the box\n');
file.mtime = Date.now() + 5000;
await page.keyboard.type('and more');
await page.keyboard.press('Control+s');
await page.waitForTimeout(2500);
const toast = await page.locator('.notifications-toasts').innerText().catch(() => '');
console.log(`conflict toast: ${toast.replace(/\s+/g, ' ').slice(0, 200)}`);
await shot('07-save-conflict');
if (!/newer|modified|changed since/i.test(toast)) throw new Error('the editor did not refuse the conflicting save');
await app.close();
await mock.close();
