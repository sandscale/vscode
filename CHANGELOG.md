# Changelog

## Unreleased

- **The box's services connect by themselves.** When the folder's sandbox runs, the services it declares, the ports of
  `forwardPorts` and `customizations.sandscale.services` in `devcontainer.json`, and the database of a service template are
  reached at `localhost`. You are asked once; `sandscale.connectServices` turns it on or off. The status bar lists them: copy
  the connection string (never with a password), open a web service in the browser, hand PostgreSQL or MongoDB to Microsoft's
  PostgreSQL or MongoDB extension, or disconnect. This replaces "never forwarded by itself" for declared services only; a
  port a program merely opens is still offered, not forwarded.
- **One forward per port.** Windows, and the Sandscale CLI, share a forward through `~/.sandscale/connect` (process id and
  address only). An exposure is now asked for as long as your organization's policy allows and moved on while you use it.
- **What a folder asks for waits for your yes.** Vault secrets named by a task, and the settings
  `sandscale.tests.command`, `sandscale.tests.shards` and `sandscale.idleMinutes` when they come from the
  folder's `.vscode/settings.json`, are shown once and used only after you allow that exact value.
  Your own user settings need no question. **Use Settings and Vault Secrets of This Folder...** decides again.
- **A `.yarnrc.yml` or `.yarnrc` with a token or password** (a `...AuthToken` or `...Password` key with a
  value that is not a `${VARIABLE}`) is not sent. One line says so; **Choose What To Do With .yarnrc.yml...**
  sends it, or keeps it here and points to Vault. The choice holds until the file changes.
