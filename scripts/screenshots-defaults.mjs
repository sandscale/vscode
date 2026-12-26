// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of the project defaults (dark and light) and the frames of their short recording.
//
//   xvfb-run -a node scripts/screenshots-defaults.mjs <out dir> <dark|light> [frames dir]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { start } from './shots.mjs';

const s = await start({
  name: 'demo-shop',
  open: 'test.js',
  files: {
    'test.js': "const test = require('node:test');\n\ntest('adds up', () => {});\ntest('ships', () => {});\n",
    'package.json': '{ "name": "demo-shop", "private": true }\n',
    '.devcontainer/devcontainer.json': '{\n  // What Dev Containers and Codespaces open\n  "name": "Demo shop",\n  "image": "mcr.microsoft.com/devcontainers/javascript-node:22",\n\n  "customizations": {\n    "vscode": { "extensions": ["dbaeumer.vscode-eslint"] } // the team\'s linter\n  }\n}\n',
  },
});
const { page, pause, boxes } = s;
await s.signIn();
const row = (text) => page.locator('.monaco-list-row', { hasText: text }).first();
const pick = async (text) => {
  await page.locator('.quick-input-widget .monaco-list-row', { hasText: text }).first().click();
  await pause(700);
};
const accept = async () => {
  await page.keyboard.press('Enter');
  await pause(700);
};
s.record(true);
await s.palette('Sandscale: New sandbox from this folder');
await page.waitForSelector('text=builtin:node');
await pause(600);
await pick('builtin:node');
await pick('4 vCPU');
await pick('8 GB');
await s.until(() => boxes.created.length > 0);
await pause(1500);
await s.palette('Notifications: Clear All Notifications');
await s.palette('Sandscale: Focus on Resources View');
await pause(1200);
await row('node ').click();
await pause(1200);
const offer = row('Save these as project defaults');
await page.mouse.move(700, 600);
await pause(300);
await offer.hover();
await pause(2500);
await s.shot('01-offer');
await offer.click();
await page.waitForSelector('text=Write to devcontainer.json');
await page.mouse.move(700, 600);
await pause(1800);
await s.shot('02-diff-and-choice');
await pick('Write to devcontainer.json');
await pause(2500);
await s.shot('03-written');
await s.record(false);
const file = join(s.folder, '.devcontainer', 'devcontainer.json');
await s.palette('View: Close All Editors');
await s.palette('Sandscale: New sandbox', false);
await page.locator('.quick-input-widget .monaco-list-row', { hasText: /New sandbox(?! from)/ }).first().click();
await page.waitForSelector('text=from devcontainer.json');
await pause(600);
await s.shot('04-new-sandbox');
await pick('Advanced options');
await accept();
await s.shot('05-new-sandbox-size');
await page.keyboard.press('Escape');
await pause(500);
writeFileSync(file, '{\n  "image": "debian",\n  "customizations": { "sandscale": { "template": "builtin:node", "network": "open_web" } }\n}\n');
boxes.end(s.mock.sandboxes[0].id);
await s.palette('Sandscale: Run a command in Sandscale');
await pause(1200);
await page.keyboard.type('node --test');
await accept();
await page.waitForSelector('text=Nothing was started').catch(() => console.log('no refusal'));
await pause(1000);
await s.shot('06-wider-network-stops');
await s.palette('Sandscale: Use project network setting');
await pause(1200);
await s.shot('07-use-project-network');
await s.end();
