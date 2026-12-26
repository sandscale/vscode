// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of every view of the extension for review: the built .vsix installed in
// openvscode-server (VS Code in the browser), driven by Playwright in Chromium, against the local
// stand-in API of the tests (test/mock-api.ts). No real account, no token: the stand-in issues
// random ones for the run.
//
//   OVS=/path/to/openvscode-server-v1.109.5-linux-x64 [THEME='Default Light Modern'] [CHROMIUM=/usr/bin/chromium] node scripts/screenshots.mjs <out dir>

import { build } from 'esbuild';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const out = resolve(process.argv[2] ?? 'screenshots');
const ovs = process.env.OVS;
if (!ovs) throw new Error('set OVS to an openvscode-server directory');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');

mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'sandscale-shots-'));
await build({ entryPoints: ['test/mock-api.ts'], bundle: true, outfile: join(work, 'mock.cjs'), format: 'cjs', platform: 'node', target: 'node20' });
const { MockSandscale } = require(join(work, 'mock.cjs'));
const mock = new MockSandscale({ devicePolls: 2 });
const origin = await mock.start(41730);

// A small Python project to run things in.
const folder = join(work, 'payments-api');
mkdirSync(join(folder, 'tests'), { recursive: true });
mkdirSync(join(folder, 'app'), { recursive: true });
writeFileSync(join(folder, 'app', 'main.py'), 'from app.auth import check\n\n\ndef main():\n    print("payments-api ready")\n\n\nif __name__ == "__main__":\n    main()\n');
writeFileSync(join(folder, 'app', 'auth.py'), 'def check(token):\n    return token == "valid"\n');
writeFileSync(join(folder, 'tests', 'test_auth.py'), 'from app.auth import check\n\n\ndef test_accepts_valid_token():\n    assert check("valid")\n\n\ndef test_rejects_expired_token():\n    assert not check("expired")\n');
writeFileSync(join(folder, 'tests', 'test_api.py'), 'def test_health():\n    assert True\n');
writeFileSync(join(folder, '.env'), 'NOT_A_REAL_VALUE=example\n');
execFileSync('git', ['init', '-q'], { cwd: folder });

const data = join(work, 'server-data');
const settings = {
  'sandscale.apiUrl': origin,
  'sandscale.signInUrl': origin,
  'sandscale.consoleUrl': origin,
  'workbench.colorTheme': process.env.THEME ?? 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'security.workspace.trust.enabled': false,
  'http.proxySupport': 'off',
  'telemetry.telemetryLevel': 'off',
  'extensions.ignoreRecommendations': true,
  'window.commandCenter': false,
  'chat.disableAIFeatures': true,
};
for (const dir of ['data/User', 'data/Machine']) {
  mkdirSync(join(data, dir), { recursive: true });
  writeFileSync(join(data, dir, 'settings.json'), JSON.stringify(settings, null, 2));
}
const exts = join(work, 'extensions');
execFileSync(join(ovs, 'bin/openvscode-server'), ['--extensions-dir', exts, '--server-data-dir', data, '--install-extension', resolve('dist-package/sandscale.vsix')], { stdio: 'inherit' });
const server = spawn(join(ovs, 'bin/openvscode-server'), ['--port', '41731', '--host', '127.0.0.1', '--without-connection-token', '--extensions-dir', exts, '--server-data-dir', data, '--user-data-dir', join(data, 'data')], {
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
  env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
});
server.stdout.on('data', (d) => process.env.DEBUG && process.stdout.write(d));
server.stderr.on('data', (d) => process.env.DEBUG && process.stderr.write(d));
await new Promise((r) => setTimeout(r, 3000));

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:41731' });
const page = await context.newPage();
const shot = async (name) => {
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(out, `${name}.png`) });
  console.log(`shot ${name}`);
};
const palette = async (title) => {
  await page.keyboard.press('F1');
  await page.waitForSelector('.quick-input-widget:not([style*="display: none"]) input');
  await page.keyboard.type(title);
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
};
const escape = async () => {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
};
const row = (text) => page.locator('.monaco-list-row', { hasText: text }).first();

