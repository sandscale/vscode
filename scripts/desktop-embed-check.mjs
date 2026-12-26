// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Open Desktop in a real VS Code, against the stand-in API and a fake desktop page: that the editor
// shows the page in its Simple Browser (a frame inside a webview) only when the page's
// frame-ancestors allow the editor, that the ticket is in the fragment only (the fake desktop's
// server never sees it) and is gone from the page's own address, that the integrated browser of
// recent VS Code opens the same page, and that a page that does not allow the editor is blocked.
//
//   xvfb-run -a node scripts/desktop-embed-check.mjs <out dir> [path to code]
//   PLAYWRIGHT_MODULE=/path/to/node_modules/playwright-core

import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const out = resolve(process.argv[2] ?? 'desktop-embed-out');
const vscodeDir = resolve('.vscode-test');
const codeRoot = process.argv[3] ?? join(vscodeDir, readdirSync(vscodeDir).filter((d) => d.includes('1.151') || d.includes('stable')).sort().at(-1) ?? '');
const { _electron: electron } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
mkdirSync(out, { recursive: true });

const work = mkdtempSync(join(tmpdir(), 'sandscale-desktop-'));
await build({ entryPoints: ['test/mock-api.ts'], bundle: true, outfile: join(work, 'mock.cjs'), format: 'cjs', platform: 'node', target: 'node20' });
const { MockSandscale, DESKTOP_BOX } = require(join(work, 'mock.cjs'));
const mock = new MockSandscale({ devicePolls: 1 });
const apiOrigin = await mock.start(41750);

// The fake desktop host: the page of /ide/<id>, with the frame-ancestors it is told to send.
let ancestors = 'vscode-webview: vscode-file:';
const seen = [];
/** What the page reported from inside its own frame (it only runs where the browser let it load). */
const reports = [];
const desktop = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/__report') {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      reports.push(JSON.parse(b));
      res.writeHead(204).end();
    });
    return;
  }
  seen.push({ url: req.url ?? '', referer: req.headers.referer ?? '', cookie: req.headers.cookie ?? '' });
  if (!(req.url ?? '').startsWith(`/ide/${DESKTOP_BOX}`)) return void res.writeHead(404).end('not found');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors ${ancestors}`,
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  });
  res.end(`<!doctype html><title>Sandscale Desktop</title><body style="margin:0;background:#101010;color:#ddd;font:16px sans-serif"><p id=s>starting</p><script>
    const p = new URLSearchParams(location.hash.slice(1));
    const t = p.get('t') || '';
    history.replaceState(null, '', location.pathname);
    navigator.sendBeacon('/__report', JSON.stringify({ ticketLen: t.length, mode: p.get('v'), hashAfter: location.hash.length, framed: window.top !== window, ancestors: Array.from(location.ancestorOrigins || []) }));
    document.getElementById('s').textContent = 'FAKE-DESKTOP ticket=' + t.length + ' mode=' + (p.get('v') === '1' ? 'watch' : 'control') + ' socket=' + (p.get('u') || '').split('/').slice(0, 3).join('/') + ' hash-after=' + location.hash.length;
  </script>`);
});
await new Promise((r) => desktop.listen(41751, '127.0.0.1', r));
const desktopOrigin = 'http://127.0.0.1:41751';

const folder = join(work, 'project');
mkdirSync(folder, { recursive: true });
const user = join(work, 'user');
mkdirSync(join(user, 'User'), { recursive: true });
const writeSettings = (browser) =>
  writeFileSync(
    join(user, 'User', 'settings.json'),
    JSON.stringify({
      'sandscale.apiUrl': apiOrigin,
      'sandscale.signInUrl': apiOrigin,
      'sandscale.consoleUrl': apiOrigin,
      'sandscale.desktopUrl': desktopOrigin,
      'sandscale.desktopBrowser': browser,
      'workbench.colorTheme': 'Default Dark Modern',
      'workbench.startupEditor': 'none',
      'security.workspace.trust.enabled': false,
      'telemetry.telemetryLevel': 'off',
      'window.commandCenter': false,
      'chat.disableAIFeatures': true,
    }),
  );
writeSettings('simple');

const app = await electron.launch({
  executablePath: join(codeRoot, 'code'),
  args: [folder, `--extensionDevelopmentPath=${resolve('.')}`, `--user-data-dir=${user}`, `--extensions-dir=${join(work, 'ext')}`, '--no-sandbox', '--disable-gpu', '--password-store=basic', '--skip-welcome', '--skip-release-notes', '--disable-telemetry'],
  env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
});
const page = await app.firstWindow();
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 800));
await page.setViewportSize({ width: 1280, height: 800 });
await page.waitForTimeout(5000);

const palette = async (text) => {
  await page.keyboard.press('F1');
  await page.waitForTimeout(400);
  await page.keyboard.type(text);
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
};
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'ok' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
};

await palette('Sandscale: Sign In with a Code');
await page.waitForTimeout(6000);
await palette('Sandscale: Focus on Sandscale View');
await page.waitForTimeout(2500);
// Only Sandboxes is open at first: open Workstations and fold Sandboxes away.
await page.locator('.monaco-list-row', { hasText: 'Sandboxes' }).first().click();
await page.locator('.monaco-list-row', { hasText: 'Workstations' }).first().click();
await page.waitForTimeout(800);

async function openDesktop() {
  const row = page.locator('.monaco-list-row', { hasText: 'browser-agent' }).first();
  await row.waitFor({ timeout: 15000 });
  await row.hover();
  await page.waitForTimeout(500);
  await row.locator('a[aria-label="Open desktop"]').click({ timeout: 10000 });
}
/** Frames of every window and webview the editor has (a webview may be a page of its own). */
const allFrames = () => app.windows().flatMap((w) => w.frames());

// 1. The Simple Browser, a page that allows editors: the desktop shows inside the editor.
mock.desktopRequests.length = 0;
seen.length = 0;
reports.length = 0;
await openDesktop();
await page.waitForTimeout(12000);
if (process.env.DEBUG) console.log('WINDOWS ' + JSON.stringify(app.windows().map((w) => [w.url().slice(0, 60), w.frames().map((f) => f.url().slice(0, 90))])));
const r1 = reports[0];
// Before VS Code's integrated browser the Simple Browser is a webview with an iframe; since, it is a
// top-level view that frame-ancestors does not govern. The check says which one this editor is.
const SIMPLE_IS_FRAME = (r) => r && r.framed === true && r.ancestors.some((a) => a.startsWith('vscode-'));
const frameMode = SIMPLE_IS_FRAME(r1);
console.log(`this editor's Simple Browser is ${frameMode ? 'a frame in a webview' : 'a top-level view'}`);
if (process.env.EXPECT_FRAME === '1') check('the Simple Browser frames the desktop page, which runs inside the editor', reports.length === 1 && frameMode, JSON.stringify(r1));
else check('the Simple Browser shows the desktop page', reports.length === 1 && r1 && r1.ticketLen >= 30, JSON.stringify(r1));
check('the page got the ticket from the fragment', r1 && r1.ticketLen >= 30 && r1.mode === '0');
check('and removed it from its own address', r1 && r1.hashAfter === 0);
check('the desktop host saw no ticket in any request, and no referrer or cookie', seen.length >= 1 && seen.every((r) => !/[A-Za-z0-9_-]{30,}/.test(r.url.replace(DESKTOP_BOX, '')) && r.referer === '' && r.cookie === ''), JSON.stringify(seen.map((r) => r.url)));
check('it was asked for control with the desktop origin, as the signed-in person', mock.desktopRequests.length === 1 && mock.desktopRequests[0].origin === desktopOrigin && mock.desktopRequests[0].view_only === false && mock.desktopRequests[0].bearer);
await page.screenshot({ path: join(out, '01-desktop-in-simple-browser.png') });

