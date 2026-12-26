// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Sign-in to Sandscale as a native app (RFC 8252): the authorization code flow with PKCE S256 and a
// loopback redirect, or the device authorization grant (RFC 8628) where no browser can reach this
// machine. The client is Sandscale's public first-party client for native apps, `sandscale-cli`
// (migration 011320: loopback redirects on any port, device code, refresh tokens that rotate); it
// has no secret. Nothing here decides anything: the server decides who signs in and what the
// token may do. Tokens are returned to the caller, never logged or written anywhere here.

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connectedLocation, fallbackPage, PAGE_HEADERS, type SignInClient } from './signinpage';
import { isLoopback } from './urls';

export const CLIENT_ID = 'sandscale-cli';
export const SCOPE = 'openid profile email offline_access';
const REQUEST_TIMEOUT_MS = 15_000;

export type FetchLike = typeof globalThis.fetch;

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  revocationEndpoint: string;
  deviceAuthorizationEndpoint: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export interface UserInfo {
  sub: string;
  email: string;
  name: string;
  orgId?: string;
}

export class SignInError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SignInError';
  }
}

function endpoint(raw: unknown, name: string, issuer: URL): string {
  if (typeof raw !== 'string' || raw === '') throw new SignInError('discovery_invalid', `Sandscale's sign-in has no ${name}.`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SignInError('discovery_invalid', `Sandscale's sign-in ${name} is not a URL.`);
  }
  const loopbackHttp = url.protocol === 'http:' && isLoopback(url.hostname) && issuer.protocol === 'http:';
  if (url.protocol !== 'https:' && !loopbackHttp) throw new SignInError('discovery_invalid', `Sandscale's sign-in ${name} must use https.`);
  if (url.username || url.password) throw new SignInError('discovery_invalid', `Sandscale's sign-in ${name} carries credentials.`);
  return url.toString();
}

/** Checks a discovery document belongs to the configured issuer and names usable endpoints. */
export function parseDiscovery(document: unknown, configuredIssuer: string): Discovery {
  if (!document || typeof document !== 'object') throw new SignInError('discovery_invalid', "Sandscale's sign-in answered no JSON object.");
  const doc = document as Record<string, unknown>;
  const want = configuredIssuer.replace(/\/+$/, '');
  const issuer = typeof doc.issuer === 'string' ? doc.issuer.replace(/\/+$/, '') : '';
  if (issuer !== want) throw new SignInError('discovery_invalid', `Sandscale's sign-in names the issuer "${issuer}", not "${want}".`);
  const base = new URL(want);
  const methods = doc.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes('S256')) throw new SignInError('discovery_invalid', "Sandscale's sign-in does not support PKCE S256.");
  const authorizationEndpoint = endpoint(doc.authorization_endpoint, 'authorization endpoint', base);
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint: endpoint(doc.token_endpoint, 'token endpoint', base),
    userinfoEndpoint: endpoint(doc.userinfo_endpoint, 'userinfo endpoint', base),
    // Sandscale serves RFC 7009 revocation and RFC 8628 device authorization at these paths even
    // where its discovery document does not list them.
    revocationEndpoint:
      doc.revocation_endpoint !== undefined ? endpoint(doc.revocation_endpoint, 'revocation endpoint', base) : new URL('/oauth2/revoke', authorizationEndpoint).toString(),
    deviceAuthorizationEndpoint:
      doc.device_authorization_endpoint !== undefined
        ? endpoint(doc.device_authorization_endpoint, 'device authorization endpoint', base)
        : new URL('/oauth2/device', authorizationEndpoint).toString(),
  };
}

async function getJson(fetchImpl: FetchLike, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return { status: response.status, body: await response.json().catch(() => undefined) };
}

async function postForm(fetchImpl: FetchLike, url: string, form: Record<string, string>, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = (await response.json().catch(() => ({}))) as unknown;
  return { status: response.status, body: body && typeof body === 'object' ? (body as Record<string, unknown>) : {} };
}

/** Reads the issuer's discovery document. */
export async function discover(issuer: string, fetchImpl: FetchLike = globalThis.fetch): Promise<Discovery> {
  const base = issuer.replace(/\/+$/, '');
  let answer: { status: number; body: unknown };
  try {
    answer = await getJson(fetchImpl, `${base}/.well-known/openid-configuration`);
  } catch {
    throw new SignInError('issuer_unreachable', `Sandscale's sign-in at ${base} did not answer.`);
  }
  if (answer.status !== 200) throw new SignInError('discovery_failed', `Sandscale's sign-in answered HTTP ${answer.status}.`);
  return parseDiscovery(answer.body, base);
}

const b64url = (bytes: Buffer): string => bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A PKCE verifier (32 random bytes) and its S256 challenge. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

