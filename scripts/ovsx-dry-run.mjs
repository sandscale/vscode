// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// A publish dry run for Open VSX: runs the real `ovsx publish` client with the built .vsix against a
// local stand-in registry on 127.0.0.1 that records the upload and publishes nothing. It shows ovsx
// accepts the package as it is (manifest, license, repository, icon) and that the bytes it would
// send are the .vsix. No token: ovsx gets the placeholder "dry-run", which the stand-in ignores.
//
//   node scripts/ovsx-dry-run.mjs dist-package/sandscale.vsix

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const vsix = process.argv[2];
if (!vsix) throw new Error('usage: ovsx-dry-run.mjs <file.vsix>');
const want = createHash('sha256').update(readFileSync(vsix)).digest('hex');
const seen = [];
let uploaded;
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    seen.push(`${req.method} ${url.pathname}`);
    if (req.method === 'POST' && url.pathname === '/api/-/publish') {
      uploaded = Buffer.concat(chunks);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ namespace: 'sandscale', name: 'sandscale', version: '0.0.0-dry-run', files: {} }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const registry = `http://127.0.0.1:${server.address().port}`;
try {
  const { stdout, stderr } = await promisify(execFile)('npx', ['--no-install', 'ovsx', 'publish', vsix, '--registryUrl', registry, '--pat', 'dry-run'], {
    env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', HTTPS_PROXY: '', HTTP_PROXY: '', https_proxy: '', http_proxy: '' },
  });
  process.stdout.write(stdout + stderr);
} finally {
  server.close();
}
const got = uploaded ? createHash('sha256').update(uploaded).digest('hex') : 'nothing';
console.log(`registry calls: ${seen.join(', ')}`);
if (got !== want) {
  console.error(`FAIL ovsx uploaded ${got}, the .vsix is ${want}`);
  process.exit(1);
}
console.log(`ok ovsx accepted ${vsix} and would upload it unchanged (sha256 ${want}); nothing was published`);
