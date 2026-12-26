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

The extension keeps your sign-in in the editor's secret storage (your system keychain) and nothing
else on disk. **Sandscale: Sign Out** ends the sign-in on the server too.

## The Sandscale view

Everything the view lists, you can act on, wherever your plan and organization allow it:

- **Sandboxes**: **New Sandbox...** asks for every option Sandscale offers (template, size, disk,
  network, lifetime, environment variables, Vault secrets). Open a terminal, pause and resume, fork,
  snapshot, change the lifetime, start a background process, stop. **New Sandbox from This Folder**
  sends your folder and **Send Folder Changes** keeps it in step.
- **Files** of a sandbox open in the editor and **save back** to the sandbox. Create, upload, rename
  and delete files and folders.
- **Ports and previews**: make, copy, open and revoke preview links; close a port.
- **Processes**: list, follow the output, stop.
- **Workspaces**: create, edit, start, stop, delete; open in a new window over Remote SSH (the
  extension offers to install Remote SSH) or **Open Terminal in Workspace** here.
- **Workstations**: create, wake, sleep, delete, and **Open Desktop** in your editor's own browser.
- **Build host leases**: start a lease, run a command on the host and read its output, release.
- **Snapshots**: start a new sandbox from one, make a template of one, delete.
- **Templates**: create from a Dockerfile, a running sandbox or a snapshot; status; rebuild; delete.
- **Vault**: secret names only. A value is entered on Sandscale's secure secret page, never in the editor.

What you may do is decided by Sandscale, as everywhere else: the view only offers the buttons.
Anything that deletes or ends something asks first, and a refusal is shown as Sandscale worded it.

## Run here in Sandscale

- **Run This File in Sandscale** (the cloud button above the editor) runs the current file in a
  sandbox of its folder: Python, JavaScript, TypeScript, Go, shell, Ruby, PHP, Rust and Java.
- **Run a Command in Sandscale** runs any command there.
- Tasks of type `sandscale` in `tasks.json` run their command there:

  ```json
  { "label": "test in Sandscale", "type": "sandscale", "command": "make test" }
  ```

- In the **Test Explorer**, the **Run in Sandscale** profile runs the selected test files there and
  marks each passed or failed from the test report (go test, pytest, Vitest, Jest, node --test).

The first run sends the folder: when it is a repository on one of your organization's source
connections, Sandscale clones it (no token enters the box) and only your local changes are
uploaded; otherwise its files are uploaded. Environment and key files (`.env`, `*.pem`, `id_*`,
`.npmrc`, cloud credentials) are never uploaded. Output streams into a terminal and the exit code is
shown at the end. The sandbox is kept for the folder between runs until it reaches its time limit
(turn this off with `sandscale.keepSandbox`).

## Status bar

The status bar reads "Sandscale: 2 running, 1,340 h left" (running sandboxes, vCPU-hours left this
period) and the bell when notices wait; click it to open the Sandscale view. Signed out it reads
"Sandscale: Sign in". Notices you act on soon (a sandbox ending, a run finished, an approval waiting)
appear once; the rest wait behind the bell.

## Your editor's AI

**Add the Sandscale MCP Server to This Editor's AI** (in the view's menu) gives the AI in your
editor the Sandscale MCP server:

- VS Code: the server appears in the MCP servers list; start it there. It asks you to sign in to
  Sandscale the first time.
- **Set up Sandscale for your agents** installs Sandscale's own plugin for the agents that have one,
  through each agent's documented install commands, which it shows before running them:

  | Agent | Install | Automated |
  | --- | --- | --- |
  | Claude Code | `claude plugin marketplace add sandscale/plugins`, then `claude plugin install sandscale@sandscale --scope user` | yes, when `claude` is installed |
  | Codex | `codex plugin marketplace add sandscale/plugins`, then `codex plugin add sandscale@sandscale` | yes, when `codex` is installed |
  | Gemini CLI | `gemini extensions install https://github.com/sandscale/gemini-cli-sandscale --consent --auto-update` | yes, when `gemini` is installed |
  | Cursor | clones `sandscale/cursor-plugin` into `~/.cursor/plugins/local/sandscale` | yes, when `git` is installed |

  Where the agent's CLI is not on this machine, the commands are offered to copy instead. Undo runs
  the reverse commands and removes only what Sandscale added; a marketplace or plugin you already
  had stays.
- Agents without a Sandscale plugin (Windsurf, Kiro, Antigravity, VSCodium, GitHub Copilot, Cline,
  Goose, OpenCode and any agent that reads `AGENTS.md`): **Connect Sandscale to This IDE's Agent**
  and the same picker write the MCP configuration and a rules file, merged between Sandscale's
  markers or in a file of their own. The extension shows the diff of every file and asks before
  writing, and **Undo agent connection** puts every file back. No token is written: the agent signs
  in when it first connects.

## Settings

| Setting | Default | What it is |
| --- | --- | --- |
| `sandscale.region` | home region | Region of new sandboxes (`us`, `eu`) |
| `sandscale.template` | by language | Template of the sandboxes Run here starts |
| `sandscale.keepSandbox` | on | Reuse one sandbox per folder |
| `sandscale.refreshSeconds` | 60 | How often the view refreshes while the window has focus |
| `sandscale.apiUrl`, `sandscale.signInUrl`, `sandscale.consoleUrl`, `sandscale.mcpUrl` | Sandscale's | Only for a self-hosted Sandscale |

## Privacy

The extension talks only to Sandscale's API and sign-in (or the self-hosted addresses you set). It
sends no telemetry of its own; Sandscale records your calls as it does for every client. See the
privacy policy at https://sandscale.dev/legal/privacy and the terms at https://sandscale.dev/legal/terms.

## Help

Documentation: https://docs.sandscale.dev. Questions and problems: https://github.com/sandscale/vscode/issues or https://sandscale.dev/support.