- **Idle time asked for by a repository** (a project file or the folder's settings) is cut to 120 minutes,
  unless your own `sandscale.idleMinutes` is higher.
- **Every test in the Test Explorer.** Files, suites and tests of go test, pytest, Vitest, Jest and
  node --test are read from the source, also offline, and run one by one or all together. Each has its
  result and time; a failure shows expected and actual at the failing line. **Discover tests with the
  project's runner** lists names that are made at run time.
- **Tests in parallel.** The profile **Run in Sandscale (parallel)** (it replaces "in parallel shards") spreads
  the files over copies of the folder's sandbox, with live output for each and a balance from the last
  times. The copies are stopped when the run ends, is stopped or the window closes. New settings:
  `sandscale.tests.shards`, `sandscale.tests.command`, `sandscale.tests.discoverInBox`.
- **Open in VS Code...** lists your workspaces and running sandboxes and opens the one you pick in a new
  window over Remote SSH (**Open in a New Window** on a sandbox in the view does the same). New: sandboxes,
  and stopped workspaces, which start after one question. No SSH key to manage; when your organization
  turned SSH into sandboxes off, the list says so. The window you open from keeps its own connection file,
  so a second window no longer takes over the first one's hosts.
- **Project defaults in `devcontainer.json`.** The template, size, network, ports, idle time, plain
  variables and Vault references under `customizations.sandscale` are where the folder's new sandboxes start;
  your settings and choices win, and nothing else in the file is used. **Save Project Defaults...** (also
  offered under the folder's sandbox in the view) shows the change in a diff and writes it only when you pick
  so. A wider network or a Vault secret named by the file waits for your choice in **Use Project Network
  Setting**. **Show Project Defaults** opens the block.
- Choosing "No network" for a new sandbox is now sent as such; before, your own network default applied.
- **Sandbox ports on localhost.** **Forward a Port...** makes a server in a sandbox reachable at
  `localhost` on this computer, for you only. Tasks and launch configurations take `ports`, forwarded while
  they run, and `customizations.sandscale.ports` of `devcontainer.json` is read. The new **Forwarded
  ports** group of a sandbox opens the address in the browser, copies it, shares a preview link (your team
  by default) or stops it. A port a program opens is offered in the status bar, never forwarded by itself.
- **Run in Sandscale, faster and complete.** The first send goes up as one archive; later runs send only
  what changed, and a file deleted here is deleted in the sandbox. The terminal shows the command, the
  sandbox and the time it took, follows the output through a dropped connection, and r runs it again.
  Ctrl+C, closing the terminal and the new **Stop Run** stop the command in the sandbox.
- **Tasks.** A `sandscale` task can name another task (`task`), and takes `cwd`, `env` and `vault`. npm
  scripts, make targets, go test and pytest are offered in Run Task. **Run a Task in Sandscale...** runs
  any shell task there without changing `tasks.json`. A task now ends with the command's exit code.
- **Run view.** Launch configurations of type `sandscale` run a file or a command (run, not step).
- **Show What Is Sent** lists what goes up and what stays and why. New: `.sandscaleignore`,
  `sandscale.sync.exclude` and nested `.gitignore` files. More key and credential files never go up.
- **The folder's sandbox** ends `sandscale.idleMinutes` (30) after the last run, and a running command
  keeps it. The status bar shows its state and time left.
- Run while signed out: signing in comes first, then the run goes on.
- Without a connection there is one quiet state in the status bar; the message about a finished run in an
  unfocused window is gone.

## 0.4.2 (pre-release)

- **One table for every agent.** The setup reads the generator's table in `agent-targets.json`, by this order per agent: (1) Sandscale's own plugin, (2) Sandscale's skills (`sandscale-*` folders) with the MCP configuration, (3) the MCP configuration and a rules file merged between Sandscale's markers.
- **Plugins**: Claude Code, Codex, Gemini CLI and GitHub Copilot CLI run the agent's own install commands (shown first, with Undo). **Cursor** and **Antigravity** have no install command in the editor, so the extension writes the plugin's files itself into `~/.cursor/plugins/local/sandscale` and `~/.gemini/config/plugins/sandscale` (no git, no download, no CLI needed, Undo removes them); the terminal commands are shown for CLI users.
- **Skills** for Windsurf (`.devin/skills`), Kiro (`.kiro/skills`) and Cline (`.cline/skills`): only our `sandscale-*` folders are written, never anyone's other skills.
- Large sets of files (plugin or skills) are listed in the confirmation instead of opening one diff tab per file.

## 0.4.1 (pre-release)

- **Set up Sandscale for your agents.** For Claude Code, Codex, Gemini CLI and Cursor the extension installs Sandscale's own plugin (MCP server, skills, rules and, for Claude Code, hooks; it updates itself) through the agent's documented install commands, shown before they run, with Undo. Without the agent's CLI the commands are offered to copy. Agents without a plugin keep the MCP configuration and rules file, merged between Sandscale's markers.
- Zed's settings folder is allowed for the MCP configuration.

## 0.4.0 (first public release, pre-release)

- The activity bar icon is a single-colour silhouette of the Sandscale mark that follows the theme.

A pass on how the extension looks and behaves, and fixes for what a real organization showed.

- **First run.** A signed-out view says what Sandscale is in one line and has one button, Sign in to
  Sandscale. After sign-in, Start your first sandbox is one click; an empty section has one action.
- **One view, clear sections.** Sandboxes (open), Workspaces, Workstations and Build hosts, with Snapshots,
  Templates and Vault under More. Icons show state (running green, paused grey, starting a spinner, failed
  red); a line is the state, size and time left; the rest is in the tooltip. A sandbox with no name is its
  template and a short id.
- **Actions where you look.** Hover for the two or three most common actions; everything else is in the
  context menu in groups, with the destructive ones at the bottom, each asking first.
- **New sandbox in one step.** Pick a template and it starts with your last size. Advanced options is a
  step by step form with Back, a step counter and checks, and shows the server's costs.
- **Calmer failures.** Each section loads when opened, on its own, and once more if slow; a section that
  cannot load says so in one line with Retry, never a toast or an API message. Regions that do not serve
  snapshots or templates are not asked. At most one error message of a kind a minute. Plain words with the
  next step; the request id is in the output, not the message.
- **Connecting to a running workspace** waits (with progress) for its SSH key instead of failing.
- **Status bar** reads "Sandscale: 2 running, 1,340 h left"; signed out it reads "Sandscale: Sign in".
- Commands are in the Sandscale category with sentence-case titles; item commands are not in the palette.
- Fixed: "Cannot read properties of undefined (reading 'kind')" when an item command ran without an item.
- Fixed: a failed or stuck snapshot says why in its tooltip and can be retried or deleted.

## 0.3.1

- Open Desktop hands a ticket URL only to the editor's own browser commands (Cursor's, the integrated
  browser of VS Code 1.109 and later, the built-in Simple Browser): never to a command that merely has
  the name, or that an installed extension declares.
- A new single-use ticket for every browser tried; the system browser gets none.
- No URL fragment or ticket reaches a log or a message, even inside another error's text.
- A refusal that needs you in your own sign-in (`person_required`: an API key or an agent cannot open
  a desktop) says so and offers Sign In.

## 0.3.0

- **Open Desktop opens inside the editor.** It asks Sandscale for a single-use ticket and shows the
  workstation's desktop in Cursor's browser, the integrated browser of recent VS Code or the Simple
  Browser panel, with the ticket in the URL fragment only. Where the desktop host does not serve the
  editor page yet, or the editor has no browser, the console's page opens in the system browser as before.
- New settings: `sandscale.desktopUrl` and `sandscale.desktopBrowser`.

## 0.2.0

Every resource in the view is now actionable, wherever Sandscale allows it.

- New Sandbox with every option the server offers: template, vCPUs, memory, disk (with its
  vCPU-hours cost), network, lifetime, name, environment variables and Vault secrets by name.
- A sandbox's files open in the editor and save back (the editor refuses a save over a newer change in the box); new file, new folder,
  upload, rename, delete. Add a sandbox's files to the Explorer.
- New Sandbox from This Folder and Send Folder Changes, following the folder rules of Run here.
- Change a sandbox's lifetime; start, follow and stop background processes.
- Snapshots (start a sandbox from one, delete), Templates (from a Dockerfile, a running sandbox or a
  snapshot; status; rebuild; delete) and Vault names (add and update through the console's secure
  page, delete) in the view.
- Preview links: copy; ports: close.
- Workspaces: create, edit, delete, Open Terminal in Workspace, and an offer to install Remote SSH.
- Workstations: create, delete, Open Desktop.
- Build hosts: start a lease, run a command on the host and read its output, the host's earlier commands.
- The status bar item opens the Sandscale view.
- A sensitive action that Sandscale wants re-verified is not retried: the editor sends you to the console to do it there.

## 0.1.0

First release.

- Sign in with the browser or with a code; sign out.
- The Sandscale view: sandboxes, workspaces, workstations and build host leases, with start, stop,
  pause and resume, fork, snapshot, a terminal, files, commands and their output, ports and
  preview links.
- Run here in Sandscale: the current file, a command, a `sandscale` task or tests from the Test
  Explorer, in a sandbox of the folder; output in a terminal with the exit code.
- Status bar: plan, vCPU-hours left, running boxes and unread notices.
- One click to give this editor's AI the Sandscale MCP server.
- Connect Sandscale to this editor's agent, or to other agents, with a preview of every file and an undo.
- No telemetry. Sign-in tokens stay in the editor's secret storage; the access token is only in memory.
