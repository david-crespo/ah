# ah

`ah` is an experimental personal toolkit for spinning up browser UIs alongside
coding agent sessions. David is its sole user. He runs it on his Mac with
Helix, Rex, jj, skepsis, and Tailscale. Phone access over Tailscale Serve is
for reading and commenting on docs, pages, and diffs. Supporting other
environments, tools, and network setups is not a goal. Where existing code
happens to work with them, that is incidental.

Existing features, APIs, tests, and comments are provisional. Past
implementation choices and incidental behaviors do not establish requirements
or backward-compatibility commitments. When an existing detail or constraint
complicates a change, check whether it is still wanted instead of preserving it
or building around it.

Access control is strict. Because `ah` can send text to running coding agents,
requests must be accepted only from the local machine and from David's own
Tailscale login.

## Where to work

`~/.local/bin/ah` is a symlink to `ah.ts` in the main checkout, `~/repos/ah`,
which is the default jj workspace. Every hook and command in every session runs
whatever that working copy has, so don't edit versioned files there. Make a
workspace with `jjw c <name>` and work in it. Files in `.claude/notes` are
unversioned and shared between workspaces, so they can be edited from anywhere.

To promote a rev that passed `npm run ci`, run `jj new <rev>` in the default
workspace and then `ah server restart`. To go back, `jj new` the previous rev
and restart.
