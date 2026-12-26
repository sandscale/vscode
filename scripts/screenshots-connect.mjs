// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of "Connect Sandscale to This IDE's Agent": detect, diff, ask, written, undo. The built
// .vsix is installed in openvscode-server (VS Code in the browser) and driven by Playwright in
// Chromium. With PRODUCT=vscodium the same server runs from a copy whose product configuration
// (product.json and the copy inlined in its bundles) carries VSCodium's own nameShort and nameLong
// ("VSCodium") and urlProtocol ("vscodium"), as VSCodium's prepare_vscode.sh sets them, so the
// extension sees what it sees in VSCodium. It is not a VSCodium build: no VSCodium server runs here.
// PRODUCT=kiro does the same with Kiro's name and its kiro:// scheme (kiro.dev/docs/mcp); it is not
// Kiro either, only what the extension reads of it. The server's HOME is
// a temporary folder: nothing outside it is written.
//
//   OVS=/path/to/openvscode-server-v1.109.5-linux-x64 [PRODUCT=vscodium] node scripts/screenshots-connect.mjs <out dir>
//
// The .vsix is built first with npm run package.

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const product = process.env.PRODUCT ?? 'vscode';
const out = resolve(process.argv[2] ?? `screenshots/connect/${product}`);
let ovs = process.env.OVS;
if (!ovs) throw new Error('set OVS to an openvscode-server directory');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');

mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'sandscale-connect-shots-'));
// What each stand-in carries as its product identity: [nameLong, urlProtocol, the MCP file to show].
const identities = { vscodium: ['VSCodium', 'vscodium', '.vscode/mcp.json'], kiro: ['Kiro', 'kiro', '.kiro/steering/sandscale.md'] };
const identity = identities[product];
if (identity) {
  const copy = join(work, 'server');
  execFileSync('cp', ['-al', ovs, copy]);
  const p = JSON.parse(readFileSync(join(copy, 'product.json'), 'utf8'));
  Object.assign(p, { nameShort: identity[0], nameLong: identity[0], urlProtocol: identity[1] });
  rmSync(join(copy, 'product.json'));
  writeFileSync(join(copy, 'product.json'), JSON.stringify(p, null, 2));
  // The built server also carries its product configuration inlined in its bundles: the same three
  // values there (each file rewritten as a new file, so the original server is untouched).
  for (const f of ['out/server-main.js', 'out/vs/code/browser/workbench/workbench.js', 'out/vs/workbench/api/node/extensionHostProcess.js', 'out/vs/workbench/api/worker/extensionHostWorkerMain.js', 'out/vs/platform/terminal/node/ptyHostMain.js']) {
    const text = readFileSync(join(copy, f), 'utf8')
      .replace(/(\bnameShort"?:)"OpenVSCode Server"/g, `$1"${identity[0]}"`)
      .replace(/(\bnameLong"?:)"OpenVSCode Server"/g, `$1"${identity[0]}"`)
      .replace(/(\burlProtocol"?:)"openvscode-server"/g, `$1"${identity[1]}"`);
    rmSync(join(copy, f));
    writeFileSync(join(copy, f), text);
  }
  ovs = copy;
}
const home = join(work, 'home');
mkdirSync(home, { recursive: true });

// A project that already has an MCP file with another server and instructions of its own.
const folder = join(work, 'payments-api');
mkdirSync(join(folder, '.vscode'), { recursive: true });
mkdirSync(join(folder, '.github'), { recursive: true });
writeFileSync(join(folder, '.vscode', 'mcp.json'), JSON.stringify({ servers: { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } } }, null, 2) + '\n');
writeFileSync(join(folder, '.mcp.json'), JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } } }, null, 2) + '\n');
writeFileSync(join(folder, '.github', 'copilot-instructions.md'), '# payments-api\n\nUse pytest for tests. Keep handlers small.\n');
writeFileSync(join(folder, 'AGENTS.md'), '# payments-api\n\nRun `make lint` before you commit.\n');
writeFileSync(join(folder, 'main.py'), 'print("payments-api")\n');
execFileSync('git', ['init', '-q'], { cwd: folder });
// Every file of the folder (but .git) with its SHA-256, to show Undo puts the folder back exactly.
const snapshot = (dir, rel = '') => readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) =>
  e.name === '.git' ? [] : e.isDirectory() ? snapshot(dir, join(rel, e.name)) : [`${join(rel, e.name)} ${createHash('sha256').update(readFileSync(join(dir, rel, e.name))).digest('hex')}`],
).sort();
const before = snapshot(folder).join('\n');

