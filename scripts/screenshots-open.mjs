// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of Open in VS Code (dark and light) and the frames of its short recording, with the
// real Remote SSH extension connecting to a real sshd on this computer that stands for the sandbox.
// REMOTE_SSH_EXTENSIONS is an extensions folder with ms-vscode-remote.remote-ssh in it. Writes
// README.md and src/orders.py in /workspace of this computer and leaves them: for a throwaway machine.
//
//   REMOTE_SSH_EXTENSIONS=... xvfb-run -a node scripts/screenshots-open.mjs <out dir> <dark|light> [frames dir]

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from './shots.mjs';

if (existsSync('/workspace/.git')) throw new Error('/workspace is in use');
const home = join(mkdtempSync(join(tmpdir(), 'open-')), 'ada');
mkdirSync(home);
mkdirSync('/workspace/src', { recursive: true });
writeFileSync('/workspace/README.md', '# Orders API\n\nLists and creates orders.\n');
writeFileSync('/workspace/src/orders.py', 'from dataclasses import dataclass\n\n\n@dataclass\nclass Order:\n    id: int\n    item: str\n    paid: bool = False\n\n\ndef unpaid(orders: list[Order]) -> list[Order]:\n    return [o for o in orders if not o.paid]\n');
const s = await start({
  name: 'orders-api',
  open: 'orders.py',
  files: { 'orders.py': 'def unpaid(orders):\n    return [o for o in orders if not o.paid]\n', 'README.md': '# Orders API\n' },
  extensionsDir: process.env.REMOTE_SSH_EXTENSIONS,
  env: { HOME: home },
  settings: { 'remote.SSH.configFile': join(home, '.ssh', 'config'), 'remote.SSH.useLocalServer': false, 'window.restoreWindows': 'none', 'window.dialogStyle': 'custom', 'window.titleBarStyle': 'custom' },
});
const { page, pause, mock } = s;
const sshd = new s.RealSsh();
mock.ssh = sshd;
mock.sandboxes = [
  { id: 'sbx_9f2c1a', name: 'orders-api', status: 'running', template: 'builtin:python', cpu_count: 2, mem_mb: 4096, ttl_seconds: 3600, started_at: new Date(Date.now() - 12 * 60_000).toISOString(), region: 'us1' },
  { id: 'sbx_41be7d', name: 'web-preview', status: 'running', template: 'builtin:node', cpu_count: 4, mem_mb: 8192, ttl_seconds: 7200, started_at: new Date(Date.now() - 48 * 60_000).toISOString(), region: 'us1' },
];
const list = page.locator('.quick-input-widget');
await s.signIn();
s.record(true);
await s.palette('Sandscale: Open in VS Code');
await list.locator('text=web-preview').waitFor();
await pause(900);
await s.shot('01-list');
await list.locator('text=data-notebooks').click();
await page.mouse.move(900, 500);
await pause(700);
await s.shot('02-start-a-stopped-workspace');
await list.locator('.codicon-quick-input-back, .codicon-arrow-left').first().click();
await pause(500);
await list.locator('.quick-input-list-label, .label-name', { hasText: 'orders-api' }).first().click();
await page.locator('.monaco-dialog-box').waitFor();
await pause(800);
await s.shot('03-asks-once');
const second = s.app.waitForEvent('window', { timeout: 30_000 });
await page.locator('.monaco-dialog-box a.monaco-button, .monaco-dialog-box .monaco-text-button', { hasText: 'Add' }).first().click();
const win = await second;
await s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.setSize(1180, 720)));
await win.waitForSelector('.monaco-workbench', { timeout: 30_000 });
s.record(false);
s.record(true, win);
const remote = async (id) => win.screenshot({ path: join(process.argv[2], `${id}-${s.theme}.png`) });
const file = win.locator('.monaco-list-row', { hasText: 'README.md' }).first();
// Remote SSH asks once per new host what it is.
const linux = win.locator('.quick-input-widget .monaco-list-row', { hasText: 'Linux' });
await linux.waitFor({ timeout: 30_000 });
await pause(800);
await linux.click();
await file.waitFor({ timeout: 80_000 }).catch(async (e) => {
  await remote('x-failed');
  throw e;
});
await pause(1000);
await file.click().catch(() => undefined);
await win.locator('.monaco-editor .view-line').first().click().catch(() => undefined);
await win.keyboard.press('Control+End');
await win.keyboard.type('Written in the sandbox.\n', { delay: 25 });
await win.keyboard.press('Control+S');
await s.until(() => readFileSync('/workspace/README.md', 'utf8').includes('Written in the sandbox.'));
console.log('in the box:', JSON.stringify(readFileSync('/workspace/README.md', 'utf8')), 'certificates used:', sshd.keyIds.length);
await pause(1200);
await remote('04-opened');
await s.record(false);
mock.sshPolicy.enabled = false;
await page.bringToFront();
await s.palette('Sandscale: Open in VS Code');
await list.locator('text=turns SSH off').first().waitFor();
await pause(600);
await s.shot('05-ssh-turned-off');
await page.keyboard.press('Escape');
mock.hook = async (_q, res) => (res.writeHead(503).end('{}'), true);
await s.palette('Sandscale: Open in VS Code');
await list.locator('text=not reachable').first().waitFor({ timeout: 30_000 });
await pause(400);
await s.shot('06-not-reachable');
await page.keyboard.press('Escape');
await s.end();
sshd.close();
