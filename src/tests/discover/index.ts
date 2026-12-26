// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

import type { TestKind } from '../../project';
import type { Found } from '../types';
import { discoverGo } from './go';
import { discoverJs } from './js';
import { discoverPy } from './py';

/** The tests of a file, from its text alone: at once, offline, nothing of the project is run. */
export function discover(kind: TestKind, text: string): Found[] {
  if (kind === 'go') return discoverGo(text);
  if (kind === 'pytest') return discoverPy(text);
  return discoverJs(text);
}