try {
  await page.goto(`http://127.0.0.1:41731/?folder=${encodeURIComponent(folder)}`);
  await page.waitForSelector('.activitybar', { timeout: 60_000 });
  await page.waitForTimeout(4000);
  if (process.env.DEBUG_SHOT) await page.screenshot({ path: join(out, '00-debug.png') });
  // Trust the sample folder (Run here is off in an untrusted folder).
  const trust = page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Yes, I trust the authors' });
  if (await trust.count()) await trust.first().click();
  await page.waitForTimeout(800);
  // User settings live in the browser for VS Code for the Web: write them through the settings editor.
  await palette('Preferences: Open User Settings (JSON)');
  await page.waitForTimeout(1500);
  await page.evaluate((text) => navigator.clipboard.writeText(text), JSON.stringify(settings, null, 2));
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Control+V');
  await page.keyboard.press('Control+S');
  await page.waitForTimeout(800);
  await page.reload();
  await page.waitForSelector('.activitybar', { timeout: 60_000 });
  await page.waitForTimeout(5000);
  for (const sel of ['.notifications-toasts .codicon-notifications-clear-all']) await page.locator(sel).first().click().catch(() => undefined);
  await page.keyboard.press('Control+K');
  await page.keyboard.press('W');
  await page.locator('.part.auxiliarybar .codicon-close, .part.auxiliarybar [aria-label^="Hide"]').first().click().catch(() => undefined);
  // A wider side bar, so the view's descriptions show.
  const sash = page.locator('.monaco-sash.vertical').first();
  const box = await sash.boundingBox().catch(() => null);
  if (box) {
    await page.mouse.move(box.x + box.width / 2, 400);
    await page.mouse.down();
    await page.mouse.move(box.x + 140, 400, { steps: 5 });
    await page.mouse.up();
  }
  if (process.env.DEBUG_SHOT) await page.screenshot({ path: join(out, '00-debug2.png') });
  // 1. Signed out: the welcome view.
  await page.locator('.activitybar .action-item[aria-label="Sandscale"], .activitybar a[aria-label="Sandscale"]').first().click();
  await shot('01-signed-out');
  // 2. Sign in with a code.
  await palette('Sandscale: Sign In with a Code');
  await page.waitForTimeout(800);
  await shot('02-sign-in-code');
  await page.waitForFunction(() => (() => { const t = document.querySelector('.statusbar')?.textContent ?? ''; return t.includes('Sandscale') && !t.includes('Sign in'); })(), null, { timeout: 30_000 });
  await page.locator('.notifications-toasts .codicon-notifications-clear-all, .notification-toast .codicon-close').first().click().catch(() => undefined);
  await escape();
  // 3. The view with every section.
  await shot('03-view');
  // 4. A sandbox expanded: files, ports, commands.
  await row('web-preview').click();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(800);
  await row('Files').click();
  await page.keyboard.press('ArrowRight');
  await row('Ports and previews').click();
  await page.keyboard.press('ArrowRight');
  await row('Commands').click();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(1200);
  await shot('04-sandbox-expanded');
  // 5. The context menu of a sandbox.
  await row('api-tests').click({ button: 'right' });
  await page.waitForTimeout(600);
  await shot('05-sandbox-menu');
  await escape();
  // 6. A file from the sandbox.
  await row('README.md').click();
  await page.waitForTimeout(1200);
  await shot('06-file');
  // 7. A command's output.
  await row('pytest -q tests/test_api.py').click();
  await page.waitForTimeout(1200);
  await shot('07-command-output');
  // 8. A terminal in a sandbox.
  await row('api-tests').click({ button: 'right' });
  await page.locator('.context-view .action-label', { hasText: 'Open Terminal' }).first().click();
  await page.waitForTimeout(2000);
  await shot('08-terminal');
  // 9. Plan and usage.
  await palette('Sandscale: Show Plan and Usage');
  await shot('09-plan-and-usage');
  await escape();
  // 10. Notices.
  await palette('Sandscale: Show Notices');
  await page.waitForTimeout(800);
  await shot('10-notices');
  await escape();
  // 11. Run this file.
  await page.keyboard.press('Control+P');
  await page.keyboard.type('main.py');
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1200);
  await palette('Sandscale: Run This File in Sandscale');
  await page.waitForTimeout(3500);
  await shot('11-run-file');
  // 12. Test Explorer.
  await page.keyboard.press('Control+`');
  await palette('View: Show Testing');
  await page.waitForTimeout(2500);
  await shot('12-test-explorer');
  // 13. Tests run in Sandscale: one failure, at its line.
  await palette('Test: Run All Tests');
  await page.waitForTimeout(6000);
  await page.keyboard.press('Control+P');
  await page.keyboard.type('test_auth.py');
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2000);
  await shot('13-test-results');
  // 14. MCP registration.
  await palette('Sandscale: Add the Sandscale MCP Server');
  await page.waitForTimeout(1500);
  await shot('14-mcp');
  // 15. New sandbox.
  await palette('Sandscale: New Sandbox');
  await page.waitForTimeout(1500);
  await shot('15-new-sandbox');
  await escape();
  // 16. Open a workspace remotely (this browser editor has no Remote SSH extension: it says so).
  await palette('View: Show Sandscale');
  await page.waitForTimeout(800);
  await row('monorepo-dev').click({ button: 'right' });
  await page.waitForTimeout(600);
  await shot('16-workspace-menu');
  await page.locator('.context-view .action-label', { hasText: 'Open in a New Window' }).first().click().catch(() => undefined);
  await page.waitForTimeout(1500);
  await shot('17-open-remote');
  // 18. A build host lease's menu.
  await row('release build').click({ button: 'right' });
  await page.waitForTimeout(600);
  await shot('18-lease-menu');
  await escape();
  // 19. Signed out again.
  await palette('Sandscale: Sign Out');
  await page.waitForTimeout(1500);
  await shot('19-signed-out-again');
} finally {
  await browser.close();
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    server.kill();
  }
  await mock.close();
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
