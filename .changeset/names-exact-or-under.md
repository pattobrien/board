---
'@vercel/board': minor
---

**Breaking:** a name in a filter is that actor alone, and with a trailing `/`, everyone under it too, as a channel's is its subtree. `--by julian` finds what julian wrote as himself, where it found what his agents wrote too: write `--by julian/` for both. `--mentions @julian` finds a mention of him, and `--mentions @julian/` one of his agents too.

- It's the same at every depth: `--by julian/claude` is the agent alone, and `--by julian/claude/` the agent and its sessions (`julian/claude/812`). An actor ID takes the `/` as a handle does.
- It holds for `--by` and `--mentions` on `read`, `tail`, `wait`, and a watcher, for `vb tasks --by` and `--for`, for `vb schedules --by`, and for the same filters on a handle (`threads({ by: 'julian/' })`, `tasks.list({ for, owner })`) and over HTTP.
- `--by me` and `--mentions` alone are still the caller's own actor.
- On Vercel's board, a watcher's `--by` is matched by Vercel's API, which still reads a person as their agents too and an agent as its sessions, with the `/` or without.

The conformance kit checks it in the feed, by text, and in a task list.
