// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// What the screenshot scripts share: a real VS Code with this extension under xvfb, driven with
// Playwright, against the stand-in API with sandboxes that really run. Fake data only.

import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
export const playwright = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');

/** Arguments: <out dir> <dark|light> [frames dir]. `files` are the folder's, `open` the one shown, `extensionsDir` one with other extensions. */
export async function start({ name, files, open, settings = {}, extensionsDir, env = {} }) {
  const out = resolve(process.argv[2] ?? 'shots');
  const theme = process.argv[3] === 'light' ? 'light' : 'dark';
  const frames = process.argv[4] ? resolve(process.argv[4]) : undefined;
  const vscodeDir = resolve('.vscode-test');
  const newest = readdirSync(vscodeDir).filter((d) => d.startsWith('vscode-linux')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1) ?? '';
  mkdirSync(out, { recursive: true });
  if (frames) mkdirSync(frames, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'sandscale-shots-'));
  await build({ stdin: { contents: "export * from './test/mock-api'; export * from './test/real-boxes'; export * from './test/real-ssh';", resolveDir: '.', loader: 'ts' }, bundle: true, outfile: join(work, 'mock.cjs'), format: 'cjs', platform: 'node', target: 'node20', external: ['bufferutil', 'utf-8-validate'] });
  const { MockSandscale, RealBoxes, RealSsh } = require(join(work, 'mock.cjs'));
  const mock = new MockSandscale({ devicePolls: 0 });
  mock.sandboxes = [];
  mock.notices = [];
  const origin = await mock.start();
  const boxes = new RealBoxes(mock);
  const folder = join(work, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(folder, rel, '..'), { recursive: true });
    writeFileSync(join(folder, rel), text);
  }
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
      ...settings,
    }),
  );
  const app = await playwright._electron.launch({
    executablePath: join(vscodeDir, newest, 'code'),
    args: [folder, ...(open ? ['--goto', join(folder, open)] : []), `--extensionDevelopmentPath=${resolve('.')}`, `--user-data-dir=${user}`, `--extensions-dir=${extensionsDir ?? join(work, 'ext')}`, '--no-sandbox', '--disable-gpu', '--password-store=basic', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--force-device-scale-factor=2'],
    env: { ...process.env, ...env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
  });
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow, shell }) => {
    BrowserWindow.getAllWindows()[0]?.setSize(1180, 720);
    // No browser here: the sign-in page of the stand-in answers by itself; other addresses are kept.
    globalThis.opened = [];
    shell.openExternal = async (url) => {
      globalThis.opened.push(url);
      await fetch(url).catch(() => undefined);
    };
  });
  await page.waitForSelector(open ? '.monaco-editor' : '.monaco-workbench', { timeout: 30_000 });
  const pause = (ms) => page.waitForTimeout(ms);
  await pause(3500);
  let n = 0;
  let recording = false;
  let recorder;
  let film = page;
  const s = {
    app, page, mock, boxes, RealSsh, folder, origin, theme, frames, pause,
    async shot(id, clip) {
      await page.screenshot({ path: join(out, `${id}-${theme}.png`), ...(clip ? { clip } : {}) });
    },
    /** Records frames five times a second, of another page when one is given. */
    record(on, from = page) {
      film = from;
      if (!frames || on === recording) return recorder;
      recording = on;
      if (on)
        recorder = (async () => {
          while (recording) {
            const at = Date.now();
            await film.screenshot({ path: join(frames, `f${String(n++).padStart(4, '0')}.png`), scale: 'css' }).catch(() => undefined);
            await pause(Math.max(0, 200 - (Date.now() - at)));
          }
        })();
      return recorder;
    },
    async palette(text, enter = true) {
      await page.keyboard.press('F1');
      await pause(500);
      await page.keyboard.type(text, { delay: 15 });
      await pause(800);
      if (enter) await page.keyboard.press('Enter');
    },
    async until(what, ms = 20_000) {
      const end = Date.now() + ms;
      while (!(await what())) {
        if (Date.now() > end) return console.log(`waited too long: ${what}`);
        await pause(50);
      }
    },
    async signIn() {
      await s.palette('Sandscale: Sign in with a code');
      await s.until(() => mock.requests.some((r) => r.path.startsWith('/oauth2/userinfo')));
      await pause(800);
      await s.palette('Notifications: Clear All Notifications');
      await pause(500);
    },
    async end() {
      await s.record(false);
      await app.close();
      boxes.close();
      await mock.close().catch(() => undefined);
    },
  };
  return s;
}
