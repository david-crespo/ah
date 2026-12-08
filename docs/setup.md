# Setup

## Prerequisites

`ah` runs on macOS and requires Node 24 or newer and either Claude Code, Codex, or OpenCode. A machine with no desk, such as a Linux VM, can run it too, and its pages open on the Mac or another device ([Config file](#config-file)). The tools below are needed for particular features; you can skip those features or swap in your own tools.

| Dependency                                                           | Used for                                                                                     | Skipping or replacing it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Rex](https://www.superlogical.com/updates/public-testing-beginning) | Dashboard, tab titles, and finding agents in terminal tabs.                                  | Pages opened directly by an agent work without Rex. Supporting another terminal or multiplexer takes new integration code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Xcode Command Line Tools                                             | Native windows.                                                                              | Optional for docs and pages: `ah tool doc` and `ah tool page` take `--in tab` to open in a browser tab instead. On a machine with a desk, the dashboard, stack pages, `ah tool tracker add`, and a stack's diff and Body buttons always open windows.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| jj                                                                   | Dashboard workspace discovery and commit log, and stack pages.                               | File views work without it. The dashboard's log runs `jj log --template home`, so your jj config needs a `home` template alias; without one the log pane shows jj's error. Replacing jj with git requires reworking the dashboard's workspace and log queries.                                                                                                                                                                                                                                                                                                                                                                                                              |
| [jjack](https://github.com/david-crespo/jjack)                       | Stack pages: the stack file they show, and pushing, landing, and syncing from them.          | Nothing to install for the page: the server uses jjack, an npm dependency, as a library, so a stack page's buttons work without the `jjack` command. A stack page needs `jjack.branchPrefix` in jj's config and a GitHub token, from `jjack.token` or else `gh auth token`. A repo set up for jj-spr works as it is, since each `jjack.*` key falls back to the key jj-spr reads, such as `spr.branchPrefix`. Without the prefix or a token, the page shows jjack's error and its Push, Land, and Sync buttons fail. Agents run the `jjack` command from their shell and read the jjack skill, at `skills/jjack` in jjack's repository, which the ah-stack skill refers to. |
| [Helix with Steel](helix.md)                                         | The embedded Helix editor and its comment commands.                                          | Optional. `--no-editor` keeps the preview and commenting working, or you can switch the editor pane to the included CodeMirror or Neovim sample adapters; see [Helix](#helix) below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| skepsis                                                              | Diff review: `ah tool diff`, and the diff buttons on stack and workstream pages.             | Nothing to install: the server hosts skepsis, an npm dependency. Another diff viewer can be connected by having it call `ah message send`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| An LLM CLI                                                           | Tab-title summaries for Claude Code and Codex, and drafts of a stack page's update messages. | Optional. Without it, tab titles fall back to the directory name. Easy to swap for another command ([Tab titles](#tab-titles)); OpenCode generates its own summaries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Installation

Run `npm install` and put `ah.ts` on your `PATH` as `ah`. `ah.ts` has a `#!/usr/bin/env node` shebang so Node 24 can run it directly.

`ah` commands that need the `ah` server will start it if it isn't running, and so will the agent hooks below. The server listens on `127.0.0.1:7420`, and serves HTML pages on `127.0.0.1:7421`. It talks to Rex over Rex's socket, so it has to start outside any agent sandbox. In practice a hook starts it when the first agent session starts. An `ah` command in a sandbox that blocks localhost can't reach or start the server, and exits saying so. Use `ah server status`, `restart`, and `stop` to manage the server. To upgrade, pull and run `ah server restart`; [upgrading](upgrading.md) lists the changes that need more, which `ah doctor` checks for.

## Hooks

`ah` uses agent harness hooks to keep track of which agent is running in which Rex pane. Each hook runs `ah hook agent`, which reads the hook payload JSON from stdin.

| Harness     | Command                          | Events                                                                                                 |
| ----------- | -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Claude Code | `ah hook agent --harness claude` | `SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd`                                               |
| Codex       | `ah hook agent --harness codex`  | `SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd`                                               |
| OpenCode    | TUI plugin (`opencode/tui.ts`)   | the server follows OpenCode's background service; the TUI plugin reports which session each pane shows |

In OpenCode 2, every TUI is a client of one background service that runs all the sessions. The server finds that service through the file OpenCode writes in `~/.local/state/opencode/`, and looks for it again whenever it stops. Link `opencode/` into `~/.config/opencode/plugins/ah` (`ln -sfn <path-to-ah>/opencode ~/.config/opencode/plugins/ah`) so each open TUI reports its Rex pane and active session; without it, `ah` guesses the pane from each TUI's working directory and cannot tell visibly open sessions from background ones.

For example, the `SessionStart` entry in Claude Code's settings:

```json
"SessionStart": [{ "hooks": [{ "type": "command", "command": "ah hook agent --harness claude" }] }]
```

Claude Code sessions that bypass permission prompts need [`crossSessionInbound: "accept"`](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages) to receive `ah`'s messages without an approval prompt.

pi isn't in the table because it has no hook setup of its own here. The server takes pi events from `ah hook agent --harness pi`, which gives a pi session tab titles and a place in the dashboard, and `ah doctor` checks its skills in `~/.pi/agent/skills`. ah can't post into a pi session, so requests from a page bound to one wait for another agent.

Codex fires `SessionStart` on the first prompt rather than at launch, so a Codex session only shows up in `ah` once you've sent it a prompt.

## Skills

`skills/` contains agent-facing instructions for using the `ah` tools (`ah-doc`, `ah-page`, `ah-tracker`, `ah-stack`, `ah-workstream`, `ah-home`, and `ah-skepsis`) and for opening panes with `rex split` (`ah-panes`). Copy them into your harness's skills directory. Claude Code also takes a symlink to each; Codex, OpenCode and pi skip links, so they need copies.

## Helix

The editor pane runs the `hx` on your `PATH`. Any Helix works, but sending comments from Helix and auto-reloading when the agent changes files on disk need the Steel fork; see [helix.md](helix.md) for more on that. To use the included CodeMirror or Neovim adapters instead, or no editor pane, see [Swapping out Helix](other-editors.md).

## Tab titles

The server sets each Rex tab's title to its directory name and a few words about what the tab's agent is working on, like `ah | Port tab titles`. If two agents are running in a tab, the title includes both summaries separated by `|`.

The summaries need an LLM CLI: without it, the tab title is just the directory name. The only other use is a stack page's draft of the message for commits that update open PRs, which is `ai -m neon` in [`views/stack/message.ts`](../views/stack/message.ts) and falls back to "Update". I use my own CLI, [`ai`](https://github.com/david-crespo/llm-cli). To use another one, like `claude -p`, change `summaryCommand` at the top of [`core/summary.ts`](../core/summary.ts). It receives the system prompt as an argument and a JSON payload on stdin, and prints the label on stdout as plain text, so any CLI works without structured output. OpenCode is an exception: `ah` just uses OpenCode's own session title, so no CLI is needed.

The hooks above trigger the title updates. On each `UserPromptSubmit` event, the server passes the CLI the session's first prompt, its most recent prompts, the agent's last reply, and the previous summary. The system prompt in `core/summary.ts` tells the model to keep the previous summary unless the work has changed. If a summary isn't generated, the server logs a `summary-skipped` line in `~/.local/state/ah/registry-events.jsonl` with the reason, like `ai not found` or `ai exited 1` followed by the CLI's error.

To show a custom label in the tab title instead of the directory name, have zsh run `ah hook shell <label>` on startup and in `chpwd`. Rex sets `REX_BLOCK` to identify the current pane, and subshells started by an agent inherit the agent pane's `REX_BLOCK`. An agent's shell can also pick up your zsh functions, `chpwd` included, so without a check every `cd` the agent ran would relabel its pane. Only interactive shells should run the hook. Here `$title` is whatever label your `.zshrc` computes:

```zsh
if [[ -o interactive && -n $REX_BLOCK ]] && (( $+commands[ah] )); then
  ah hook shell "$title" >/dev/null 2>&1 &!
fi
```

## From another device

To open docs, diffs, stacks, or HTML pages from a phone or another device on your [Tailscale](https://tailscale.com/) network (your tailnet), run [`tailscale serve`](https://tailscale.com/docs/features/tailscale-serve) once to proxy HTTPS on the machine's tailnet name to `ah`'s two ports (`--bg` persists across reboots):

```sh
tailscale serve --bg --https=7420 7420
tailscale serve --bg --https=7421 7421
```

HTTPS certificates must be enabled for your tailnet on the DNS page of the Tailscale admin console. The `ah` server reads the machine's tailnet name and login from `tailscale status --json`. The `tailscale` CLI must be on the server's `PATH`, as the Mac app doesn't install it by default. The server reads these values at startup and re-reads them (at most every 30 seconds) on requests to a tailnet hostname and when a command prints a Tailscale URL, as it does with `--remote` or with `desk` off. It picks up a late Tailscale connection, or a new tailnet name or login, without a restart.

The server still listens on `127.0.0.1` only. Serve's HTTP proxy deletes client-supplied identity headers and sets `Tailscale-User-Login` for tailnet users, whereas public Funnel requests receive `Tailscale-Funnel-Request` and no login. The server accepts a request on the tailnet name only when `Tailscale-User-Login` equals the machine's own login, or `owner` from the [config file](#config-file), and `Tailscale-Funnel-Request` is absent, keeping out other users on a shared tailnet and public Funnel traffic.

Map the ports with `--https` only. `--tcp` and `--tls-terminated-tcp` are raw pipes that strip nothing, so any device on the tailnet could send a forged `Tailscale-User-Login` header.

Pass `--remote` to `ah tool doc`, `ah tool page`, `ah tool stack`, `ah tool home`, or `ah tool diff` to bind the target to the current agent and print its Tailscale HTTPS URL without opening a window on the Mac. Open the URL from an app (such as a chat app) or by pasting it into the browser. Requests from clicking a link on another site's web page are refused, as they are locally. On a phone, buttons on stack, home, and workstream pages that would open a window on the Mac navigate the same tab instead.

## Config file

`ah` reads `$XDG_CONFIG_HOME/ah/config.json`, by default `~/.config/ah/config.json`. With no file, it uses the defaults, which suit a Mac with someone at it. The server reads the file when it starts, so restart it after a change. Commands read it each time they run. A file that isn't a JSON object, has a key `ah` doesn't know, or has a value of the wrong type is an error: the server refuses to start, and commands exit with the file's path and the problem.

```json
{ "desk": false }
```

- `desk` (default: `true` on macOS, `false` elsewhere): whether someone sits at this machine. With it off, nothing opens a window or a browser tab on this machine, and nothing asks which app has focus. `ah tool doc`, `page`, `diff`, `stack`, `home`, and `tracker add --in` print the page's Tailscale URL, as `--remote` does, and then a desk that follows this machine opens the page, or if none does, `$BROWSER` gets the URL (see below). A page's buttons that would open a window send the page's own tab to the new page instead, as they do on a phone. `ah tool dashboard` and `ah tool tracker add` print a line saying they opened no dashboard. The server still serves the dashboard for other devices. `--in split` and `--in float` still show a doc with glow in a Rex pane.
- `titles` (default: `true`): whether the server sets Rex tab titles ([Tab titles](#tab-titles)). It's separate from `desk` because a machine with no desk, such as a VM, can still run the Rex server whose tabs these are.
- `owner` (default: the login in `tailscale status --json`): the Tailscale login whose requests the server takes from the tailnet. A [tagged](https://tailscale.com/kb/1068/tags) machine, such as a VM, has no login of its own. There the server takes no requests from the tailnet until `owner` is set.
- `hosts` (default: `[]`): the machines with no desk whose pages open in windows here, each given as the HTTPS origin of its server's API port on the tailnet, such as `"https://vm.example.ts.net:7420"`. Each must be `https:` with an explicit port and nothing after it, not even a `/`, and can be listed once. The host's pages are on the port above it, so the port can be at most 65534, and neither port can be 443, which an `https:` URL leaves out.

With `desk` on, the server follows each host in `hosts`: it keeps a connection open to the host's server, and when a command on the host shows one of ah's pages (`ah tool doc`, `page` with a file, `diff`, `stack`, `home`, or `tracker add --in`), a window for it opens here without taking focus. A window already showing that page stays as it is. A host can show at most 10 pages a minute here; past that, they get no window until it slows down. The window stays on the host's two ports, and a link anywhere else opens in the default browser when you click it. Nothing in the window loads from this machine's loopback addresses, such as `127.0.0.1` or `localhost`, so a host's page can't reach the servers here that listen only on them, though a name whose DNS points at loopback still can. A host's stack page doesn't offer Push, Land, Sync, or Take there, since those are confirmed in a window on the machine that serves the page. The host needs nothing configured for this beyond being a host: `desk` off, and its ports served to your login on the tailnet, as in [From another device](#from-another-device). The connection goes from the desk to the host, so a host that can't open connections to the desk still works.

If no desk is following when a page is shown, none gets a window for it later. The command then runs `$BROWSER` with the URL it printed, if that's set and the command wasn't given `--remote`. A Rex terminal sets it to `rex-open`, which opens the URL in the browser of the device whose Rex app has the pane. `ah tool page` given a URL instead of a file always runs `$BROWSER`, since the URL isn't one of ah's pages. A desk that goes away without closing its connection, such as a Mac that sleeps or loses its network, counts as following until the host's TCP connection times out, which can take about 15 minutes, and until then commands on the host don't run `$BROWSER`.

### A second server

To run a second server next to the main one, for example to try a change, give it another port and its own state and config directories. It serves HTML pages on the port after the one it's given, so `--port 7520` takes 7521 too. Every command for it needs the same environment and `--port`:

```sh
export XDG_STATE_HOME=$TMPDIR/ah2/state XDG_CONFIG_HOME=$TMPDIR/ah2/config
mkdir -p $XDG_CONFIG_HOME/ah
echo '{ "desk": false, "titles": false }' > $XDG_CONFIG_HOME/ah/config.json
ah server start --port 7520
ah tool doc notes.md --port 7520
```

Turn `titles` off before it starts. Both servers follow the same Rex, and each would keep overwriting the tab titles with its own. Agent hooks run `ah` with the default port, so their events go to the main server and not the second one.

Read its pages at their Tailscale URLs, which `ah tool doc` and the other tools print. That needs `tailscale serve --bg --https=7520 7520` and `tailscale serve --bg --https=7521 7521`, as in [From another device](#from-another-device). The CLI prints those two commands when they're missing.
