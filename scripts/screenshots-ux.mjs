// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Before and after screenshots of the views and flows of the extension, in a real VS Code (dark theme)
// under xvfb, against the stand-in API of the tests. Small PNGs.
//
//   xvfb-run -a node scripts/screenshots-ux.mjs <out dir> <prefix> [path to code]
//   PLAYWRIGHT_MODULE=/path/to/node_modules/playwright-core

import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const out = resolve(process.argv[2] ?? 'ux-shots');
const prefix = process.argv[3] ?? 'after';
const vscodeDir = resolve('.vscode-test');
const codeRoot = process.argv[4] ?? join(vscodeDir, readdirSync(vscodeDir).filter((d) => d.includes('1.151')).sort().at(-1) ?? '');
const { _electron: electron } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'sandscale-ux-'));
await build({ entryPoints: ['test/mock-api.ts'], bundle: true, outfile: join(work, 'mock.cjs'), format: 'cjs', platform: 'node', target: 'node20' });
const { MockSandscale } = require(join(work, 'mock.cjs'));
const mock = new MockSandscale({ devicePolls: 1 });
const origin = await mock.start(41770);
const folder = join(work, 'payments-api');
mkdirSync(folder, { recursive: true });
const user = join(work, 'user');
mkdirSync(join(user, 'User'), { recursive: true });
writeFileSync(
  join(user, 'User', 'settings.json'),
  JSON.stringify({
    'sandscale.apiUrl': origin,
    'sandscale.signInUrl': origin,
    'sandscale.consoleUrl': origin,
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'window.commandCenter': false,
    'chat.disableAIFeatures': true,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
  }),
);
const app = await electron.launch({
  executablePath: join(codeRoot, 'code'),
  args: [folder, `--extensionDevelopmentPath=${resolve('.')}`, `--user-data-dir=${user}`, `--extensions-dir=${join(work, 'ext')}`, '--no-sandbox', '--disable-gpu', '--password-store=basic', '--skip-welcome', '--skip-release-notes', '--disable-telemetry'],
  env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
});
const page = await app.firstWindow();
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1180, 720));
await page.setViewportSize({ width: 1180, height: 720 });
await page.waitForTimeout(5000);
const shot = async (name, clip) => {
  await page.waitForTimeout(900);
  await page.screenshot({ path: join(out, `${prefix}-${name}.png`), ...(clip ? { clip } : {}) });
  console.log(`shot ${prefix}-${name}`);
};
const palette = async (text, enter = true) => {
  await page.keyboard.press('F1');
  await page.waitForTimeout(400);
  await page.keyboard.type(text);
  await page.waitForTimeout(700);
  if (enter) await page.keyboard.press('Enter');
};
const row = (text) => page.locator('.monaco-list-row', { hasText: text }).first();

await palette('Sandscale: Focus on Sandscale View');
await page.waitForTimeout(2500);
await shot('01-signed-out');
// Sign in with a code (the stand-in approves on the second poll).
await page.locator('.welcome-view-content a', { hasText: /code/i }).first().click();
await page.waitForTimeout(7000);
await shot('02-signed-in');
const sandbox = row('api-tests');
await sandbox.hover().catch(() => undefined);
await shot('03-hover-actions');
await palette('Sandscale: New sandbox', false).catch(() => undefined);
await shot('04-palette-new-sandbox');
await page.keyboard.press('Enter');
await page.waitForTimeout(2500);
await shot('05-new-sandbox-step');
await page.keyboard.type('Advanced');
await page.waitForTimeout(400);
await page.keyboard.press('Enter');
await page.waitForTimeout(1500);
await shot('05b-advanced-step');
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
await palette('Sandscale', false);
await page.waitForTimeout(500);
await shot('06-command-palette');
await page.keyboard.press('Escape');
await shot('07-status-bar', { x: 0, y: 690, width: 700, height: 30 });
mock.sandboxes.length = 0;
mock.workspaces.length = 0;
await palette('Sandscale: Refresh');
await page.waitForTimeout(3000);
await shot('08-empty-state');
await app.close();
await mock.close();
