// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

/** The Debug Console draws colours; other terminal controls (cursor moves, titles) are taken out. */
export function toDebugConsole(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, '');
}
