// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Against a real Sandscale (stage): the view's reads and the status line through the SDK, as the
// person the token belongs to. Skipped unless SANDSCALE_E2E_TOKEN holds an access token (never
// committed; read from the environment only, never printed). Optional: SANDSCALE_E2E_API_URL
// (default https://api.sandscale.dev) and SANDSCALE_E2E_ORG_ID.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeClient } from '../src/client';
import type { Session } from '../src/session';
import { statusText } from '../src/status';
import { ResourcesProvider } from '../src/tree';

const token = process.env.SANDSCALE_E2E_TOKEN;

describe('stage end to end', { skip: token ? false : 'SANDSCALE_E2E_TOKEN is not set' }, () => {
  const orgId = process.env.SANDSCALE_E2E_ORG_ID;
  const session = {
    user: { sub: 'e2e', email: '', name: '', ...(orgId ? { orgId } : {}) },
    token: async () => token ?? '',
    invalidateAccess: () => undefined,
  } as unknown as Session;
  const client = () => makeClient(session, { apiUrl: process.env.SANDSCALE_E2E_API_URL ?? 'https://api.sandscale.dev' }, '0.1.0');

  it('reads the plan and usage for the status bar', async () => {
    const caps = await client().capabilities();
    assert.ok(statusText(caps, 0).text.length > 0);
  });

  it('lists every section of the view without a refusal for sandboxes', async () => {
    const t = new ResourcesProvider(client);
    const sections = await t.getChildren();
    const boxes = await t.getChildren(sections[0]);
    assert.ok(boxes.every((b) => b.kind === 'sandbox' || (b.kind === 'message' && !b.error)), JSON.stringify(boxes.filter((b) => b.kind === 'message')));
    if (orgId) for (const s of sections.slice(1)) await t.getChildren(s);
  });
});
