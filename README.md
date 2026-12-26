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