function tokenSet(body: Record<string, unknown>, now: number): TokenSet {
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  if (accessToken === '') throw new SignInError('token_invalid', "Sandscale's sign-in answered without an access token.");
  const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 300;
  const set: TokenSet = { accessToken, expiresAt: now + expiresIn * 1000 };
  if (typeof body.refresh_token === 'string' && body.refresh_token !== '') set.refreshToken = body.refresh_token;
  return set;
}

function oauthError(body: Record<string, unknown>, status: number): SignInError {
  const code = typeof body.error === 'string' ? body.error : `http_${status}`;
  // error_description is the server's sentence; it never carries a token.
  const text = typeof body.error_description === 'string' && body.error_description !== '' ? body.error_description : `Sign-in failed (${code}).`;
  return new SignInError(code, text);
}

export interface LoopbackOptions {
  /** Opens the authorization URL in the person's browser. */
  openBrowser: (url: string) => Promise<boolean>;
  signal?: AbortSignal;
  /** How long to wait for the browser (default 5 minutes). */
  timeoutMs?: number;
  fetch?: FetchLike;
  now?: () => number;
  /** Which editor this is: picks the hosted "connected" page (default vscode). */
  client?: SignInClient;
}

/**
 * Signs in through the browser: a one-request HTTP server on 127.0.0.1 (a random port, which the
 * client's loopback redirect accepts), PKCE S256 and a random state; the code is exchanged only
 * when the state matches.
 */
export async function loopbackSignIn(d: Discovery, options: LoopbackOptions): Promise<TokenSet> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(16));
  const client: SignInClient = options.client ?? 'vscode';
  const issuer = d.issuer.replace(/\/+$/, '');
  type Outcome = { code?: string; error?: SignInError; res?: ServerResponse };
  let settle!: (v: Outcome) => void;
  const outcome = new Promise<Outcome>((resolve) => (settle = resolve));
  let done = false;
  // The browser's answer. A redirect to the issuer's hosted page where the issuer is a validated
  // origin; otherwise the inline page. The Location is built from fixed values only.
  const reply = (res: ServerResponse, result: 'success' | 'error', mayRedirect: boolean): void => {
    if (res.headersSent || res.writableEnded) return;
    const to = mayRedirect ? connectedLocation(issuer, client, result === 'error') : undefined;
    if (to) {
      res.writeHead(303, { location: to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' }).end();
      return;
    }
    res.writeHead(result === 'success' ? 200 : 400, { ...PAGE_HEADERS, connection: 'close' }).end(fallbackPage(result, client));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    // RFC 9207: a response that names another issuer is not for this sign-in.
    const iss = url.searchParams.get('iss');
    if (done || url.searchParams.get('state') !== state || (iss !== null && iss.replace(/\/+$/, '') !== issuer)) {
      reply(res, 'error', false);
      return;
    }
    done = true;
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (error || !code) {
      reply(res, 'error', true);
      settle({ error: new SignInError(error ?? 'no_code', error === 'access_denied' ? 'The sign-in was cancelled.' : `The sign-in did not complete (${error ?? 'no code'}).`) });
      return;
    }
    // Hold the browser until the token exchange has finished, then answer.
    settle({ code, res });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  let held: ServerResponse | undefined;
  const timer = setTimeout(() => settle({ error: new SignInError('timeout', 'The sign-in took too long. Try again.') }), options.timeoutMs ?? 5 * 60_000);
  const onAbort = () => settle({ error: new SignInError('cancelled', 'The sign-in was cancelled.') });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const authorize = new URL(d.authorizationEndpoint);
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('client_id', CLIENT_ID);
    authorize.searchParams.set('redirect_uri', redirectUri);
    authorize.searchParams.set('scope', SCOPE);
    authorize.searchParams.set('state', state);
    authorize.searchParams.set('code_challenge', challenge);
    authorize.searchParams.set('code_challenge_method', 'S256');
    if (!(await options.openBrowser(authorize.toString()))) throw new SignInError('browser_unavailable', 'The browser could not be opened. Use Sign In with a Code.');
    const result = await outcome;
    if (result.error) throw result.error;
    held = result.res;
    const now = (options.now ?? Date.now)();
    try {
      const answer = await postForm(fetchImpl, d.tokenEndpoint, {
        grant_type: 'authorization_code',
        code: result.code ?? '',
        redirect_uri: redirectUri,
        client_id: CLIENT_ID,
        code_verifier: verifier,
      });
      if (answer.status !== 200) throw oauthError(answer.body, answer.status);
      const tokens = tokenSet(answer.body, now);
      reply(held as ServerResponse, 'success', true);
      return tokens;
    } catch (e) {
      // The issuer answered with an error: its hosted page can say so. Nothing answered: the inline page.
      reply(held as ServerResponse, 'error', e instanceof SignInError);
      throw e;
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    if (held) reply(held, 'error', false);
    server.close();
  }
}

export interface DeviceCode {
  userCode: string;
  verificationUri: string;
  /** The verification URI with the code filled in, when the server offers one (https only). */
  verificationUriComplete?: string;
  expiresAt: number;
}

export interface DeviceOptions {
  /** Shows the code to the person; resolves once shown. */
  show: (code: DeviceCode) => void;
  signal?: AbortSignal;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Signs in with a code the person enters on Sandscale's /device page (RFC 8628). */
export async function deviceSignIn(d: Discovery, options: DeviceOptions): Promise<TokenSet> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = await postForm(fetchImpl, d.deviceAuthorizationEndpoint, { client_id: CLIENT_ID, scope: SCOPE }, options.signal);
  if (start.status !== 200) throw oauthError(start.body, start.status);
  const deviceCode = typeof start.body.device_code === 'string' ? start.body.device_code : '';
  const userCode = typeof start.body.user_code === 'string' ? start.body.user_code : '';
  const verificationUri = typeof start.body.verification_uri === 'string' ? start.body.verification_uri : '';
  if (!deviceCode || !userCode || !verificationUri) throw new SignInError('device_invalid', "Sandscale's sign-in answered an incomplete device code.");
  const verify = new URL(verificationUri);
  if (verify.protocol !== 'https:' && !(verify.protocol === 'http:' && isLoopback(verify.hostname))) throw new SignInError('device_invalid', 'The verification page must use https.');
  const complete = typeof start.body.verification_uri_complete === 'string' ? start.body.verification_uri_complete : undefined;
  const expiresIn = typeof start.body.expires_in === 'number' ? start.body.expires_in : 600;
  let interval = Math.max(1, typeof start.body.interval === 'number' ? start.body.interval : 5);
  const code: DeviceCode = { userCode, verificationUri: verify.toString(), expiresAt: now() + expiresIn * 1000 };
  if (complete) {
    try {
      const u = new URL(complete);
      if (u.origin === verify.origin) code.verificationUriComplete = u.toString();
    } catch {
      // ignored: the plain verification URI is enough
    }
  }
  options.show(code);
  for (;;) {
    if (options.signal?.aborted) throw new SignInError('cancelled', 'The sign-in was cancelled.');
    if (now() >= code.expiresAt) throw new SignInError('expired_token', 'The code expired. Start the sign-in again.');
    await sleep(interval * 1000);
    if (options.signal?.aborted) throw new SignInError('cancelled', 'The sign-in was cancelled.');
    const issued = now();
    const answer = await postForm(
      fetchImpl,
      d.tokenEndpoint,
      { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: CLIENT_ID },
      options.signal,
    );
    if (answer.status === 200) return tokenSet(answer.body, issued);
    const error = typeof answer.body.error === 'string' ? answer.body.error : '';
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') {
      interval += 5;
      continue;
    }
    if (error === 'access_denied') throw new SignInError('access_denied', 'The sign-in was denied.');
    throw oauthError(answer.body, answer.status);
  }
}

/** Trades a refresh token for new tokens (the refresh token rotates: keep the new one). */
export async function refreshTokens(d: Discovery, refreshToken: string, options: { fetch?: FetchLike; now?: () => number } = {}): Promise<TokenSet> {
  const now = (options.now ?? Date.now)();
  const answer = await postForm(options.fetch ?? globalThis.fetch, d.tokenEndpoint, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID });
  if (answer.status !== 200) throw oauthError(answer.body, answer.status);
  const set = tokenSet(answer.body, now);
  // A server that does not rotate keeps the old refresh token valid.
  if (!set.refreshToken) set.refreshToken = refreshToken;
  return set;
}

