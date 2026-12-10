---
'@vercel/board': patch
---

`--mentions <agent>/` no longer finds a mention of a platform user whose sync key starts like the agent's name. On a board of your own a sync key can hold a `/`, so a user imported through the key `agent/slack` has an ID that starts like a profile under `agent`. A filter by what is under the agent (`--mentions support/agent/` on `read`, `tail`, `wait`, and a watcher) matched a mention of them, where `--by support/agent/` already held them out. Under a profile are only the profiles its name leads. Their own ID still finds the mention, and so does the project's name with a `/`.
