// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Documents of a sandbox read as text: a command's kept output (sandscale-run:/<run id>.log?box=&region=)
// and, for tests and Save a Copy, a file's content. The editor opens and saves files through fs.ts.
// They are read through the API as the person, the server's DLP applied to output.

import * as vscode from 'vscode';
import type { Sandscale } from '@sandscale/sdk';
import { bytes, errorLine } from './model';

import { FILE_SCHEME, MAX_EDIT_BYTES, fileUri, parseFileUri } from './fs';

export { FILE_SCHEME, fileUri, parseFileUri };
export const RUN_SCHEME = 'sandscale-run';
/** Files larger than this are not opened in the editor (Save a Copy instead). */
export const MAX_OPEN_BYTES = MAX_EDIT_BYTES;

export function runUri(runId: string, boxId: string, region?: string): vscode.Uri {
  const q = new URLSearchParams({ box: boxId });
  if (region) q.set('region', region);
  return vscode.Uri.from({ scheme: RUN_SCHEME, path: `/${runId}.log`, query: q.toString() });
}

export class SandboxDocuments implements vscode.TextDocumentContentProvider {
  constructor(private readonly client: () => Sandscale | undefined) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const client = this.client();
    if (!client) return 'Sign in to Sandscale to read this.';
    try {
      if (uri.scheme === FILE_SCHEME) {
        const f = parseFileUri(uri);
        const opts = f.region ? { region: f.region } : {};
        const data = await client.sandboxes.readFile(f.boxId, f.path, opts);
        if (data.byteLength > MAX_OPEN_BYTES) return `This file is ${bytes(data.byteLength)}, too large to open here. Use Save a Copy.`;
        return new TextDecoder().decode(data);
      }
      const runId = uri.path.replace(/^\//, '').replace(/\.log$/, '');
      const region = new URLSearchParams(uri.query).get('region') ?? undefined;
      const out = await client.sandboxes.runOutput(runId, region ? { region } : {});
      const parts = [out.stdout];
      if (out.stderr) parts.push(`\n--- stderr ---\n${out.stderr}`);
      return parts.join('');
    } catch (e) {
      return `Sandscale: ${errorLine(e)}`;
    }
  }
}
