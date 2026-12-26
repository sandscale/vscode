// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The ports a project says its servers use: `ports` of a sandscale task or launch configuration, and
// `customizations.sandscale.ports` of devcontainer.json (read with the other project defaults).

import { readProject } from '../defaults/read';

export { MAX_PORTS, parseJsonc, portsOf, validPort } from '../defaults/read';

/** The ports `customizations.sandscale.ports` of the folder's devcontainer.json names. */
export async function declaredPorts(root: string): Promise<number[]> {
  return (await readProject(root))?.values.ports ?? [];
}
