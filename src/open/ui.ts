// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// "Sandscale: Open in VS Code...": one list of what can be opened, then the opener of remote.ts.
// Everything that can go wrong before something is picked is said in the list itself.

import * as vscode from 'vscode';
import type { App } from '../app';
import { pollUntil } from '../actions';
import { guarded } from '../commands';
import { errorLine } from '../model';
import type { RemoteOpener, Target } from '../remote';
import { editorName, failureRow, find, rowsOf, sshRefusal, type Found, type Row } from './list';

type Item = vscode.QuickPickItem & { row: Row };
type Picked = { do: 'open' | 'start'; target: Target } | { do: 'signIn' };

const START_MS = 5 * 60_000;

/** Shows the list at once, fills it when the answers are there; undefined when it was closed. */
function choose(app: App, refused: Map<string, string>): Promise<Picked | undefined> {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<Item>();
    const abort = new AbortController();
    const title = `Open in ${editorName(vscode.env.appName)}`;
    const hint = 'Opens a new window that edits in the cloud, over Remote SSH';
    let list: Row[] = [];
    let starting: Target | undefined;
    let done = false;
    const show = (rows: Row[], placeholder: string) => {
      qp.items = rows.map((row) => ({ label: row.label, ...(row.description ? { description: row.description } : {}), row }));
      qp.placeholder = placeholder;
    };
    const back = () => {
      starting = undefined;
      qp.title = title;
      qp.buttons = [];
      show(list, hint);
    };
    const finish = (r: Picked | undefined) => {
      if (done) return;
      done = true;
      abort.abort();
      qp.dispose();
      resolve(r);
    };
    qp.title = title;
    qp.matchOnDescription = true;
    qp.ignoreFocusOut = true;
    qp.onDidTriggerButton(back);
    qp.onDidHide(() => finish(undefined));
    qp.onDidAccept(() => {
      const a = (qp.selectedItems[0] ?? qp.activeItems[0])?.row.action;
      if (!a) return;
      if (starting && a.do === 'start') return finish(a);
      if (a.do === 'nothing') qp.placeholder = a.why;
      else if (a.do === 'start') {
        // The one question: starting it uses the plan's hours.
        starting = a.target;
        qp.value = '';
        qp.title = `${title}: ${a.target.name}`;
        qp.buttons = [vscode.QuickInputButtons.Back];
        show([{ label: '$(play) Start and open', description: 'it is running, and uses your hours, until you stop it', action: a }], `${a.target.name} is stopped`);
      } else finish(a);
    });
    const client = app.client();
    if (!client) {
      list = [{ label: '$(sign-in) Sign in to Sandscale', description: 'to see your workspaces and sandboxes', action: { do: 'signIn' } }];
      back();
      qp.show();
      return;
    }
    qp.placeholder = 'Looking for your workspaces and sandboxes...';
    qp.busy = true;
    qp.show();
    find(client, abort.signal, (l) => app.log(l)).then(
      (f: Found) => (list = rowsOf({ ...f, refused })),
      (e: unknown) => {
        if (done) return;
        list = [failureRow(e)];
        app.log(`Open in VS Code: ${errorLine(e)}`);
      },
    ).then(() => {
      if (done) return;
      qp.busy = false;
      back();
      if (list.length === 1 && list[0]?.action.do === 'nothing') qp.placeholder = '';
    });
  });
}

/** Starts a stopped workspace and waits until it runs. False when the person stopped waiting. */
async function startWorkspace(app: App, t: Target & { kind: 'workspace' }, token: vscode.CancellationToken): Promise<boolean> {
  const client = app.requireClient();
  const region = t.region ? { region: t.region } : {};
  await client.workspaces.start(t.workspaceId, region);
  app.refreshAll();
  const w = await pollUntil(
    () => client.workspaces.get(t.workspaceId, region),
    (x) => x.status === 'running' || x.status === 'failed',
    { token, timeoutMs: START_MS, intervalMs: 2000 },
  );
  app.refreshAll();
  if (token.isCancellationRequested) return false;
  if (w.status === 'failed') throw new Error(`${t.name} did not start. Its build log is in the console.`);
  if (w.status !== 'running') throw new Error(`${t.name} is still ${w.status} after 5 minutes. Try again when it runs.`);
  return true;
}

export function registerOpen(app: App, opener: RemoteOpener): vscode.Disposable {
  return vscode.commands.registerCommand(
    'sandscale.openInEditor',
    guarded(app, async () => {
      const refused = new Map<string, string>();
      for (;;) {
        const picked = await choose(app, refused);
        if (!picked) return;
        if (picked.do === 'signIn') {
          await vscode.commands.executeCommand('sandscale.signIn');
          return;
        }
        // Before anything is started: without Remote SSH it could not be opened.
        if (!opener.remoteSshInstalled()) return void (await opener.offerRemoteSsh());
        const t = picked.target;
        try {
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Opening ${t.name} in a new window`, cancellable: picked.do === 'start' }, async (p, token) => {
            if (picked.do === 'start' && t.kind === 'workspace') {
              p.report({ message: 'starting it' });
              if (!(await startWorkspace(app, t, token))) return;
              p.report({ message: '' });
            }
            await opener.open(t);
          });
          return;
        } catch (e) {
          const why = t.kind === 'sandbox' ? sshRefusal(e) : undefined;
          if (!why || t.kind !== 'sandbox') throw e;
          refused.set(t.sandboxId, why);
        }
      }
    }),
  );
}

