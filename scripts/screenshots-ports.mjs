// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of the forwarded ports (dark and light) and the frames of their short recording.
//
//   xvfb-run -a node scripts/screenshots-ports.mjs <out dir> <dark|light> [frames dir]

import { playwright, start } from './shots.mjs';

const page0 = `<!doctype html><title>Demo shop</title><style>body{font:18px system-ui;margin:0;background:#f6f7f9;color:#1c2330}header{background:#22304a;color:#fff;padding:22px 40px;font-size:24px}main{display:flex;gap:20px;padding:40px}div{background:#fff;border-radius:10px;padding:24px;width:200px;box-shadow:0 1px 4px #0002}b{display:block;margin-bottom:8px}</style><header>Demo shop</header><main><div><b>Pen</b>In stock</div><div><b>Notebook</b>In stock</div><div><b>Lamp</b>Back soon</div></main>`;
const s = await start({
  name: 'demo-shop',
  open: 'server.py',
  files: {
    'index.html': page0,
    'server.py': `from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer\n\nPORT = 3000\n\nprint(f"Serving the shop on port {PORT}", flush=True)\nThreadingHTTPServer(("", PORT), SimpleHTTPRequestHandler).serve_forever()\n`,
    'README.md': '# Demo shop\n',
  },
});
const { page, pause, mock, boxes } = s;
await s.signIn();
await page.keyboard.press('Control+1');
s.record(true);
await s.palette('Sandscale: Run this file in Sandscale');
await s.until(() => boxes.commands.length > 0);
await pause(1500);
boxes.listening = [3000];
await page.waitForSelector('text=3000 is open in the box', { timeout: 15_000 }).catch(() => console.log('no hint'));
await pause(900);
await s.shot('01-status-bar-hint');
await s.shot('02-status-bar-hint-close', { x: 0, y: 690, width: 780, height: 30 });
await page.locator('text=3000 is open in the box').click();
await s.until(() => mock.exposures.length > 0);
await pause(900);
await s.palette('Sandscale: Focus on Resources View');
await pause(1500);
const row = (text) => page.locator('.monaco-list-row', { hasText: text }).first();
await row('python').click();
await pause(900);
await row('Forwarded ports').click();
await pause(900);
const forward = row('3000 -> localhost');
await forward.click();
await forward.hover();
await pause(900);
await s.shot('03-forwarded-ports');
await forward.locator('[aria-label^="Sandscale: Open in browser"], [aria-label^="Open in browser"]').first().click();
await s.until(() => s.app.evaluate(() => globalThis.opened.some((u) => u.startsWith('http://localhost'))));
const url = await s.app.evaluate(() => globalThis.opened.find((u) => u.startsWith('http://localhost')));
if (s.frames) {
  const browser = await playwright.chromium.launch();
  const tab = await browser.newPage({ viewport: { width: 1180, height: 720 } });
  await tab.goto(url);
  s.record(true, tab);
  await pause(1800);
  s.record(true, page);
  await pause(300);
  await browser.close();
}
await forward.hover();
await forward.locator('[aria-label^="Sandscale: Share preview link"], [aria-label^="Share preview link"]').first().click();
await s.until(() => mock.links.length > 0);
await pause(1200);
await s.shot('04-team-link-copied');
await pause(1200);
await s.record(false);
boxes.listening = [3000, 5432, 8000];
await s.palette('Sandscale: Forward a port');
await page.waitForSelector('text=Another port', { timeout: 10_000 }).catch(() => console.log('no picker'));
await pause(600);
await s.shot('05-forward-a-port');
await page.keyboard.press('Escape');
await pause(3000);
await row('Forwarded ports').hover();
mock.refuseConnect = { status: 503, code: 'unavailable', message: 'down' };
await fetch(url).catch(() => undefined);
await pause(1200);
await s.shot('06-reconnecting');
delete mock.refuseConnect;
mock.refuseExpose = { status: 403, code: 'port_not_allowed', message: 'Port 5432 is outside the ports your organization allows (1024-5000).' };
const other = row('5432');
await other.hover();
await other.locator('.action-label').first().click();
await pause(1500);
await s.shot('07-refused');
await s.end();
