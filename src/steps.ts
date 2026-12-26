// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// Multi-step questions in the editor's quick input: a title, "Step 2 of 5", a Back button, one
// question a step. The runner is plain logic (tested); the two steps are the quick input.

import * as vscode from 'vscode';
import type { Choice } from './wizard';

export type StepOutcome = 'next' | 'back' | 'cancel';
export type Step = (n: number, total: number) => Promise<StepOutcome>;

/** Runs the steps in order; Back returns to the one before; false when the person cancelled. */
export async function runSteps(steps: readonly Step[]): Promise<boolean> {
  let i = 0;
  while (i < steps.length) {
    const outcome = await (steps[i] as Step)(i + 1, steps.length);
    if (outcome === 'cancel') return false;
    i = outcome === 'back' ? Math.max(0, i - 1) : i + 1;
  }
  return true;
}

export interface PickOptions<T> {
  title: string;
  step?: number;
  total?: number;
  placeholder?: string;
  items: Choice<T>[];
  /** The one to start on (the last used, or the server's default). */
  active?: T;
  canBack?: boolean;
  /** Closes the question as if the person had cancelled it. */
  signal?: AbortSignal;
}

/** One question with choices. An unavailable choice says why in the box and stays open. */
export function stepPick<T>(o: PickOptions<T>): Promise<{ value: T } | 'back' | undefined> {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { choice: Choice<T> }>();
    qp.title = o.title;
    if (o.step !== undefined) qp.step = o.step;
    if (o.total !== undefined) qp.totalSteps = o.total;
    if (o.placeholder) qp.placeholder = o.placeholder;
    qp.matchOnDescription = true;
    qp.ignoreFocusOut = true;
    if (o.canBack) qp.buttons = [vscode.QuickInputButtons.Back];
    qp.items = o.items.map((choice) => ({ label: choice.label, ...(choice.description ? { description: choice.description } : {}), choice }));
    const start = qp.items.find((i) => i.choice.value === o.active);
    if (start) qp.activeItems = [start];
    let done = false;
    const finish = (r: { value: T } | 'back' | undefined) => {
      if (done) return;
      done = true;
      qp.dispose();
      resolve(r);
    };
    qp.onDidTriggerButton(() => finish('back'));
    qp.onDidAccept(() => {
      const pick = qp.selectedItems[0] ?? qp.activeItems[0];
      if (!pick) return;
      if (!pick.choice.available) {
        qp.placeholder = `${pick.choice.label.replace(/^\$\([^)]+\)\s*/, '')}: ${pick.choice.reason || 'not available now'}`;
        return;
      }
      finish({ value: pick.choice.value });
    });
    qp.onDidHide(() => finish(undefined));
    o.signal?.addEventListener('abort', () => finish(undefined), { once: true });
    qp.show();
    if (o.signal?.aborted) finish(undefined);
  });
}

export interface InputOptions {
  title: string;
  step?: number;
  total?: number;
  prompt?: string;
  placeholder?: string;
  value?: string;
  validate?: (v: string) => string | undefined;
  canBack?: boolean;
}

/** One question with a typed answer, checked as it is typed. */
export function stepInput(o: InputOptions): Promise<{ value: string } | 'back' | undefined> {
  return new Promise((resolve) => {
    const ib = vscode.window.createInputBox();
    ib.title = o.title;
    if (o.step !== undefined) ib.step = o.step;
    if (o.total !== undefined) ib.totalSteps = o.total;
    if (o.prompt) ib.prompt = o.prompt;
    if (o.placeholder) ib.placeholder = o.placeholder;
    if (o.value !== undefined) ib.value = o.value;
    ib.ignoreFocusOut = true;
    if (o.canBack) ib.buttons = [vscode.QuickInputButtons.Back];
    let done = false;
    const finish = (r: { value: string } | 'back' | undefined) => {
      if (done) return;
      done = true;
      ib.dispose();
      resolve(r);
    };
    ib.onDidChangeValue((v) => {
      ib.validationMessage = o.validate?.(v) ?? undefined;
    });
    ib.onDidTriggerButton(() => finish('back'));
    ib.onDidAccept(() => {
      const problem = o.validate?.(ib.value);
      if (problem) {
        ib.validationMessage = problem;
        return;
      }
      finish({ value: ib.value });
    });
    ib.onDidHide(() => finish(undefined));
    ib.show();
  });
}
