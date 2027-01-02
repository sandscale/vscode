// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of the services of a box connected by themselves (dark and light).
//
//   xvfb-run -a node scripts/screenshots-connect-local.mjs <out dir> <dark|light>

import { start } from './shots.mjs';

const s = await start({
  name: 'demo-shop',
  open: 'app.py',
  files: {
    'app.py': 'print("shop")\n',
    '.devcontainer/devcontainer.json': JSON.stringify(
      { image: 'debian', customizations: { sandscale: { services: [{ port: 5432, kind: 'postgres', user: 'app', database: 'shop' }, { port: 6379, kind: 'redis' }, { port: 3000, name: 'web', kind: 'http' }] } } },
      null,
      2,
    ),
  },
});
const { page, pause, mock, boxes } = s;
await s.signIn();
await page.keyboard.press('Control+1');
await s.palette('Sandscale: Run this file in Sandscale');
await s.until(() => boxes.commands.length > 0);
await page.waitForSelector('text=Connect automatically', { timeout: 20_000 }).catch(() => console.log('no question'));
await pause(800);
await s.shot('01-asked-once');
await page.locator('a.monaco-button', { hasText: 'Connect automatically' }).click();
await s.until(() => mock.exposures.length >= 3);
await pause(1500);
await s.shot('02-status-bar');
await s.palette('Sandscale: Connected Services');
await pause(900);
await s.shot('03-connected-services');
await page.keyboard.press('Escape');
await s.palette('Sandscale: Focus on Resources View');
await pause(1500);
const row = (text) => page.locator('.monaco-list-row', { hasText: text }).first();
await row('python').click();
await pause(900);
await row('Forwarded ports').click();
await pause(900);
await row('postgres').hover();
await pause(900);
await s.shot('04-forwarded-ports');
await s.end();
