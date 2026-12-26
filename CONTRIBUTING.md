<!-- Copyright 2026 Neural Inverse -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Contributing

Issues and pull requests are welcome. By contributing you agree that your contribution is licensed
under the Apache License 2.0 of this repository.

## Build and test

You need Node.js 22.

```
npm ci --ignore-scripts
npm run typecheck
npm test                # unit tests against a stand-in Sandscale API (test/mock-api.ts), no account
npm run package         # type-check, test, bundle, build dist-package/sandscale.vsix and check it
xvfb-run -a node scripts/host-test.mjs stable   # a real VS Code (Linux, needs a display)
```

The tests need no Sandscale account and no network once dependencies are installed. Sandscale's
SDK is the published `@sandscale/sdk`, pinned in `package.json`.

## Guidelines

- The extension only shows what the Sandscale server allows; the server decides, the editor offers
  the buttons. Do not add a client-side rule that the server does not enforce.
- Follow VS Code's own patterns (tree views, quick picks, the output channel); no invented UI.
- Keep a secret out of the repository, the logs and the package: `scripts/check-package.mjs` fails a
  package that holds something shaped like a credential.
- Use regular dashes in text; keep messages plain and say the next step.
- Update `CHANGELOG.md` for a change a person can see.

## Releases

Maintainers release by pushing a tag `vX.Y.Z` equal to the version in `package.json`; the Release
workflow builds, tests, packages and publishes.
