# Sandscale for VS Code, Cursor, Windsurf and VSCodium

Sandscale runs code in isolated cloud boxes: sandboxes that start in seconds, workspaces you
develop in, workstations with a desktop and build hosts for heavy jobs. This extension brings them
into your editor, and gives your editor's AI the Sandscale MCP server so it can offload builds,
tests and untrusted code.

## Sign in

Open the Sandscale view in the activity bar and choose **Sign in with the browser**. Your browser
opens Sandscale's sign-in; when you are back, the view lists your boxes. In a remote window, or
where no browser can reach this machine, choose **Sign in with a code** and enter the code on the
page that opens.

The extension keeps your sign-in in the editor's secret storage (your system keychain) and writes no
credential to disk. **Sandscale: Sign Out** ends the sign-in on the server too.

## The Sandscale view

Everything the view lists, you can act on, wherever your plan and organization allow it:

- **Sandboxes**: **New Sandbox...** asks for every option Sandscale offers (template, size, disk,
  network, lifetime, environment variables, Vault secrets). Open a terminal, pause and resume, fork,
  snapshot, change the lifetime, start a background process, stop. **New Sandbox from This Folder**
  sends your folder and **Send Folder Changes** keeps it in step.
- **Files** of a sandbox open in the editor and **save back** to the sandbox. Create, upload, rename
  and delete files and folders.
- **Forwarded ports**: a sandbox's server at `localhost` here (see below).
- **Ports and previews**: make, copy, open and revoke preview links; close a port.
- **Processes**: list, follow the output, stop.
- **Workspaces**: create, edit, start, stop, delete; open in a new window over Remote SSH (see below)
  or **Open Terminal in Workspace** here.
- **Workstations**: create, wake, sleep, delete, and **Open Desktop** in your editor's own browser.
- **Build host leases**: start a lease, run a command on the host and read its output, release.
- **Snapshots**: start a new sandbox from one, make a template of one, delete.
- **Templates**: create from a Dockerfile, a running sandbox or a snapshot; status; rebuild; delete.
- **Vault**: secret names only. A value is entered on Sandscale's secure secret page, never in the editor.

What you may do is decided by Sandscale, as everywhere else: the view only offers the buttons.
Anything that deletes or ends something asks first, and a refusal is shown as Sandscale worded it.

## Run in Sandscale

Your files, editor and git stay on this computer. A run sends a copy of the folder to a sandbox of its
own, runs the command there and streams the output here. No setup: click Run; if you are not signed
in yet, signing in comes first and the run goes on.

- **Run This File in Sandscale** (the cloud button above the editor): Python, JavaScript, TypeScript,
  Go, shell, Ruby, PHP, Rust and Java.
- **Run a Command in Sandscale** and **Run a Task in Sandscale...** (any shell task of the folder;
  `tasks.json` is not changed).
- **Tasks**: `npm` scripts, `make` targets, `go test` and `pytest` are offered in Run Task under
  Sandscale. In `tasks.json`, a task of type `sandscale` runs its own command, or another task's:

  ```json
  { "label": "test (Sandscale)", "type": "sandscale", "task": "test", "problemMatcher": "$go" }
  { "label": "e2e (Sandscale)", "type": "sandscale", "command": "make e2e", "cwd": "web",
    "env": { "CI": "1" }, "vault": { "API_KEY": "secret/app#key" } }
  ```

- **Run view**: a launch configuration of type `sandscale` runs a file or a command with its output in
  the Debug Console. It runs, it does not step.
