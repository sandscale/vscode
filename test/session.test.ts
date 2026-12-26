// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { deviceSignIn } from '../src/oauth';
import { NotSignedInError, REFRESH_KEY, Session } from '../src/session';
import { MockSandscale } from './mock-api';

class Secrets {
  data = new Map<string, string>();
  async get(k: string) {
    return this.data.get(k);
  }
  async store(k: string, v: string) {
    this.data.set(k, v);
  }
  async delete(k: string) {
    this.data.delete(k);
  }
}

class State {
  data = new Map<string, unknown>();
  get<T>(k: string): T | undefined {
    return this.data.get(k) as T | undefined;
  }
  async update(k: string, v: unknown) {
    if (v === undefined) this.data.delete(k);
    else this.data.set(k, v);
  }
}

describe('session', () => {
  const mock = new MockSandscale({ devicePolls: 0, accessTtl: 120 });
  let origin = '';
  before(async () => {
    origin = await mock.start();
  });
  after(() => mock.close());

  async function signedIn(now: () => number = Date.now) {
    const secrets = new Secrets();
    const state = new State();
    const session = new Session(secrets, state, () => origin, globalThis.fetch, now);
    const tokens = await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined });
    await session.adopt(tokens);
    return { session, secrets, state, tokens };
  }

  it('keeps the refresh token in secret storage only, and who signed in in state', async () => {
    const { session, secrets, state, tokens } = await signedIn();
    assert.equal(secrets.data.get(REFRESH_KEY), tokens.refreshToken);
    assert.equal(session.user?.email, 'ada@example.com');
    assert.equal(session.user?.orgId, '7d2c6a10-4b3e-4f7a-9a51-0c9e3b1f2a44');
    const stateText = JSON.stringify([...state.data.values()]);
    assert.ok(!stateText.includes(tokens.accessToken) && !stateText.includes(tokens.refreshToken ?? 'x'), 'no token in plain state');
  });

  it('reuses a fresh access token and refreshes once for many callers when it is about to expire', async () => {
    let clock = Date.now();
    const { session, secrets, tokens } = await signedIn(() => clock);
    assert.equal(await session.token(), tokens.accessToken);
    clock += 90_000; // 30 s left of 120: refresh
    const before = mock.requests.filter((r) => r.path === '/oauth2/token').length;
    const [a, b, c] = await Promise.all([session.token(), session.token(), session.token()]);
    assert.equal(a, b);
    assert.equal(b, c);
    assert.notEqual(a, tokens.accessToken);
    assert.equal(mock.requests.filter((r) => r.path === '/oauth2/token').length, before + 1);
    assert.notEqual(secrets.data.get(REFRESH_KEY), tokens.refreshToken, 'the rotated refresh token is kept');
  });

  it('a refused refresh signs out and forgets the refresh token', async () => {
    const { session, secrets } = await signedIn();
    mock.refreshTokens.clear();
    session.invalidateAccess();
    await assert.rejects(session.token(), (e: unknown) => e instanceof NotSignedInError);
    assert.equal(secrets.data.has(REFRESH_KEY), false);
    assert.equal(session.user, undefined);
  });

  it('sign out revokes the refresh token at the server and forgets it', async () => {
    const { session, secrets, tokens } = await signedIn();
    let changed = 0;
    session.onDidChange(() => changed++);
    await session.signOut();
    assert.ok(mock.revoked.includes(tokens.refreshToken ?? ''));
    assert.equal(secrets.data.has(REFRESH_KEY), false);
    assert.equal(session.user, undefined);
    assert.equal(changed, 1);
  });

  it('without a session, token() asks to sign in', async () => {
    const session = new Session(new Secrets(), new State(), () => origin);
    await assert.rejects(session.token(), (e: unknown) => e instanceof NotSignedInError);
  });
});