const data = join(work, 'server-data');
const settings = {
  'sandscale.apiUrl': 'http://127.0.0.1:9',
  'sandscale.signInUrl': 'http://127.0.0.1:9',
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'security.workspace.trust.enabled': false,
  'http.proxySupport': 'off',
  'telemetry.telemetryLevel': 'off',
  'extensions.ignoreRecommendations': true,
  'window.commandCenter': false,
  'chat.disableAIFeatures': true,
  'diffEditor.renderSideBySide': true,
};
for (const dir of ['data/User', 'data/Machine']) {
  mkdirSync(join(data, dir), { recursive: true });
  writeFileSync(join(data, dir, 'settings.json'), JSON.stringify(settings, null, 2));
}
const env = { ...process.env, HOME: home, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
const exts = join(work, 'extensions');
execFileSync(join(ovs, 'bin/openvscode-server'), ['--extensions-dir', exts, '--server-data-dir', data, '--install-extension', resolve('dist-package/sandscale.vsix')], { stdio: 'inherit', env });
const port = { vscode: 41740, vscodium: 41741, kiro: 41742 }[product] ?? 41749;
const server = spawn(join(ovs, 'bin/openvscode-server'), ['--port', String(port), '--host', '127.0.0.1', '--without-connection-token', '--extensions-dir', exts, '--server-data-dir', data, '--user-data-dir', join(data, 'data')], {
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
  env,
});
server.stdout.on('data', (d) => process.env.DEBUG && process.stdout.write(d));
server.stderr.on('data', (d) => process.env.DEBUG && process.stderr.write(d));
await new Promise((r) => setTimeout(r, 3000));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://127.0.0.1:${port}` });
const page = await context.newPage();
const shot = async (name) => {
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(out, `${name}.png`) });
  console.log(`shot ${product}/${name}`);
};
const palette = async (title, enter = true) => {
  await page.keyboard.press('F1');
  await page.waitForSelector('.quick-input-widget:not([style*="display: none"]) input');
  await page.keyboard.type(title);
  await page.waitForTimeout(600);
  if (enter) await page.keyboard.press('Enter');
};
const dialogButton = (text) => page.locator('.monaco-dialog-box .monaco-button', { hasText: text }).first();
const clearToasts = async () => {
  await page.locator('.notifications-toasts .codicon-notifications-clear-all, .notification-toast .codicon-close').first().click().catch(() => undefined);
};

try {
  await page.goto(`http://127.0.0.1:${port}/?folder=${encodeURIComponent(folder)}`);
  await page.waitForSelector('.activitybar', { timeout: 60_000 });
  await page.waitForTimeout(5000);
  const trust = page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Yes, I trust the authors' });
  if (await trust.count()) await trust.first().click();
  await clearToasts();
  await page.locator('.part.auxiliarybar .codicon-close, .part.auxiliarybar [aria-label^="Hide"]').first().click().catch(() => undefined);
  await page.locator('.activitybar .action-item[aria-label="Sandscale"], .activitybar a[aria-label="Sandscale"]').first().click();
  await page.waitForTimeout(1000);
  // 1. Detect: the command in the palette; the editor's name in its About.
  await palette('Sandscale: Connect Sandscale', false);
  await shot('01-command');
  await page.keyboard.press('Enter');
  // 2. The diff of each file, and 3. the question, naming the editor it recognized.
  await page.waitForSelector('.monaco-dialog-box', { timeout: 20_000 });
  await shot('02-diff-and-ask');
  // Look at the diff behind the question: Cancel first (nothing is written), then run it again.
  await dialogButton('Cancel').click();
  await page.waitForTimeout(800);
  await shot('03-cancelled-nothing-written');
  await clearToasts();
  await palette('Sandscale: Connect Sandscale to This');
  await page.waitForSelector('.monaco-dialog-box', { timeout: 20_000 });
  await dialogButton('Write Files').click();
  await page.waitForTimeout(1500);
  // 4. Written: the files as they are now.
  await page.keyboard.press('Control+P');
  // A file this editor's target writes in the folder: VSCodium's .vscode/mcp.json (servers), VS
  // Code's workspace-root .mcp.json (mcpServers), Kiro's steering file, as agent-targets.json names them.
  await page.keyboard.type(identity ? identity[2] : '.mcp.json');
  await page.waitForTimeout(600);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1200);
  await shot('04-written');
  // 5. Other agents of the folder.
  await clearToasts();
  await palette('Sandscale: Connect Other Agents');
  await page.waitForTimeout(1200);
  await shot('05-other-agents');
  await page.keyboard.press('Escape');
  // 6. Undo asks, then 7. puts every file back.
  await palette('Sandscale: Undo Connecting');
  await page.waitForSelector('.monaco-dialog-box', { timeout: 20_000 });
  await shot('06-undo-ask');
  await dialogButton('Undo').click();
  await page.waitForTimeout(1500);
  await shot('07-undone');
} finally {
  await browser.close();
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    server.kill();
  }
  const after = snapshot(folder).join('\n');
  console.log(after === before ? `undo: the folder is byte for byte as before (${before.split('\n').length} files)` : `undo: the folder DIFFERS from before:\n${before}\n---\n${after}`);
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
