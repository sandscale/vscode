// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// One forward per box port on this computer, across windows and the Sandscale CLI: a small file per
// forward in ~/.sandscale/connect (folder 0700; process id, address and port, nothing else). A file
// whose process ended, or whose port no longer answers, counts for nothing and is written over.

import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

export interface Claim {
  pid: number;
  host: string;
  port: number;
}

const answers = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const end = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(500, () => end(false));
    s.once('connect', () => end(true));
    s.once('error', () => end(false));
  });

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SANDSCALE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.sandscale');
}

export class Registry {
  private readonly dir: string;

  constructor(root = configDir(), private readonly pid = process.pid) {
    this.dir = path.join(root, 'connect');
  }

  private file(box: string, port: number): string {
    return path.join(this.dir, `${box.replace(/[^A-Za-z0-9-]/g, '')}-${port}.json`);
  }

  private async read(box: string, port: number): Promise<Claim | undefined> {
    try {
      const c = JSON.parse(await fs.readFile(this.file(box, port), 'utf8')) as Claim;
      return Number.isInteger(c.pid) && Number.isInteger(c.port) && c.host === '127.0.0.1' ? c : undefined;
    } catch {
      return undefined;
    }
  }

  /** The live forward of another process for this box port, if there is one. */
  async holder(box: string, port: number): Promise<Claim | undefined> {
    const c = await this.read(box, port);
    if (!c || c.pid === this.pid) return undefined;
    try {
      process.kill(c.pid, 0);
    } catch {
      return undefined;
    }
    return (await answers(c.port)) ? c : undefined;
  }

  /** Best effort: without the file another window only opens a second forward. */
  async claim(box: string, port: number, local: number): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.dir, 0o700);
      await fs.writeFile(this.file(box, port), `${JSON.stringify({ pid: this.pid, host: '127.0.0.1', port: local })}\n`, { mode: 0o600 });
    } catch {
      /* a read-only home */
    }
  }

  async release(box: string, port: number): Promise<void> {
    if ((await this.read(box, port))?.pid === this.pid) await fs.rm(this.file(box, port), { force: true }).catch(() => undefined);
  }
}
