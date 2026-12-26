// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { fallbackPage, clientFor, type SignInClient } from '../src/signinpage';
import { deviceSignIn, discover, loopbackSignIn, parseDiscovery, pkce, refreshTokens, SignInError } from '../src/oauth';
import { MockSandscale } from './mock-api';

const DOC = {
  issuer: 'https://auth.sandscale.dev',
  authorization_endpoint: 'https://auth.sandscale.dev/oauth2/authorize',
  token_endpoint: 'https://auth.sandscale.dev/oauth2/token',
  userinfo_endpoint: 'https://auth.sandscale.dev/oauth2/userinfo',
};

describe('discovery', () => {
  it('takes the endpoints of the configured issuer and fills revocation and device', () => {
    const d = parseDiscovery(DOC, 'https://auth.sandscale.dev/');
    assert.equal(d.tokenEndpoint, 'https://auth.sandscale.dev/oauth2/token');
    assert.equal(d.revocationEndpoint, 'https://auth.sandscale.dev/oauth2/revoke');
    assert.equal(d.deviceAuthorizationEndpoint, 'https://auth.sandscale.dev/oauth2/device');
  });
  it('refuses a document of another issuer', () => {
    assert.throws(() => parseDiscovery({ ...DOC, issuer: 'https://evil.example' }, 'https://auth.sandscale.dev'), (e: unknown) => e instanceof SignInError && e.code === 'discovery_invalid');
  });
  it('refuses a plain http token endpoint of an https issuer', () => {
    assert.throws(() => parseDiscovery({ ...DOC, token_endpoint: 'http://127.0.0.1:9/token' }, 'https://auth.sandscale.dev'), /must use https/);
  });
  it('refuses an issuer without PKCE S256', () => {
    assert.throws(() => parseDiscovery({ ...DOC, code_challenge_methods_supported: ['plain'] }, 'https://auth.sandscale.dev'), /PKCE S256/);
  });
});

describe('pkce', () => {
  it('makes an S256 challenge of a 43-character verifier', () => {
    const { verifier, challenge } = pkce();
    assert.equal(verifier.length, 43);
    assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
    assert.notEqual(pkce().verifier, verifier);
  });
});

