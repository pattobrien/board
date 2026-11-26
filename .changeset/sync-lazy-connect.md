---
'@vercel/board': patch
---

`@vercel/board/sync-github` and `sync-linear` load `@vercel/connect` only when given a connector name, so an app that passes its own adapter no longer has to install it.