// 2. A page that does not allow editors is blocked by the browser itself.
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.focus());
await palette('View: Close All Editors');
await page.waitForTimeout(1000);
ancestors = "'none'";
seen.length = 0;
await openDesktop();
await page.waitForTimeout(6000);
if (frameMode) check('with frame-ancestors none the page is requested but never runs in the editor', seen.some((r) => r.url.startsWith('/ide/')) && reports.length === 1, `reports=${reports.length}`);
else console.log('skipped: frame-ancestors does not govern a top-level view');
await page.screenshot({ path: join(out, '02-blocked-without-ancestors.png') });

// 3. The integrated browser of this VS Code (a top-level view, not a frame) opens the same page.
ancestors = 'vscode-webview: vscode-file:';
writeSettings('auto');
reports.length = 0;
await palette('View: Close All Editors');
await page.waitForTimeout(1000);
seen.length = 0;
await openDesktop();
await page.waitForTimeout(6000);
check('with the setting on auto the editor\'s own browser opens the page', seen.some((r) => r.url.startsWith(`/ide/${DESKTOP_BOX}`)), JSON.stringify(seen.map((r) => r.url)));
// auto: the integrated browser where this editor has one (a top-level view), else the Simple Browser.
check('on auto the page runs in the editor\'s own browser with the ticket from the fragment', reports.length === 1 && reports[0].ticketLen >= 30 && (reports[0].framed === true) === frameMode, JSON.stringify(reports[0]));
check('and again no ticket in any request', seen.every((r) => !/[A-Za-z0-9_-]{30,}/.test(r.url.replace(DESKTOP_BOX, ''))));
await page.screenshot({ path: join(out, '03-integrated-browser.png') });

await app.close();
await new Promise((r) => desktop.close(r));
await mock.close();
if (results.some((r) => !r.ok)) {
  console.error('desktop embed check FAILED');
  process.exit(1);
}
console.log('desktop embed check passed');
