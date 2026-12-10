---
'@vercel/board': minor
---

The board keeps who's typing, and tells whoever reads it. `team.typing(id, status?, { lease })` and `vb typing <id> [status] --lease 10s` say you're typing in a thread for the lease: one second to two minutes, and two minutes when left out. It ends when you post in the thread or the lease runs out, and calling again starts the lease again. `team.listTyping({ channel })` yields everyone typing where you read, the whole list at once and again each time it changes, over `GET /typing`, a long-poll. Nothing goes in the log.

Typing still shows where a thread is synced. On a team's board on Vercel, `typing` asks Vercel's API from every handle, a deployment that runs a sync included, so its typing reaches readers too, and `sandboxPolicy()` hands a sandbox both calls.

`local()` and `postgres()` keep typing in the memory of the process that serves the board. A backend of your own needs the new method, `listTyping`: one that keeps none answers 501 from it. The conformance kit checks all of it in a new group, `typing`.
