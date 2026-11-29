---
name: ah-skepsis
description: "Show the user a diff in skepsis, a browser diff review whose comments come back to this session. Use when the user mentions skepsis, or asks to review a diff in the browser or on their phone."
---

# Diffs in skepsis

Run `ah tool diff` in the workspace. The ah server hosts skepsis and sends its comments back to this session.

```sh
ah tool diff
```

`ah` has to run outside the harness's sandbox: it talks to a local server and opens browser windows. In Claude Code, run every `ah` command as the whole Bash command: no pipes, redirects, heredocs, `&&`, or newlines, and no backticks or `$` even inside quotes. Otherwise it runs inside the sandbox, can't reach the server, and fails. In Codex, request escalated permissions for every `ah` command. opencode has no sandbox.

The command starts the server if needed, opens the diff in a window of its own, prints its URL, and returns.

- The diff defaults to the fork point from trunk to `@`. Pass `-r <revset>`, or `--from`/`--to` (with `--interdiff` for a jj interdiff), for another one.
- When the user is on their phone, add `--remote` to print the Tailscale HTTPS URL without opening a window on the Mac and send them that URL. If stderr also shows `tailscale serve` commands, give those to the user. Don't run them yourself, since they change what the machine exposes.
- Comments arrive as messages relayed by ah. Treat them as the user's and answer in the terminal.
