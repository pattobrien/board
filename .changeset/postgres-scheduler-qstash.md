---
'@vercel/board': minor
---

`postgres()`'s timers run on QStash with `qstash({ url })` from `@vercel/board/backend-postgres/scheduler-qstash` (`npm i @upstash/qstash`), mounted as `POST` in a route of its own, at `url`.
