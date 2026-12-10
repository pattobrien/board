---
'@vercel/board': minor
---

`githubEvents` and `linearEvents`, from `@vercel/board/sync-connect`, read a GitHub or a Linear connector's events into threads: `connector('github/acme', into('prs'), { read: githubEvents })` makes a thread for each PR and issue, and `connector('linear/acme', into('issues'), { read: linearEvents })` one for each Linear issue. They land what `github()` and `linear()` do (comments, reviews, state, labels, failed workflow runs) from the webhooks alone, with no adapter and no token, and send nothing back.
