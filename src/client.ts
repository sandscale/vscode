// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The Sandscale SDK client the extension calls everything through, as the signed-in person.

import { Sandscale } from '@sandscale/sdk';
import type { Session } from './session';
import { checkOrigin } from './urls';

export const CLIENT_NAME = 'sandscale-vscode';

export interface ClientSettings {
  apiUrl: string;
  region?: string;
}

/**
 * Adds the advisory client header (Sandscale records it with the verified OAuth client) and tells
 * the session when the API refused the access token, so the next call refreshes it.
 */
export function clientFetch(session: Pick<Session, 'invalidateAccess'>, version: string, base: typeof globalThis.fetch = globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('X-Keystone-Client', `${CLIENT_NAME}/${version}`);
    const response = await base(input, { ...init, headers });
    if (response.status === 401) session.invalidateAccess();
    return response;
  };
}

export function makeClient(session: Session, settings: ClientSettings, version: string, base?: typeof globalThis.fetch): Sandscale {
  const user = session.user;
  return new Sandscale({
    token: () => session.token(),
    baseUrl: checkOrigin(settings.apiUrl, 'sandscale.apiUrl'),
    ...(user?.orgId ? { orgId: user.orgId } : {}),
    ...(settings.region ? { region: settings.region } : {}),
    // Lists on a large organization can be slow: wait longer than the SDK's default minute.
    timeoutMs: 90_000,
    fetch: clientFetch(session, version, base),
  });
}
