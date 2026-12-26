// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Screenshots of the Test Explorer (dark and light) and the frames of their short recording.
//
//   xvfb-run -a node scripts/screenshots-tests.mjs <out dir> <dark|light> [frames dir]

import { start } from './shots.mjs';

const wait = (ms) => `await new Promise((r) => setTimeout(r, ${ms}));`;
const head = `import assert from 'node:assert/strict';\nimport { describe, it } from 'node:test';\n`;
const suite = (name, tests) => `${head}\ndescribe('${name}', () => {\n${tests.map(([t, body = '', ms = 250]) => `  it('${t}', async () => {\n    ${wait(ms)}${body ? `\n    ${body}` : ''}\n  });\n`).join('')}});\n`;
const s = await start({
  name: 'demo-shop',
  open: 'tests/cart.test.js',
  settings: { 'sandscale.tests.shards': 3, 'testing.automaticallyOpenPeekView': 'failureInVisibleDocument', 'testing.automaticallyOpenTestResults': 'openOnTestStart' },
  files: {
    'package.json': '{"name":"demo-shop","type":"module"}',
    'src/cart.js': 'export const total = (items) => items.reduce((n, i) => n + i.price, 0);\n',
    'tests/cart.test.js': `${head}import { total } from '../src/cart.js';\n\ndescribe('cart', () => {\n  it('is empty at first', () => assert.equal(total([]), 0));\n  it('adds prices', () => assert.equal(total([{ price: 2 }, { price: 3 }]), 5));\n  it('counts quantities', async () => {\n    ${wait(900)}\n    assert.equal(total([{ price: 2, count: 3 }]), 6);\n  });\n});\n`,
    'tests/search.test.js': suite('search', [['finds by name'], ['ignores case'], ['answers nothing for nothing', '', 1200]]),
    'tests/orders.test.js': suite('orders', [['keeps the order'], ['refuses an empty cart', '', 1500]]).replace("  it('refuses", "  it.skip('refunds', () => {});\n  it('refuses"),
    'tests/stock.test.js': suite('stock', [['goes down'], ['never below zero', '', 2200]]),
    'tests/mail.test.js': suite('mail', [['thanks the customer', '', 800]]),
  },
});
const { page, pause, boxes } = s;
await s.signIn();
await page.keyboard.press('Control+1');
await s.palette('Testing: Focus on Test Explorer View');
await pause(1500);
const row = (text) => page.locator('.test-explorer .monaco-list-row', { hasText: text }).first();
await page.locator('.test-explorer .monaco-list').first().click({ position: { x: 100, y: 300 } }).catch(() => undefined);
for (const f of ['tests/cart.test.js', 'cart']) {
  const at = f === 'cart' ? page.locator('.test-explorer .monaco-list-row').filter({ hasText: /^cart/ }).first() : row(f);
  if ((await at.getAttribute('aria-expanded').catch(() => null)) !== 'true') {
    await at.click().catch(() => undefined);
    await page.keyboard.press('ArrowRight');
  }
  await pause(500);
}
await s.shot('01-tests-of-the-folder');
s.record(true);
// The parallel profile from the menu of the folder, as a person picks it.
await row('demo-shop').click({ button: 'right' });
await pause(700);
await page.locator('.monaco-menu .action-label', { hasText: 'Execute Using Profile' }).first().click();
await page.waitForSelector('text=Run in Sandscale (parallel)');
await pause(900);
await page.locator('.quick-input-list .monaco-list-row', { hasText: '(parallel)' }).first().click();
await s.until(() => boxes.forks.length > 0);
await s.until(() => [...boxes.runs.values()].filter((r) => r.chunks.length > 2).length >= 3);
await pause(500);
await s.shot('02-three-boxes-live');
await s.until(() => boxes.copies.length === 0 && boxes.stopped.length > 0);
await pause(2200);
await s.shot('03-results');
await s.palette('Test: Rerun Failed Tests');
await pause(5000);
await s.record(false);
await s.palette('View: Close Panel');
await pause(700);
await page.locator('.editor-group-container').first().click({ position: { x: 300, y: 400 } }).catch(() => undefined);
await s.palette('Test: Go to Next Test Failure');
await pause(1500);
await s.shot('04-expected-and-actual');
await s.end();
