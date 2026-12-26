// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of Run in Sandscale (dark and light) and the frames of its short recording, in a real
// VS Code under xvfb, against the stand-in API with sandboxes that really run. Fake data only.
//
//   xvfb-run -a node scripts/screenshots-run.mjs <out dir> <dark|light> [frames dir]
//   PLAYWRIGHT_MODULE=/path/to/node_modules/playwright-core

import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const out = resolve(process.argv[2] ?? 'run-shots');
const theme = process.argv[3] === 'light' ? 'light' : 'dark';
const frames = process.argv[4] ? resolve(process.argv[4]) : undefined;
const vscodeDir = resolve('.vscode-test');
const codeRoot = join(vscodeDir, readdirSync(vscodeDir).filter((d) => d.startsWith('vscode-linux')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1) ?? '');
const { _electron: electron } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
mkdirSync(out, { recursive: true });
if (frames) mkdirSync(frames, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'sandscale-run-'));
await build({ stdin: { contents: "export * from './test/mock-api'; export * from './test/real-boxes';", resolveDir: '.', loader: 'ts' }, bundle: true, outfile: join(work, 'mock.cjs'), format: 'cjs', platform: 'node', target: 'node20', external: ['bufferutil', 'utf-8-validate'] });
const { MockSandscale, RealBoxes } = require(join(work, 'mock.cjs'));
const mock = new MockSandscale({ devicePolls: 0 });
mock.sandboxes = [];
mock.notices = [];
const origin = await mock.start();
const boxes = new RealBoxes(mock);

const folder = join(work, 'demo-api');
const put = (rel, text) => {
  mkdirSync(join(folder, rel, '..'), { recursive: true });
  writeFileSync(join(folder, rel), text);
};
put(
  'prices.py',
  `import time

ITEMS = {"pen": 3, "book": 12, "lamp": 40}


def total(basket):
    return sum(ITEMS[name] * count for name, count in basket.items())


for n in range(1, 7):
    print(f"basket {n}: {total({'pen': n, 'book': 1})}", flush=True)
    time.sleep(0.7)
print("done")
`,
);
put('Makefile', 'test:\n\tpython3 -m pytest\nlint:\n\truff check .\n');
put('package.json', JSON.stringify({ name: 'demo-api', private: true, scripts: { test: 'vitest run', build: 'vite build' } }, null, 2));
put('README.md', '# Demo\n');
put('.env', 'EXAMPLE=stays here\n');
put('certs/local.pem', 'example\n');
put('node_modules/dep/index.js', '');
put('docs/intro.mov', 'x'.repeat(3000));
put('.gitignore', 'node_modules/\n');
put('.sandscaleignore', '*.mov\n');
for (const f of ['orders', 'users', 'stock']) put(`api/${f}.py`, `NAME = "${f}"\n`.repeat(40));
put('.vscode/tasks.json', JSON.stringify({ version: '2.0.0', tasks: [{ label: 'unit tests', type: 'shell', command: 'python3 -m pytest -q' }, { label: 'watch', type: 'process', command: 'node' }, { label: 'unit tests (Sandscale)', type: 'sandscale', task: 'unit tests' }] }, null, 2));
put('.vscode/launch.json', JSON.stringify({ version: '0.2.0', configurations: [{ type: 'sandscale', request: 'launch', name: 'Run in Sandscale', program: '${file}' }] }, null, 2));

const user = join(work, 'user');
mkdirSync(join(user, 'User'), { recursive: true });
writeFileSync(
  join(user, 'User', 'settings.json'),
  JSON.stringify({
    'sandscale.apiUrl': origin,
    'sandscale.signInUrl': origin,
    'sandscale.consoleUrl': origin,
    'workbench.colorTheme': theme === 'light' ? 'Default Light Modern' : 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'window.commandCenter': false,
    'chat.disableAIFeatures': true,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'extensions.ignoreRecommendations': true,
    'debug.openDebug': 'neverOpen',
    'debug.internalConsoleOptions': 'openOnSessionStart',
  }),
);
const app = await electron.launch({
  executablePath: join(codeRoot, 'code'),
  args: [folder, '--goto', join(folder, 'prices.py'), `--extensionDevelopmentPath=${resolve('.')}`, `--user-data-dir=${user}`, `--extensions-dir=${join(work, 'ext')}`, '--no-sandbox', '--disable-gpu', '--password-store=basic', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--force-device-scale-factor=2'],
  env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
});
const page = await app.firstWindow();
await app.evaluate(({ BrowserWindow, shell }) => {
  BrowserWindow.getAllWindows()[0]?.setSize(1180, 720);
  // No browser here: the sign-in page of the stand-in answers by itself.
  shell.openExternal = async (url) => void fetch(url).catch(() => undefined);
});
await page.waitForSelector('.monaco-editor', { timeout: 30_000 });
const pause = (ms) => page.waitForTimeout(ms);
await pause(3500);
const shot = async (name, clip) => {
  await page.screenshot({ path: join(out, `${name}-${theme}.png`), ...(clip ? { clip } : {}) });
  console.log(`shot ${name}-${theme}`);
};
let recording = frames !== undefined;
let n = 0;
const recorder = (async () => {
  while (recording) {
    const at = Date.now();
    await page.screenshot({ path: join(frames, `f${String(n++).padStart(4, '0')}.png`), scale: 'css' }).catch(() => undefined);
    await pause(Math.max(0, 200 - (Date.now() - at)));
  }
})();
const palette = async (text, enter = true) => {
  await page.keyboard.press('F1');
  await pause(500);
  await page.keyboard.type(text, { delay: 15 });
  await pause(800);
  if (enter) await page.keyboard.press('Enter');
};
const terminal = (text, ms = 30_000) => page.waitForFunction((t) => (document.querySelector('.xterm-accessibility-tree, .xterm-rows')?.textContent ?? '').includes(t), text, { timeout: ms }).catch(() => console.log(`not seen in the terminal: ${text}`));

await palette('Notifications: Clear All Notifications');
await pause(500);
// Signed out: the run signs in first and goes on.
await palette('Sandscale: Run this file in Sandscale');
await until(() => boxes.commands.length > 0);
await pause(2200);
await shot('01-run-output');
await until(() => boxes.runs.size > 0 && [...boxes.runs.values()].at(-1).exit !== undefined);
await pause(1200);
await shot('02-run-ended');
await page.locator('.xterm').first().click();
await page.keyboard.type('r');
await until(() => boxes.commands.length > 1);
await pause(2000);
await palette('Sandscale: Stop run');
await pause(1800);
await shot('03-run-stopped');
recording = false;
await recorder;
await pause(4500);
await shot('04-status-bar', { x: 0, y: 690, width: 780, height: 30 });

await palette('Sandscale: Show what is sent');
await pause(1500);
await shot('05-what-is-sent-pick');
await page.keyboard.press('Enter');
await pause(1500);
await palette('View: Close Panel');
await pause(900);
await shot('06-what-is-sent');
await palette('Sandscale: Run a task in Sandscale');
await pause(3000);
await shot('07-run-a-task');
await page.keyboard.press('Escape');
await page.keyboard.press('Control+p');
await pause(500);
await page.keyboard.type('prices.py');
await pause(700);
await page.keyboard.press('Enter');
await pause(800);
await palette('Debug: Start Debugging');
await pause(1200);
if (boxes.commands.length < 3) await page.keyboard.press('Enter');
await until(() => boxes.commands.length > 2, 15_000);
await pause(3200);
await shot('08-debug-console');
await app.close();
boxes.close();
await mock.close();

async function until(what, ms = 30_000) {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) return console.log('waited too long');
    await pause(50);
  }
}