/** Revokes a token (RFC 7009); failures are ignored: signing out locally still forgets it. */
export async function revokeToken(d: Discovery, token: string, hint: 'refresh_token' | 'access_token', fetchImpl: FetchLike = globalThis.fetch): Promise<boolean> {
  try {
    const answer = await postForm(fetchImpl, d.revocationEndpoint, { token, token_type_hint: hint, client_id: CLIENT_ID });
    return answer.status === 200;
  } catch {
    return false;
  }
}

/** Who signed in, and their organization (the API routes that name an organization need it). */
export async function fetchUserInfo(d: Discovery, accessToken: string, fetchImpl: FetchLike = globalThis.fetch): Promise<UserInfo> {
  const answer = await getJson(fetchImpl, d.userinfoEndpoint, { authorization: `Bearer ${accessToken}` });
  if (answer.status !== 200 || !answer.body || typeof answer.body !== 'object') throw new SignInError('userinfo_failed', `Sandscale's userinfo answered HTTP ${answer.status}.`);
  const body = answer.body as Record<string, unknown>;
  if (typeof body.sub !== 'string' || body.sub === '') throw new SignInError('userinfo_failed', "Sandscale's userinfo has no subject.");
  const info: UserInfo = {
    sub: body.sub,
    email: typeof body.email === 'string' ? body.email : '',
    name: typeof body.name === 'string' ? body.name : '',
  };
  if (typeof body.org_id === 'string' && body.org_id !== '') info.orgId = body.org_id;
  return info;
}
