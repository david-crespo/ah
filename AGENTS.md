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