- **Test Explorer**: every test of the folder, run in its sandbox. See [Tests](#tests).

Ctrl+C, closing the terminal or **Stop Run** stops the command in the sandbox too. When it ended, press
r to run it again.

**What is sent.** The first run sends the folder once (or clones it, when it is a repository on one of
your organization's source connections; no token enters the box). After that only what changed goes up,
and a file you delete here is deleted there. **Show What Is Sent** lists it, also offline. Never sent:
environment and key files (`.env`, `*.pem`, `id_*`, `.npmrc`, `*.tfvars`, cloud credentials), whatever
is configured, and what git ignores. Leave out more with a `.sandscaleignore` file (written like
`.gitignore`) or `sandscale.sync.exclude`. Dependencies such as `node_modules` stay here: install them in
the sandbox once, it keeps them.

**The sandbox** is kept for the folder and ends by itself `sandscale.idleMinutes` after the last run.

**Without a connection** the editor, tasks, debugging and tests here work as always. The status bar says
"Sandscale: offline", and a run you ask for ends with one line.

## Tests

The Test Explorer shows the folder's tests as folder, file, suite and test: go test, pytest, Vitest, Jest
and node --test. They are read from the source as you type, so nothing is run or installed to see them and
it works offline. The folder's line says which runner was found and its command.

![Tests over three boxes](docs/screenshots/u3-tests-parallel/run.gif)

- **Run in Sandscale** (the default) runs what you picked, from one test to everything, in the folder's
  sandbox.
- **Run in Sandscale (parallel)** spreads the files over the sandbox and copies of it, as they are at that
  moment, dependencies included. The output arrives live, each line under its shard, and a shard's tests
  are marked when it is done. The files are dealt by how long they took last time. At the end the run says
  how many boxes and how many minutes of box time it used.
- Each test has its result and time; a failure shows expected and actual at the failing line of your file.
  A test that could not run (its file does not load, a box ended, time ran out) is marked as an error with
  the reason, not as failed.
- **Rerun Failed Tests** runs only those, with the default profile; **Rerun Last Run** uses the profile of
  the last run.
- Stopping the run stops the commands and the copies. The copies are also stopped when the window closes,
  and end by themselves within ten minutes when this computer goes away.

`sandscale.tests.shards` sets the number of boxes: `auto` is about one for every 8 test files, 1 to 8, never
more than your organization may run at once. When there is no room for copies, separate boxes are started
from a snapshot of the folder, or fewer boxes are used, and the run says so. A snapshot holds only the
folder: what was installed elsewhere in the sandbox is not in those boxes.

Tests whose names are made at run time (`each`, `parametrize`, subtests, loops) show as one entry until a
run names them. **Discover tests with the project's runner** lists the real names in the sandbox without
running the tests (node --test has no such list). A test whose name cannot be known from the source runs
with its whole file, and the output says so.

A project with its own way to run tests sets `sandscale.tests.command`, for example
`uv run pytest {tests}`, `pnpm exec vitest run {tests}` or `go test -race {tests}`. Debugging a test stays
on this computer.

## What a folder may ask for

A folder brings its own files, so some things wait for your yes. A task's Vault secrets and the folder's
values for `sandscale.tests.command`, `sandscale.tests.shards` and `sandscale.idleMinutes` are shown once, in
words, when a run needs them; each exact value is remembered for the folder, and a changed value is a new
question. **Use Settings and Vault Secrets of This Folder...** changes an answer. Your own settings in your
user settings are yours and are not asked about. Idle time that a repository asks for is cut to 120 minutes
unless your own setting is higher.

A `.yarnrc.yml` or `.yarnrc` that holds a token or password is not sent; **Show What Is Sent** lists it.
**Choose What To Do With .yarnrc.yml...** sends it, or leaves it here (put the token in Sandscale Vault and
name it under `vault` of a task). A value like `${NPM_TOKEN}` is not a token and the file goes as it is.

## Project defaults

A project can say once how its sandboxes start, under `customizations.sandscale` of its `devcontainer.json`
(`.devcontainer/devcontainer.json`, `.devcontainer.json` or `.devcontainer/<folder>/devcontainer.json`, the
first found). It is never needed; without it everything works as described above.

```jsonc
{
  "image": "mcr.microsoft.com/devcontainers/base:debian",
  "customizations": {
    "sandscale": {
      "template": "builtin:node",
      "size": { "vcpus": 4, "memoryMb": 8192, "diskGb": 20 },
      "network": "allowlist",             // none, allowlist, open_web, or a preset such as npm
      "ports": [3000],                    // reached at localhost while a run goes on
      "idleMinutes": 60,                  // 5 to 1440
      "env": { "NODE_ENV": "test" },      // plain values only
      "vault": { "DB_URL": "secret/app#url" }  // references, never values
    }
  }
}
```

- Every key is optional. Your settings (`sandscale.template`, `sandscale.idleMinutes`), a task's own values and
  what you choose in **New Sandbox** win; **New Sandbox** marks each value "from devcontainer.json".
- Apart from these and the ports and services named above, nothing else in the file is used: no command, feature, mount or variable of it is run or sent. A value that
  does not fit is left out with one line in the terminal, and Sandscale checks every start again.
- A `network` wider than `allowlist`, and `vault`, are used only after you said so: the run stops with one line,
  you choose with **Use Project Network Setting**, and are asked again only when the value changes.
- **Save Project Defaults...**, also **Save these as project defaults** under the folder's sandbox in the view,
  takes what your last sandbox used. You see the change in a diff, and it is written only when you pick
  **Write to devcontainer.json**. Comments and everything else in the file stay. Without a
  `devcontainer.json` the settings are copied for you instead: a file without an image does not open in Dev
  Containers. **Show Project Defaults** opens the block.

## The box's services, connected by themselves

When the folder's sandbox runs, its databases and services are reached at `localhost` on this computer, for you only. What is
connected: the services the sandbox declares, those `devcontainer.json` names (`forwardPorts`, `portsAttributes`,
`customizations.sandscale.services`) and the database of a service template. The first time you are asked; the setting
`sandscale.connectServices` decides after that.

```json
{ "customizations": { "sandscale": { "services": [
  { "port": 5432, "kind": "postgres", "user": "app", "database": "shop", "vault": { "path": "secret/db", "field": "password" } }
] } } }
```

The status bar entry copies a connection string (without a password; a `vault` reference is shown as where to find it), opens a
web service in the browser, opens PostgreSQL or MongoDB in Microsoft's PostgreSQL or MongoDB extension when installed, or
disconnects. The forwards come back by themselves after sleep or a lost network and end with the box. In an untrusted folder
the file is not read. One forward per port is shared between windows and the Sandscale CLI through `~/.sandscale/connect`, which
holds process ids and local ports only.

## Sandbox ports on localhost

A server that listens in a sandbox can be reached at `http://localhost:<port>` on this computer, by you
only: your browser, your tools and your tests use it as if it ran here.

- **Forward a Port...**, or the plug button of **Forwarded ports** under a sandbox. From there: **Open in
  Browser**, **Copy Local Address**, **Share Preview Link** (your team, or anyone where your organization
  allows it) and **Stop Forwarding**.
- **Declared ports** are forwarded while the run that declares them goes on: `"ports": [3000]` on a
  `sandscale` task or launch configuration, or for every run of the project in `devcontainer.json`:

  ```json
  { "customizations": { "sandscale": { "ports": [3000, 5173] } } }
  ```

- A port that a program in the sandbox opens and nobody declared is offered in the status bar
  ("3000 is open in the box"). Nothing is forwarded until you click.

The local port has the same number, or the next free one when something here already uses it (the view
shows `3000 -> localhost:3001`). It listens on 127.0.0.1 only. In a remote window (Remote SSH, Codespaces,
Dev Containers) that is the remote computer, and Open in Browser goes through the editor's own
forwarding. Ports close when you stop them, when the sandbox ends and when the window closes; one with a
preview link stays shared until its time is up. Without a connection the view says "paused, reconnecting".

## Open in VS Code

Run in Sandscale is the way to use Sandscale from day to day: you edit here, and only the heavy work runs
there. When you want the whole editor in the cloud instead, run **Sandscale: Open in VS Code...** and pick one
of your workspaces or running sandboxes. It opens in a new window over Remote SSH (the list is titled with
your editor's name in Cursor, Windsurf and others). A stopped workspace starts first, after one question.

- **Files you edit in that window live in the cloud, not on this computer.** Commit and push there, or
  download them from **Files** in the view. A sandbox is deleted with its files when its time is up, and the
  time is in the list: give it more with **Change lifetime**, or use a workspace for work that lasts.
- **Remote SSH** is an extension of your editor's; if none is installed, picking something offers it. The
  first time it opens a host it may ask for the platform (Linux), and it downloads your editor's server
  there. A sandbox must be allowed to reach that download: for VS Code, `update.code.visualstudio.com` and
  `vscode.download.prss.microsoft.com`. A sandbox without network access cannot be opened this way unless
  the server is already in its template.
- **No keys to manage.** The extension makes a key per workspace or sandbox, which never leaves this
  computer, and gets a certificate that lasts minutes each time you connect. The host's key is pinned. No
  Sandscale token is written to disk: SSH goes through the window you opened it from, so keep that window
  open.
- **What is written.** After asking once, one block between Sandscale marker lines in `~/.ssh/config` (a
  copy of the file is saved next to it first); nothing else in the file changes. The keys,
  certificates and pinned host keys are in the extension's own storage. A sandbox's entry and key go again when you open another sandbox after a day
  without use. To remove everything, delete the block and the `ssh` folder of the extension's storage.

Your organization decides whether SSH into sandboxes is allowed, and for whom.

## Status bar

The status bar reads "Sandscale: 2 running, 1,340 h left" (running sandboxes, vCPU-hours left this
period) and the bell when notices wait; click it to open the Sandscale view. Signed out it reads
"Sandscale: Sign in". When the open folder has a sandbox, its state and the time left follow, and the
click shows it in the view. Notices you act on soon (a sandbox ending, a run finished, an approval waiting)
appear once; the rest wait behind the bell.

## Your editor's AI

**Add the Sandscale MCP Server to This Editor's AI** (in the view's menu) gives the AI in your
editor the Sandscale MCP server:

- VS Code: the server appears in the MCP servers list; start it there. It asks you to sign in to
  Sandscale the first time.
- **Set up Sandscale for your agents** (the generator's table, one method per agent, in this order: Sandscale's plugin, else Sandscale's skills with the MCP configuration, else the MCP configuration with a rules file). The extension shows exactly what it will run or write and asks first; **Undo agent connection** reverses it and removes only what Sandscale added.

  | Agent | Method | How |
  | --- | --- | --- |
  | Claude Code | plugin | `claude plugin marketplace add sandscale/plugins`, then `claude plugin install sandscale@sandscale --scope user` |
  | Codex | plugin | `codex plugin marketplace add sandscale/plugins`, then `codex plugin add sandscale@sandscale` |
  | GitHub Copilot CLI | plugin | `copilot plugin marketplace add sandscale/plugins`, then `copilot plugin install sandscale@sandscale` |
  | Gemini CLI | plugin | `gemini extensions install https://github.com/sandscale/gemini-cli-sandscale --consent --auto-update` |
  | Cursor | plugin | the extension writes the plugin into `~/.cursor/plugins/local/sandscale` (terminal: `git clone` of `sandscale/cursor-plugin` there) |
  | Antigravity | plugin | the extension writes the plugin into `~/.gemini/config/plugins/sandscale`, shared by the IDE, the App and the CLI (terminal: `agy plugin install https://github.com/sandscale/antigravity-plugin`) |
  | Windsurf, Kiro, Cline | skills | our `sandscale-*` skill folders in the agent's skills folder, plus its MCP configuration |
  | VS Code, VSCodium, GitHub Copilot, Goose, OpenCode, Zed, any `AGENTS.md` agent | rules | the MCP configuration and a rules or instructions file, merged between Sandscale's markers |

  Commands run only when the agent's CLI is installed; otherwise they are offered to copy. No token is written: each agent signs in to Sandscale when it first connects.

## Settings

| Setting | Default | What it is |
| --- | --- | --- |
| `sandscale.region` | home region | Region of new sandboxes (`us`, `eu`) |
| `sandscale.template` | by language | Template of the sandboxes Run in Sandscale starts |
| `sandscale.keepSandbox` | on | Reuse one sandbox per folder |
| `sandscale.idleMinutes` | 30 | How long that sandbox stays after the last run |
| `sandscale.sync.exclude` | none | More files to leave out, like lines of a `.gitignore` |
| `sandscale.tests.shards` | `auto` | Boxes of a parallel test run, 1 to 16 |
| `sandscale.tests.command` | by runner | The test command, with `{tests}` where the picks go |
| `sandscale.tests.discoverInBox` | off | List tests with the project's runner when the folder opens |
| `sandscale.refreshSeconds` | 60 | How often the view refreshes while the window has focus |
| `sandscale.apiUrl`, `sandscale.signInUrl`, `sandscale.consoleUrl`, `sandscale.mcpUrl` | Sandscale's | Only for a self-hosted Sandscale |

## Privacy

The extension talks only to Sandscale's API and sign-in (or the self-hosted addresses you set). It
sends no telemetry of its own; Sandscale records your calls as it does for every client. See the
privacy policy at https://sandscale.dev/legal/privacy and the terms at https://sandscale.dev/legal/terms.

## Help

Documentation: https://docs.sandscale.dev. Questions and problems: https://github.com/sandscale/vscode/issues or https://sandscale.dev/support.
