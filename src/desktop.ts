// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Open Desktop inside the editor. The person's own client asks Sandscale for a single-use ticket for
// the workstation's desktop (one minute, bound to the person, the sandbox, the desktop's own origin
// and the mode) and opens the desktop page made for an editor's browser panel with the ticket in the
// URL fragment, which no server or log sees. The editor's browser is the one its own commands name:
// Cursor's browser editor, the integrated browser of recent VS Code, else the Simple Browser; then
// the system browser. Every rule the server has (approval, re-verification, who may take control)
// is the server's answer, shown as it words it.

import type { Sandscale } from '@sandscale/sdk';
import { redactTickets } from './model';

export type DesktopBrowser = 'cursor-browser' | 'vscode-browser' | 'simple-browser' | 'external';
export type DesktopBrowserSetting = 'auto' | 'simple' | 'external';

/** The first VS Code with the integrated browser and its `workbench.action.browser.open` command. */
export const VSCODE_INTEGRATED_BROWSER = [1, 109];

/** What this editor is, as far as deciding which command may be handed a ticket URL. */
export interface EditorInfo {
  appName: string;
  version: string;
  /** Commands the editor has registered now. */
  commands: ReadonlySet<string>;
  /** Whether the Simple Browser is the editor's own built-in extension (`vscode.simple-browser`, shipped in the product). */
  simpleBrowserBuiltIn: boolean;
  /** Commands that an installed extension that is not part of the product declares or activates on. */
  claimedByExtension: ReadonlySet<string>;
}

function versionAtLeast(version: string, min: number[]): boolean {
  const v = version.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < min.length; i++) {
    if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > (min[i] ?? 0);
  }
  return true;
}

/**
 * The browsers to try, best first. A ticket URL is handed only to a command the product itself
 * provides: a workbench command of the editor named for it (an extension cannot register a command
 * that exists, and none of the installed extensions claims it), or the product's own built-in Simple
 * Browser. A command that merely exists under that name in another editor is not trusted: it could
 * belong to any extension, and the URL carries a ticket.
 */
export function browsersFor(info: EditorInfo, setting: DesktopBrowserSetting = 'auto'): DesktopBrowser[] {
  if (setting === 'external') return ['external'];
  const out: DesktopBrowser[] = [];
  const own = (id: string) => info.commands.has(id) && !info.claimedByExtension.has(id);
  if (setting === 'auto') {
    if (/^cursor$/i.test(info.appName) && own('workbench.action.openBrowserEditor')) out.push('cursor-browser');
    if (/^visual studio code( - insiders)?$/i.test(info.appName) && versionAtLeast(info.version, VSCODE_INTEGRATED_BROWSER) && own('workbench.action.browser.open')) out.push('vscode-browser');
  }
  if (info.simpleBrowserBuiltIn && !info.claimedByExtension.has('simpleBrowser.api.open')) out.push('simple-browser');
  out.push('external');
  return out;
}

/** The person declined a question while a ticket was being asked for (for example Watch Only). */
export class DesktopCancelled extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'DesktopCancelled';
  }
}

/**
 * Opens the page in the best browser, asking for a fresh ticket for each attempt (a ticket is single
 * use: one that a failed browser may have seen is never handed to the next). `mint` returns the page's
 * URL with a new ticket; `open` hands it to one browser; the system browser, last, gets no ticket at
 * all (`fallback` opens the console's page). Failures are logged without the URL.
 */
export async function openWithFreshTickets(
  browsers: readonly DesktopBrowser[],
  mint: () => Promise<string>,
  open: (browser: Exclude<DesktopBrowser, 'external'>, url: string) => Promise<void>,
  fallback: () => Promise<void>,
  log: (line: string) => void,
): Promise<DesktopBrowser> {
  for (const b of browsers) {
    if (b === 'external') break;
    // A refusal of the ticket (approval, re-verification, person only, a limit) is the person's to see,
    // not a reason to try another browser: it propagates.
    const url = await mint();
    try {
      await open(b, url);
      return b;
    } catch (e) {
      const message = e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : 'it refused';
      log(`${b} did not open the desktop: ${redactTickets(message)}`);
    }
  }
  await fallback();
  return 'external';
}

/** What `POST /api/v1/sandbox/instances/{id}/desktop` answers (the ticket is secret: never logged). */
export interface DesktopTicket {
  ticket: string;
  connectPath: string;
  viewOnly: boolean;
  expiresAt?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET = /^[A-Za-z0-9_-]{16,256}$/;

/** Asks for the ticket as the signed-in person; the server decides, including approval and who may control. */
export async function requestDesktopTicket(client: Sandscale, instanceId: string, origin: string, viewOnly: boolean, region?: string): Promise<DesktopTicket> {
  const raw = await client.transport.request<Record<string, unknown>>({
    method: 'POST',
    path: `/api/v1/sandbox/instances/${encodeURIComponent(instanceId)}/desktop`,
    json: { origin, view_only: viewOnly },
    ...(region ? { region } : {}),
  });
  const ticket = String(raw.ticket ?? '');
  const connectPath = String(raw.connect_path ?? '');
  if (!TICKET.test(ticket) || !connectPath.startsWith('/')) throw new Error('Sandscale answered no desktop ticket.');
  return { ticket, connectPath, viewOnly: raw.view_only === true, ...(typeof raw.ticket_expires_at === 'string' ? { expiresAt: raw.ticket_expires_at } : {}) };
}

/**
 * The editor page's address: the desktop's own origin, /ide/<sandbox id>, and the hand-off in the
 * fragment (ticket, socket, mode, name). The socket is on the API origin the ticket came from.
 */
export function desktopPageUrl(desktopUrl: string, apiUrl: string, instanceId: string, t: DesktopTicket, name: string): string {
  if (!UUID.test(instanceId)) throw new Error('This workstation has no sandbox the desktop can open.');
  const socket = new URL(t.connectPath, apiUrl);
  socket.protocol = socket.protocol === 'http:' ? 'ws:' : 'wss:';
  const fragment = new URLSearchParams({ t: t.ticket, u: socket.toString(), k: 'sandbox', v: t.viewOnly ? '1' : '0', c: '0', n: name.slice(0, 200) });
  return `${new URL(desktopUrl).origin}/ide/${instanceId.toLowerCase()}#${fragment.toString()}`;
}

/** A URL with its fragment removed, safe to log. */
export function withoutFragment(url: string): string {
  const i = url.indexOf('#');
  return i < 0 ? url : url.slice(0, i);
}

/**
 * Whether the desktop host serves the editor page yet (`HEAD /ide/<id>` answers 200). Older hosts
 * answer 404; the editor then uses the console's page and asks for no ticket it could not use.
 * Nothing secret is sent: no cookie, no ticket, no token.
 */
export async function editorPageServed(desktopUrl: string, instanceId: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch, timeoutMs = 5000): Promise<boolean> {
  try {
    const r = await fetchImpl(`${new URL(desktopUrl).origin}/ide/${encodeURIComponent(instanceId.toLowerCase())}`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return r.status === 200;
  } catch {
    return false;
  }
}
