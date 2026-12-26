// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The signed-in session: the refresh token lives only in the editor's secret storage (the OS
// keychain), the access token only in memory. Who signed in (email, organization id) is not a
// secret and is kept with the extension's state so the view can say who is signed in.

import { discover, fetchUserInfo, refreshTokens, revokeToken, SignInError, type Discovery, type FetchLike, type TokenSet, type UserInfo } from './oauth';

export const REFRESH_KEY = 'sandscale.refreshToken';
const USER_KEY = 'sandscale.user';
/** Refresh this long before the access token expires. */
const EARLY_MS = 60_000;

export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export class NotSignedInError extends Error {
  readonly code = 'not_signed_in';
  constructor(message = 'Sign in to Sandscale first.') {
    super(message);
    this.name = 'NotSignedInError';
  }
}

type Listener = (user: UserInfo | undefined) => void;

export class Session {
  private access?: TokenSet;
  private refreshing?: Promise<string>;
  private discovery?: Discovery;
  private listeners: Listener[] = [];

  constructor(
    private readonly secrets: SecretStore,
    private readonly state: StateStore,
    private readonly issuer: () => string,
    private readonly fetchImpl: FetchLike = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** Who is signed in, as last read from userinfo; undefined when signed out. */
  get user(): UserInfo | undefined {
    return this.state.get<UserInfo>(USER_KEY);
  }

  onDidChange(listener: Listener): { dispose(): void } {
    this.listeners.push(listener);
    return { dispose: () => (this.listeners = this.listeners.filter((l) => l !== listener)) };
  }

  private emit(): void {
    for (const l of this.listeners) l(this.user);
  }

  async endpoints(): Promise<Discovery> {
    const issuer = this.issuer();
    if (!this.discovery || this.discovery.issuer !== issuer.replace(/\/+$/, '')) this.discovery = await discover(issuer, this.fetchImpl);
    return this.discovery;
  }

  /** Whether a refresh token is stored (the session may still have been ended on the server). */
  async hasSession(): Promise<boolean> {
    return (await this.secrets.get(REFRESH_KEY)) !== undefined;
  }

  /** Keeps the tokens of a completed sign-in and reads who signed in. */
  async adopt(tokens: TokenSet): Promise<UserInfo> {
    const d = await this.endpoints();
    const user = await fetchUserInfo(d, tokens.accessToken, this.fetchImpl);
    if (!tokens.refreshToken) throw new SignInError('no_refresh_token', 'Sandscale did not give this editor a lasting sign-in.');
    await this.secrets.store(REFRESH_KEY, tokens.refreshToken);
    await this.state.update(USER_KEY, user);
    this.access = tokens;
    this.emit();
    return user;
  }

  /**
   * A current access token: the one in memory while it has a minute left, else a new one from the
   * stored refresh token (one refresh at a time). A refused refresh signs out.
   */
  async token(): Promise<string> {
    if (this.access && this.access.expiresAt - EARLY_MS > this.now()) return this.access.accessToken;
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => (this.refreshing = undefined));
    }
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const stored = await this.secrets.get(REFRESH_KEY);
    if (!stored) throw new NotSignedInError();
    const d = await this.endpoints();
    let tokens: TokenSet;
    try {
      tokens = await refreshTokens(d, stored, { fetch: this.fetchImpl, now: this.now });
    } catch (e) {
      if (e instanceof SignInError && (e.code === 'invalid_grant' || e.code === 'invalid_client' || e.code === 'unauthorized_client')) {
        await this.forget();
        throw new NotSignedInError('Your Sandscale sign-in ended. Sign in again.');
      }
      throw e;
    }
    if (tokens.refreshToken && tokens.refreshToken !== stored) await this.secrets.store(REFRESH_KEY, tokens.refreshToken);
    this.access = tokens;
    return tokens.accessToken;
  }

  /** Called when the API refused the access token (401): the next call refreshes. */
  invalidateAccess(): void {
    this.access = undefined;
  }

  /** Signs out: revokes the refresh token on the server (its session ends) and forgets it here. */
  async signOut(): Promise<void> {
    const stored = await this.secrets.get(REFRESH_KEY);
    if (stored) {
      try {
        await revokeToken(await this.endpoints(), stored, 'refresh_token', this.fetchImpl);
      } catch {
        // Unreachable sign-in: the local sign-out still happens.
      }
    }
    await this.forget();
  }

  private async forget(): Promise<void> {
    this.access = undefined;
    await this.secrets.delete(REFRESH_KEY);
    await this.state.update(USER_KEY, undefined);
    this.emit();
  }
}
