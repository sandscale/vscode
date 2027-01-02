// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Services of a box connected by themselves: what is found, the one question, one forward per port
// across windows, and addresses without a password.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as vscode from 'vscode';
import type { App } from '../src/app';
import { makeClient } from '../src/client';
import { deviceSignIn } from '../src/oauth';
import { Session } from '../src/session';
import { Connector } from '../src/ports/connect';
import { Forwards } from '../src/ports/forwards';
import { Registry } from '../src/ports/registry';
import { connectionString, DATABASE_TOOLS, describe as named, projectServices } from '../src/ports/services';
import type { Ports } from '../src/ports/ui';
import { MockSandscale } from './mock-api';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = vscode as any;
const BOX = { id: 'sbx_9f2c1a', status: 'running', template: 'builtin:postgres' } as any;

describe('what a box offers', () => {
  it('reads forwardPorts, portsAttributes and declared services, and never a password', () => {
    const p = projectServices({
      forwardPorts: [3000, 'db:5432', 9229],
      portsAttributes: { '9229': { onAutoForward: 'ignore' } },
      customizations: { sandscale: { services: [{ port: 5432, kind: 'postgres', user: 'app', password: 'hunter2', vault: { path: 'secret/db', field: 'password' } }] } },
    });
    assert.deepEqual(p.ignored, [9229]);
    assert.deepEqual(p.services.map((s) => s.port).sort(), [3000, 5432]);
    assert.ok(!JSON.stringify(p).includes('hunter2'));
  });

  it('builds addresses and extension links without a password', () => {
    const pg = named(5432, [], 'builtin:postgres');
    assert.equal(connectionString(pg, 15432), 'postgresql://postgres@127.0.0.1:15432/postgres');
    const link = DATABASE_TOOLS.postgres!.link(pg, 15432);
    assert.equal(link.path, '/connect');
    assert.match(link.query, /^server=127\.0\.0\.1&port=15432&user=postgres&database=postgres&profileName=/);
    assert.ok(!/password/i.test(link.query));
    assert.equal(connectionString(named(8000, []), 8000), 'http://localhost:8000');
  });
});

describe('connecting the folder box', () => {
  let mock: MockSandscale;
  let session: Session;
  let dir: string;
  let asked: string[];
  let answer: string | undefined;
  let setting: boolean | undefined;
  const mem = () => {
    const m = new Map<string, unknown>();
    return { get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void m.set(k, v), keys: () => [...m.keys()] };
  };

  before(async () => {
    mock = new MockSandscale({ devicePolls: 0 });
    await mock.start();
    const secrets = new Map<string, string>();
    session = new Session({ get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) } as any, mem() as any, () => mock.origin);
    await session.adopt(await deviceSignIn(await session.endpoints(), { show: () => undefined, sleep: async () => undefined }));
    mock.services.set(BOX.id, [{ name: 'cache', port: 6379 }]);
    fake.window.createStatusBarItem = () => ({ show: () => undefined, hide: () => undefined, dispose: () => undefined });
    fake.window.setStatusBarMessage = () => undefined;
    fake.window.showInformationMessage = async (m: string) => {
      asked.push(m);
      return answer;
    };
    fake.workspace.getConfiguration = () => ({ inspect: () => ({ globalValue: setting }), get: (_k: string, d: unknown) => d });
    fake.workspace.workspaceFolders = undefined;
  });
  after(() => mock.close());
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-'));
    asked = [];
    answer = 'Connect automatically';
    setting = undefined;
  });

  const client = () => makeClient(session, { apiUrl: mock.origin }, '0.0.0');
  const window = (registry = new Registry(dir)) => {
    const forwards = new Forwards({ client, token: () => session.token(), log: () => undefined, watchMs: 1e6, registry });
    const app = { requireClient: client, log: () => undefined } as unknown as App;
    return { forwards, connector: new Connector(app, { forwards } as unknown as Ports, mem() as any) };
  };

  it('asks once, connects the declared and the template service, and closes them', async () => {
    const w = window();
    await w.connector.folderBox(BOX);
    await w.connector.folderBox(BOX);
    assert.equal(asked.length, 1);
    assert.deepEqual(w.forwards.all.map((f) => f.service?.name).sort(), ['cache', 'postgres']);
    for (const f of w.forwards.all) {
      const s = net.connect(f.localPort, '127.0.0.1');
      await new Promise((resolve, reject) => s.once('connect', resolve).once('error', reject));
      s.destroy();
    }
    await w.forwards.close();
    assert.equal(fs.readdirSync(path.join(dir, 'connect')).length, 0);
  });

  it('does nothing after "Not now" or when the setting is off', async () => {
    answer = 'Not now';
    const w = window();
    await w.connector.folderBox(BOX);
    assert.equal(w.forwards.size, 0);
    setting = false;
    const other = window();
    await other.connector.folderBox(BOX);
    assert.equal(other.forwards.size, 0);
  });

  it('a second window uses the first one\'s forward and takes it over when that window closes', async () => {
    setting = true;
    const first = window(new Registry(dir, process.ppid));
    await first.connector.folderBox(BOX);
    const second = window();
    await second.connector.folderBox(BOX);
    const port = (w: typeof first) => w.forwards.all.map((f) => f.localPort).sort();
    assert.deepEqual(port(second), port(first));
    assert.ok(second.forwards.all.every((f) => f.shared));
    await first.forwards.close();
    await second.forwards.check();
    assert.ok(second.forwards.all.every((f) => !f.shared));
    await second.forwards.close();
  });
});