describe('sign-in flows against a local issuer', () => {
  const mock = new MockSandscale({ devicePolls: 2 });
  let origin = '';
  before(async () => {
    origin = await mock.start();
  });
  after(() => mock.close());

  it('loopback: follows the browser redirect, checks state and exchanges the code with the verifier', async () => {
    const d = await discover(origin);
    let landed = 0;
    const tokens = await loopbackSignIn(d, {
      openBrowser: async (url) => {
        const u = new URL(url);
        assert.equal(u.searchParams.get('client_id'), 'sandscale-cli');
        assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
        assert.match(u.searchParams.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        // The "browser": follow the authorize redirect to the loopback callback.
        // Not awaited: the listener holds the browser until the exchange, which needs openBrowser to return.
        void fetch(url, { redirect: 'manual' }).then((r) => fetch(r.headers.get('location') ?? '', { redirect: 'manual' })).then((back) => (landed = back.status));
        return true;
      },
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(landed, 303);
    assert.ok(mock.accessTokens.has(tokens.accessToken));
    assert.ok(tokens.refreshToken && mock.refreshTokens.has(tokens.refreshToken));
  });

  it('loopback: a callback with another state is refused and the code is never exchanged', async () => {
    const d = await discover(origin);
    const before = mock.requests.filter((r) => r.path === '/oauth2/token').length;
    const abort = new AbortController();
    const p = loopbackSignIn(d, {
      signal: abort.signal,
      openBrowser: async (url) => {
        const redirect = new URL(url).searchParams.get('redirect_uri') ?? '';
        const forged = await fetch(`${redirect}?code=stolen&state=not-the-state`);
        assert.equal(forged.status, 400);
        setTimeout(() => abort.abort(), 50);
        return true;
      },
    });
    await assert.rejects(p, (e: unknown) => e instanceof SignInError && e.code === 'cancelled');
    assert.equal(mock.requests.filter((r) => r.path === '/oauth2/token').length, before);
  });

  /** The browser side of a sign-in: follows the authorize redirect, then answers what the loopback listener says. */
  async function browser(url: string, tweak: (cb: URL) => URL | undefined = (u) => u): Promise<{ status: number; location: string | null; body: string; csp: string | null; callback: string }> {
    const r = await fetch(url, { redirect: 'manual' });
    const cb = tweak(new URL(r.headers.get('location') ?? ''));
    const back = await fetch((cb ?? new URL(r.headers.get('location') ?? '')).toString(), { redirect: 'manual' });
    return { status: back.status, location: back.headers.get('location'), body: await back.text(), csp: back.headers.get('content-security-policy'), callback: (cb ?? new URL('http://x')).toString() };
  }

  for (const client of ['vscode', 'cursor', 'jetbrains', 'zed'] as SignInClient[]) {
    it(`loopback: ${client} is sent to the issuer's /oauth2/connected page with fixed query and no code or state`, async () => {
      const d = await discover(origin);
      let seen: Awaited<ReturnType<typeof browser>> | undefined;
      const tokens = await loopbackSignIn(d, {
        client,
        openBrowser: async (url) => {
          void browser(url).then((x) => (seen = x));
          return true;
        },
      });
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(mock.accessTokens.has(tokens.accessToken));
      assert.equal(seen?.status, 303);
      assert.equal(seen?.location, `${origin}/oauth2/connected?client=${client}`);
      const code = new URL(seen?.callback ?? '').searchParams;
      assert.ok(code.get('code') && code.get('state'));
      for (const secret of [code.get('code') ?? '', code.get('state') ?? '']) assert.ok(!(seen?.location ?? '').includes(secret));
    });
  }

  it('loopback: the browser is held until the exchange is done', async () => {
    const d = await discover(origin);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let answered = false;
    const slow: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/oauth2/token')) await gate;
      return fetch(input, init);
    };
    const p = loopbackSignIn(d, {
      fetch: slow,
      openBrowser: async (url) => {
        void browser(url).then(() => (answered = true));
        return true;
      },
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(answered, false);
    release();
    await p;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(answered, true);
  });

  it('loopback: a code the issuer refuses redirects to the error page of the issuer', async () => {
    const d = await discover(origin);
    let seen: Awaited<ReturnType<typeof browser>> | undefined;
    const p = loopbackSignIn(d, {
      client: 'cursor',
      openBrowser: async (url) => {
        void browser(url, (cb) => {
          cb.searchParams.set('code', 'bogus-code');
          return cb;
        }).then((x) => (seen = x));
        return true;
      },
    });
    await assert.rejects(p, (e: unknown) => e instanceof SignInError && e.code === 'invalid_grant');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen?.status, 303);
    assert.equal(seen?.location, `${origin}/oauth2/connected?client=cursor&result=error`);
  });

  it('loopback: a denied sign-in redirects to the error page without exchanging anything', async () => {
    const d = await discover(origin);
    const before = mock.requests.filter((r) => r.path === '/oauth2/token').length;
    let seen: Awaited<ReturnType<typeof browser>> | undefined;
    const p = loopbackSignIn(d, {
      client: 'zed',
      openBrowser: async (url) => {
        void browser(url, (cb) => {
          cb.searchParams.delete('code');
          cb.searchParams.set('error', 'access_denied');
          return cb;
        }).then((x) => (seen = x));
        return true;
      },
    });
    await assert.rejects(p, (e: unknown) => e instanceof SignInError && e.code === 'access_denied');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen?.location, `${origin}/oauth2/connected?client=zed&result=error`);
    assert.equal(mock.requests.filter((r) => r.path === '/oauth2/token').length, before);
  });

  it('loopback: with the network down the inline page answers, and it holds nothing from the request', async () => {
    const d = await discover(origin);
    let seen: Awaited<ReturnType<typeof browser>> | undefined;
    const down: typeof fetch = async () => {
      throw new TypeError('fetch failed');
    };
    const p = loopbackSignIn(d, {
      client: 'cursor',
      fetch: down,
      openBrowser: async (url) => {
        void browser(url).then((x) => (seen = x));
        return true;
      },
    });
    await assert.rejects(p);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen?.status, 400);
    assert.equal(seen?.location, null);
    assert.match(seen?.body ?? '', /Sign-in did not finish/);
    assert.match(seen?.body ?? '', /Run the Sandscale sign-in again from your editor\./);
    const q = new URL(seen?.callback ?? '').searchParams;
    for (const secret of [q.get('code') ?? '', q.get('state') ?? '']) assert.ok(secret.length > 0 && !(seen?.body ?? '').includes(secret));
    assert.equal(seen?.csp, "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  });

  it('loopback: a response naming another issuer is refused and does not use up the attempt', async () => {
    const d = await discover(origin);
    const abort = new AbortController();
    const before = mock.requests.filter((r) => r.path === '/oauth2/token').length;
    const p = loopbackSignIn(d, {
      signal: abort.signal,
      openBrowser: async (url) => {
        const seen = await browser(url, (cb) => {
          cb.searchParams.set('iss', 'https://evil.example');
          return cb;
        });
        assert.equal(seen.status, 400);
        assert.equal(seen.location, null);
        setTimeout(() => abort.abort(), 50);
        return true;
      },
    });
    await assert.rejects(p, (e: unknown) => e instanceof SignInError && e.code === 'cancelled');
    assert.equal(mock.requests.filter((r) => r.path === '/oauth2/token').length, before);
  });

  it('device: shows the code, waits through authorization_pending and returns tokens', async () => {
    const d = await discover(origin);
    let shown = '';
    const tokens = await deviceSignIn(d, { show: (c) => (shown = c.userCode), sleep: async () => undefined });
    assert.equal(shown, 'WDJB-MJHT');
    assert.equal(mock.devicePolls, 3);
    assert.ok(mock.accessTokens.has(tokens.accessToken));
  });

  it('refresh: rotates the refresh token, and a used one is refused', async () => {
    const d = await discover(origin);
    const first = await deviceSignIn(d, { show: () => undefined, sleep: async () => undefined });
    const next = await refreshTokens(d, first.refreshToken ?? '');
    assert.notEqual(next.refreshToken, first.refreshToken);
    await assert.rejects(refreshTokens(d, first.refreshToken ?? ''), (e: unknown) => e instanceof SignInError && e.code === 'invalid_grant');
  });
});

describe('the inline sign-in page', () => {
  it('is self-contained, quiet and says the fixed words for each editor', () => {
    for (const [client, name] of [['vscode', 'Visual Studio Code'], ['cursor', 'Cursor'], ['jetbrains', 'your JetBrains IDE'], ['zed', 'Zed']] as const) {
      const ok = fallbackPage('success', client);
      assert.match(ok, /You're all set/);
      assert.ok(ok.includes(`Sandscale is connected to ${name}. You can close this tab.`));
      assert.match(ok, /<svg[\s\S]*Sandscale<\/span>/);
      assert.match(ok, /prefers-color-scheme:dark/);
      assert.doesNotMatch(ok, /https?:\/\/(?!www\.w3\.org)|<script|<link|<img/);
    }
    assert.match(fallbackPage('error', 'zed'), /Sign-in did not finish/);
  });

  it('picks the editor from the host app name', () => {
    assert.equal(clientFor('Cursor'), 'cursor');
    for (const n of ['Visual Studio Code', 'Visual Studio Code - Insiders', 'VSCodium', 'Windsurf']) assert.equal(clientFor(n), 'vscode');
  });
});
