// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

/** True for a loopback host name (http is allowed only there). */
export function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Checks a configured origin: https, or http only to a loopback host; no credentials, query or
 * fragment. Returns it without a trailing slash. A setting is untrusted input (a folder's settings
 * cannot set these: they are application scoped), so a bad value is refused, never "fixed".
 */
export function checkOrigin(raw: string, name: string, allowPath = false): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not an absolute URL`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not carry credentials, a query or a fragment`);
  }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname)))) {
    throw new Error(`${name} must use https (http only to a loopback address)`);
  }
  if (!allowPath && url.pathname !== '/' && url.pathname !== '') {
    throw new Error(`${name} must be an origin without a path`);
  }
  return url.toString().replace(/\/+$/, '');
}

/** An https link the server gave (a preview link, a console page), or undefined when it is anything else. */
export function safeLink(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.toString();
    if (url.protocol === 'http:' && isLoopback(url.hostname)) return url.toString();
  } catch {
    return undefined;
  }
  return undefined;
}
