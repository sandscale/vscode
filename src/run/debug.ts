// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The debug type "sandscale": Run (F5, Ctrl+F5 or the Run view) starts a file or a command in the
// folder's sandbox with its output in the Debug Console; the toolbar's Stop stops it. It runs, it
// does not step: a breakpoint says so.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { portsOf } from '../ports/declared';
import { runCommandFor, shq } from '../project';
import { cwdOf, envOf, inside, refusedLine, vaultOf } from './commandline';
import type { Runner, RunSink, RunSpec } from './runner';
import { took } from './runner';
import { toDebugConsole } from './console';

export const DEBUG_TYPE = 'sandscale';

export interface LaunchConfig {
  name?: string;
  program?: unknown;
  args?: unknown;
  cwd?: unknown;
  env?: unknown;
  vault?: unknown;
  template?: unknown;
  ports?: unknown;
}

const SNIPPET: vscode.DebugConfiguration = { type: DEBUG_TYPE, request: 'launch', name: 'Run in Sandscale', program: '${file}', args: [], cwd: '${workspaceFolder}' };

/** What a launch configuration runs: a file of the folder by its language, or a command line as written. */
export function launchSpec(config: LaunchConfig, folder: vscode.WorkspaceFolder, isFile: (rel: string) => boolean, languageId?: string): { spec: RunSpec; refused: string[] } {
  const root = folder.uri.fsPath;
  if (typeof config.program !== 'string' || !config.program.trim()) throw new Error('"program" is a file of this folder or a command.');
  const args = Array.isArray(config.args) ? config.args.map((a) => String(a)) : [];
  const cwd = cwdOf(config.cwd, root);
  const rel = inside(root, config.program);
  let command: string;
  if (rel && isFile(rel)) {
    // From the working directory, as a person would type it there.
    const from = path.posix.relative(cwd || '.', rel) || rel;
    const line = runCommandFor(from.startsWith('-') ? `./${from}` : from, languageId);
    if (!line) throw new Error(`Sandscale does not know how to run ${rel}. Write the command as "program".`);
    command = line;
  } else if (path.isAbsolute(config.program)) throw new Error('"program" is a file of this folder or a command.');
  else command = config.program;
  const { env, refused } = envOf(config.env);
  const vault = vaultOf(config.vault);
  return {
    spec: {
      folder,
      command: [command, ...args.map(shq)].join(' '),
      title: config.name || path.posix.basename(rel ?? 'run'),
      env,
      ports: portsOf(config.ports),
      ...(languageId ? { languageId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(vault.length ? { vault } : {}),
      ...(typeof config.template === 'string' && config.template ? { template: config.template } : {}),
    },
    refused,
  };
}

interface Message {
  seq: number;
  type: string;
  command?: string;
  arguments?: Record<string, unknown>;
}

/** The debug adapter: the few requests a run needs, in the extension itself (no process, no port). */
export class RunAdapter implements vscode.DebugAdapter {
  private readonly sent = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.sent.event;
  private seq = 1;
  private over = false;
  private readonly sink: RunSink = {
    write: (text, stream) => this.output(toDebugConsole(text), stream ?? 'console'),
    line: (text) => this.output(`${toDebugConsole(text)}\n`, 'console'),
  };

  constructor(
    private readonly runner: Pick<Runner, 'execute' | 'failure'>,
    private readonly spec: () => Promise<{ spec: RunSpec; refused: string[] }>,
  ) {}

  private send(m: Record<string, unknown>): void {
    this.sent.fire({ seq: this.seq++, ...m } as vscode.DebugProtocolMessage);
  }

  private event(event: string, body?: Record<string, unknown>): void {
    this.send({ type: 'event', event, ...(body ? { body } : {}) });
  }

  private output(output: string, category: string): void {
    if (output) this.event('output', { category, output });
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    const m = message as unknown as Message;
    if (m.type !== 'request') return;
    const ok = (body?: Record<string, unknown>) => this.send({ type: 'response', request_seq: m.seq, command: m.command, success: true, ...(body ? { body } : {}) });
    switch (m.command) {
      case 'initialize':
        ok({ supportsConfigurationDoneRequest: true, supportsTerminateRequest: true });
        this.event('initialized');
        return;
      case 'launch':
        ok();
        void this.run();
        return;
      case 'setBreakpoints': {
        const asked = Array.isArray(m.arguments?.breakpoints) ? m.arguments.breakpoints : [];
        ok({ breakpoints: asked.map(() => ({ verified: false, message: 'Run in Sandscale runs the program; it does not stop at breakpoints.' })) });
        return;
      }
      case 'threads':
        ok({ threads: [] });
        return;
      case 'terminate':
      case 'disconnect':
        this.stop();
        ok();
        return;
      default:
        ok();
    }
  }

  private async run(): Promise<void> {
    let code = 1;
    try {
      const { spec, refused } = await this.spec();
      const line = refusedLine(refused);
      if (line) this.sink.line(line);
      const r = await this.runner.execute(spec, this.sink);
      code = r.exitCode;
      this.sink.line(`[${r.stopped ? 'stopped, ' : ''}exit code ${code}] in ${took(r.durationMs)}`);
    } catch (e) {
      this.output(`${this.runner.failure(e)}\n`, 'stderr');
    }
    if (this.over) return;
    this.over = true;
    this.event('exited', { exitCode: code });
    this.event('terminated');
  }

  private stop(): void {
    this.sink.onCancel?.();
  }

  dispose(): void {
    this.stop();
    this.over = true;
  }
}

export function registerDebug(runner: Runner): vscode.Disposable[] {
  return [
    vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
      provideDebugConfigurations: () => [{ ...SNIPPET }],
      resolveDebugConfiguration: (_folder, config) => (config.type || config.request || config.name ? { ...config, program: config.program ?? '${file}' } : { ...SNIPPET }),
    }),
    vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, {
      createDebugAdapterDescriptor: (session) =>
        new vscode.DebugAdapterInlineImplementation(
          new RunAdapter(runner, async () => {
            const folder = session.workspaceFolder ?? vscode.workspace.workspaceFolders?.[0];
            if (!folder || folder.uri.scheme !== 'file') throw new Error('Open a folder first.');
            const program = typeof session.configuration.program === 'string' ? session.configuration.program : '';
            const rel = inside(folder.uri.fsPath, program);
            const uri = rel ? vscode.Uri.joinPath(folder.uri, rel) : undefined;
            const file = uri
              ? await vscode.workspace.fs.stat(uri).then(
                  (s) => s.type === vscode.FileType.File,
                  () => false,
                )
              : false;
            const doc = uri ? vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString()) : undefined;
            return launchSpec(session.configuration, folder, () => file, doc?.languageId);
          }),
        ),
    }),
  ];
}
